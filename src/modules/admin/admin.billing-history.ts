/**
 * Historique de facturation des écoles par année scolaire (console super admin, nov. 2026).
 * - Fiche école > Facturation : années de l'école (table `school_years` de l'école ; à défaut,
 *   années plateforme septembre → août depuis sa création) et récapitulatif d'une année.
 * - Console : chargement groupé des historiques de plan et des paiements de toutes les écoles.
 * Règles de calcul : `shared/utils/school-billing.ts` (une seule source de vérité).
 */
import { sql } from 'drizzle-orm';

import { withTenantSchema, type TenantDb } from '../../shared/database/db.js';
import { getRowsUntyped } from '../../shared/utils/db-helpers.js';
import {
  buildBillingCalendar,
  listPlatformYears,
  monthKeyOf,
  parsePlatformYearKey,
  platformSchoolYear,
  platformYearStartOf,
  platformYearWindow,
  type PlatformSchoolYear,
  type BillingCalendar,
  type BillingPayment,
  type PlanVersion,
} from '../../shared/utils/school-billing.js';
import { SCHOOL_PLAN_NUMBER, type SchoolBillingCycle, type SchoolSmsMode } from '../../shared/utils/school-plan.js';
import { readSchoolPlan } from './admin.school-plan.js';
import {
  AdminModuleError,
  type ConsoleSchoolYear,
  type ConsoleSchoolYearsResult,
  type SchoolBillingYearItem,
  type SchoolBillingYearResult,
  type SchoolBillingYearsResult,
} from './admin.types.js';

type QueryExecutor = Pick<TenantDb, 'execute'>;

export type BillingPaymentDetail = BillingPayment & {
  date: string;
  provider: string;
  reference: string | null;
  status: string;
};

/** Date du jour `AAAA-MM-JJ` (UTC = heure d'Abidjan). */
export const todayIso = (): string => new Date().toISOString().slice(0, 10);

const tenantFilter = (column: string, tenantIds: readonly string[] | null) =>
  tenantIds === null
    ? sql`true`
    : tenantIds.length === 0
      ? sql`false`
      : sql`${sql.identifier(column)} IN (${sql.join(tenantIds.map((id) => sql`${id}::uuid`), sql`, `)})`;

/**
 * Versions du plan par école, triées par prise d'effet. Une école sans historique (école de
 * démonstration, données antérieures à la migration 0124) : son plan actuel depuis sa création.
 */
export const loadPlanHistories = async (
  db: QueryExecutor,
  tenantIds: readonly string[] | null
): Promise<Map<string, PlanVersion[]>> => {
  const historyResult = await db.execute(sql`
    SELECT
      h.tenant_id::text AS tenant_id,
      h.effective_from::text AS effective_from,
      h.amount_per_period_fcfa,
      h.billing_cycle,
      h.monthly_equivalent_fcfa,
      h.max_teachers,
      h.max_staff,
      h.sms_mode,
      h.commission_pct
    FROM public.school_plan_history h
    WHERE ${tenantFilter('tenant_id', tenantIds)}
    ORDER BY h.tenant_id, h.effective_from
  `);
  const histories = new Map<string, PlanVersion[]>();
  for (const row of getRowsUntyped<{
    tenant_id: string;
    effective_from: string;
    amount_per_period_fcfa: number;
    billing_cycle: SchoolBillingCycle;
    monthly_equivalent_fcfa: number;
    max_teachers: number;
    max_staff: number;
    sms_mode: SchoolSmsMode;
    commission_pct: string | number;
  }>(historyResult)) {
    const versions = histories.get(row.tenant_id) ?? [];
    versions.push({
      effectiveFrom: row.effective_from,
      amountFcfa: Number(row.amount_per_period_fcfa),
      billingCycle: row.billing_cycle,
      monthlyEquivalentFcfa: Number(row.monthly_equivalent_fcfa),
      maxTeachers: Number(row.max_teachers),
      maxStaff: Number(row.max_staff),
      smsMode: row.sms_mode,
      commissionPct: Number(row.commission_pct),
    });
    histories.set(row.tenant_id, versions);
  }

  const withoutHistory = await db.execute(sql`
    SELECT t.id::text AS id, t.created_at::date::text AS created_on
    FROM public.tenants t
    WHERE ${tenantFilter('id', tenantIds)}
      AND NOT EXISTS (SELECT 1 FROM public.school_plan_history h WHERE h.tenant_id = t.id)
  `);
  for (const tenant of getRowsUntyped<{ id: string; created_on: string }>(withoutHistory)) {
    const plan = await readSchoolPlan(db, tenant.id);
    histories.set(tenant.id, [{
      effectiveFrom: tenant.created_on,
      amountFcfa: plan.amountFcfa,
      billingCycle: plan.billingCycle,
      monthlyEquivalentFcfa: plan.monthlyEquivalentFcfa,
      maxTeachers: plan.maxTeachers,
      maxStaff: plan.maxStaff,
      smsMode: plan.smsMode,
      commissionPct: plan.commissionPct,
    }]);
  }
  return histories;
};

