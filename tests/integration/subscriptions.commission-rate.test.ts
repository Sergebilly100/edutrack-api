/**
 * « Revenus abonnements » : le montant à reverser à IvoirEdu suit le taux de commission.
 *
 * Bug constaté (nov. 2026) : une école réglée à 0 % voyait 15 % à reverser, car un paiement sans
 * part mémorisée (ancien enregistrement, jeu de démo) retombait sur un 15 % codé en dur.
 * Règle : part mémorisée au paiement > taux de l'abonnement > taux ACTUEL de l'école.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';

import {
  TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable,
} from './setup.js';

const PRICE = 1000;
const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};
const currentMonth = isoDate(0).slice(0, 7);

let tenantId = '';
let classId = '';
let yearId = '';
let headers: Record<string, string> = {};
let phoneSeq = 0;

const setCommission = async (pct: number) => {
  await queryPublic(
    `INSERT INTO public.school_sms_features
       (tenant_id, is_enabled, commission_pct, sms_cap_per_student, sms_unit_price_fcfa, monetize_parent_alerts, activated_at)
     VALUES ($1::uuid, true, $2, 60, $3, true, NOW())
     ON CONFLICT (tenant_id) DO UPDATE SET commission_pct = $2, is_enabled = true, sms_unit_price_fcfa = $3, monetize_parent_alerts = true`,
    [tenantId, pct, PRICE]
  );
};

const summary = async () => {
  const response = await request().get('/api/v1/subscriptions/revenue/summary').query({ month: currentMonth }).set(headers);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body as { commission_pct: number; total_collected_fcfa: number; commission_due_fcfa: number; commission_remaining_fcfa: number };
};

/** Abonne un enfant (1 mois, payé comptant), puis efface les parts mémorisées pour simuler un ancien enregistrement. */
const subscribeLegacy = async (): Promise<void> => {
  phoneSeq += 1;
  const [student] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, is_active)
     VALUES ($1::uuid, 'Aya', 'Commission', true) RETURNING id::text`,
    [classId]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'confirmed')`,
    [student!.id, classId, yearId]
  );
  const created = await request().post('/api/v1/subscriptions/parents').set(headers).send({
    full_name: 'Parent Commission', phone: `22507${String(Date.now() + phoneSeq).slice(-8)}`,
    student_ids: [student!.id], duration_months: 1, payment_method: 'cash', paid_now: true,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
};

beforeAll(async () => {
  const [tenant] = await queryPublic<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('Commission rate', $1, $2, 'pro', 'active', 50, true)
     ON CONFLICT (schema_name) DO UPDATE SET updated_at = NOW()
     RETURNING id::text`,
    [`commission-rate-${Date.now()}`, TEST_SCHEMA_NAME]
  );
  tenantId = tenant!.id;
  await setCommission(15);
  const context = getSeedContext();
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, status)
     VALUES ($1, $2, $3, 'active') RETURNING id`,
    [`CR-${String(Date.now()).slice(-8)}`, isoDate(-60), isoDate(300)]
  );
  yearId = year!.id;
  const [schedule] = await queryTenant<{ class_id: string }>(`SELECT class_id FROM ${tenantTable('schedules')} WHERE id = $1::uuid`, [context.scheduleId]);
  classId = schedule!.class_id;
  await queryTenant(`UPDATE ${tenantTable('classes')} SET school_year_id = $1::uuid WHERE id = $2::uuid`, [yearId, classId]);
  headers = await getAuthHeaders('director');
});

describe('montant à reverser et taux de commission', () => {
  it('paiement sans part mémorisée : école à 0 % → rien à reverser (plus de 15 % codé en dur)', async () => {
    await setCommission(0);
    await subscribeLegacy();
    await queryTenant(`UPDATE ${tenantTable('parent_subscriptions')} SET platform_share_pct = NULL, platform_share_amount_fcfa = NULL`);
    await queryTenant(`UPDATE ${tenantTable('subscription_payments')} SET platform_share_amount_fcfa = NULL`);

    const result = await summary();
    expect(result.commission_pct).toBe(0);
    expect(result.total_collected_fcfa).toBeGreaterThan(0);
    expect(result.commission_due_fcfa).toBe(0);
    expect(result.commission_remaining_fcfa).toBe(0);
  });

  it('paiement sans part mémorisée : la commission suit le taux actuel de l’école', async () => {
    await setCommission(20);
    const result = await summary();
    expect(result.commission_due_fcfa).toBe(Math.round(result.total_collected_fcfa * 0.2));
  });

  it('part mémorisée au paiement : le taux d’alors est conservé, même si l’école passe à 0 % ensuite', async () => {
    await queryTenant(`UPDATE ${tenantTable('subscription_payments')} SET platform_share_amount_fcfa = 150`);
    await setCommission(0);
    const result = await summary();
    expect(result.commission_due_fcfa).toBe(
      (await queryTenant<{ total: string }>(`SELECT SUM(platform_share_amount_fcfa)::text AS total FROM ${tenantTable('subscription_payments')}`))
        .reduce((sum, row) => sum + Number(row.total), 0)
    );
    expect(result.commission_due_fcfa).toBeGreaterThan(0);
  });
});

describe('écrans d’administration : même montant à reverser que la page de l’école', () => {
  const adminHeaders = async () => {
    const token = await signAccessToken({
      sub: getSeedContext().directorUserId,
      role: 'super_admin',
      schemaName: TEST_SCHEMA_NAME,
      tenantId,
    });
    return { Authorization: `Bearer ${token}` };
  };

  it('école à 0 % : aucune commission due, ni dans les stats de l’école ni dans les stats globales', async () => {
    await setCommission(0);
    await queryTenant(`UPDATE ${tenantTable('parent_subscriptions')} SET platform_share_pct = NULL, platform_share_amount_fcfa = NULL`);
    await queryTenant(`UPDATE ${tenantTable('subscription_payments')} SET platform_share_amount_fcfa = NULL`);
    const admin = await adminHeaders();

    const school = await request().get(`/api/v1/admin/schools/${tenantId}/sms-feature/stats`).set(admin);
    expect(school.status, JSON.stringify(school.body)).toBe(200);
    expect(school.body.current_month.total_collected_fcfa).toBeGreaterThan(0);
    expect(school.body.current_month.commission_due_fcfa).toBe(0);
    expect(school.body.current_month.commission_remaining_fcfa).toBe(0);

    const global = await request().get(`/api/v1/admin/sms-feature/global-stats`).query({ month: currentMonth }).set(admin);
    expect(global.status, JSON.stringify(global.body)).toBe(200);
    const row = (global.body.items as Array<{ tenant_id: string; commission_due_fcfa: number; commission_ytd_fcfa: number }>).find((item) => item.tenant_id === tenantId);
    expect(row?.commission_due_fcfa).toBe(0);
    expect(row?.commission_ytd_fcfa).toBe(0);
  });

  it('les stats d’administration égalent la page de l’école après un changement de taux', async () => {
    await setCommission(20);
    const admin = await adminHeaders();
    const own = await summary();
    const school = await request().get(`/api/v1/admin/schools/${tenantId}/sms-feature/stats`).set(admin);
    expect(school.body.current_month.commission_due_fcfa).toBe(own.commission_due_fcfa);
    expect(own.commission_due_fcfa).toBeGreaterThan(0);
  });
});
