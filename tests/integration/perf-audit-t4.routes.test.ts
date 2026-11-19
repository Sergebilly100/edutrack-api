/**
 * Audit T4 (archives/audit-prod/04-db-perf.md) : F-T4-04 et F-T4-03 sur la vraie base.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, describe, expect, it } from 'vitest';

import { listTenants } from '../../src/modules/admin/admin.service.js';
import { listTenantsQuerySchema } from '../../src/modules/admin/admin.types.js';
import {
  MISSING_END_SCAN_SESSIONS_WITHOUT_MONTH,
  ValidationsRepository,
} from '../../src/modules/validations/validations.repository.js';
import { db, withTenantSchema } from '../../src/shared/database/db.js';
import { getSeedContext, queryPublic, queryTenant, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

describe('F-T4-04 - une école orpheline ne casse plus la liste des écoles', () => {
  const ghostSchema = `school_ghost_t4_${randomBytes(3).toString('hex')}`;

  afterAll(async () => {
    await queryPublic(`DELETE FROM public.tenants WHERE schema_name = $1`, [ghostSchema]);
  });

  it('liste toutes les écoles et signale celle dont le schéma est absent', async () => {
    await queryPublic(
      `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
       VALUES ('Ghost T4', $1, $2, 'pro', 'active', 50, true)`,
      [ghostSchema.replaceAll('_', '-'), ghostSchema]
    );

    const result = await listTenants(db as never, listTenantsQuerySchema.parse({ limit: 200 }));
    const ghost = result.tenants.find((tenant) => tenant.schemaName === ghostSchema);
    expect(ghost).toMatchObject({ metricsUnavailable: true, activeUsers48h: 0 });
    const healthy = result.tenants.find((tenant) => tenant.schemaName === TEST_SCHEMA_NAME);
    if (healthy) expect(healthy.metricsUnavailable).toBe(false);
  });
});

describe('F-T4-03 - scans de fin manquants bornés sans mois', () => {
  it('renvoie les compteurs complets mais seulement les séances récentes', async () => {
    const context = getSeedContext();
    const total = MISSING_END_SCAN_SESSIONS_WITHOUT_MONTH + 5;
    await queryTenant(
      `INSERT INTO ${tenantTable('attendances_teacher')} (teacher_id, schedule_id, date, status, checked_in_at, validation_status)
       SELECT $1::uuid, $2::uuid, d::date, 'present', d::date + time '08:00', 'not_required'
       FROM generate_series(CURRENT_DATE - $3::int, CURRENT_DATE - 1, interval '1 day') d
       ON CONFLICT (teacher_id, schedule_id, date) DO NOTHING`,
      [context.teacherId, context.scheduleId, total]
    );

    const withoutMonth = await withTenantSchema(TEST_SCHEMA_NAME, (tenantDb) =>
      new ValidationsRepository(tenantDb).listMissingEndScans()
    );
    const teacher = withoutMonth.find((entry) => entry.teacherId === context.teacherId);
    expect(teacher?.missingEndScanCount).toBeGreaterThanOrEqual(total);
    expect(teacher?.sessions).toHaveLength(MISSING_END_SCAN_SESSIONS_WITHOUT_MONTH);
    expect(teacher?.sessionsTruncated).toBe(true);
    // Les séances renvoyées sont les plus récentes.
    const dates = teacher!.sessions.map((session) => session.date);
    expect([...dates].sort().reverse()).toEqual(dates);

    // Cours déjà tolérés, plus anciens que les séances à traiter : ils doivent rester
    // visibles (Historique) malgré le plafond, sinon le badge « N avertissements »
    // du professeur n'a aucune séance correspondante dans la liste.
    await queryTenant(
      `INSERT INTO ${tenantTable('attendances_teacher')} (teacher_id, schedule_id, date, status, checked_in_at, validation_status, end_scan_action, end_scan_action_reason, end_scan_action_at)
       SELECT $1::uuid, $2::uuid, d::date, 'present', d::date + time '08:00', 'not_required', 'warned', 'test', NOW()
       FROM generate_series(CURRENT_DATE - $3::int - 10, CURRENT_DATE - $3::int - 1, interval '1 day') d
       ON CONFLICT (teacher_id, schedule_id, date) DO NOTHING`,
      [context.teacherId, context.scheduleId, total]
    );
    const withWarned = await withTenantSchema(TEST_SCHEMA_NAME, (tenantDb) =>
      new ValidationsRepository(tenantDb).listMissingEndScans()
    );
    const warnedTeacher = withWarned.find((entry) => entry.teacherId === context.teacherId);
    const warnedSessions = warnedTeacher?.sessions.filter((session) => session.endScanAction === 'warned') ?? [];
    expect(warnedTeacher?.warningCount).toBeGreaterThanOrEqual(10);
    expect(warnedSessions).toHaveLength(10);
    expect(
      warnedTeacher?.sessions.filter((session) => session.endScanAction === null)
    ).toHaveLength(MISSING_END_SCAN_SESSIONS_WITHOUT_MONTH);

    const month = new Date(Date.now() - 86_400_000).toISOString().slice(0, 7);
    const withMonth = await withTenantSchema(TEST_SCHEMA_NAME, (tenantDb) =>
      new ValidationsRepository(tenantDb).listMissingEndScans(month)
    );
    const monthTeacher = withMonth.find((entry) => entry.teacherId === context.teacherId);
    expect(monthTeacher?.sessionsTruncated).toBe(false);
    expect(monthTeacher?.sessions.length).toBe(monthTeacher?.missingEndScanCount);
  });
});
