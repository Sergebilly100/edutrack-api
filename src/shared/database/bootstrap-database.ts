/**
 * Installation d'un serveur vierge (audit F2-U0-09) : prépare une base de production VIDE, ou vérifie une base existante.
 *
 *   Développement :  npm run db:bootstrap
 *   Image de production :  cd /app && node shared/database/bootstrap-database.js
 *
 * Étapes (idempotentes, relançables sans effet) :
 *   1. `public.tenants` absente : application du socle `0000` (4 tables, types) ;
 *   2. schéma `platform_admin` (celui du super-admin) : créé avec toutes les migrations d'école. Les migrations
 *      créent « au passage » les autres tables de `public` (réglages, journal financier, plan, SMS…) : sans école,
 *      aucune autre commande ne les créait et `db:migrate:status` échouait ;
 *   3. complément de `public` : `ensureAdminPublicInfrastructure` (colonnes de `public.tenants`, `sms_admin_audit_log`,
 *      `school_plan_history`…), que la console n'exécutait qu'au premier appel ; contrôle : les 11 tables attendues existent
 *      (`plan_catalog`, ancien catalogue de plans, n'est plus lu depuis la migration 0123 : non recréé) ;
 *   4. si `BOOTSTRAP_SUPER_ADMIN_EMAIL` et `BOOTSTRAP_SUPER_ADMIN_PASSWORD` sont posés et qu'aucun super-admin n'existe :
 *      création du compte (jamais écrasé, mot de passe jamais affiché). `BOOTSTRAP_SUPER_ADMIN_NAME` est facultatif.
 *
 * La première école se crée ensuite depuis la console super-admin ; les déploiements suivants passent par
 * `migrate-all-tenants`, qui suit désormais aussi le schéma `platform_admin`.
 */
import 'dotenv/config';

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import argon2 from 'argon2';
import { Pool, type PoolClient } from 'pg';

import { adminSchemaName } from '../auth/platform-admin-schema.js';
import { MIGRATIONS_FOLDER } from './migration-runner.js';

/** Tables de `public` qu'une base installée doit contenir (hors tables de l'outillage Drizzle). */
export const EXPECTED_PUBLIC_TABLES = [
  'admin_access_log',
  'app_settings',
  'audit_financial_events',
  'edutrack_commission_records',
  'payment_events',
  'school_plan_history',
  'school_sms_features',
  'sms_admin_audit_log',
  'sms_templates',
  'subscriptions',
  'tenants',
] as const;

const BASELINE_FILE = '0000_wakeful_stark_industries.sql';
const LOCK_NAME = 'ivoiredu:migrations:global';

export type BootstrapResult = {
  baselineApplied: boolean;
  adminSchemaCreated: boolean;
  missingPublicTables: string[];
  superAdminCreated: boolean;
};

const tableExists = async (client: PoolClient, schema: string, table: string): Promise<boolean> => {
  const result = await client.query<{ present: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2) AS present`,
    [schema, table]
  );
  return result.rows[0]?.present === true;
};

export const missingPublicTables = async (client: PoolClient): Promise<string[]> => {
  const result = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [[...EXPECTED_PUBLIC_TABLES]]
  );
  const present = new Set(result.rows.map((row) => row.table_name));
  return EXPECTED_PUBLIC_TABLES.filter((table) => !present.has(table));
};

/** Socle `0000` : types et 4 tables de `public`, dans une seule transaction. */
const applyBaseline = async (client: PoolClient): Promise<void> => {
  const content = await readFile(path.join(MIGRATIONS_FOLDER, BASELINE_FILE), 'utf-8');
  const statements = content.split('--> statement-breakpoint').map((statement) => statement.trim()).filter(Boolean);
  await client.query('BEGIN');
  try {
    // Le fichier 0000 écrit `CREATE TABLE "tenants"` sans préfixe : le schéma de travail doit être `public`.
    await client.query('SET LOCAL search_path TO public');
    for (const statement of statements) await client.query(statement);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
};

const createSuperAdmin = async (client: PoolClient, schema: string): Promise<boolean> => {
  const email = process.env.BOOTSTRAP_SUPER_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.BOOTSTRAP_SUPER_ADMIN_PASSWORD;
  if (!email || !password) return false;
  if (password.length < 12) throw new Error('BOOTSTRAP_SUPER_ADMIN_PASSWORD : 12 caractères au minimum.');
  const quoted = `"${schema}"`;
  const existing = await client.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${quoted}.users WHERE role = 'super_admin'`);
  if (Number(existing.rows[0]?.n ?? 0) > 0) return false;
  const name = process.env.BOOTSTRAP_SUPER_ADMIN_NAME?.trim() || 'Super admin IvoirEdu';
  await client.query(
    `INSERT INTO ${quoted}.users (role, name, email, password_hash, is_active, must_change_password)
     VALUES ('super_admin', $1, $2, $3, true, false)`,
    [name, email, await argon2.hash(password)]
  );
  return true;
};

export const bootstrapDatabase = async (databaseUrl: string): Promise<BootstrapResult> => {
  const pool = new Pool({ connectionString: databaseUrl, max: 2 });
  const lock = await pool.connect();
  try {
    const locked = await lock.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [LOCK_NAME]);
    if (!locked.rows[0]?.locked) throw new Error('Une autre exécution des migrations est en cours. Réessayez quand elle sera terminée.');

    const client = await pool.connect();
    try {
      const baselineApplied = !(await tableExists(client, 'public', 'tenants'));
      if (baselineApplied) await applyBaseline(client);

      const schema = adminSchemaName();
      const adminSchemaCreated = !(await tableExists(client, schema, 'users'));
      if (adminSchemaCreated || (await missingPublicTables(client)).length > 0) {
        // Importé ici : `tenant-init` ouvre le pool de l'application, inutile avant cette étape.
        const { createTenantSchema } = await import('./tenant-init.js');
        await createTenantSchema(schema);
      }
      // Complète `public` comme le ferait le premier appel de la console (colonnes de `tenants`, journal SMS admin).
      const [{ db }, { ensureAdminPublicInfrastructure }] = await Promise.all([
        import('./db.js'),
        import('../../modules/admin/admin.infrastructure.service.js'),
      ]);
      await ensureAdminPublicInfrastructure(db);

      const missing = await missingPublicTables(client);
      const superAdminCreated = missing.length === 0 ? await createSuperAdmin(client, schema) : false;
      return { baselineApplied, adminSchemaCreated, missingPublicTables: missing, superAdminCreated };
    } finally {
      client.release();
    }
  } finally {
    await lock.query('SELECT pg_advisory_unlock_all()').catch(() => undefined);
    lock.release();
    await pool.end();
  }
};

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('[bootstrap] DATABASE_URL est requis.');
    process.exit(1);
  }
  bootstrapDatabase(url)
    .then((result) => {
      console.info(JSON.stringify({ ...result, adminSchema: adminSchemaName() }));
      if (result.missingPublicTables.length > 0) {
        console.error(`[bootstrap] tables de public manquantes : ${result.missingPublicTables.join(', ')}`);
        process.exit(1);
      }
      console.info('[bootstrap] base prête. Créer la première école depuis la console super-admin ; ensuite : db:migrate.');
      process.exit(0);
    })
    .catch((error: unknown) => {
      console.error('[bootstrap] échec :', error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}