/** Paiements réussis par école (versements à IvoirEdu, `payment_events`), du plus ancien au plus récent. */
export const loadBillingPayments = async (
  db: QueryExecutor,
  tenantIds: readonly string[] | null
): Promise<Map<string, BillingPaymentDetail[]>> => {
  const result = await db.execute(sql`
    SELECT
      s.tenant_id::text AS tenant_id,
      pe.id::text AS id,
      pe.created_at::text AS date,
      pe.created_at::date::text AS paid_at,
      pe.amount_fcfa,
      pe.provider::text AS provider,
      pe.provider_ref,
      pe.status::text AS status,
      pe.period_from::text AS period_from,
      pe.period_to::text AS period_to
    FROM public.payment_events pe
    INNER JOIN public.subscriptions s ON s.id = pe.subscription_id
    WHERE pe.status = 'success' AND ${tenantFilter('tenant_id', tenantIds)}
    ORDER BY pe.created_at ASC, pe.id ASC
  `);
  const payments = new Map<string, BillingPaymentDetail[]>();
  for (const row of getRowsUntyped<{
    tenant_id: string;
    id: string;
    date: string;
    paid_at: string;
    amount_fcfa: number;
    provider: string;
    provider_ref: string | null;
    status: string;
    period_from: string | null;
    period_to: string | null;
  }>(result)) {
    const list = payments.get(row.tenant_id) ?? [];
    list.push({
      id: row.id,
      date: row.date,
      paidAt: row.paid_at,
      amountFcfa: Number(row.amount_fcfa),
      provider: row.provider,
      reference: row.provider_ref,
      status: row.status,
      periodFrom: row.period_from,
      periodTo: row.period_to,
    });
    payments.set(row.tenant_id, list);
  }
  return payments;
};

/** Paiement daté dans la fenêtre `[startDate, endDate]`. */
export const isPaidWithin = (payment: BillingPayment, startDate: string, endDate: string): boolean =>
  payment.paidAt >= startDate && payment.paidAt <= endDate;

// ── Fiche école > Facturation ─────────────────────────────────────────────────────────────

const readTenant = async (publicDb: QueryExecutor, tenantId: string) => {
  const result = await publicDb.execute(sql`
    SELECT schema_name, created_at::date::text AS created_on FROM public.tenants WHERE id = ${tenantId}::uuid LIMIT 1
  `);
  const tenant = getRowsUntyped<{ schema_name: string; created_on: string }>(result)[0];
  if (!tenant) throw new AdminModuleError('École introuvable', 404, 'TENANT_NOT_FOUND');
  return tenant;
};

/**
 * Années de facturation d'une école : ses années scolaires (la plus récente d'abord), sinon les
 * années plateforme depuis sa création. Année par défaut : l'année active, sinon celle qui
 * contient aujourd'hui, sinon la plus récente. Toute autre année est en lecture seule.
 */
