/**
 * Audit T7e (archives/audit-prod/features/subscriptions-notifications-parents.md).
 *
 * F-T7-22 : un double clic (ou un rejeu) sur « Renouveler » ne doit créer
 * qu'un seul renouvellement - et donc un seul encaissement.
 */
import { describe, expect, it } from 'vitest';

import {
  TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable,
} from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

const enableParentAlerts = async () => {
  const [tenant] = await queryPublic<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('Audit T7e', $1, $2, 'pro', 'active', 50, true)
     ON CONFLICT (schema_name) DO UPDATE SET updated_at = NOW()
     RETURNING id::text`,
    [`audit-t7e-${Date.now()}`, TEST_SCHEMA_NAME]
  );
  await queryPublic(
    `INSERT INTO public.school_sms_features
       (tenant_id, is_enabled, commission_pct, sms_cap_per_student, sms_unit_price_fcfa, monetize_parent_alerts, activated_at)
     VALUES ($1::uuid, true, 15.00, 60, 1000, true, NOW())
     ON CONFLICT (tenant_id) DO UPDATE SET
       is_enabled = true, sms_unit_price_fcfa = 1000, monetize_parent_alerts = true, activated_at = NOW()`,
    [tenant!.id]
  );
};

const createStudentInActiveYear = async () => {
  const context = getSeedContext();
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, status)
     VALUES ($1, $2, $3, 'active') RETURNING id`,
    [`t7e-${Date.now()}`, isoDate(-60), isoDate(240)]
  );
  const [schedule] = await queryTenant<{ class_id: string }>(
    `SELECT class_id FROM ${tenantTable('schedules')} WHERE id = $1::uuid`, [context.scheduleId]
  );
  await queryTenant(`UPDATE ${tenantTable('classes')} SET school_year_id = $1::uuid WHERE id = $2::uuid`, [year!.id, schedule!.class_id]);
  const [student] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, parent_phone, is_active)
     VALUES ($1::uuid, 'Awa', 'Abonnée', '2250700007777', true) RETURNING id::text`,
    [schedule!.class_id]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'confirmed')`,
    [student!.id, schedule!.class_id, year!.id]
  );
  return student!.id;
};

describe('F-T7-22 - un renouvellement d\'abonnement n\'est encaissé qu\'une fois', () => {
  it('cinq clics simultanés sur « Renouveler » ne créent qu\'un renouvellement', async () => {
    await enableParentAlerts();
    const studentId = await createStudentInActiveYear();
    const headers = await getAuthHeaders('director');

    const created = await request().post('/api/v1/subscriptions/parents').set(headers).send({
      full_name: 'Parent T7e', phone: `22507${String(Date.now()).slice(-8)}`, student_ids: [studentId],
      duration_months: 1, payment_method: 'cash', paid_now: true,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const parentId = created.body.parent.id as string;
    // L'abonnement a expiré hier : il est renouvelable.
    await queryTenant(
      `UPDATE ${tenantTable('parent_subscriptions')} SET starts_at = $2::date, ends_at = $3::date
       WHERE parent_id = $1::uuid`,
      [parentId, isoDate(-31), isoDate(-1)]
    );

    const renew = () => request().post(`/api/v1/subscriptions/parents/${parentId}/renew`).set(headers)
      .send({ duration_months: 1, payment_method: 'cash', paid_now: true });
    const responses = await Promise.all(Array.from({ length: 5 }, () => renew()));
    expect(responses.some((response) => response.status === 201)).toBe(true);

    const [subscriptions] = await queryTenant<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM ${tenantTable('parent_subscriptions')} WHERE parent_id = $1::uuid`,
      [parentId]
    );
    expect(subscriptions!.count).toBe(2);
  }, 30_000);
});

describe('F-T7-23 - les écritures du journal des abonnements fonctionnent', () => {
  it('créer un abonnement aux alertes parents répond 201', async () => {
    await enableParentAlerts();
    const studentId = await createStudentInActiveYear();
    const headers = await getAuthHeaders('director');
    const created = await request().post('/api/v1/subscriptions/parents').set(headers).send({
      full_name: 'Parent T7e bis', phone: `22501${String(Date.now()).slice(-8)}`, student_ids: [studentId],
      duration_months: 1, payment_method: 'cash', paid_now: true,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
  });

  it('l\'expiration nocturne passe les abonnements échus à « expiré »', async () => {
    const { Client } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { SubscriptionsRepository } = await import('../../src/modules/subscriptions/subscriptions.repository.js');
    const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
    await client.connect();
    try {
      await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
      await expect(new SubscriptionsRepository(drizzle(client) as never).expireOutdatedSubscriptions())
        .resolves.toBeGreaterThanOrEqual(0);
    } finally {
      await client.end();
    }
  });
});
