/**
 * Applique les migrations manquantes à toutes les écoles.
 *
 * Développement : npm run db:migrate            (tsx, depuis src/)
 * Production    : node dist/shared/database/migrate-all-tenants.js   (depuis l'image : cd /app && node shared/database/migrate-all-tenants.js)
 *
 * Options :
 *   --status        état seulement : écoles à jour, en retard, jamais suivies (aucune écriture)
 *   --dry-run       liste, école par école, les migrations qui seraient appliquées (aucune écriture)
 *   --from=NNNN     ne considère que les migrations à partir de ce numéro
 *   --reapply       rejoue toutes les migrations même déjà enregistrées (ancien comportement)
 *   --all-schemas   cible tous les schémas non système (ancien comportement) au lieu des écoles de public.tenants
 *
 * Audit F-T9-01 : suivi par école (`schema_migrations`), une transaction par migration, verrou
 * global (une seule exécution à la fois ; une seconde s'arrête avec le code 2) et verrou par école
 * (partagé avec la création d'une école). Logique commune : `migration-runner.ts`.
 */
import 'dotenv/config';
import { Pool, type PoolClient } from 'pg';

import { adminSchemaName } from '../auth/platform-admin-schema.js';
import { verifyConductMigrationContract } from './conduct-migration-contract.js';
import { shouldApplyFinancialWaiverMigration } from './financial-waiver-migration.js';
import { applyTenantMigrations, loadMigrationFiles, pendingMigrations } from './migration-runner.js';
import { unresolvedScheduleSubjects } from './schedule-subject-migration-report.js';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('DATABASE_URL is required');

const argument = (name: string) => process.argv.includes(`--${name}`);
const fromMigration = process.argv.find((value) => value.startsWith('--from='))?.slice('--from='.length);
if (fromMigration && !/^\d{4}$/.test(fromMigration)) throw new Error('INVALID_MIGRATION_FROM');
const STATUS_ONLY = argument('status');
const DRY_RUN = argument('dry-run');
const REAPPLY = argument('reapply');
const ALL_SCHEMAS = argument('all-schemas');
const GLOBAL_LOCK = 'ivoiredu:migrations:global';
const SYSTEM_SCHEMAS = new Set(['public', 'information_schema', 'pg_catalog', 'pg_toast', 'drizzle', 'tenant']);

/** Écoles enregistrées dont le schéma existe (par défaut), ou tous les schémas non système. */
const targetSchemas = async (pool: Pool): Promise<string[]> => {
  if (ALL_SCHEMAS) {
    const result = await pool.query<{ schema_name: string }>(
      `SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT LIKE 'pg_%' ORDER BY schema_name`
    );
    return result.rows.map((row) => row.schema_name).filter((name) => !SYSTEM_SCHEMAS.has(name));
  }
  const result = await pool.query<{ schema_name: string }>(`
    SELECT t.schema_name FROM public.tenants t
    JOIN pg_namespace n ON n.nspname = t.schema_name
    ORDER BY t.schema_name`);
  const schemas = result.rows.map((row) => row.schema_name);
  // Le schéma du super-admin n'est pas une école (aucune ligne dans `public.tenants`) mais suit les mêmes migrations.
  const admin = adminSchemaName();
  const adminExists = await pool.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [admin]);
  return adminExists.rowCount && !schemas.includes(admin) ? [admin, ...schemas] : schemas;
};

/** Base vide (F2-U0-09) : `public.tenants` n'existe pas. Message clair au lieu d'une erreur SQL. */
const assertDatabaseInstalled = async (pool: Pool): Promise<boolean> => {
  const result = await pool.query<{ present: boolean }>(`SELECT to_regclass('public.tenants') IS NOT NULL AS present`);
  return result.rows[0]?.present === true;
};

const withClient = async <T,>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> => {
  const client = await pool.connect();
  try { return await run(client); } finally { client.release(); }
};

