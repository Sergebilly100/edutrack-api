/**
 * Fix-Lot 1 (audit F-T0-01, S1) : créer une école ne doit jamais modifier les autres écoles.
 *
 * Six migrations historiques (0010, 0011, 0012, 0013, 0032, 0047) bouclaient sur tous les
 * schémas : chaque création d'école réécrivait la table `users` de toutes les écoles
 * (verrou exclusif, connexions bloquées) et échouait si une seule école avait un schéma
 * atypique. Base jetable uniquement ; schémas `school_test_lot1_*`, supprimés à la fin.
 */
import { randomBytes } from 'node:crypto';

import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import {
  applyTenantMigrations,
  loadMigrationFiles,
  scopeHistoricalGlobalLoops,
} from '../../src/shared/database/migration-runner.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL_TEST!, max: 3 });
const created: string[] = [];
const newSchema = (label: string) => {
  const name = `school_test_lot1_${label}_${randomBytes(3).toString('hex')}`;
  created.push(name);
  return name;
};
const withClient = async <T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
  const client = await pool.connect();
  try { return await run(client); } finally { client.release(); }
};
const fingerprint = async (schema: string) => (await pool.query<{ type_oid: string; users_file: string; tables: string }>(`
  SELECT
    (SELECT t.oid::text FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typname = 'user_role') AS type_oid,
    (SELECT c.relfilenode::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = 'users') AS users_file,
    (SELECT string_agg(table_name, ',' ORDER BY table_name) FROM information_schema.tables WHERE table_schema = $1) AS tables
`, [schema])).rows[0]!;

afterAll(async () => {
  for (const schema of created) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await pool.end();
});

describe('Fix-Lot 1 - une création d’école n’agit que sur la nouvelle école', () => {
  it('ne touche ni une école existante ni une école atypique, et réussit malgré cette dernière', async () => {
    const files = await loadMigrationFiles();

    // École existante, à jour.
    const existing = newSchema('existante');
    await withClient((client) => applyTenantMigrations(client, existing, { files }));

    // École atypique : une vue dépend de users.role (l'ancienne 0010 échouait sur elle).
    const atypical = newSchema('atypique');
    await pool.query(`CREATE SCHEMA "${atypical}"`);
    await pool.query(`CREATE TYPE "${atypical}".user_role AS ENUM ('director', 'secretary', 'teacher')`);
    await pool.query(`CREATE TABLE "${atypical}".users (id serial PRIMARY KEY, role "${atypical}".user_role NOT NULL)`);
    await pool.query(`CREATE TABLE "${atypical}".refresh_tokens (id serial PRIMARY KEY, token text)`);
    await pool.query(`INSERT INTO "${atypical}".refresh_tokens (token) VALUES ('jeton-en-clair')`);
    await pool.query(`CREATE VIEW "${atypical}".roles_view AS SELECT role FROM "${atypical}".users`);

    const existingBefore = await fingerprint(existing);
    const atypicalBefore = await fingerprint(atypical);

    const fresh = newSchema('nouvelle');
    const result = await withClient((client) => applyTenantMigrations(client, fresh, { files }));
    expect(result.applied).toHaveLength(files.length);

    expect(await fingerprint(existing)).toEqual(existingBefore);
    expect(await fingerprint(atypical)).toEqual(atypicalBefore);
    const token = await pool.query<{ token: string }>(`SELECT token FROM "${atypical}".refresh_tokens`);
    expect(token.rows[0]!.token).toBe('jeton-en-clair');

    // La nouvelle école a bien reçu ce que ces migrations apportent.
    const freshTables = (await fingerprint(fresh)).tables.split(',');
    expect(freshTables).toEqual(expect.arrayContaining(['users', 'refresh_tokens', 'subscription_reversals', 'push_subscriptions']));
    const roles = await pool.query<{ label: string }>(`
      SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = $1 AND t.typname = 'user_role' ORDER BY e.enumsortorder`, [fresh]);
    expect(roles.rows.map((row) => row.label)).toContain('staff');
  }, 120_000);

  it('aucune migration ne garde de boucle sur toutes les écoles une fois restreinte', async () => {
    for (const file of await loadMigrationFiles()) {
      const scoped = scopeHistoricalGlobalLoops(file.name, file.sql, 'school_exemple');
      expect(scoped, file.name).not.toMatch(/nspname LIKE 'school_%'|NOT IN \('pg_catalog', 'information_schema'\)/);
    }
  });

  it('refuse une future boucle globale non répertoriée plutôt que de toucher toutes les écoles', () => {
    expect(() => scopeHistoricalGlobalLoops('0200_nouvelle.sql',
      "DO $$ BEGIN FOR s IN SELECT nspname FROM pg_namespace WHERE nspname LIKE 'school_%' LOOP NULL; END LOOP; END $$;",
      'school_exemple')).toThrow(/GLOBAL_LOOP_NOT_SCOPED/);
  });
});
