/**
 * Revue « Service Alertes Parents » (retours Serge, 14/11) : gestion, revenus,
 * traitement et affichage chez les parents, sur un parent abonné pour deux enfants.
 */
import argon2 from 'argon2';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable,
} from './setup.js';

const PRICE = 1000;
const PASSWORD = 'AlertesRevue!2026';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};
const monthKey = (offsetMonths: number): string => {
  const date = new Date();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + offsetMonths);
  return date.toISOString().slice(0, 7);
};

let classId = '';
let yearId = '';
let headers: Record<string, string> = {};

const enableParentAlerts = async () => {
  const [tenant] = await queryPublic<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('Revue alertes', $1, $2, 'pro', 'active', 50, true)
     ON CONFLICT (schema_name) DO UPDATE SET updated_at = NOW()
     RETURNING id::text`,
    [`alerts-review-${Date.now()}`, TEST_SCHEMA_NAME]
  );
  await queryPublic(
    `INSERT INTO public.school_sms_features
       (tenant_id, is_enabled, commission_pct, sms_cap_per_student, sms_unit_price_fcfa, monetize_parent_alerts, activated_at)
     VALUES ($1::uuid, true, 15.00, 60, $2, true, NOW())
     ON CONFLICT (tenant_id) DO UPDATE SET
       is_enabled = true, sms_unit_price_fcfa = $2, monetize_parent_alerts = true, activated_at = NOW()`,
    [tenant!.id, PRICE]
  );
};

const createStudent = async (firstName: string): Promise<string> => {
  const [student] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, is_active)
     VALUES ($1::uuid, $2, 'Revue', true) RETURNING id::text`,
    [classId, firstName]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'confirmed')`,
    [student!.id, classId, yearId]
  );
  return student!.id;
};

/** Parent abonné pour deux enfants (une ligne d'abonnement par enfant). */
let phoneSeq = 0;
const subscribeTwoChildren = async (durationMonths: number) => {
  phoneSeq += 1;
  const phone = `22507${String(Date.now() + phoneSeq).slice(-8)}`;
  const studentIds = [await createStudent('Aya'), await createStudent('Koffi')];
  const created = await request().post('/api/v1/subscriptions/parents').set(headers).send({
    full_name: 'Parent Deux Enfants', phone, student_ids: studentIds,
    duration_months: durationMonths, payment_method: 'cash', paid_now: true,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return { parentId: created.body.parent.id as string, phone, studentIds };
};

beforeAll(async () => {
  await enableParentAlerts();
  const context = getSeedContext();
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, status)
     VALUES ($1, $2, $3, 'active') RETURNING id`,
    [`RA-${String(Date.now()).slice(-8)}`, isoDate(-60), isoDate(300)]
  );
  yearId = year!.id;
  const [schedule] = await queryTenant<{ class_id: string }>(
    `SELECT class_id FROM ${tenantTable('schedules')} WHERE id = $1::uuid`, [context.scheduleId]
  );
  classId = schedule!.class_id;
  await queryTenant(`UPDATE ${tenantTable('classes')} SET school_year_id = $1::uuid WHERE id = $2::uuid`, [yearId, classId]);
  headers = await getAuthHeaders('director');
});

describe('Alertes Parents - gestion', () => {
  it('le renouvellement d’un parent abonné pour deux enfants renouvelle les deux enfants', async () => {
    const { parentId, studentIds } = await subscribeTwoChildren(1);
    await queryTenant(
      `UPDATE ${tenantTable('parent_subscriptions')} SET starts_at = $2::date, ends_at = $3::date, status = 'expired'
       WHERE parent_id = $1::uuid`,
      [parentId, isoDate(-31), isoDate(-1)]
    );

    const renewed = await request().post(`/api/v1/subscriptions/parents/${parentId}/renew`).set(headers)
      .send({ duration_months: 2, payment_method: 'cash', paid_now: true });
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(201);
    expect(renewed.body.total_amount_fcfa).toBe(2 * 2 * PRICE);

    const active = await queryTenant<{ student_id: string; total_amount_fcfa: number }>(
      `SELECT student_id::text, total_amount_fcfa FROM ${tenantTable('parent_subscriptions')}
       WHERE parent_id = $1::uuid AND status = 'active' ORDER BY student_id`,
      [parentId]
    );
    expect(active.map((row) => row.student_id).sort()).toEqual([...studentIds].sort());
    expect(active.every((row) => row.total_amount_fcfa === 2 * PRICE)).toBe(true);
  });

  it('la liste des parents affiche la durée et le montant mensuel réels pour deux enfants', async () => {
    const { phone } = await subscribeTwoChildren(3);
    const list = await request().get('/api/v1/subscriptions/parents').query({ search: phone }).set(headers);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const subscription = list.body.data[0].latest_subscription;
    expect(subscription.duration_months).toBe(3);
    expect(subscription.total_amount_fcfa).toBe(2 * 3 * PRICE);
    expect(subscription.monthly_amount_fcfa).toBe(2 * PRICE);
  });
});

describe('Alertes Parents - revenus', () => {
  it('le revenu mensuel proratisé répartit un abonnement de trois mois sur ses trois mois', async () => {
    const before = await request().get('/api/v1/subscriptions/revenue/summary').query({ month: monthKey(1) }).set(headers);
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    await subscribeTwoChildren(3);
    const after = await request().get('/api/v1/subscriptions/revenue/summary').query({ month: monthKey(1) }).set(headers);
    expect(after.body.monthly_revenue_prorated_fcfa - before.body.monthly_revenue_prorated_fcfa).toBe(2 * PRICE);
    // Rien n'est encaissé le mois suivant : l'encaissement reste rattaché au mois du paiement.
    expect(after.body.total_collected_fcfa).toBe(before.body.total_collected_fcfa);
  });
});

