/**
 * Historique de facturation par année scolaire (nov. 2026) — chemin critique.
 * École créée en N-1, plan modifié en cours d'année N-1 puis en N, paiements sur les deux
 * années → récapitulatif de la fiche école (N-1 et N) et console (Revenus écoles, tableau de
 * bord) → reprise de la migration 0124 sans doublon.
 */
import { readFile } from 'node:fs/promises';

import { afterAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import { invalidateTenantStatusCache } from '../../src/shared/cache/tenant-status.js';
import { platformYearStartOf } from '../../src/shared/utils/school-billing.js';
import { TEST_SCHEMA_NAME, getSeedContext, queryPublic, request } from './setup.js';

const createdSchemas: string[] = [];

const ensureTenantRow = async (): Promise<string> => {
  const rows = await queryPublic<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('Historique facturation', $1, $2, 'pro', 'active', 200, true)
     ON CONFLICT (schema_name) DO UPDATE SET status = 'active', updated_at = NOW()
     RETURNING id::text`,
    [`billing-${Date.now()}`, TEST_SCHEMA_NAME]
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
    await queryPublic(`DELETE FROM public.payment_events WHERE subscription_id IN (SELECT id FROM public.subscriptions WHERE tenant_id IN ${tenant})`, [schema]);
    await queryPublic(`DELETE FROM public.school_sms_features WHERE tenant_id IN ${tenant}`, [schema]);
    await queryPublic(`DELETE FROM public.subscriptions WHERE tenant_id IN ${tenant}`, [schema]);
    await queryPublic(`DELETE FROM public.admin_access_log WHERE tenant_id IN ${tenant}`, [schema]);
    await queryPublic(`DELETE FROM public.tenants WHERE schema_name = $1`, [schema]);
    await queryPublic(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  }
});

const today = new Date().toISOString().slice(0, 10);
const currentStart = platformYearStartOf(today);
const previousStart = currentStart - 1;
const previousKey = `${previousStart}-${currentStart}`;
const currentKey = `${currentStart}-${currentStart + 1}`;

type BillingMonth = { month: string; dueFcfa: number; coveredFcfa: number; status: string };

describe('facturation par année scolaire : fiche école et console', () => {
  it('recalcule N-1 avec le plan de l’époque et N avec le plan actuel, partout de la même façon', async () => {
    const admin = await superAdminHeaders(await ensureTenantRow());
    const subdomain = `histo-fact-${Date.now()}`;
    const created = await request().post('/api/v1/admin/schools').set(admin).send({
      name: 'Collège Historique Facturation', subdomain, city: 'Bouaké', address: 'Quartier Commerce',
      teaching_type: 'secondaire', director_name: 'Directeur Historique', director_phone: `225${String(Date.now()).slice(-10)}`,
      trial_days: 0, active_school_year: `09/${currentStart} - 06/${currentStart + 1}`,
      plan_config: { amount_fcfa: 10_000, billing_cycle: 'monthly', max_teachers: 20, max_staff: 2, sms_mode: 'free' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { tenantId, schoolSchemaName } = created.body as { tenantId: string; schoolSchemaName: string };
    createdSchemas.push(schoolSchemaName);

    // La création écrit la première version, en vigueur depuis la création de l'école.
    const initial = await queryPublic<{ effective_from: string; monthly_equivalent_fcfa: number; is_creation_day: boolean }>(
      `SELECT h.effective_from::text, h.monthly_equivalent_fcfa, h.effective_from = t.created_at::date AS is_creation_day
       FROM public.school_plan_history h JOIN public.tenants t ON t.id = h.tenant_id WHERE h.tenant_id = $1`, [tenantId]
    );
    expect(initial).toEqual([expect.objectContaining({ monthly_equivalent_fcfa: 10_000, is_creation_day: true })]);

    // École créée le 1er septembre de N-1 ; plan passé à 20 000 / mois le 15 janvier de N-1.
    await queryPublic(`UPDATE public.tenants SET created_at = $2::date WHERE id = $1`, [tenantId, `${previousStart}-09-01`]);
    await queryPublic(`UPDATE public.school_plan_history SET effective_from = $2::date WHERE tenant_id = $1`, [tenantId, `${previousStart}-09-01`]);
    await queryPublic(
      `INSERT INTO public.school_plan_history (tenant_id, effective_from, amount_per_period_fcfa, billing_cycle,
         monthly_equivalent_fcfa, max_teachers, max_staff, sms_mode, commission_pct)
       VALUES ($1, $2::date, 20000, 'monthly', 20000, 20, 2, 'free', 0)`, [tenantId, `${currentStart}-01-15`]
    );

    // Deux modifications le même jour (année N), prises d'effet immédiate (le défaut est le 1er du mois suivant, Q2-U5-1) : une seule version, la dernière.
    for (const amount of [60_000, 90_000]) {
      const updated = await request().put(`/api/v1/admin/schools/${tenantId}/plan`).set(admin).send({
        amount_fcfa: amount, billing_cycle: 'quarterly', max_teachers: 20, max_staff: 2, sms_mode: 'free', effective_from: 'today',
      });
      expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    }
    const todayVersions = await queryPublic<{ amount_per_period_fcfa: number; monthly_equivalent_fcfa: number; actor_id: string | null }>(
      `SELECT amount_per_period_fcfa, monthly_equivalent_fcfa, actor_id::text FROM public.school_plan_history
       WHERE tenant_id = $1 AND effective_from = CURRENT_DATE`, [tenantId]
    );
    expect(todayVersions).toEqual([{ amount_per_period_fcfa: 90_000, monthly_equivalent_fcfa: 30_000, actor_id: getSeedContext().superAdminUserId }]);

    // Paiements sur les deux années.
    const pay = async (date: string, amount: number, from: string, to: string) => {
      const response = await request().post(`/api/v1/admin/schools/${tenantId}/payments`).set(admin)
        .send({ date, amount_fcfa: amount, provider: 'manual', period_from: from, period_to: to });
      expect(response.status, JSON.stringify(response.body)).toBe(201);
    };
    await pay(`${previousStart}-09-05`, 30_000, `${previousStart}-09-01`, `${previousStart}-11-30`);
    await pay(`${currentStart}-02-10`, 20_000, `${currentStart}-02-01`, `${currentStart}-02-28`);
    await pay(`${currentStart}-09-10`, 30_000, `${currentStart}-09-01`, `${currentStart}-09-30`);

    // Fiche école : sans année scolaire, années plateforme depuis la création ; N par défaut.
    const years = await request().get(`/api/v1/admin/schools/${tenantId}/billing/years`).set(admin);
    expect(years.status, JSON.stringify(years.body)).toBe(200);
    expect(years.body).toMatchObject({ source: 'platform', defaultKey: currentKey });
    expect(years.body.years.map((year: { key: string; isReadOnly: boolean }) => [year.key, year.isReadOnly]))
      .toEqual([[currentKey, false], [previousKey, true]]);

    const previous = await request().get(`/api/v1/admin/schools/${tenantId}/billing`).query({ year: previousKey }).set(admin);
    expect(previous.status, JSON.stringify(previous.body)).toBe(200);
    const previousMonths = previous.body.months as BillingMonth[];
    expect(previousMonths).toHaveLength(12);
    expect(previousMonths.slice(0, 5).map((month) => [month.dueFcfa, month.status]))
      .toEqual([[10_000, 'paid'], [10_000, 'paid'], [10_000, 'paid'], [10_000, 'unpaid'], [20_000, 'unpaid']]);
    expect(previousMonths[5]).toMatchObject({ month: `${currentStart}-02`, dueFcfa: 20_000, coveredFcfa: 20_000, status: 'paid' });
    // 4 mois à 10 000 + 8 mois à 20 000 ; payé 50 000.
    expect(previous.body.totals).toMatchObject({
      yearDueFcfa: 200_000, coveredFcfa: 50_000, remainingToDateFcfa: 150_000, overdueMonths: 8, collectedFcfa: 50_000,
    });
    expect(previous.body.plans.map((plan: { monthlyEquivalentFcfa: number; effectiveTo: string | null }) => plan.monthlyEquivalentFcfa))
      .toEqual([10_000, 20_000]);
    expect(previous.body.payments).toHaveLength(2);
    expect(previous.body.year).toMatchObject({ key: previousKey, isReadOnly: true });

    const current = await request().get(`/api/v1/admin/schools/${tenantId}/billing`).set(admin);
    expect(current.status, JSON.stringify(current.body)).toBe(200);
    expect(current.body.year).toMatchObject({ key: currentKey, isReadOnly: false });
    const currentMonths = current.body.months as BillingMonth[];
    // Septembre de N : plan à 20 000 (le plan à 30 000 ne vaut que depuis aujourd'hui, mois en cours).
    const septemberDue = today.slice(0, 7) === `${currentStart}-09` ? 30_000 : 20_000;
    expect(currentMonths[0]).toMatchObject({ month: `${currentStart}-09`, dueFcfa: septemberDue });
    expect(currentMonths.find((month) => month.month === today.slice(0, 7))).toMatchObject({ dueFcfa: 30_000 });
    expect(current.body.totals.collectedFcfa).toBe(30_000);

    // Console : même règle (impayés de N-1 identiques à la fiche école), années proposées.
    const consoleYears = await request().get('/api/v1/admin/school-years').set(admin);
    expect(consoleYears.status).toBe(200);
    expect(consoleYears.body.currentKey).toBe(currentKey);
    expect(consoleYears.body.years.map((year: { key: string }) => year.key)).toContain(previousKey);

    const revenuePrevious = await request().get('/api/v1/admin/revenue/summary').query({ school_year: previousKey }).set(admin);
    expect(revenuePrevious.status, JSON.stringify(revenuePrevious.body)).toBe(200);
    expect(revenuePrevious.body.schoolYear).toMatchObject({ key: previousKey, isCurrent: false, referenceMonth: `${currentStart}-08` });
    expect(revenuePrevious.body.monthly).toHaveLength(12);
    expect(revenuePrevious.body.schools.find((row: { tenantId: string }) => row.tenantId === tenantId)).toMatchObject({
      collectedThisYearFcfa: 50_000, overdueMonths: 8, overdueFcfa: 150_000, effectiveMrr: 20_000, amountPerPeriodFcfa: 20_000,
    });

    const revenueCurrent = await request().get('/api/v1/admin/revenue/summary').query({ school_year: currentKey }).set(admin);
    expect(revenueCurrent.status, JSON.stringify(revenueCurrent.body)).toBe(200);
    expect(revenueCurrent.body.schoolYear).toMatchObject({ key: currentKey, isCurrent: true, previousKey });
    expect(revenueCurrent.body.comparison).toEqual(expect.objectContaining({ totalCollectedThisYearFcfa: expect.any(Number) }));
    const currentRow = revenueCurrent.body.schools.find((row: { tenantId: string }) => row.tenantId === tenantId);
    const currentCalendarOverdue = currentMonths.filter((month) => !(month as BillingMonth & { isFuture: boolean }).isFuture
      && ['unpaid', 'partial'].includes(month.status));
    expect(currentRow).toMatchObject({
      collectedThisYearFcfa: 30_000,
      overdueMonths: currentCalendarOverdue.length,
      overdueFcfa: current.body.totals.remainingToDateFcfa,
      effectiveMrr: 30_000,
    });

    // Sans paramètre : forme d'origine (pas d'année ni de comparaison).
    const legacy = await request().get('/api/v1/admin/revenue/summary').set(admin);
    expect(legacy.status).toBe(200);
    expect(legacy.body).not.toHaveProperty('schoolYear');
    expect(legacy.body.monthly).toHaveLength(12);

    // Tableau de bord d'une année passée : chiffres historisables seuls.
    const metricsPrevious = await request().get('/api/v1/admin/metrics').query({ school_year: previousKey }).set(admin);
    expect(metricsPrevious.status, JSON.stringify(metricsPrevious.body)).toBe(200);
    expect(metricsPrevious.body).toMatchObject({ activityAvailable: false, activeSchools: 0, dauLast7d: [] });
    expect(metricsPrevious.body.totalSchools).toBeGreaterThanOrEqual(1);
    expect(metricsPrevious.body.comparison).toHaveProperty('schoolsBySmsMode');

    // Revenus SMS d'une année passée : août par défaut, totaux et comparaison N-1.
    const smsPrevious = await request().get('/api/v1/admin/sms-feature/global-stats').query({ school_year: previousKey }).set(admin);
    expect(smsPrevious.status, JSON.stringify(smsPrevious.body)).toBe(200);
    expect(smsPrevious.body).toMatchObject({ month: `${currentStart}-08`, schoolYear: { key: previousKey } });
    expect(smsPrevious.body.comparison).toHaveProperty('collected_ytd_fcfa');
    expect(Array.isArray(smsPrevious.body.items)).toBe(true);
    const smsOutside = await request().get('/api/v1/admin/sms-feature/global-stats')
      .query({ school_year: previousKey, month: `${currentStart}-09` }).set(admin);
    expect(smsOutside.status).toBe(400);

    // Année future et format invalide refusés.
    const future = await request().get('/api/v1/admin/revenue/summary').query({ school_year: `${currentStart + 1}-${currentStart + 2}` }).set(admin);
    expect(future.status).toBe(400);
    expect(future.body.code).toBe('SCHOOL_YEAR_OUT_OF_RANGE');
    const invalid = await request().get('/api/v1/admin/metrics').query({ school_year: '2025-2027' }).set(admin);
    expect(invalid.status).toBe(400);

    // Années scolaires de l'école : elles remplacent les années plateforme, l'active par défaut.
    await queryPublic(
      `INSERT INTO "${schoolSchemaName}".school_years (label, start_date, end_date, status)
       VALUES ($1, $2::date, $3::date, 'closed'), ($4, $5::date, $6::date, 'active')`,
      [previousKey, `${previousStart}-09-01`, `${currentStart}-07-31`, currentKey, `${currentStart}-09-01`, `${currentStart + 1}-07-31`]
    );
    const schoolYears = await request().get(`/api/v1/admin/schools/${tenantId}/billing/years`).set(admin);
    expect(schoolYears.body.source).toBe('school_years');
    const closed = schoolYears.body.years.find((year: { label: string }) => year.label === previousKey);
    expect(closed).toMatchObject({ status: 'closed', isReadOnly: true });
    const closedRecap = await request().get(`/api/v1/admin/schools/${tenantId}/billing`).query({ year: closed.key }).set(admin);
    expect(closedRecap.status, JSON.stringify(closedRecap.body)).toBe(200);
    expect(closedRecap.body.months).toHaveLength(11);
    expect(closedRecap.body.totals.coveredFcfa).toBe(50_000);

    const unknownYear = await request().get(`/api/v1/admin/schools/${tenantId}/billing`).query({ year: '2001-2002' }).set(admin);
    expect(unknownYear.status).toBe(404);
    expect(unknownYear.body.code).toBe('SCHOOL_YEAR_NOT_FOUND');
  }, 180_000);

  it('la migration 0124 amorce l’historique avec le plan actuel, sans doublon si elle est rejouée', async () => {
    const admin = await superAdminHeaders(await ensureTenantRow());
    const created = await request().post('/api/v1/admin/schools').set(admin).send({
      name: 'Collège Reprise Historique', subdomain: `reprise-histo-${Date.now()}`, city: 'Daloa', address: 'Lobia',
      teaching_type: 'primaire', director_name: 'Directrice Reprise', director_phone: `225${String(Date.now() + 7).slice(-10)}`,
      trial_days: 0, active_school_year: `09/${currentStart} - 06/${currentStart + 1}`,
      plan_config: { amount_fcfa: 240_000, billing_cycle: 'annual', max_teachers: 12, max_staff: 1, sms_mode: 'subscription', commission_pct: 15 },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { tenantId, schoolSchemaName } = created.body as { tenantId: string; schoolSchemaName: string };
    createdSchemas.push(schoolSchemaName);

    // École antérieure à la migration : aucun historique.
    await queryPublic(`DELETE FROM public.school_plan_history WHERE tenant_id = $1`, [tenantId]);
    const migration = await readFile(new URL('../../src/shared/database/migrations/0124_school_plan_history.sql', import.meta.url), 'utf8');
    const statements = migration.replace(/"tenant"/g, `"${schoolSchemaName}"`).split('--> statement-breakpoint').map((chunk) => chunk.trim()).filter(Boolean);
    for (let run = 0; run < 2; run += 1) {
      for (const statement of statements) await queryPublic(statement);
    }

    const rows = await queryPublic<{
      is_creation_day: boolean; amount_per_period_fcfa: number; billing_cycle: string; monthly_equivalent_fcfa: number;
      max_teachers: number; max_staff: number; sms_mode: string; commission_pct: string;
    }>(
      `SELECT h.effective_from = t.created_at::date AS is_creation_day, h.amount_per_period_fcfa, h.billing_cycle,
              h.monthly_equivalent_fcfa, h.max_teachers, h.max_staff, h.sms_mode, h.commission_pct
       FROM public.school_plan_history h JOIN public.tenants t ON t.id = h.tenant_id WHERE h.tenant_id = $1`, [tenantId]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      is_creation_day: true, amount_per_period_fcfa: 240_000, billing_cycle: 'annual', monthly_equivalent_fcfa: 20_000,
      max_teachers: 12, max_staff: 1, sms_mode: 'subscription',
    });
    expect(Number(rows[0]!.commission_pct)).toBe(15);
  }, 120_000);
});