export const getSchoolBillingYears = async (
  publicDb: TenantDb,
  tenantId: string,
  today: string = todayIso()
): Promise<SchoolBillingYearsResult> => {
  const tenant = await readTenant(publicDb, tenantId);
  const schoolYears = await withTenantSchema(tenant.schema_name, async (tenantDb) => {
    const result = await tenantDb.execute(sql`
      SELECT id::text, label, start_date::text, end_date::text, status::text
      FROM school_years
      ORDER BY start_date DESC
    `);
    return getRowsUntyped<{ id: string; label: string; start_date: string; end_date: string; status: 'draft' | 'active' | 'closed' }>(result);
  });

  const years: Array<Omit<SchoolBillingYearItem, 'isReadOnly' | 'isDefault'>> = schoolYears.length > 0
    ? schoolYears.map((year) => ({
        key: year.id, label: year.label, startDate: year.start_date, endDate: year.end_date, status: year.status,
      }))
    : listPlatformYears(tenant.created_on, today).map((year) => ({
        key: year.key,
        label: year.label,
        startDate: year.startDate,
        endDate: year.endDate,
        status: platformYearStartOf(today) === year.startYear ? 'active' : 'closed',
      }));

  const defaultYear = years.find((year) => year.status === 'active')
    ?? years.find((year) => year.startDate <= today && today <= year.endDate)
    ?? years[0];
  return {
    source: schoolYears.length > 0 ? 'school_years' : 'platform',
    defaultKey: defaultYear?.key ?? null,
    years: years.map((year) => ({
      ...year,
      isDefault: year.key === defaultYear?.key,
      isReadOnly: year.key !== defaultYear?.key,
    })),
  };
};

