/**
 * Audit n°2 - U5 : facturation IvoirEdu (plan personnalisé 0123, historique 0124), commission,
 * abonnements Alertes Parents, SMS.
 *
 * Les tests « F2-U5-xx » décrivent le comportement SÛR attendu : ROUGES tant que le correctif
 * n'est pas appliqué (statut : archives/audit-prod/audit-2/FINDINGS-2.md). Les tests « contrôle »
 * et « caractérisation » (verts) figent un invariant tenu ou un comportement à trancher
 * (QUESTIONS-SERGE-2.md). Les scénarios purs (calendrier) ne touchent pas la base.
 *
 * Les scénarios « base » réutilisent l'école de test (public.tenants / public.subscriptions /
 * public.school_sms_features) : l'état de départ est sauvegardé puis restauré en fin de fichier.
 */
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import { readSchoolPlan } from '../../src/modules/admin/admin.school-plan.js';
import { defaultRepository } from '../../src/modules/notifications/notifications.repository.js';
import { processNotificationJob, type NotificationJobData } from '../../src/modules/notifications/notifications.queue.js';
import { NotificationsService, defaultSmsSender } from '../../src/modules/notifications/notifications.service.js';
import { db, withTenantSchema } from '../../src/shared/database/db.js';
import { invalidateTenantStatusCache } from '../../src/shared/cache/tenant-status.js';
import { buildBillingCalendar, type BillingPayment, type PlanVersion } from '../../src/shared/utils/school-billing.js';
import { monthlyEquivalentFcfa } from '../../src/shared/utils/school-plan.js';
import { isSchoolSmsSendingEnabled } from '../../src/shared/utils/school-sms-gate.js';
import {
  TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable,
} from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};
const monthStart = (offsetMonths: number): string => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offsetMonths, 1)).toISOString().slice(0, 10);
};
const monthEnd = (offsetMonths: number): string => {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offsetMonths + 1, 0)).toISOString().slice(0, 10);
};
const currentMonth = isoDate(0).slice(0, 7);

// ─────────────────────────────────────────────────────────────────────────────────────────
// A. Calendrier de facturation (règle unique school-billing.ts) - fonctions pures
// ─────────────────────────────────────────────────────────────────────────────────────────

const version = (over: Partial<PlanVersion> = {}): PlanVersion => ({
  effectiveFrom: '2026-09-01',
  amountFcfa: 100_000,
  billingCycle: 'annual',
  monthlyEquivalentFcfa: monthlyEquivalentFcfa(100_000, 'annual'),
  maxTeachers: 10,
  maxStaff: 2,
  smsMode: 'free',
  commissionPct: 0,
  ...over,
});
const payment = (over: Partial<BillingPayment> = {}): BillingPayment => ({
  id: 'p1', paidAt: '2026-09-05', amountFcfa: 100_000, periodFrom: '2026-09-01', periodTo: '2027-08-31', ...over,
});

