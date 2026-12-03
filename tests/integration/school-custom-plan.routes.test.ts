/**
 * Plan personnalisé par école (nov. 2026) — chemin critique.
 * Création en 2 étapes (infos école + plan) → fiche super admin → modification du plan →
 * listes, tableau de bord et revenus → blocage des SMS en plan 1 → quotas côté école.
 */
import { afterAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import { db } from '../../src/shared/database/db.js';
import { invalidateTenantStatusCache } from '../../src/shared/cache/tenant-status.js';
import { isSchoolSmsSendingEnabled } from '../../src/shared/utils/school-sms-gate.js';
import {
  TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable,
} from './setup.js';

const createdSchemas: string[] = [];

const ensureTenantRow = async (): Promise<string> => {
  const rows = await queryPublic<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('Plan personnalisé', $1, $2, 'pro', 'active', 200, true)
     ON CONFLICT (schema_name) DO UPDATE SET status = 'active', updated_at = NOW()
     RETURNING id::text`,
    [`plan-${Date.now()}`, TEST_SCHEMA_NAME]
  );
  await invalidateTenantStatusCache(TEST_SCHEMA_NAME);
  return rows[0]!.id;
};

const superAdminHeaders = async (tenantId: string) => ({
  authorization: `Bearer ${await signAccessToken({
    sub: getSeedContext().superAdminUserId, role: 'super_admin', schemaName: TEST_SCHEMA_NAME, tenantId,
  })}`,
});

afterAll(async () => {
  for (const schema of createdSchemas) {
    const tenant = `(SELECT id FROM public.tenants WHERE schema_name = $1)`;
    await queryPublic(`DELETE FROM public.audit_financial_events WHERE tenant_id IN ${tenant}`, [schema]);
    await queryPublic(`DELETE FROM public.school_sms_features WHERE tenant_id IN ${tenant}`, [schema]);
    await queryPublic(`DELETE FROM public.subscriptions WHERE tenant_id IN ${tenant}`, [schema]);
    await queryPublic(`DELETE FROM public.admin_access_log WHERE tenant_id IN ${tenant}`, [schema]);
    await queryPublic(`DELETE FROM public.tenants WHERE schema_name = $1`, [schema]);
    await queryPublic(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  }
});

describe('plan personnalisé : création en deux étapes puis modification par le super admin', () => {
  it('crée l’école avec son plan, l’affiche, le modifie et le reflète dans les vues admin', async () => {
    const admin = await superAdminHeaders(await ensureTenantRow());
    const subdomain = `plan-perso-${Date.now()}`;

    // Étapes 1 + 2 : informations de l'école, puis plan Medium trimestriel avec 30 jours d'essai.
    const created = await request().post('/api/v1/admin/schools').set(admin).send({
      name: 'Collège Plan Perso', subdomain, city: 'Abidjan', address: 'Cocody, rue du plan',
      teaching_type: 'secondaire', director_name: 'Directrice Plan', director_phone: `225${String(Date.now()).slice(-10)}`,
      active_school_year: '09/2026 - 06/2027', trial_days: 30,
      plan_config: {
        amount_fcfa: 150_000, billing_cycle: 'quarterly', max_teachers: 25, max_staff: 3,
        sms_mode: 'subscription', commission_pct: 20,
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { tenantId, schoolSchemaName } = created.body as { tenantId: string; schoolSchemaName: string };
    createdSchemas.push(schoolSchemaName);

    const [tenant] = await queryPublic<{ max_users: number; max_admin_positions: number; status: string }>(
      `SELECT max_users, max_admin_positions, status::text FROM public.tenants WHERE id = $1`, [tenantId]
    );
    expect(tenant).toEqual({ max_users: 25, max_admin_positions: 3, status: 'trial' });

    const [subscription] = await queryPublic<{
      amount_per_period_fcfa: number; mrr_fcfa: number; billing_cycle: string; months: number; starts_after_trial: boolean;
    }>(
      `SELECT s.amount_per_period_fcfa, s.mrr_fcfa, s.billing_cycle::text,
              (EXTRACT(YEAR FROM age(s.current_period_end, s.current_period_start)) * 12
                + EXTRACT(MONTH FROM age(s.current_period_end, s.current_period_start)))::int AS months,
              s.current_period_start = t.trial_ends_at AS starts_after_trial
       FROM public.subscriptions s JOIN public.tenants t ON t.id = s.tenant_id
       WHERE s.tenant_id = $1`, [tenantId]
    );
    expect(subscription).toEqual({
      amount_per_period_fcfa: 150_000, mrr_fcfa: 50_000, billing_cycle: 'quarterly', months: 3, starts_after_trial: true,
    });

    const [feature] = await queryPublic<{ is_enabled: boolean; monetize_parent_alerts: boolean; sms_enabled: boolean; commission_pct: string }>(
      `SELECT is_enabled, monetize_parent_alerts, sms_enabled, commission_pct FROM public.school_sms_features WHERE tenant_id = $1`, [tenantId]
    );
    expect(feature).toMatchObject({ is_enabled: true, monetize_parent_alerts: true, sms_enabled: true });
    expect(Number(feature!.commission_pct)).toBe(20);

    // Fiche école : plan lu tel que saisi.
    const details = await request().get(`/api/v1/admin/schools/${tenantId}`).set(admin);
    expect(details.status, JSON.stringify(details.body)).toBe(200);
    expect(details.body.plan).toEqual({
      amountFcfa: 150_000, billingCycle: 'quarterly', maxTeachers: 25, maxStaff: 3, smsMode: 'subscription',
      commissionPct: 20, planNumber: 2, periodMonths: 3, monthlyEquivalentFcfa: 50_000,
    });
    expect(details.body.usageStats).toMatchObject({ amountPerPeriodFcfa: 150_000, mrrFcfa: 50_000, billingCycle: 'quarterly' });
    expect(details.body.metadata).not.toHaveProperty('plan');

    // Modification : plan 1 annuel, quotas changés.
    const updated = await request().put(`/api/v1/admin/schools/${tenantId}/plan`).set(admin).send({
      amount_fcfa: 600_000, billing_cycle: 'annual', max_teachers: 40, max_staff: 6, sms_mode: 'disabled',
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.plan).toMatchObject({ planNumber: 1, smsMode: 'disabled', monthlyEquivalentFcfa: 50_000, periodMonths: 12 });

    const [afterUpdate] = await queryPublic<{ mrr_fcfa: number; billing_cycle: string; months: number; max_users: number; sms_enabled: boolean; is_enabled: boolean; commission_pct: string }>(
      `SELECT s.mrr_fcfa, s.billing_cycle::text,
              (EXTRACT(YEAR FROM age(s.current_period_end, s.current_period_start)) * 12
                + EXTRACT(MONTH FROM age(s.current_period_end, s.current_period_start)))::int AS months,
              t.max_users, f.sms_enabled, f.is_enabled, f.commission_pct
       FROM public.tenants t
       JOIN public.subscriptions s ON s.tenant_id = t.id
       JOIN public.school_sms_features f ON f.tenant_id = t.id
       WHERE t.id = $1`, [tenantId]
    );
    expect(afterUpdate).toMatchObject({ mrr_fcfa: 50_000, billing_cycle: 'annual', months: 12, max_users: 40, sms_enabled: false, is_enabled: true });
    // La commission négociée reste en mémoire (pas de réécriture rétroactive hors plan Medium).
    expect(Number(afterUpdate!.commission_pct)).toBe(20);

    const [audit] = await queryPublic<{ before_mode: string; after_mode: string }>(
      `SELECT payload_before->>'smsMode' AS before_mode, payload_after->>'smsMode' AS after_mode
       FROM public.audit_financial_events WHERE tenant_id = $1 AND action = 'update_school_plan'`, [tenantId]
    );
    expect(audit).toEqual({ before_mode: 'subscription', after_mode: 'disabled' });

    // SMS : bloqués en plan 1, autorisés en plan Premium.
    expect(await isSchoolSmsSendingEnabled(db, schoolSchemaName)).toBe(false);

    // Listes, tableau de bord et revenus : plan exprimé par le mode SMS.
    const list = await request().get('/api/v1/admin/schools').query({ sms_mode: 'disabled', search: 'Collège Plan Perso', limit: 200 }).set(admin);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.schools.find((row: { tenantId: string }) => row.tenantId === tenantId)).toMatchObject({ smsMode: 'disabled' });
    const otherMode = await request().get('/api/v1/admin/schools').query({ sms_mode: 'free', search: 'Collège Plan Perso' }).set(admin);
    expect(otherMode.body.schools.some((row: { tenantId: string }) => row.tenantId === tenantId)).toBe(false);

    const metrics = await request().get('/api/v1/admin/metrics').set(admin);
    expect(metrics.status, JSON.stringify(metrics.body)).toBe(200);
    expect(metrics.body.schoolsBySmsMode.map((row: { smsMode: string }) => row.smsMode)).toEqual(['disabled', 'free', 'subscription']);
    expect(metrics.body.schoolsBySmsMode[0].count).toBeGreaterThanOrEqual(1);

    const revenue = await request().get('/api/v1/admin/revenue/summary').set(admin);
    expect(revenue.status, JSON.stringify(revenue.body)).toBe(200);
    expect(revenue.body.schools.find((row: { tenantId: string }) => row.tenantId === tenantId)).toMatchObject({
      smsMode: 'disabled', billingCycle: 'annual', amountPerPeriodFcfa: 600_000, effectiveMrr: 50_000,
    });

    const freePlan = await request().put(`/api/v1/admin/schools/${tenantId}/plan`).set(admin).send({
      amount_fcfa: 600_000, billing_cycle: 'annual', max_teachers: 40, max_staff: 6, sms_mode: 'free',
    });
    expect(freePlan.status).toBe(200);
    expect(await isSchoolSmsSendingEnabled(db, schoolSchemaName)).toBe(true);
  }, 180_000);

  it('refuse un plan Medium sans commission et une école inconnue', async () => {
    const admin = await superAdminHeaders(await ensureTenantRow());
    const tenantId = await ensureTenantRow();
    const missing = await request().put(`/api/v1/admin/schools/${tenantId}/plan`).set(admin).send({
      amount_fcfa: 1000, billing_cycle: 'monthly', max_teachers: 5, max_staff: 1, sms_mode: 'subscription',
    });
    expect(missing.status).toBe(400);
    const unknown = await request().put('/api/v1/admin/schools/00000000-0000-4000-8000-000000000000/plan').set(admin).send({
      amount_fcfa: 1000, billing_cycle: 'monthly', max_teachers: 5, max_staff: 1, sms_mode: 'free',
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('TENANT_NOT_FOUND');
  });
});

describe('plan personnalisé : règles appliquées dans l’application de l’école', () => {
  it('expose le mode SMS et les quotas à l’école, et bloque la réactivation d’un professeur hors quota', async () => {
    const tenantId = await ensureTenantRow();
    const admin = await superAdminHeaders(tenantId);
    const director = await getAuthHeaders('director');

    const [{ teachers }] = await queryTenant<{ teachers: number }>(
      `SELECT COUNT(*)::int AS teachers FROM ${tenantTable('users')} WHERE role = 'teacher' AND is_active = true`
    );
    const inactive = await queryTenant<{ id: string }>(
      `WITH u AS (
         INSERT INTO ${tenantTable('users')} (role, name, email, password_hash, is_active)
         VALUES ('teacher', 'Prof Inactif Plan', $1, 'not-used', false) RETURNING id
       )
       INSERT INTO ${tenantTable('teachers')} (user_id, username, type, subjects, hourly_rate)
       SELECT id, $2, 'vacataire', ARRAY['Maths'], 3000 FROM u
       RETURNING id::text`,
      [`inactif.plan.${Date.now()}@test.local`, `inactif.plan${Date.now()}`]
    );
    const teacherId = inactive[0]!.id;

    try {
      // Plan 1, quota profs plein.
      const plan = await request().put(`/api/v1/admin/schools/${tenantId}/plan`).set(admin).send({
        amount_fcfa: 0, billing_cycle: 'monthly', max_teachers: teachers, max_staff: 4, sms_mode: 'disabled',
      });
      expect(plan.status, JSON.stringify(plan.body)).toBe(200);

      const info = await request().get('/api/v1/school/info').set(director);
      expect(info.status, JSON.stringify(info.body)).toBe(200);
      expect(info.body).toMatchObject({
        sms_mode: 'disabled', max_users: teachers, max_admin_positions: 4, current_teachers: teachers,
      });
      expect(info.body).not.toHaveProperty('plan');

      const reactivate = await request().put(`/api/v1/teachers/${teacherId}`).set(director).send({ is_active: true });
      expect(reactivate.status, JSON.stringify(reactivate.body)).toBe(403);
      expect(reactivate.body.code).toBe('PLAN_LIMIT_REACHED');

      // Une place de plus dans le plan : la réactivation passe.
      await request().put(`/api/v1/admin/schools/${tenantId}/plan`).set(admin).send({
        amount_fcfa: 0, billing_cycle: 'monthly', max_teachers: teachers + 1, max_staff: 4, sms_mode: 'free',
      });
      const allowed = await request().put(`/api/v1/teachers/${teacherId}`).set(director).send({ is_active: true });
      expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    } finally {
      await queryTenant(`UPDATE ${tenantTable('users')} SET is_active = false WHERE id = (SELECT user_id FROM ${tenantTable('teachers')} WHERE id = $1)`, [teacherId]);
      await queryPublic(`UPDATE public.tenants SET max_users = 200 WHERE id = $1`, [tenantId]);
      await queryPublic(`UPDATE public.school_sms_features SET sms_enabled = true WHERE tenant_id = $1`, [tenantId]);
    }
  });
});
