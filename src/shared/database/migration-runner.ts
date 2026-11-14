/**
 * Audit F-T9-01 / F-T9-09 : lanceur de migrations unique, partagé par la création d'une école
 * (`tenant-init.ts`) et le passage global (`migrate-all-tenants.ts`).
 *
 * - Les migrations sont lues à côté de ce fichier (`./migrations`) : `src/` en développement,
 *   `dist/` dans l'image de production (copiées par `copy-assets`). L'ancien chemin
 *   `process.cwd()/src/...` n'existait pas dans l'image : créer une école y échouait.
 * - Suivi par école : table `"<schéma>".schema_migrations` (nom, empreinte sha256, date). Une
 *   migration enregistrée n'est plus rejouée. Premier passage sur une école existante : rejeu
 *   complet, idempotent comme avant, puis enregistrement.
 * - Une transaction par fichier, avec un verrou consultatif par école : deux exécutions
 *   simultanées (deux déploiements, ou un déploiement et une création d'école) se suivent au
 *   lieu d'échouer. Les erreurs « existe déjà » d'un rejeu sont ignorées instruction par
 *   instruction (point de sauvegarde), sans abandonner la transaction.
 * - Une vue redéfinie avec d'autres colonnes (42P16) est supprimée puis recréée : la copie
 *   globale ignorait l'erreur, et la vue serait restée à l'ancienne définition.
 */
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { PoolClient } from 'pg';

import { findMatriculeCollisions } from './matricule-collisions.js';
import { shouldApplyFinancialWaiverMigration } from './financial-waiver-migration.js';

export const MIGRATIONS_FOLDER = fileURLToPath(new URL('./migrations', import.meta.url));

/** Migrations d'école (0001 et suivantes ; 0000 crée le socle `public`, appliqué à part). */
const TENANT_MIGRATION_FILE = /^(000[1-9]\d*|00[1-9]\d*|0[1-9]\d*|[1-9]\d*)_.*\.sql$/;
/** Erreurs « existe déjà » d'un rejeu : schéma, table, objet, colonne. */
const IGNORABLE_REPLAY_CODES = new Set(['42P06', '42P07', '42710', '42701']);
const VIEW_COLUMNS_CHANGED = '42P16';

export type MigrationFile = { name: string; sql: string; checksum: string };
export type SchemaMigrationResult = { schemaName: string; applied: string[]; alreadyApplied: number; bootstrapped: boolean };
export type MigrationLogger = (message: string, details?: Record<string, unknown>) => void;

const quoteIdent = (identifier: string): string => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(identifier)) throw new Error(`[migrations] nom de schéma invalide : « ${identifier} »`);
  return `"${identifier}"`;
};

export const loadMigrationFiles = async (folder = MIGRATIONS_FOLDER): Promise<MigrationFile[]> => {
  const names = (await readdir(folder)).filter((file) => TENANT_MIGRATION_FILE.test(file)).sort();
  return Promise.all(names.map(async (name) => {
    const sql = await readFile(path.join(folder, name), 'utf-8');
    return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
  }));
};

/**
 * Fix-Lot 1 (audit F-T0-01) : six migrations historiques bouclent sur tous les schémas. Jouées
 * telles quelles à la création d'une école, elles réécrivaient la table `users` de toutes les
 * écoles et échouaient dès qu'une école était atypique. Elles sont restreintes au schéma en
 * cours ; le fichier et son empreinte restent inchangés. Toute autre boucle globale fait
 * échouer la migration au lieu de toucher les autres écoles (même règle que la démo).
 */
const HISTORICAL_GLOBAL_LOOPS = new Set([
  '0010_staff_role_migration.sql',
  '0011_refresh_token_hash_backfill.sql',
  '0012_refresh_tokens_infrastructure.sql',
  '0013_users_profile_columns_infrastructure.sql',
  '0032_subscription_reversals.sql',
  '0047_push_subscriptions.sql',
]);
const GLOBAL_SCHEMA_LOOP = /nspname LIKE 'school_%'|NOT IN \('pg_catalog', 'information_schema'\)/;

