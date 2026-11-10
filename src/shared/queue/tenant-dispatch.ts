import type { Queue } from 'bullmq';
import { sql } from 'drizzle-orm';

import { getBlockingTenantStatus } from '../cache/tenant-status.js';
import { db } from '../database/db.js';

/**
 * Tâches planifiées multi-écoles (audit F-T3-01 / F-T3-02).
 *
 * Une seule planification par file déclenche un job « répartiteur » qui, à
 * CHAQUE exécution, liste les écoles actives et provisionnées puis crée un job
 * par école. Une école créée après le démarrage est donc prise en charge dès
 * l'exécution suivante, et une école suspendue/résiliée cesse d'être traitée,
 * sans aucune planification à créer ou supprimer.
 */
export type TenantDispatchJobData = { dispatch: true };

export const TENANT_DISPATCH_DATA: TenantDispatchJobData = { dispatch: true };

export const isTenantDispatchJob = (data: unknown): data is TenantDispatchJobData =>
  typeof data === 'object' && data !== null && (data as { dispatch?: unknown }).dispatch === true;

/** Écoles `trial`/`active` dont le schéma PostgreSQL existe réellement. */
export const listOperationalTenantSchemas = async (): Promise<string[]> => {
  const result = await db.execute<{ schema_name: string }>(sql`
    SELECT t.schema_name
    FROM public.tenants t
    WHERE t.status IN ('trial', 'active')
      AND EXISTS (
        SELECT 1 FROM information_schema.schemata s WHERE s.schema_name = t.schema_name
      )
    ORDER BY t.created_at ASC
  `);
  return result.rows.map((row) => row.schema_name);
};

type TenantJobQueue = Pick<Queue, 'addBulk'>;

/**
 * Crée un job `jobName` par école opérationnelle. `runKey` (identifiant du job
 * répartiteur) rend les `jobId` déterministes : un rejeu du répartiteur ne
 * duplique pas les jobs d'une même exécution.
 */
export const dispatchToOperationalTenants = async (
  queue: TenantJobQueue,
  jobName: string,
  runKey: string
): Promise<{ dispatched: number }> => {
  const schemas = await listOperationalTenantSchemas();
  const safeRunKey = runKey.replace(/[^a-zA-Z0-9_-]/g, '-');
  await queue.addBulk(
    schemas.map((schemaName) => ({
      name: jobName,
      data: { schemaName },
      opts: {
        jobId: `${jobName}-${schemaName}-${safeRunKey}`,
        removeOnComplete: 100,
        removeOnFail: 500,
      },
    }))
  );
  return { dispatched: schemas.length };
};

/** Garde des jobs par école : une école suspendue ou résiliée n'est plus traitée. */
export const isTenantJobBlocked = async (schemaName: string): Promise<boolean> =>
  (await getBlockingTenantStatus(schemaName)) !== null;

/**
 * Supprime les anciennes planifications « une par école » d'une file en ne
 * gardant que `keepIds` (migration vers le modèle répartiteur).
 */
export const removeLegacyTenantSchedulers = async (
  queue: Pick<Queue, 'getJobSchedulers' | 'removeJobScheduler'>,
  keepIds: readonly string[]
): Promise<number> => {
  const schedulers = await queue.getJobSchedulers(0, -1);
  let removed = 0;
  for (const scheduler of schedulers) {
    if (keepIds.includes(scheduler.key)) continue;
    if (await queue.removeJobScheduler(scheduler.key)) removed += 1;
  }
  return removed;
};