const main = async (): Promise<number> => {
  const pool = new Pool({ connectionString: DATABASE_URL, max: 3 });
  pool.on('error', (error) => console.error('[migrations] connexion perdue :', error.message));
  const lockClient = await pool.connect();
  try {
    if (!ALL_SCHEMAS && !(await assertDatabaseInstalled(pool))) {
      console.error('Base vierge : `public.tenants` n\'existe pas. Lancer d\'abord `npm run db:bootstrap` (en production : node shared/database/bootstrap-database.js).');
      return 4;
    }
    const files = (await loadMigrationFiles()).filter((file) => !fromMigration || file.name.slice(0, 4) >= fromMigration);
    const schemas = await targetSchemas(pool);
    console.log(`${schemas.length} école(s) ciblée(s)${ALL_SCHEMAS ? ' (tous les schémas non système)' : ''}, ${files.length} migration(s) connue(s).`);

    if (STATUS_ONLY || DRY_RUN) {
      let upToDate = 0; let behind = 0; let untracked = 0;
      for (const schema of schemas) {
        const { pending, tracked } = await withClient(pool, (client) => pendingMigrations(client, schema, files));
        if (!tracked) untracked += 1; else if (pending.length > 0) behind += 1; else upToDate += 1;
        if (DRY_RUN && pending.length > 0) {
          console.log(`${schema} : ${tracked ? `${pending.length} migration(s) à appliquer : ${pending.join(', ')}` : `jamais suivie, rejeu complet (${pending.length} migrations)`}`);
        } else if (STATUS_ONLY && (pending.length > 0 || !tracked)) {
          console.log(`${schema} : ${tracked ? `en retard de ${pending.length} migration(s) (première : ${pending[0]})` : 'jamais suivie (premier passage = rejeu complet)'}`);
        }
      }
      console.log(JSON.stringify({ ecoles: schemas.length, aJour: upToDate, enRetard: behind, jamaisSuivies: untracked }));
      return behind + untracked > 0 && STATUS_ONLY ? 3 : 0;
    }

    const locked = await lockClient.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [GLOBAL_LOCK]);
    if (!locked.rows[0]?.locked) {
      console.error('Une autre exécution des migrations est en cours. Réessayez quand elle sera terminée.');
      return 2;
    }

    // Contrôle préalable C43 (lecture seule) sur toutes les écoles avant toute écriture.
    if (files.some((file) => file.name === '0091_finance_remove_waivers.sql')) {
      for (const schema of schemas) {
        await withClient(pool, async (client) => {
          await client.query('BEGIN READ ONLY');
          try { await shouldApplyFinancialWaiverMigration(client, schema); } finally { await client.query('ROLLBACK'); }
        });
      }
      console.log('C43 global preflight passed for all tenant schemas.');
    }

    let appliedTotal = 0;
    for (const schema of schemas) {
      const started = Date.now();
      const result = await withClient(pool, async (client) => {
        const outcome = await applyTenantMigrations(client, schema, {
          files, reapply: REAPPLY, log: (message, details) => console.warn(JSON.stringify({ message, ...details })),
        });
        await verifyConductMigrationContract(client, schema);
        const unresolved = await unresolvedScheduleSubjects(client, schema);
        if (unresolved.length > 0) console.warn(JSON.stringify({ tenant: schema, unresolvedSchedules: unresolved }));
        return outcome;
      });
      appliedTotal += result.applied.length;
      console.log(`${schema} : ${result.applied.length} appliquée(s)${result.bootstrapped ? ' (premier passage suivi)' : ''}, ${result.alreadyApplied} déjà faite(s) — ${Date.now() - started} ms`);
    }
    console.log(`All tenants migrated successfully. ${appliedTotal} migration(s) appliquée(s) au total.`);
    return 0;
  } finally {
    await lockClient.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    lockClient.release();
    await pool.end();
  }
};

main()
  .then((code) => process.exit(code))
  .catch((error: Error & { schemaName?: string; migration?: string }) => {
    console.error('Migration failed:', error.schemaName ? `${error.schemaName} / ${error.migration} :` : '', error.message);
    process.exit(1);
  });