describe('A. calendrier de facturation (fonctions pures)', () => {
  it('F2-U5-04a : un plan annuel payé en entier est soldé sans écart de centimes (somme des mois = montant négocié)', () => {
    const calendar = buildBillingCalendar({
      versions: [version()], payments: [payment()], fromMonth: '2026-09', toMonth: '2027-08', asOfMonth: '2027-08',
    });
    expect(calendar.totals.remainingToDateFcfa).toBe(0); // contrôle : tout est « paid »
    expect(calendar.totals.yearDueFcfa).toBe(100_000);   // ROUGE : 12 × 8 333 = 99 996
    expect(calendar.totals.coveredFcfa).toBe(100_000);   // ROUGE : 99 996, 4 FCFA encaissés sans mois
  });

  it('F2-U5-04b : un paiement réussi sans période compte dans « encaissé » mais ne solde aucun mois', () => {
    const calendar = buildBillingCalendar({
      versions: [version({ billingCycle: 'monthly', amountFcfa: 50_000, monthlyEquivalentFcfa: 50_000 })],
      payments: [payment({ amountFcfa: 50_000, periodFrom: null, periodTo: null })],
      fromMonth: '2026-09', toMonth: '2026-09', asOfMonth: '2026-09',
    });
    expect(calendar.totals.coveredFcfa).toBeGreaterThan(0); // ROUGE : 0, le mois reste « unpaid »
  });

  it('caractérisation F2-U5-04c (Q2-U5-2) : le surplus au-delà de la période déclarée disparaît sans avertissement', () => {
    const calendar = buildBillingCalendar({
      versions: [version({ billingCycle: 'monthly', amountFcfa: 100_000, monthlyEquivalentFcfa: 100_000 })],
      payments: [payment({ amountFcfa: 300_000, periodFrom: '2026-09-01', periodTo: '2026-09-30' })],
      fromMonth: '2026-09', toMonth: '2026-12', asOfMonth: '2026-12',
    });
    expect(calendar.totals.coveredFcfa).toBe(100_000); // 200 000 encaissés ne couvrent aucun mois
    expect(calendar.totals.overdueMonths).toBe(3);     // oct., nov., déc. restent en retard
  });

  it('caractérisation Q2-U5-1 : un changement de plan le 20 s\'applique à tout le mois (pas de prorata)', () => {
    const calendar = buildBillingCalendar({
      versions: [
        version({ effectiveFrom: '2026-09-01', billingCycle: 'monthly', amountFcfa: 100_000, monthlyEquivalentFcfa: 100_000 }),
        version({ effectiveFrom: '2026-11-20', billingCycle: 'monthly', amountFcfa: 200_000, monthlyEquivalentFcfa: 200_000 }),
      ],
      payments: [], fromMonth: '2026-10', toMonth: '2026-12', asOfMonth: '2026-12',
    });
    expect(calendar.months.map((month) => month.dueFcfa)).toEqual([100_000, 200_000, 200_000]);
  });

  it('contrôle : deux années, imputation identique que l\'on lise l\'année N-1 ou N (paiement à cheval)', () => {
    const versions = [
      version({ effectiveFrom: '2025-09-01', billingCycle: 'monthly', amountFcfa: 100_000, monthlyEquivalentFcfa: 100_000 }),
      version({ effectiveFrom: '2026-09-01', billingCycle: 'monthly', amountFcfa: 150_000, monthlyEquivalentFcfa: 150_000 }),
    ];
    const payments = [
      payment({ id: 'a', paidAt: '2025-09-02', amountFcfa: 1_000_000, periodFrom: '2025-09-01', periodTo: '2026-06-30' }),
      payment({ id: 'b', paidAt: '2026-06-20', amountFcfa: 450_000, periodFrom: '2026-07-01', periodTo: '2026-09-30' }),
    ];
    const lastYear = buildBillingCalendar({ versions, payments, fromMonth: '2025-09', toMonth: '2026-08', asOfMonth: '2026-11' });
    const thisYear = buildBillingCalendar({ versions, payments, fromMonth: '2026-09', toMonth: '2027-08', asOfMonth: '2026-11' });
    const wide = buildBillingCalendar({ versions, payments, fromMonth: '2025-09', toMonth: '2027-08', asOfMonth: '2026-11' });
    expect(lastYear.totals.coveredFcfa + thisYear.totals.coveredFcfa).toBe(wide.totals.coveredFcfa);
    expect(lastYear.totals.remainingToDateFcfa).toBe(0);
    // juillet-août 2026 (100 000 chacun) + septembre 2026 au nouveau tarif : 450 000 ne couvrent pas 100+100+150
    expect(thisYear.months[0]!.status).toBe('paid');
    expect(thisYear.totals.overdueMonths).toBe(2); // octobre et novembre
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────
// B. Scénarios sur base
// ─────────────────────────────────────────────────────────────────────────────────────────

let tenantId = '';
let adminHeaders: Record<string, string> = {};
let directorHeaders: Record<string, string> = {};
let classId = '';
let yearId = '';
let phoneSeq = 0;
const createdSubscriptionIds: string[] = [];
const createdTenantSchemas: string[] = [];
let snapshot: {
  features: Record<string, unknown> | null;
  tenant: { max_users: number; max_admin_positions: number; max_sms_per_month: number | null };
  startedAt: string;
} | null = null;

const putPlan = (body: Record<string, unknown>) => request()
  .put(`/api/v1/admin/schools/${tenantId}/plan`)
  .set(adminHeaders)
  .send({ amount_fcfa: 50_000, billing_cycle: 'monthly', max_teachers: 50, max_staff: 5, sms_mode: 'free', ...body });

const details = async () => {
  const response = await request().get(`/api/v1/admin/schools/${tenantId}`).set(adminHeaders);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body as {
    usageStats: {
      currentPeriodStart: string | null; currentPeriodEnd: string | null; nextDueDate: string | null;
      paidCurrentPeriodFcfa: number; remainingCurrentPeriodFcfa: number; amountPerPeriodFcfa: number;
    };
  };
};

const latestSubscriptionId = async (): Promise<string> => {
  const [row] = await queryPublic<{ id: string }>(
    `SELECT id::text FROM public.subscriptions WHERE tenant_id = $1::uuid ORDER BY created_at DESC LIMIT 1`, [tenantId]
  );
  return row!.id;
};

/** Abonne un enfant (n mois, payé comptant) au tarif de 1 000 FCFA / mois. */
const subscribeChild = async (months: number): Promise<{ studentId: string; parentPhone: string }> => {
  phoneSeq += 1;
  const [student] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, is_active)
     VALUES ($1::uuid, 'Aya', 'U5', true) RETURNING id::text`, [classId]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'confirmed')`, [student!.id, classId, yearId]
  );
  const parentPhone = `22507${String(Date.now() + phoneSeq).slice(-8)}`;
  const created = await request().post('/api/v1/subscriptions/parents').set(directorHeaders).send({
    full_name: 'Parent U5', phone: parentPhone, student_ids: [student!.id],
    duration_months: months, payment_method: 'cash', paid_now: true,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return { studentId: student!.id, parentPhone };
};

beforeAll(async () => {
  const [tenant] = await queryPublic<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('U5 billing', $1, $2, 'pro', 'active', 50, true)
     ON CONFLICT (schema_name) DO UPDATE SET status = 'active', updated_at = NOW()
     RETURNING id::text`, [`u5-billing-${Date.now()}`, TEST_SCHEMA_NAME]
  );
  tenantId = tenant!.id;
  await invalidateTenantStatusCache(TEST_SCHEMA_NAME);

  const [features] = await queryPublic<Record<string, unknown>>(
    `SELECT * FROM public.school_sms_features WHERE tenant_id = $1::uuid`, [tenantId]
  );
  const [limits] = await queryPublic<{ max_users: number; max_admin_positions: number; max_sms_per_month: number | null }>(
    `SELECT max_users, max_admin_positions, max_sms_per_month FROM public.tenants WHERE id = $1::uuid`, [tenantId]
  );
  snapshot = { features: features ?? null, tenant: limits!, startedAt: new Date().toISOString() };

  adminHeaders = {
    authorization: `Bearer ${await signAccessToken({
      sub: getSeedContext().directorUserId, role: 'super_admin', schemaName: TEST_SCHEMA_NAME, tenantId,
    })}`,
  };
  directorHeaders = await getAuthHeaders('director');

  // Année active neuve + classe : même amorçage que subscriptions.commission-rate.test.ts.
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, status)
     VALUES ($1, $2, $3, 'active') RETURNING id`, [`U5-${String(Date.now()).slice(-8)}`, isoDate(-60), isoDate(300)]
  );
  yearId = year!.id;
  const [schedule] = await queryTenant<{ class_id: string }>(
    `SELECT class_id FROM ${tenantTable('schedules')} WHERE id = $1::uuid`, [getSeedContext().scheduleId]
  );
  classId = schedule!.class_id;
  await queryTenant(`UPDATE ${tenantTable('classes')} SET school_year_id = $1::uuid WHERE id = $2::uuid`, [yearId, classId]);
  await queryPublic(`UPDATE public.school_sms_features SET sms_unit_price_fcfa = 1000 WHERE tenant_id = $1::uuid`, [tenantId]).catch(() => undefined);
});

afterAll(async () => {
  if (!snapshot) return;
  await queryPublic(`DELETE FROM public.payment_events WHERE subscription_id IN (SELECT id FROM public.subscriptions WHERE tenant_id = $1::uuid AND created_at >= $2::timestamptz)`, [tenantId, snapshot.startedAt]);
  await queryPublic(`DELETE FROM public.subscriptions WHERE tenant_id = $1::uuid AND created_at >= $2::timestamptz`, [tenantId, snapshot.startedAt]);
  await queryPublic(`DELETE FROM public.school_plan_history WHERE tenant_id = $1::uuid AND created_at >= $2::timestamptz`, [tenantId, snapshot.startedAt]);
  await queryPublic(`DELETE FROM public.edutrack_commission_records WHERE tenant_id = $1::uuid`, [tenantId]);
  await queryPublic(
    `UPDATE public.tenants SET max_users = $2, max_admin_positions = $3, max_sms_per_month = $4 WHERE id = $1::uuid`,
    [tenantId, snapshot.tenant.max_users, snapshot.tenant.max_admin_positions, snapshot.tenant.max_sms_per_month]
  );
  if (snapshot.features) {
    const f = snapshot.features as { is_enabled: boolean; monetize_parent_alerts: boolean; sms_enabled: boolean; commission_pct: string | number };
    await queryPublic(
      `UPDATE public.school_sms_features SET is_enabled = $2, monetize_parent_alerts = $3, sms_enabled = $4, commission_pct = $5 WHERE tenant_id = $1::uuid`,
      [tenantId, f.is_enabled, f.monetize_parent_alerts, f.sms_enabled, f.commission_pct]
    );
  } else {
    await queryPublic(`DELETE FROM public.school_sms_features WHERE tenant_id = $1::uuid`, [tenantId]);
  }
  for (const schema of createdTenantSchemas) {
    const tenant = `(SELECT id FROM public.tenants WHERE schema_name = $1)`;
    await queryPublic(`DELETE FROM public.audit_financial_events WHERE tenant_id IN ${tenant}`, [schema]);
    await queryPublic(`DELETE FROM public.school_sms_features WHERE tenant_id IN ${tenant}`, [schema]);
    await queryPublic(`DELETE FROM public.subscriptions WHERE tenant_id IN ${tenant}`, [schema]);
    await queryPublic(`DELETE FROM public.admin_access_log WHERE tenant_id IN ${tenant}`, [schema]);
    await queryPublic(`DELETE FROM public.tenants WHERE schema_name = $1`, [schema]);
    await queryPublic(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  }
  void createdSubscriptionIds;
});

describe('B1. commission : la console et la page de l\'école doivent annoncer le même montant à reverser', () => {
  const school = async () => {
    const response = await request().get('/api/v1/subscriptions/revenue/summary').query({ month: currentMonth }).set(directorHeaders);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body as { commission_due_fcfa: number; total_collected_fcfa: number };
  };
  const sync = async (month: string) => {
    const response = await request()
      .post(`/api/v1/admin/schools/${tenantId}/sms-feature/sync-commission?month=${month}`).set(adminHeaders);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return response.body as { commission_due_fcfa: number; commission_pct: number; total_subscriptions_fcfa: number };
  };

  it('F2-U5-01a : abonnement de 3 mois payé ce mois à 20 % - même « dû » du mois sur l\'écran école et à l\'enregistrement du versement', async () => {
    expect((await putPlan({ sms_mode: 'subscription', commission_pct: 20 })).status).toBe(200);
    await queryPublic(`UPDATE public.school_sms_features SET sms_unit_price_fcfa = 1000 WHERE tenant_id = $1::uuid`, [tenantId]);
    await subscribeChild(3);

    const own = await school();
    expect(own.total_collected_fcfa).toBeGreaterThanOrEqual(3000);
    const synced = await sync(currentMonth);
    // École : part mémorisée sur les paiements encaissés ce mois (20 % de 3 000 = 600).
    // Console : revenu proratisé du mois (3 000 / 3 = 1 000) × taux actuel (200).
    expect(synced.commission_due_fcfa).toBe(own.commission_due_fcfa); // ROUGE
  });

  it('F2-U5-01b : le mois suivant (aucun encaissement) l\'école doit 0 ; la console ne doit pas inventer 200', async () => {
    const nextMonth = monthStart(1).slice(0, 7);
    const own = await request().get('/api/v1/subscriptions/revenue/summary').query({ month: nextMonth }).set(directorHeaders);
    expect(own.status).toBe(200);
    const synced = await sync(nextMonth);
    expect(synced.commission_due_fcfa).toBe(own.body.commission_due_fcfa); // ROUGE
  });

  it('F2-U5-01c : changer le taux ne réécrit pas le dû d\'un mois déjà encaissé (part mémorisée au paiement)', async () => {
    const before = await sync(currentMonth);
    expect((await putPlan({ sms_mode: 'subscription', commission_pct: 5 })).status).toBe(200);
    const after = await sync(currentMonth);
    expect(after.commission_due_fcfa).toBe(before.commission_due_fcfa); // ROUGE : recalculé au taux de 5 %
    expect((await school()).commission_due_fcfa).toBeGreaterThan(0);     // l'école, elle, garde la part mémorisée
  });
});

describe('B2. échéance : enregistrer un paiement en retard ne doit pas ramener l\'échéance en arrière', () => {
  it('F2-U5-02a : paiement du mois dernier saisi aujourd\'hui - la période en cours ne recule pas', async () => {
    expect((await putPlan({ sms_mode: 'free', billing_cycle: 'monthly', amount_fcfa: 50_000 })).status).toBe(200);
    const subscriptionId = await latestSubscriptionId();
    await queryPublic(
      `UPDATE public.subscriptions SET current_period_start = $2::timestamptz, current_period_end = $3::timestamptz, status = 'active' WHERE id = $1::uuid`,
      [subscriptionId, monthStart(0), monthStart(1)]
    );
    const before = (await details()).usageStats;

    const recorded = await request().post(`/api/v1/admin/schools/${tenantId}/payments`).set(adminHeaders).send({
      date: isoDate(0), amount_fcfa: 50_000, provider: 'manual', period_from: monthStart(-1), period_to: monthEnd(-1),
    });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);

    const after = (await details()).usageStats;
    const detail = JSON.stringify({ before, after });
    expect(after.currentPeriodStart!.slice(0, 10) >= before.currentPeriodStart!.slice(0, 10), detail).toBe(true); // ROUGE : recule au mois dernier
    expect(after.nextDueDate!.slice(0, 10) >= isoDate(0), detail).toBe(true);                                       // ROUGE : échéance « dépassée »
  });

  it('F2-U5-02c : une relance de paiement ne part pas pour une école qui vient de payer l\'échéance qu\'on lui réclame', async () => {
    const reminder = await request().post(`/api/v1/admin/schools/${tenantId}/payments/reminder`).set(adminHeaders);
    // Avant correctif : 200 (SMS « montant restant 50 000 », échéance du mois dernier, déjà réglée) ou 400 « aucun numéro »
    expect(reminder.status, JSON.stringify(reminder.body)).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(reminder.body)).not.toMatch(/numéro/i);
  });

  it('F2-U5-02b : changer la périodicité d\'un contrat payé d\'avance ne rend pas l\'échéance passée', async () => {
    expect((await putPlan({ sms_mode: 'free', billing_cycle: 'annual', amount_fcfa: 120_000 })).status).toBe(200);
    const subscriptionId = await latestSubscriptionId();
    await queryPublic(
      `UPDATE public.subscriptions SET current_period_start = $2::timestamptz, current_period_end = ($2::timestamptz + interval '12 months'), status = 'active' WHERE id = $1::uuid`,
      [subscriptionId, monthStart(-4)]
    );
    const paid = await request().post(`/api/v1/admin/schools/${tenantId}/payments`).set(adminHeaders).send({
      date: monthStart(-4), amount_fcfa: 120_000, provider: 'manual', period_from: monthStart(-4), period_to: monthEnd(7),
    });
    expect(paid.status).toBe(201);

    expect((await putPlan({ sms_mode: 'free', billing_cycle: 'monthly', amount_fcfa: 10_000 })).status).toBe(200);
    const after = (await details()).usageStats;
    // Payé jusqu'à la fin du mois +7 : l'échéance ne peut pas être avant.
    expect(after.nextDueDate!.slice(0, 10) >= monthEnd(7), JSON.stringify(after)).toBe(true); // ROUGE : début + 1 mois (il y a 3 mois)
  });
});

describe('B2b. versement d\'une école à IvoirEdu : un seul enregistrement par versement, avec son auteur', () => {
  it('F2-U5-12a : deux envois identiques (double clic, rejeu réseau) n\'enregistrent qu\'un versement', async () => {
    expect((await putPlan({ sms_mode: 'free', billing_cycle: 'monthly', amount_fcfa: 50_000 })).status).toBe(200);
    const subscriptionId = await latestSubscriptionId();
    const body = {
      date: isoDate(0), amount_fcfa: 50_000, provider: 'mtn_momo', reference: `U5-DBL-${Date.now()}`,
      period_from: monthStart(0), period_to: monthEnd(0),
    };
    const [first, second] = await Promise.all([
      request().post(`/api/v1/admin/schools/${tenantId}/payments`).set(adminHeaders).send(body),
      request().post(`/api/v1/admin/schools/${tenantId}/payments`).set(adminHeaders).send(body),
    ]);
    expect([first.status, second.status].filter((status) => status === 201).length, JSON.stringify([first.body, second.body])).toBeLessThanOrEqual(1);
    const rows = await queryPublic<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM public.payment_events WHERE subscription_id = $1::uuid AND provider_ref = $2`, [subscriptionId, body.reference]
    );
    expect(Number(rows[0]!.n)).toBe(1); // ROUGE : 2 lignes, 100 000 FCFA encaissés pour un versement de 50 000
  });

  it('F2-U5-12b : le versement enregistré laisse une trace d\'auteur dans le journal financier', async () => {
    const reference = `U5-AUD-${Date.now()}`;
    const response = await request().post(`/api/v1/admin/schools/${tenantId}/payments`).set(adminHeaders).send({
      date: isoDate(0), amount_fcfa: 1_000, provider: 'manual', reference, period_from: monthStart(0), period_to: monthEnd(0),
    });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const rows = await queryPublic<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM public.audit_financial_events
       WHERE tenant_id = $1::uuid AND created_at >= NOW() - INTERVAL '1 minute'
         AND (payload_after::text LIKE '%' || $2 || '%' OR action ILIKE '%payment%')`, [tenantId, reference]
    );
    expect(Number(rows[0]!.n)).toBeGreaterThan(0); // ROUGE : aucune trace, ni auteur, ni date de saisie
  });
});

describe('B3. quotas SMS', () => {
  it('F2-U5-03 : « SMS / mois max » (console) limite réellement l\'envoi : au-delà du quota, plus de SMS', async () => {
    expect((await putPlan({ sms_mode: 'free' })).status).toBe(200);
    await queryPublic(`UPDATE public.tenants SET max_sms_per_month = 1 WHERE id = $1::uuid`, [tenantId]);
    for (let i = 0; i < 3; i += 1) {
      await queryTenant(
        `INSERT INTO ${tenantTable('notifications_log')} (type, channel, recipient_phone, message, status, sent_at)
         VALUES ('student_absent_parent', 'sms', $1, 'quota test', 'sent', NOW())`, [`22507000${i}0000`]
      );
    }
    const result = await defaultSmsSender({
      to: '2250700099999', message: 'IvoirEdu: test quota', type: 'student_absent_parent', schemaName: TEST_SCHEMA_NAME,
    });
    expect(result.status).not.toBe('sent'); // ROUGE : 3 SMS déjà partis pour un quota de 1, le 4e part
    await queryTenant(`DELETE FROM ${tenantTable('notifications_log')} WHERE message = 'quota test'`);
  });

  it('contrôle : plan 1 (SMS coupés) - rien ne part, quel que soit le destinataire, et le journal le dit', async () => {
    expect((await putPlan({ sms_mode: 'disabled' })).status).toBe(200);
    const result = await defaultSmsSender({
      to: '2250700099999', message: 'IvoirEdu: test plan 1', type: 'custom', schemaName: TEST_SCHEMA_NAME,
    });
    expect(result.status).toBe('skipped');
    expect(await isSchoolSmsSendingEnabled(db, TEST_SCHEMA_NAME)).toBe(false);
  });

  it('caractérisation F2-U5-08 : école sans ligne school_sms_features - la console la lit en plan 1, l\'envoi la laisse passer', async () => {
    await queryPublic(`DELETE FROM public.school_sms_features WHERE tenant_id = $1::uuid`, [tenantId]);
    const plan = await readSchoolPlan(db, tenantId);
    expect(plan.smsMode).toBe('disabled');
    expect(await isSchoolSmsSendingEnabled(db, TEST_SCHEMA_NAME)).toBe(true); // deux lectures du même état
    await putPlan({ sms_mode: 'free' });
  });
});

describe('B3b. console SMS : « SMS envoyés » ne compte que des SMS, avec un coût qui ne vient pas d\'une constante', () => {
  it('F2-U5-10 : 1 SMS + 3 e-mails + 2 notifications in-app envoyés ce mois = 1 SMS dans le tableau de la console', async () => {
    await queryTenant(`DELETE FROM ${tenantTable('notifications_log')} WHERE message = 'u5 console count'`);
    const insert = (channel: string, status: string, n: number) => Promise.all(Array.from({ length: n }, (_, i) => queryTenant(
      `INSERT INTO ${tenantTable('notifications_log')} (type, channel, recipient_phone, message, status, sent_at)
       VALUES ('student_absent_parent', $1, $2, 'u5 console count', $3, NOW())`, [channel, `22507123${i}000`, status])));
    await insert('sms', 'sent', 1);
    await insert('email', 'sent', 3);
    await insert('in_app', 'sent', 2);
    const baseline = await request().get('/api/v1/admin/sms/dashboard').set(adminHeaders);
    expect(baseline.status, JSON.stringify(baseline.body).slice(0, 300)).toBe(200);
    const row = (baseline.body.bySchool as Array<{ tenantId: string; sent: number }>).find((item) => item.tenantId === tenantId);
    const others = await queryTenant<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM ${tenantTable('notifications_log')}
       WHERE channel = 'sms' AND status IN ('sent', 'delivered') AND date_trunc('month', COALESCE(sent_at, created_at)) = date_trunc('month', CURRENT_DATE)`
    );
    // Vérité terrain : nombre de lignes SMS réellement envoyées ce mois.
    expect(row?.sent).toBe(Number(others[0]!.n)); // ROUGE : les 5 lignes e-mail / in-app sont comptées en plus
    await queryTenant(`DELETE FROM ${tenantTable('notifications_log')} WHERE message = 'u5 console count'`);
  });
});

describe('B4. SMS d\'absence : dédoublonnage, rejeu du worker, abonnement', () => {
  const buildService = () => {
    const jobs: Array<{ name: string; data: Record<string, unknown> }> = [];
    const service = new NotificationsService({
      withTenantSchema,
      smsQueue: { add: async (name: string, data: Record<string, unknown>) => { jobs.push({ name, data }); return { id: `u5-${jobs.length}` }; } } as never,
    });
    return { service, jobs };
  };
  const basePayload = (over: Record<string, unknown> = {}) => ({
    tenantId, schemaName: TEST_SCHEMA_NAME, studentId: randomUUID(), scheduleId: randomUUID(),
    studentFirstName: 'Awa', parentPhone: '2250701888001', subject: 'Maths',
    date: isoDate(0), schoolPhone: '2250700000000', ...over,
  });

  it('F2-U5-07 (hypothèse) : deux traitements simultanés de la même absence n\'envoient qu\'un seul SMS', async () => {
    expect((await putPlan({ sms_mode: 'free' })).status).toBe(200);
    const payload = basePayload();
    const { service, jobs } = buildService();
    await Promise.all([service.handleStudentAbsent(payload), service.handleStudentAbsent(payload), service.handleStudentAbsent(payload)]);
    expect(jobs.filter((job) => job.name === 'send-sms')).toHaveLength(1);
  });

  it('contrôle : plan 1 - le SMS est mis en file puis retenu par le worker (journal « skipped_feature_disabled »), l\'e-mail reste permis', async () => {
    expect((await putPlan({ sms_mode: 'disabled' })).status).toBe(200);
    const payload = basePayload({ parentPhone: '2250701888002' });
    const { service, jobs } = buildService();
    await service.handleStudentAbsent(payload);
    const sms = jobs.find((job) => job.name === 'send-sms');
    expect(sms).toBeDefined();
    await processNotificationJob(sms!.data as NotificationJobData, {
      repository: defaultRepository, smsSender: defaultSmsSender, emailSender: async () => ({ status: 'sent' }),
    });
    const [log] = await queryTenant<{ status: string }>(
      `SELECT status FROM ${tenantTable('notifications_log')} WHERE provider_ref = $1`, [(sms!.data as { queueRef: string }).queueRef]
    );
    expect(log?.status).toBe('skipped_feature_disabled');
  });

  it('contrôle : rejeu d\'un job dont le fournisseur a déjà accepté le SMS - aucun second envoi', async () => {
    expect((await putPlan({ sms_mode: 'free' })).status).toBe(200);
    const payload = basePayload({ parentPhone: '2250701888003' });
    const { service, jobs } = buildService();
    await service.handleStudentAbsent(payload);
    const sms = jobs.find((job) => job.name === 'send-sms')!;
    let providerCalls = 0;
    const deps = {
      repository: defaultRepository,
      smsSender: async () => { providerCalls += 1; return { status: 'sent' as const, providerRef: 'ref-1' }; },
      emailSender: async () => ({ status: 'sent' as const }),
    };
    await processNotificationJob({ ...(sms.data as NotificationJobData), sentProviderRef: 'ref-1' } as NotificationJobData, deps);
    await processNotificationJob({ ...(sms.data as NotificationJobData), sentProviderRef: 'ref-1' } as NotificationJobData, deps);
    expect(providerCalls).toBe(0);
  });

  it('contrôle : échec passager (429) au 1er essai, succès au 2e - un seul SMS final, journal « sent »', async () => {
    expect((await putPlan({ sms_mode: 'free' })).status).toBe(200);
    const { service, jobs } = buildService();
    await service.handleStudentAbsent(basePayload({ parentPhone: '2250701888004' }));
    const sms = jobs.find((job) => job.name === 'send-sms')!;
    let calls = 0;
    const deps = {
      repository: defaultRepository,
      smsSender: async () => (++calls === 1
        ? { status: 'failed' as const, retryable: true, errorMessage: 'HTTP 429' }
        : { status: 'sent' as const, providerRef: 'ref-2' }),
      emailSender: async () => ({ status: 'sent' as const }),
    };
    await expect(processNotificationJob(sms.data as NotificationJobData, deps, 1, 3)).rejects.toThrow();
    await processNotificationJob(sms.data as NotificationJobData, deps, 2, 3);
    const [log] = await queryTenant<{ status: string }>(
      `SELECT status FROM ${tenantTable('notifications_log')} WHERE provider_ref = $1 OR provider_ref = 'ref-2' ORDER BY created_at DESC LIMIT 1`,
      [(sms.data as { queueRef: string }).queueRef]
    );
    expect(log?.status).toBe('sent');
    expect(calls).toBe(2);
  });

  it('F2-U5-06 : l\'usage mensuel d\'un abonné ne compte que les SMS réellement partis (échec définitif = non compté)', async () => {
    expect((await putPlan({ sms_mode: 'subscription', commission_pct: 20 })).status).toBe(200);
    await queryPublic(`UPDATE public.school_sms_features SET sms_unit_price_fcfa = 1000 WHERE tenant_id = $1::uuid`, [tenantId]);
    const { studentId, parentPhone } = await subscribeChild(1);
    const { service, jobs } = buildService();
    await service.handleStudentAbsent(basePayload({ studentId, parentPhone: `${parentPhone}` }));
    const sms = jobs.find((job) => job.name === 'send-sms');
    expect(sms, 'le SMS d\'un abonné actif est mis en file').toBeDefined();
    await processNotificationJob(sms!.data as NotificationJobData, {
      repository: defaultRepository,
      smsSender: async () => ({ status: 'failed', errorMessage: 'numéro invalide' }), // définitif
      emailSender: async () => ({ status: 'sent' }),
    });
    const [usage] = await queryTenant<{ sms: string }>(
      `SELECT COALESCE(SUM(sms_sent_count), 0)::text AS sms FROM ${tenantTable('sms_usage_log')} WHERE student_id = $1::uuid`, [studentId]
    );
    expect(Number(usage?.sms ?? 0)).toBe(0); // ROUGE : 1, compté à la mise en file
  });

  it('contrôle : parent non abonné en mode payant - aucun SMS, journal « skipped_no_active_subscription »', async () => {
    expect((await putPlan({ sms_mode: 'subscription', commission_pct: 20 })).status).toBe(200);
    const { service, jobs } = buildService();
    const payload = basePayload({ parentPhone: '2250701888009' });
    await service.handleStudentAbsent(payload);
    expect(jobs.filter((job) => job.name === 'send-sms')).toHaveLength(0);
    const rows = await queryTenant<{ status: string }>(
      `SELECT status FROM ${tenantTable('notifications_log')} WHERE related_id = $1::uuid AND type = 'student_absent_parent' AND channel = 'sms'`, [payload.scheduleId]
    );
    expect(rows.map((row) => row.status)).toContain('skipped_no_active_subscription');
  });
});

// Rafales limitées à 2 requêtes : le pool de test (PG_POOL_MAX=4) est saturé au-delà (500 en rafale de 5-6, voir F2-U5-11).
describe('B6. quotas à la limite (professeurs et staff) : jamais plus que le plan, même en rafale', () => {
  const activeTeachers = async () => Number((await queryTenant<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ${tenantTable('users')} WHERE role = 'teacher' AND is_active = true`))[0]!.n);
  const activeStaff = async () => Number((await queryTenant<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM ${tenantTable('users')} WHERE role::text IN ('secretary', 'staff') AND is_active = true`))[0]!.n);

  it('contrôle : 2 créations de professeurs simultanées pour une seule place libre - une seule réussit', async () => {
    const before = await activeTeachers();
    await queryPublic(`UPDATE public.tenants SET max_users = $2 WHERE id = $1::uuid`, [tenantId, before + 1]);
    const stamp = Date.now();
    const results = await Promise.all(Array.from({ length: 2 }, (_, index) => request().post('/api/v1/teachers').set(directorHeaders).send({
      first_name: 'Rafale', last_name: `Prof${index}`, type: 'vacataire', subjects: ['Maths'], hourly_rate: 4000,
      phone: `22507${String(stamp + index).slice(-8)}`,
    })));
    const seen = JSON.stringify(results.map((response) => `${response.status}:${response.body?.code ?? ''}`));
    expect(results.filter((response) => response.status === 201), seen).toHaveLength(1);
    expect(results.filter((response) => response.status === 403 && response.body.code === 'PLAN_LIMIT_REACHED'), seen).toHaveLength(1);
    expect(await activeTeachers()).toBe(before + 1);
  }, 60_000);

  it('contrôle : réactiver un professeur désactivé quand le plan est plein est refusé (403)', async () => {
    const [teacher] = await queryTenant<{ id: string; user_id: string }>(
      `SELECT t.id::text, t.user_id::text FROM ${tenantTable('teachers')} t
       JOIN ${tenantTable('users')} u ON u.id = t.user_id WHERE u.role = 'teacher' AND u.is_active = true AND t.id <> $1::uuid LIMIT 1`, [getSeedContext().teacherId]
    );
    expect(teacher, 'un professeur de plus que le professeur du jeu de test').toBeDefined();
    await queryTenant(`UPDATE ${tenantTable('users')} SET is_active = false WHERE id = $1::uuid`, [teacher!.user_id]);
    await queryPublic(`UPDATE public.tenants SET max_users = $2 WHERE id = $1::uuid`, [tenantId, await activeTeachers()]);
    const response = await request().put(`/api/v1/teachers/${teacher!.id}`).set(directorHeaders).send({ is_active: true });
    expect(response.status, JSON.stringify(response.body)).toBe(403);
    expect(response.body.code).toBe('PLAN_LIMIT_REACHED');
    await queryTenant(`UPDATE ${tenantTable('users')} SET is_active = true WHERE id = $1::uuid`, [teacher!.user_id]);
  });

  it('contrôle : 2 créations de comptes staff simultanées pour une seule place libre - une seule réussit', async () => {
    const before = await activeStaff();
    await queryPublic(`UPDATE public.tenants SET max_admin_positions = $2 WHERE id = $1::uuid`, [tenantId, before + 1]);
    const stamp = Date.now();
    const results = await Promise.all(Array.from({ length: 2 }, (_, index) => request().post('/api/v1/permissions/users').set(directorHeaders)
      .send({ name: `Staff Rafale ${index}`, email: `rafale.${stamp}.${index}@edutrack.local`, password: 'Initial2026!' })));
    const seen = JSON.stringify(results.map((response) => `${response.status}:${response.body?.code ?? ''}`));
    expect(results.filter((response) => response.status === 201), seen).toHaveLength(1);
    expect(results.filter((response) => response.status === 403 && response.body.code === 'ADMIN_USERS_LIMIT_REACHED'), seen).toHaveLength(1);
    expect(await activeStaff()).toBe(before + 1);
  }, 60_000);

  it('contrôle : le plan abaissé sous l\'effectif ne désactive personne et ferme les créations', async () => {
    const before = await activeTeachers();
    const response = await putPlan({ sms_mode: 'free', max_teachers: 1 });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(await activeTeachers()).toBe(before);
    const created = await request().post('/api/v1/teachers').set(directorHeaders).send({
      first_name: 'Trop', last_name: 'Tard', type: 'vacataire', subjects: ['Maths'], hourly_rate: 4000, phone: `22507${String(Date.now()).slice(-8)}`,
    });
    expect(created.status).toBe(403);
  });
});

describe('B5. second écrivain du quota staff et facturation d\'un essai', () => {
  it('F2-U5-05 : PATCH /permissions/config/limits ne laisse pas l\'historique du plan en retard sur le quota réel', async () => {
    expect((await putPlan({ sms_mode: 'free', max_staff: 5 })).status).toBe(200);
    const response = await request().patch('/api/v1/permissions/config/limits').set(adminHeaders).send({ max_admin_positions: 9 });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const [tenant] = await queryPublic<{ max_admin_positions: number }>(`SELECT max_admin_positions FROM public.tenants WHERE id = $1::uuid`, [tenantId]);
    const [history] = await queryPublic<{ max_staff: number }>(
      `SELECT max_staff FROM public.school_plan_history WHERE tenant_id = $1::uuid ORDER BY effective_from DESC LIMIT 1`, [tenantId]
    );
    expect(history?.max_staff).toBe(tenant!.max_admin_positions); // ROUGE : 5 contre 9
  });

  it('F2-U5-09 : une école en essai gratuit n\'a rien à payer pendant l\'essai (le calendrier démarre à la fin de l\'essai)', async () => {
    const subdomain = `u5-trial-${Date.now()}`;
    const created = await request().post('/api/v1/admin/schools').set(adminHeaders).send({
      name: 'Collège Essai U5', subdomain, city: 'Abidjan', address: 'Cocody, rue de l\'essai',
      teaching_type: 'secondaire', director_name: 'Directrice Essai', director_phone: `225${String(Date.now()).slice(-10)}`,
      active_school_year: '09/2026 - 06/2027', trial_days: 30,
      plan_config: { amount_fcfa: 100_000, billing_cycle: 'monthly', max_teachers: 10, max_staff: 2, sms_mode: 'free' },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const { tenantId: trialTenantId, schoolSchemaName } = created.body as { tenantId: string; schoolSchemaName: string };
    createdTenantSchemas.push(schoolSchemaName);

    const billing = await request().get(`/api/v1/admin/schools/${trialTenantId}/billing`).set(adminHeaders);
    expect(billing.status, JSON.stringify(billing.body)).toBe(200);
    const months = billing.body.months as Array<{ month: string; dueFcfa: number; status: string }>;
    const creationMonth = months.find((month) => month.month === currentMonth);
    expect(creationMonth, 'le mois de création figure au calendrier').toBeDefined();
    expect(creationMonth!.dueFcfa).toBe(0); // ROUGE : 100 000 « dus » dès le mois de création, pendant l'essai
  });

  it('F2-U5-09b : la console ne classe pas en « impayé » une école dont l\'essai n\'est pas terminé', async () => {
    const [trial] = await queryPublic<{ id: string; name: string }>(
      `SELECT id::text, name FROM public.tenants WHERE status = 'trial' AND name = 'Collège Essai U5' ORDER BY created_at DESC LIMIT 1`
    );
    expect(trial, 'école en essai créée par le test précédent').toBeDefined();
    const summary = await request().get('/api/v1/admin/revenue/summary').set(adminHeaders);
    expect(summary.status, JSON.stringify(summary.body).slice(0, 300)).toBe(200);
    const rows = (summary.body.schools ?? summary.body.tenants ?? []) as Array<{ tenantId?: string; school: string; overdueFcfa: number; overdueMonths: number }>;
    const row = rows.find((item) => item.school === 'Collège Essai U5');
    expect(row, JSON.stringify(Object.keys(summary.body))).toBeDefined();
    expect({ overdueFcfa: row!.overdueFcfa, overdueMonths: row!.overdueMonths }).toEqual({ overdueFcfa: 0, overdueMonths: 0 });
  });
});
