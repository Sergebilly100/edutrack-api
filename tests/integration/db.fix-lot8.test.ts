/**
 * Audit Fix-Lot 8, F-T4-07 : index redondant sur les présences des professeurs.
 * `idx_attendances_validation_status (validation_status) WHERE pending` est un préfixe exact de
 * `idx_att_teacher_validation_pending (validation_status, date) WHERE pending` (même prédicat) :
 * il ne sert à rien et coûte à chaque écriture. La migration 0107 le supprime ; l'infrastructure
 * « heures réelles » ne doit plus le recréer à l'exécution.
 */
import { readFileSync } from 'node:fs';

import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';

import { TEST_SCHEMA_NAME, queryTenant } from './setup.js';

const MIGRATION = new URL('../../src/shared/database/migrations/0107_drop_redundant_attendance_index.sql', import.meta.url);

const indexes = async (): Promise<string[]> => {
  const rows = await queryTenant<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'attendances_teacher'`,
    [TEST_SCHEMA_NAME]
  );
  return rows.map((row) => row.indexname);
};

describe('F-T4-07 : index redondant des validations en attente', () => {
  it('la migration 0107 supprime le doublon et garde (ou crée) l’index couvrant', async () => {
    await queryTenant(`CREATE INDEX IF NOT EXISTS idx_attendances_validation_status
      ON "${TEST_SCHEMA_NAME}".attendances_teacher (validation_status) WHERE validation_status = 'pending'`);
    const sql = readFileSync(MIGRATION, 'utf8').replace(/"tenant"/g, `"${TEST_SCHEMA_NAME}"`);
    await queryTenant(sql);
    await queryTenant(sql); // idempotente
    const names = await indexes();
    expect(names).not.toContain('idx_attendances_validation_status');
    expect(names).toContain('idx_att_teacher_validation_pending');
  });

  it("l'infrastructure « heures réelles » ne recrée pas l'index supprimé", async () => {
    const { ensureTenantRealHoursInfrastructure } = await import('../../src/shared/database/real-hours-infrastructure.js');
    const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
    await client.connect();
    try {
      await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
      await ensureTenantRealHoursInfrastructure(drizzle(client) as never);
    } finally {
      await client.end();
    }
    expect(await indexes()).not.toContain('idx_attendances_validation_status');
  });
});