/** Plans en vigueur pendant `[startDate, endDate]`, avec leur date de fin (veille de la version suivante). */
const plansDuring = (versions: readonly PlanVersion[], startDate: string, endDate: string) => {
  const sorted = [...versions].sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom));
  return sorted.flatMap((version, index) => {
    const next = sorted[index + 1];
    const effectiveTo = next ? new Date(Date.parse(`${next.effectiveFrom}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : null;
    const overlaps = version.effectiveFrom <= endDate && (effectiveTo === null || effectiveTo >= startDate);
    return overlaps ? [{ ...version, effectiveTo, planNumber: SCHOOL_PLAN_NUMBER[version.smsMode] }] : [];
  });
};

export const getSchoolBillingYear = async (
  publicDb: TenantDb,
  tenantId: string,
  yearKey: string | undefined,
  today: string = todayIso()
): Promise<SchoolBillingYearResult> => {
  const available = await getSchoolBillingYears(publicDb, tenantId, today);
  const key = yearKey ?? available.defaultKey;
  const year = available.years.find((item) => item.key === key);
  if (!year) throw new AdminModuleError('Année scolaire introuvable pour cette école', 404, 'SCHOOL_YEAR_NOT_FOUND');

  const [histories, paymentsByTenant] = await Promise.all([
    loadPlanHistories(publicDb, [tenantId]),
    loadBillingPayments(publicDb, [tenantId]),
  ]);
  const versions = histories.get(tenantId) ?? [];
  const payments = paymentsByTenant.get(tenantId) ?? [];
  const calendar: BillingCalendar = buildBillingCalendar({
    versions,
    payments,
    fromMonth: monthKeyOf(year.startDate),
    toMonth: monthKeyOf(year.endDate),
    asOfMonth: monthKeyOf(today),
  });

  // Paiements de l'année : versés pendant l'année, ou rattachés à l'un de ses mois.
  const yearPayments = payments
    .filter((payment) => isPaidWithin(payment, year.startDate, year.endDate)
      || (payment.periodFrom !== null && payment.periodTo !== null
        && payment.periodFrom <= year.endDate && payment.periodTo >= year.startDate))
    .reverse();
  const collectedFcfa = payments
    .filter((payment) => isPaidWithin(payment, year.startDate, year.endDate))
    .reduce((sum, payment) => sum + payment.amountFcfa, 0);

  return {
    source: available.source,
    year,
    months: calendar.months,
    totals: { ...calendar.totals, collectedFcfa },
    plans: plansDuring(versions, year.startDate, year.endDate),
    payments: yearPayments.map((payment) => ({
      id: payment.id,
      date: payment.date,
      amountFcfa: payment.amountFcfa,
      provider: payment.provider,
      reference: payment.reference,
      status: payment.status,
      periodFrom: payment.periodFrom,
      periodTo: payment.periodTo,
    })),
  };
};

// ── Console : année plateforme (Revenus écoles, Revenus SMS, tableau de bord) ─────────────

export type ConsoleYearContext = {
  year: PlatformSchoolYear;
  previous: PlatformSchoolYear;
  isCurrent: boolean;
  /** Mois des cartes « ce mois » : mois en cours, ou août pour une année passée. */
  referenceMonth: string;
  window: PlatformYearWindow;
  previousWindow: PlatformYearWindow;
};

type PlatformYearWindow = ReturnType<typeof platformYearWindow>;

/** Année plateforme demandée (par défaut l'année en cours) ; une année future est refusée. */
export const resolveConsoleYear = (schoolYear: string | undefined, today: string = todayIso()): ConsoleYearContext => {
  const currentStart = platformYearStartOf(today);
  const startYear = schoolYear ? parsePlatformYearKey(schoolYear) : currentStart;
  if (startYear === null || startYear > currentStart) {
    throw new AdminModuleError("Cette année scolaire n'a pas encore commencé", 400, 'SCHOOL_YEAR_OUT_OF_RANGE');
  }
  const year = platformSchoolYear(startYear);
  const isCurrent = startYear === currentStart;
  return {
    year,
    previous: platformSchoolYear(startYear - 1),
    isCurrent,
    referenceMonth: isCurrent ? monthKeyOf(today) : year.toMonth,
    window: platformYearWindow(year, today),
    previousWindow: platformYearWindow(year, today, 1),
  };
};

export const toConsoleSchoolYear = (context: ConsoleYearContext): ConsoleSchoolYear => ({
  key: context.year.key,
  label: context.year.label,
  isCurrent: context.isCurrent,
  referenceMonth: context.referenceMonth,
  previousKey: context.previous.key,
});

/** Années plateforme proposées : de la création de la plus ancienne école à l'année en cours. */
export const listConsoleSchoolYears = async (
  publicDb: QueryExecutor,
  today: string = todayIso()
): Promise<ConsoleSchoolYearsResult> => {
  const result = await publicDb.execute(sql`SELECT MIN(created_at)::date::text AS first_on FROM public.tenants`);
  const firstOn = getRowsUntyped<{ first_on: string | null }>(result)[0]?.first_on ?? today;
  const years = listPlatformYears(firstOn, today);
  return { currentKey: years[0]!.key, years: years.map((year) => ({ key: year.key, label: year.label })) };
};

/**
 * Bilan d'une école sur une fenêtre de l'année plateforme : attendu, reste dû et mois non soldés
 * (tous les mois de la fenêtre sont échus), encaissé (paiements datés dans la fenêtre).
 */
export const summarizeBillingWindow = (
  versions: readonly PlanVersion[],
  payments: readonly BillingPayment[],
  window: PlatformYearWindow
): { dueFcfa: number; overdueFcfa: number; overdueMonths: number; collectedFcfa: number } => {
  const calendar = buildBillingCalendar({
    versions, payments, fromMonth: window.fromMonth, toMonth: window.toMonth, asOfMonth: window.toMonth,
  });
  return {
    dueFcfa: calendar.totals.expectedToDateFcfa,
    overdueFcfa: calendar.totals.remainingToDateFcfa,
    overdueMonths: calendar.totals.overdueMonths,
    collectedFcfa: payments
      .filter((payment) => isPaidWithin(payment, window.startDate, window.endDate))
      .reduce((sum, payment) => sum + payment.amountFcfa, 0),
  };
};