export const scopeHistoricalGlobalLoops = (filename: string, content: string, schemaName: string): string => {
  if (!HISTORICAL_GLOBAL_LOOPS.has(filename)) {
    if (GLOBAL_SCHEMA_LOOP.test(content)) throw new Error(`GLOBAL_LOOP_NOT_SCOPED: ${filename}`);
    return content;
  }
  quoteIdent(schemaName); // nom validé avant d'être inséré dans le SQL
  const scoped = content
    .replace("n.nspname NOT IN ('pg_catalog', 'information_schema')", `n.nspname = '${schemaName}'`)
    .replace("table_schema NOT IN ('pg_catalog', 'information_schema')", `table_schema = '${schemaName}'`)
    .replace("nspname LIKE 'school_%'", `nspname = '${schemaName}'`);
  if (GLOBAL_SCHEMA_LOOP.test(scoped) || !scoped.includes(`= '${schemaName}'`)) {
    throw new Error(`GLOBAL_LOOP_NOT_SCOPED: ${filename}`);
  }
  return scoped;
};

const toSchemaStatements = (content: string, schemaName: string): string[] =>
  content
    .replace(/CREATE SCHEMA "tenant";/g, `CREATE SCHEMA IF NOT EXISTS "${schemaName}";`)
    .replace(/"tenant"/g, `"${schemaName}"`)
    .replace(/nspname\s*=\s*'tenant'/g, `nspname = '${schemaName}'`)
    .split('--> statement-breakpoint')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);

const extractCreateOrReplaceViewName = (statement: string): string | undefined =>
  /CREATE\s+OR\s+REPLACE\s+VIEW\s+((?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*)(?:\.(?:"[^"]+"|[a-zA-Z_][a-zA-Z0-9_]*))?)/i.exec(statement)?.[1];

const trackingTable = (schemaName: string) => `${quoteIdent(schemaName)}.schema_migrations`;

/** Migrations déjà enregistrées pour l'école (null : suivi pas encore créé = premier passage). */
export const readAppliedMigrations = async (client: PoolClient, schemaName: string): Promise<Map<string, string> | null> => {
  const exists = await client.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'schema_migrations') AS present`,
    [schemaName]
  );
  if (!exists.rows[0]?.present) return null;
  const rows = await client.query<{ name: string; checksum: string }>(`SELECT name, checksum FROM ${trackingTable(schemaName)}`);
  return new Map(rows.rows.map((row) => [row.name, row.checksum]));
};

/** Exécute une instruction ; une erreur « existe déjà » est annulée seule (point de sauvegarde). */
const runReplayableStatement = async (client: PoolClient, statement: string): Promise<void> => {
  await client.query('SAVEPOINT migration_statement');
  try {
    await client.query(statement);
    await client.query('RELEASE SAVEPOINT migration_statement');
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT migration_statement');
    const code = (error as { code?: string }).code;
    if (code && IGNORABLE_REPLAY_CODES.has(code)) return;
    const viewName = code === VIEW_COLUMNS_CHANGED ? extractCreateOrReplaceViewName(statement) : undefined;
    if (viewName) {
      await client.query(`DROP VIEW IF EXISTS ${viewName} CASCADE`);
      await client.query(statement);
      return;
    }
    throw error;
  }
};

/**
 * Conditions historiques de certaines migrations (reprises telles quelles des deux anciennes
 * copies). Rend `false` quand la migration n'a pas lieu d'être jouée sur ce schéma (elle est
 * alors enregistrée comme appliquée : l'état visé est déjà atteint).
 */
const shouldRunMigration = async (client: PoolClient, schemaName: string, name: string): Promise<boolean> => {
  if (name === '0079_matricule_normalized_unique.sql') {
    const collisions = await findMatriculeCollisions(client, schemaName);
    if (collisions.length > 0) {
      // Seuls des UUID et des noms de population sont émis, jamais de matricule ni de nom.
      throw new Error(`Matricule collisions in ${schemaName}: ${JSON.stringify(collisions)}. Resolve each UUID group before retrying.`);
    }
  }
  if (name === '0071_student_tuition_schedule_steps.sql') {
    const state = await client.query<{ table_exists: boolean; legacy_exists: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'student_tuition_schedule_steps') AS table_exists,
             EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'student_tuition_schedule_steps' AND column_name = 'student_id') AS legacy_exists
    `, [schemaName]);
    if (state.rows[0]?.table_exists && !state.rows[0]?.legacy_exists) return false;
  }
  if (name === '0090_finance_drop_payment_status_index.sql') {
    const state = await client.query<{ has_index: boolean; has_old_status: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = $2) AS has_index,
             EXISTS (
               SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace JOIN pg_enum e ON e.enumtypid = t.oid
               WHERE n.nspname = $1 AND t.typname = 'finance_payment_status' AND e.enumlabel = 'waived_by_school'
             ) AS has_old_status`, [schemaName, 'idx_payments_confirmed_student_year']);
    if (!(state.rows[0]?.has_index && state.rows[0]?.has_old_status)) return false;
  }
  if (name === '0091_finance_remove_waivers.sql' && !(await shouldApplyFinancialWaiverMigration(client, schemaName))) return false;
  if (name === '0093_student_tuition_schedule_agreements.sql') {
    const state = await client.query<{ agreement_exists: boolean; legacy_columns_exist: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'student_tuition_schedule_agreements') AS agreement_exists,
             EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'student_tuition_schedule_steps' AND column_name = 'student_id') AS legacy_columns_exist
    `, [schemaName]);
    if (state.rows[0]?.agreement_exists && !state.rows[0]?.legacy_columns_exist) return false;
  }
  return true;
};

