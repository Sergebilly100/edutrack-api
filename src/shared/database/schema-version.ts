import { sql } from 'drizzle-orm';

import { db } from './db.js';
import { loadMigrationFiles } from './migration-runner.js';

/**
 * Audit F2-U6-03 : `/ready` ne regardait que la base, Redis et les workers. Une API dont les écoles sont en retard de
 * 17 migrations répondait « ready » et cassait ensuite module par module (colonnes ou tables absentes), sans alerte.
 *
 * Ce contrôle compare la dernière migration connue du code à la dernière migration enregistrée dans chaque école
 * (`<schéma>.schema_migrations`). Une seule requête (UNION ALL) pour toutes les écoles, mise en cache (TTL court) : `/ready`
 * est appelé souvent par les sondes. Ce n'est PAS le contrôle complet (celui-ci reste `migrate-all-tenants.ts --status`,
 * qui compare empreintes et fichiers manquants) : c'est un signal d'alerte bon marché.
 */
export type SchemaVersionStatus = {
  /** Dernière migration connue du code déployé. */
  latest: string;
  /** Écoles dont la dernière migration enregistrée est antérieure à `latest`. */
  behind: number;
  /** Écoles enregistrées sans table de suivi (jamais migrées par le moteur actuel). */
  untracked: number;
  /** Nombre d'écoles examinées. */
  checked: number;
  checkedAt: string;
};

const CACHE_TTL_MS = Number(process.env.SCHEMA_VERSION_CACHE_TTL_MS ?? 60_000);
const QUERY_TIMEOUT_MS = 1_000;
let cache: { at: number; value: SchemaVersionStatus } | null = null;
let latestKnown: string | null = null;

const quote = (identifier: string) => sql.identifier(identifier);

const readLatestMigration = async (): Promise<string> => {
  if (latestKnown) return latestKnown;
  const files = await loadMigrationFiles();
  const last = files.at(-1)?.name;
  if (!last) throw new Error('Aucun fichier de migration trouvé');
  latestKnown = last;
  return last;
};

export const computeSchemaVersionStatus = async (): Promise<SchemaVersionStatus> => {
  const latest = await readLatestMigration();
  const tenants = await db.execute<{ schema_name: string }>(sql`
    SELECT t.schema_name FROM public.tenants t
    JOIN pg_namespace n ON n.nspname = t.schema_name
    ORDER BY t.schema_name`);
  const schemas = (tenants.rows ?? []).map((row) => row.schema_name);
  if (schemas.length === 0) return { latest, behind: 0, untracked: 0, checked: 0, checkedAt: new Date().toISOString() };

  const tracked = await db.execute<{ table_schema: string }>(sql`
    SELECT table_schema FROM information_schema.tables
    WHERE table_name = 'schema_migrations' AND table_schema IN (${sql.join(schemas.map((name) => sql`${name}`), sql`, `)})`);
  const trackedSchemas = new Set((tracked.rows ?? []).map((row) => row.table_schema));
  const untracked = schemas.length - trackedSchemas.size;
  let behind = 0;
  if (trackedSchemas.size > 0) {
    const union = sql.join(
      [...trackedSchemas].map((name) => sql`SELECT ${name}::text AS schema_name, max(name) AS last_name FROM ${quote(name)}.schema_migrations`),
      sql` UNION ALL `
    );
    const versions = await db.execute<{ schema_name: string; last_name: string | null }>(union);
    behind = (versions.rows ?? []).filter((row) => !row.last_name || row.last_name < latest).length;
  }
  return { latest, behind, untracked, checked: schemas.length, checkedAt: new Date().toISOString() };
};

/** Statut mis en cache ; `null` si le contrôle échoue ou dépasse 1 s (inconnu : jamais bloquant). */
export const getSchemaVersionStatus = async (): Promise<SchemaVersionStatus | null> => {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.value;
  try {
    const value = await Promise.race([
      computeSchemaVersionStatus(),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('schema-version timeout')), QUERY_TIMEOUT_MS)),
    ]);
    cache = { at: Date.now(), value };
    return value;
  } catch {
    return cache?.value ?? null;
  }
};

/**
 * `/ready` passe en 503 seulement si l'exploitant l'a demandé (`READY_FAIL_ON_SCHEMA_BEHIND=true`) : par défaut le retard est
 * SIGNALÉ (champ `schema`, entrée `degraded`) sans retirer l'API du service, car une seule école atypique en retard ne doit pas
 * rendre toutes les autres indisponibles (principe T9 : ne pas bloquer inutilement). Le déploiement qui migre AVANT de basculer
 * (condition P4) active cette variable pour que la bascule attende des écoles à jour.
 */
export const isSchemaReadinessBlocking = (
  status: SchemaVersionStatus | null,
  env: Record<string, string | undefined> = process.env
): boolean => (env.READY_FAIL_ON_SCHEMA_BEHIND ?? '').trim().toLowerCase() === 'true' && status !== null && status.behind > 0;
