/**
 * Audit F-T12-05 (C4) : le moteur de migrations (T9, F-T9-01) n'était vérifié qu'à la main.
 * Base jetable uniquement (DATABASE_URL_TEST) ; schémas `school_test_mig_*`, supprimés à la fin.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  applyTenantMigrations,
  loadMigrationFiles,
  pendingMigrations,
  type MigrationFile,
} from '../../src/shared/database/migration-runner.js';

const connectionString = process.env.DATABASE_URL_TEST!;
const pool = new pg.Pool({ connectionString, max: 4 });
const created: string[] = [];
const newSchema = () => {
  const name = `school_test_mig_${randomBytes(4).toString('hex')}`;
  created.push(name);
  return name;
};
const migration = (name: string, sql: string): MigrationFile => ({
  name, sql, checksum: createHash('sha256').update(sql).digest('hex'),
});
const withClient = async <T>(run: (client: pg.PoolClient) => Promise<T>): Promise<T> => {
  const client = await pool.connect();
  try { return await run(client); } finally { client.release(); }
};
const count = async (sql: string) => Number((await pool.query<{ n: string }>(sql)).rows[0]!.n);

const SYNTHETIC = [
  migration('0001_table.sql', 'CREATE TABLE "tenant"."items" (id serial PRIMARY KEY, label text NOT NULL)'),
  migration('0002_seed.sql', 'INSERT INTO "tenant"."items" (label) VALUES (\'premier\')'),
  migration('0003_index.sql', 'CREATE INDEX "items_label_idx" ON "tenant"."items" (label)'),
];

afterAll(async () => {
  for (const schema of created) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  await pool.end();
});

describe('moteur de migrations (migration-runner)', () => {
  it('applique tout au premier passage, puis plus rien (idempotent)', async () => {
    const schema = newSchema();
    const first = await withClient((client) => applyTenantMigrations(client, schema, { files: SYNTHETIC }));
    expect(first).toMatchObject({ applied: ['0001_table.sql', '0002_seed.sql', '0003_index.sql'], alreadyApplied: 0, bootstrapped: true });

    const second = await withClient((client) => applyTenantMigrations(client, schema, { files: SYNTHETIC }));
    expect(second).toMatchObject({ applied: [], alreadyApplied: 3, bootstrapped: false });
    // La migration de données n'a pas été rejouée.
    expect(await count(`SELECT count(*) AS n FROM "${schema}".items`)).toBe(1);
    expect(await withClient((client) => pendingMigrations(client, schema, SYNTHETIC))).toEqual({ pending: [], tracked: true });
  });

  it('une migration en échec est annulée et non enregistrée ; une fois corrigée, la relance reprend là où elle s\'était arrêtée', async () => {
    const schema = newSchema();
    const broken = [...SYNTHETIC.slice(0, 2), migration('0003_index.sql', 'CREATE INDEX "items_idx" ON "tenant"."items" (colonne_inexistante)')];
    await expect(withClient((client) => applyTenantMigrations(client, schema, { files: broken })))
      .rejects.toMatchObject({ schemaName: schema, migration: '0003_index.sql' });
    expect(await withClient((client) => pendingMigrations(client, schema, SYNTHETIC))).toEqual({ pending: ['0003_index.sql'], tracked: true });

    const resumed = await withClient((client) => applyTenantMigrations(client, schema, { files: SYNTHETIC }));
    expect(resumed).toMatchObject({ applied: ['0003_index.sql'], alreadyApplied: 2 });
    expect(await count(`SELECT count(*) AS n FROM "${schema}".items`)).toBe(1);
  });

  it('deux exécutions simultanées sur la même école se suivent : chaque migration ne s\'applique qu\'une fois', async () => {
    const schema = newSchema();
    const results = await Promise.all([
      withClient((client) => applyTenantMigrations(client, schema, { files: SYNTHETIC })),
      withClient((client) => applyTenantMigrations(client, schema, { files: SYNTHETIC })),
    ]);
    expect(results.flatMap((result) => result.applied).sort()).toEqual(['0001_table.sql', '0002_seed.sql', '0003_index.sql']);
    expect(await count(`SELECT count(*) AS n FROM "${schema}".items`)).toBe(1);
  });

  it('une migration modifiée après application est signalée, pas rejouée ; --reapply la rejoue', async () => {
    const schema = newSchema();
    await withClient((client) => applyTenantMigrations(client, schema, { files: SYNTHETIC }));
    const changed = [SYNTHETIC[0]!, migration('0002_seed.sql', 'INSERT INTO "tenant"."items" (label) VALUES (\'second\')'), SYNTHETIC[2]!];
    const warnings: string[] = [];
    const result = await withClient((client) => applyTenantMigrations(client, schema, { files: changed, log: (message) => warnings.push(message) }));
    expect(result.applied).toEqual([]);
    expect(warnings).toEqual(['migration modifiée après application (ignorée, à vérifier)']);

    const replay = await withClient((client) => applyTenantMigrations(client, schema, { files: SYNTHETIC, reapply: true }));
    // Rejeu tolérant : la table et l'index existent déjà (erreurs « existe déjà » ignorées).
    expect(replay.applied).toHaveLength(3);
  });

  it('le jeu réel de migrations crée une école complète, puis ne laisse rien en attente', async () => {
    const schema = newSchema();
    const files = await loadMigrationFiles();
    expect(files.length).toBeGreaterThan(100);
    const result = await withClient((client) => applyTenantMigrations(client, schema, { files }));
    expect(result.applied).toHaveLength(files.length);
    expect(await withClient((client) => pendingMigrations(client, schema, files))).toEqual({ pending: [], tracked: true });
  }, 120_000);
});

describe('commande migrate-all-tenants', () => {
  let holder: pg.PoolClient;
  beforeAll(async () => {
    holder = await pool.connect();
  });
  afterAll(async () => {
    await holder.query('SELECT pg_advisory_unlock_all()');
    holder.release();
  });

  it('s\'arrête avec le code 2 sans rien écrire quand une autre exécution détient le verrou global', async () => {
    await holder.query("SELECT pg_advisory_lock(hashtext('ivoiredu:migrations:global'))");
    const run = spawnSync('npx', ['tsx', 'src/shared/database/migrate-all-tenants.ts'], {
      env: { ...process.env, DATABASE_URL: connectionString }, encoding: 'utf8', timeout: 120_000,
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain('Une autre exécution des migrations est en cours');
  }, 150_000);
});