describe('Alertes Parents - traitement', () => {
  it('le rappel d’échéance est journalisé avec la référence que le worker SMS met à jour', async () => {
    const { parentId } = await subscribeTwoChildren(1);
    await queryTenant(
      `UPDATE ${tenantTable('parent_subscriptions')} SET ends_at = $2::date WHERE parent_id = $1::uuid`,
      [parentId, isoDate(7)]
    );
    const { Client } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { SubscriptionsRepository } = await import('../../src/modules/subscriptions/subscriptions.repository.js');
    const { SubscriptionsService } = await import('../../src/modules/subscriptions/subscriptions.service.js');
    const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
    await client.connect();
    let reminders: Array<{ subscriptionId: string; message?: string }> = [];
    try {
      await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
      const result = await new SubscriptionsService(new SubscriptionsRepository(drizzle(client) as never)).runDailyMaintenance();
      reminders = result.reminders;
    } finally {
      await client.end();
    }
    const subscriptionIds = (await queryTenant<{ id: string }>(
      `SELECT id::text FROM ${tenantTable('parent_subscriptions')} WHERE parent_id = $1::uuid`, [parentId]
    )).map((row) => row.id);
    const mine = reminders.filter((item) => subscriptionIds.includes(item.subscriptionId));
    expect(mine).toHaveLength(2);
    const logs = await queryTenant<{ provider_ref: string | null; related_id: string | null; message: string }>(
      `SELECT provider_ref, related_id::text AS related_id, message FROM ${tenantTable('notifications_log')}
       WHERE type = 'subscription_expiry_alert' AND related_id::text = ANY($1::text[])`,
      [subscriptionIds]
    );
    expect(logs).toHaveLength(2);
    for (const log of logs) {
      expect(log.provider_ref).toBe(`subscription-expiry-${log.related_id}`);
      // Décision C45 : le renouvellement se fait après l'échéance, auprès de l'école.
      expect(log.message).not.toMatch(/Vous pouvez la renouveler/);
    }
  });
});

describe('Alertes Parents - affichage chez le parent', () => {
  it('le parent abonné pour deux enfants voit les deux enfants et le montant mensuel total', async () => {
    const { phone, studentIds } = await subscribeTwoChildren(3);
    await queryTenant(
      `UPDATE ${tenantTable('parents')} SET password_hash = $2, must_change_password = false WHERE phone = $1`,
      [phone, await argon2.hash(PASSWORD)]
    );
    const login = await request().post('/api/v1/auth/login/parent')
      .set('x-tenant-schema', TEST_SCHEMA_NAME).send({ phone, password: PASSWORD });
    expect(login.status, JSON.stringify(login.body)).toBe(200);

    const status = await request().get('/api/v1/parent/subscription/status')
      .set('authorization', `Bearer ${login.body.accessToken as string}`);
    expect(status.status, JSON.stringify(status.body)).toBe(200);
    expect(status.body.subscription).toMatchObject({ status: 'active', student_count: 2, monthly_amount_fcfa: 2 * PRICE });
    expect(status.body.children.map((child: { student_id: string }) => child.student_id).sort()).toEqual([...studentIds].sort());
    expect(status.body.children.every((child: { status: string }) => child.status === 'active')).toBe(true);
  });

  it('un abonnement échu mais pas encore passé par l’expiration nocturne est présenté comme expiré', async () => {
    const { phone, parentId } = await subscribeTwoChildren(1);
    await queryTenant(
      `UPDATE ${tenantTable('parents')} SET password_hash = $2, must_change_password = false WHERE phone = $1`,
      [phone, await argon2.hash(PASSWORD)]
    );
    // Mode gratuit le temps de se connecter (C46 : en mode payant, un parent sans abonnement actif est refusé).
    await queryPublic(
      `UPDATE public.school_sms_features SET monetize_parent_alerts = false
       WHERE tenant_id = (SELECT id FROM public.tenants WHERE schema_name = $1)`, [TEST_SCHEMA_NAME]
    );
    await queryTenant(`UPDATE ${tenantTable('students')} SET parent_phone = $2 WHERE id IN (
      SELECT student_id FROM ${tenantTable('parent_student_links')} WHERE parent_id = $1::uuid)`, [parentId, phone]);
    const login = await request().post('/api/v1/auth/login/parent')
      .set('x-tenant-schema', TEST_SCHEMA_NAME).send({ phone, password: PASSWORD });
    await queryPublic(
      `UPDATE public.school_sms_features SET monetize_parent_alerts = true
       WHERE tenant_id = (SELECT id FROM public.tenants WHERE schema_name = $1)`, [TEST_SCHEMA_NAME]
    );
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    await queryTenant(
      `UPDATE ${tenantTable('parent_subscriptions')} SET starts_at = $2::date, ends_at = $3::date
       WHERE parent_id = $1::uuid`,
      [parentId, isoDate(-31), isoDate(-1)]
    );
    await queryPublic(
      `UPDATE public.school_sms_features SET monetize_parent_alerts = false
       WHERE tenant_id = (SELECT id FROM public.tenants WHERE schema_name = $1)`, [TEST_SCHEMA_NAME]
    );
    try {
      const status = await request().get('/api/v1/parent/subscription/status')
        .set('authorization', `Bearer ${login.body.accessToken as string}`);
      expect(status.status, JSON.stringify(status.body)).toBe(200);
      expect(status.body.subscription.status).toBe('expired');
      expect(status.body.subscription.days_remaining).toBe(0);
    } finally {
      await queryPublic(
        `UPDATE public.school_sms_features SET monetize_parent_alerts = true
         WHERE tenant_id = (SELECT id FROM public.tenants WHERE schema_name = $1)`, [TEST_SCHEMA_NAME]
      );
    }
  });
});
