import { sql } from 'drizzle-orm';

import { withTenantSchema } from '../../shared/database/db.js';
import { isLateSyncSql, isOffScheduleSql } from '../../shared/attendance/review-markers.js';
import { logger } from '../../shared/observability/logger.js';
import { processInBatches } from '../../shared/utils/batch-process.js';
import type { QueryExecutor } from './attendance.repository.js';

const TENANT_BATCH_SIZE = Number(process.env.GEO_AUTO_APPROVE_BATCH_SIZE ?? 10);

/**
 * Auto-approve les validations géo en attente depuis plus de 7 jours
 *
 * SÉRIEUX FIX : Évite les heures payées bloquées indéfiniment
 * Job appelé quotidiennement par le scheduler
 *
 * Audit F-T3-10 : l'ancienneté se compte depuis la synchronisation
 * (`synced_at`, repli `checked_in_at` pour l'historique), et un pointage marqué
 * « synchro tardive » ou « hors jour EDT » (mêmes règles SQL que la liste des
 * validations : `shared/attendance/review-markers.ts`) n'est JAMAIS approuvé
 * automatiquement : seul le directeur le décide.
 */

const AUTO_APPROVE_AFTER_DAYS = 7; // Nombre de jours après lesquels les validations géo en attente seront auto-approuvées

export const autoApproveOldGeoValidations = async (
  db: QueryExecutor,
  schemaName: string
): Promise<number> => {
  const result = await db.execute<{ count: string | number }>(sql`
    WITH updated AS (
      UPDATE attendances_teacher AS at
      SET
        validation_status = 'approved',
        geo_status = 'verified'
      WHERE at.validation_status = 'pending'
        AND at.geo_status = 'suspicious'
        AND COALESCE(at.synced_at, at.checked_in_at) < (NOW() - INTERVAL '${sql.raw(String(AUTO_APPROVE_AFTER_DAYS))} days')
        AND NOT EXISTS (
          SELECT 1
          FROM schedules s
          INNER JOIN time_slots ts ON ts.id = s.time_slot_id
          WHERE s.id = at.schedule_id
            AND (${isLateSyncSql} OR ${isOffScheduleSql})
        )
      RETURNING at.id
    )
    SELECT COUNT(*)::int AS count FROM updated
  `);

  const count = Number(result.rows[0]?.count ?? 0);

  if (count > 0) {
    logger.info({ count, schemaName }, '[geo-auto-approve] approved pending validations');
  }

  return count;
};

// Job pour tous les tenants, appelé quotidiennement par le scheduler
// et aussi manuellement si besoin pour rattraper les validations en attente
export const runGeoAutoApproveForAllTenants = async (): Promise<void> => {
  const tenantsResult = await withTenantSchema('public', async (publicDb) => { // On utilise le schéma public pour récupérer la liste des tenants actifs, car les informations sur les tenants sont stockées dans ce schéma partagé.  
    return publicDb.execute<{ schema_name: string }>(sql`
      SELECT schema_name
      FROM tenants
      WHERE status IN ('active', 'trial')
      ORDER BY schema_name ASC
    `);
  });

  const tenants = tenantsResult.rows;
  await processInBatches(
    tenants,
    TENANT_BATCH_SIZE,
    async (tenant) => {
      await withTenantSchema(tenant.schema_name, async (tenantDb) => {
        await autoApproveOldGeoValidations(tenantDb, tenant.schema_name);
      });
    },
    (tenant, error) => {
      logger.error(
        {
          schemaName: tenant.schema_name,
          err: error instanceof Error ? error.message : String(error),
        },
        '[geo-auto-approve] failed for tenant'
      );
    }
  );
};