/** Migrations en attente pour une école (sans rien modifier). */
export const pendingMigrations = async (client: PoolClient, schemaName: string, files: MigrationFile[]): Promise<{ pending: string[]; tracked: boolean }> => {
  const applied = await readAppliedMigrations(client, schemaName);
  return { pending: files.filter((file) => !applied?.has(file.name)).map((file) => file.name), tracked: applied !== null };
};

/**
 * Applique les migrations manquantes d'une école, une transaction par fichier, sous verrou
 * consultatif propre à l'école. Le client doit être dédié (hors pool applicatif partagé).
 */
export const applyTenantMigrations = async (
  client: PoolClient,
  schemaName: string,
  options: { files?: MigrationFile[]; log?: MigrationLogger; reapply?: boolean } = {}
): Promise<SchemaMigrationResult> => {
  const files = options.files ?? await loadMigrationFiles();
  const log = options.log ?? (() => undefined);
  const lockKey = `ivoiredu:migrations:${schemaName}`;
  const applied: string[] = [];
  let alreadyApplied = 0;

  await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteIdent(schemaName)}`);
  const before = await readAppliedMigrations(client, schemaName);
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${trackingTable(schemaName)} (
      name text PRIMARY KEY,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  for (const file of files) {
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [lockKey]);
      // Relu sous verrou : une autre exécution a pu l'appliquer entre-temps.
      const recorded = await client.query<{ checksum: string }>(`SELECT checksum FROM ${trackingTable(schemaName)} WHERE name = $1`, [file.name]);
      if (recorded.rows[0] && !options.reapply) {
        if (recorded.rows[0].checksum !== file.checksum) {
          log('migration modifiée après application (ignorée, à vérifier)', { schemaName, migration: file.name });
        }
        await client.query('COMMIT');
        alreadyApplied += 1;
        continue;
      }
      if (await shouldRunMigration(client, schemaName, file.name)) {
        const scopedSql = scopeHistoricalGlobalLoops(file.name, file.sql, schemaName);
        for (const statement of toSchemaStatements(scopedSql, schemaName)) await runReplayableStatement(client, statement);
      }
      await client.query(
        `INSERT INTO ${trackingTable(schemaName)} (name, checksum) VALUES ($1, $2)
         ON CONFLICT (name) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now()`,
        [file.name, file.checksum]
      );
      await client.query('COMMIT');
      applied.push(file.name);
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), { schemaName, migration: file.name });
    }
  }
  return { schemaName, applied, alreadyApplied, bootstrapped: before === null };
};
