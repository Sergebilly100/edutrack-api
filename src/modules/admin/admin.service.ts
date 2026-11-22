import { randomBytes } from 'node:crypto';

import argon2 from 'argon2';
import { sql, type SQL } from 'drizzle-orm';

import {
  type AdminMetricsResult,
  type CreateSchoolBody,
  type ListTenantsQuery,
  type OpenSchoolYearBody,
  type OpenedSchoolYear,
  type PlanCatalogItem,
  type ListSchoolsQuery,
  type RevenueMetricsResult,
  type RevenueSummaryResult,
  type SchoolDetailsResult,
  type SchoolListResult,
  type SchoolPaymentReminderResult,
  type SchoolUsersResult,
  type SchoolYearStatusResult,
  type SmsDashboardResult,
  type SmsPlatformAuditItem,
  type SmsPlatformConfigResult,
  type SmsProvider,
  type SmsTemplateItem,
  type SmsTemplateType,
  type TeachingType,
  type TenantListItem,
  type TenantListResult,
  type TenantStatsResult,
  type UpdateSchoolDirectorBody,
  type UpdatePlanCatalogBody,
  type UpdateSmsPlatformConfigBody,
  type UpdateSmsTemplateBody,
  type UpdateSchoolConfigBody,
  AdminModuleError,
} from './admin.types.js';
import { DEFAULT_COMMISSION_PCT_AT_ACTIVATION } from '../../shared/constants/commission.js';
import { withTenantSchema, type TenantDb } from '../../shared/database/db.js';
import { CHURN_WINDOW_MS, getCachedTenantChurnIds } from './admin.tenant-churn.js';
import { logger, logSwallowed } from '../../shared/observability/logger.js';
import { createTenantSchema } from '../../shared/database/tenant-init.js';
import { emit } from '../../shared/events/event-bus.js';
import { SubscriptionsRepository } from '../subscriptions/subscriptions.repository.js';
import { invalidateTenantCache } from '../../shared/cache/tenant-cache.js';
import { invalidateTenantStatusCache } from '../../shared/cache/tenant-status.js';
import { processInBatches } from '../../shared/utils/batch-process.js';
import { ensureAdminPublicInfrastructure } from './admin.infrastructure.service.js';

type TenantRow = {
  id: string;
  name: string;
  subdomain: string;
  schema_name: string;
  plan: TenantListItem['plan'];
  status: TenantListItem['status'];
  estimated_mrr_fcfa: number;
  schema_exists?: boolean;
};

type TenantMetricsRow = {
  active_users_48h: number;
  active_teachers: number;
  attendance_rate_7d: number;
  last_attendance_at: Date | null;
};

const EMPTY_TENANT_METRICS: TenantMetricsRow = {
  active_users_48h: 0,
  active_teachers: 0,
  attendance_rate_7d: 0,
  last_attendance_at: null,
};

type TenantStatsHeadRow = {
  dau: number;
  wau: number;
  mau: number;
  sms_sent_30d: number;
};

type AttendanceDailyRow = {
  date: string;
  attendance_rate: number;
  total: number;
};

type TopTeacherRow = {
  teacher_id: string;
  teacher_name: string;
  absence_count: number;
};

type TenantLookupRow = {
  id: string;
  name?: string;
  schema_name: string;
  status: TenantListItem['status'];
};

type SchoolContactRow = {
  name: string;
  phone: string | null;
  email: string | null;
};

type SchoolLookupRow = {
  id: string;
  name: string;
  subdomain: string;
  schema_name: string;
  plan: TenantListItem['plan'];
  status: TenantListItem['status'];
  city: string | null;
  address: string | null;
  teaching_type: TeachingType | null;
  max_admin_positions: number;
  max_users: number;
  max_sms_per_month: number;
  student_label: string | null;
  director_title: string | null;
  can_edit_sms_template: boolean;
  can_export_data: boolean;
  mid_year_onboarding: boolean;
  active_school_year: string | null;
  logo_url: string | null;
  created_at: Date;
  updated_at: Date;
  plan_monthly_price_fcfa: number;
};

type SchoolPlanRow = {
  plan: TenantListItem['plan'];
  count: number;
};

type SchoolRevenueRow = {
  month: string;
  mrr_fcfa: number;
  payments_count: number;
};

type PlanCatalogRow = {
  plan: TenantListItem['plan'];
  monthly_price_fcfa: number;
  max_users: number;
  max_admin_positions: number;
  updated_at: string;
};

type SchoolListRow = {
  id: string;
  name: string;
  city: string | null;
  plan: TenantListItem['plan'];
  status: TenantListItem['status'];
  nb_users: number;
  mrr_fcfa: number;
  last_connection: string | null;
  total_count: number;
};

type RevenueSummaryRow = {
  month: string;
  mrr_fcfa: number;
  collected_fcfa: number;
  new_fcfa: number;
  churn_fcfa: number;
};

type RevenueSchoolRow = {
  tenant_id: string;
  school: string;
  plan: string;
  status: string;
  mrr_fcfa: number;
  plan_price_fcfa: number;
  effective_mrr: number;
  collected_this_year: number;
  overdue_months: number;
  overdue_fcfa: number;
  last_payment_at: string | null;
  last_payment_amount: number;
  payment_mode: string | null;
};

type SmsTemplateRow = {
  id: string;
  tenant_id: string | null;
  type: SmsTemplateType;
  message_template: string;
  variables: string[] | null;
  updated_at: Date | string;
};

type SmsStatsBySchoolRow = {
  tenant_id: string;
  school: string;
  sent: number;
  quota: number;
  used_pct: number;
};

type SchoolSmsFeatureConfigResult = {
  is_enabled: boolean;
  commission_pct: number;
  sms_cap_per_student: number;
  monetize_parent_alerts: boolean;
  use_real_hours: boolean;
  geo_check_enabled: boolean;
};

type SmsHistoryRow = {
  id: string;
  tenant_id: string;
  date: string;
  school: string;
  type: string;
  recipient_phone: string;
  status: string;
  message: string;
};

type SmsPlatformConfigRow = {
  sms_provider: SmsProvider | null;
  sms_api_base_url: string | null;
  sms_api_key_last4: string | null;
  sms_api_key_updated_at: string | null;
  sms_sender_id: string | null;
  sms_fallback_sender_id: string | null;
  sms_default_country_code: string | null;
  sms_alert_quota_threshold_pct: number | null;
  sms_alert_failure_threshold_count: number | null;
  sms_alert_email: string | null;
  sms_maintenance_mode: boolean | null;
  sms_maintenance_message: string | null;
  updated_at: string | null;
};

type SmsPlatformAuditRow = {
  id: string;
  action: string;
  admin_id: string | null;
  created_at: string;
  details: unknown;
};

type SchoolUserRow = {
  id: string;
  role: string;
  name: string;
  phone: string | null;
  email: string | null;
  username: string | null;
  positions: string[] | null;
  last_login_at: string | null;
  is_active: boolean;
};

type SchoolDirectorUpdateRow = {
  id: string;
  role: string;
  name: string;
  phone: string | null;
  email: string | null;
  last_login_at: string | null;
  is_active: boolean;
};

type DirectorInsertRow = { id: string };

const SCHEMA_NAME_REGEX = /^[a-z][a-z0-9_]{2,63}$/;
const TENANT_METRICS_CONCURRENCY = 10;
export { ensureAdminPublicInfrastructure };

const getRows = <T>(result: unknown): T[] => {
  if (typeof result !== 'object' || result === null || !('rows' in result)) {
    return [];
  }

  const rows = (result as { rows: T[] }).rows;
  return Array.isArray(rows) ? rows : [];
};

const quoteIdentifier = (identifier: string): string => {
  if (!SCHEMA_NAME_REGEX.test(identifier)) {
    throw new Error('Invalid schema name');
  }

  return `"${identifier}"`;
};

const toSchemaName = (subdomain: string): string => {
  const normalized = subdomain.replace(/-/g, '_').toLowerCase();
  const schemaName = `school_${normalized}`;

  if (!SCHEMA_NAME_REGEX.test(schemaName)) {
    throw new Error('Invalid generated schema name');
  }

  return schemaName;
};

const generateDirectorInitialPassword = (): string => randomBytes(8).toString('hex');

const addDays = (date: Date, days: number): Date => {
  const copy = new Date(date);
  copy.setUTCDate(copy.getUTCDate() + days);
  return copy;
};

const addMonths = (date: Date, months: number): Date => {
  const copy = new Date(date);
  copy.setUTCMonth(copy.getUTCMonth() + months);
  return copy;
};

const parseNumeric = (value: unknown): number => {
  if (typeof value === 'number') {
    return value;
  }

  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  return 0;
};

const toPgTextArrayLiteral = (values: readonly string[]): string => {
  if (values.length === 0) {
    return '{}';
  }

  const escaped = values.map((value) => {
    const sanitized = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${sanitized}"`;
  });

  return `{${escaped.join(',')}}`;
};

const toTextArraySql = (values: readonly string[]) =>
  sql`CAST(${toPgTextArrayLiteral(values)} AS text[])`;

const maskPhone = (phone: string): string => {
  if (phone.length <= 5) {
    return phone;
  }
  return `${phone.slice(0, 3)}XXXX${phone.slice(-3)}`;
};

const formatDateTime = (value: Date | string | null): string | null => {
  if (!value) {
    return null;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
};

const toRecord = (value: unknown): Record<string, unknown> => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
};

const mapWithConcurrency = async <TInput, TOutput>(
  items: TInput[],
  concurrency: number,
  worker: (item: TInput) => Promise<TOutput>
): Promise<TOutput[]> => {
  if (items.length === 0) {
    return [];
  }

  const boundedConcurrency = Math.max(1, Math.min(concurrency, items.length));
  const results: TOutput[] = new Array(items.length);
  let index = 0;

  const runWorker = async (): Promise<void> => {
    while (index < items.length) {
      const currentIndex = index;
      index += 1;
      results[currentIndex] = await worker(items[currentIndex]);
    }
  };

  await Promise.all(
    Array.from({ length: boundedConcurrency }, () => runWorker())
  );

  return results;
};

const getTenantOverviewMetrics = async (
  publicDb: TenantDb,
  schemaName: string
): Promise<TenantMetricsRow> => {
  const schema = quoteIdentifier(schemaName);

  const metricsResult = await publicDb.execute<TenantMetricsRow>(sql.raw(`
    SELECT
      (SELECT COUNT(*)::int
       FROM ${schema}.users u
       WHERE u.is_active = true
         AND u.last_login_at >= NOW() - INTERVAL '48 hours') AS active_users_48h,
      (SELECT COUNT(*)::int
       FROM ${schema}.teachers t
       JOIN ${schema}.users u ON u.id = t.user_id
       WHERE u.is_active = true) AS active_teachers,
      (SELECT COALESCE(
         ROUND(
           100.0 * SUM(CASE WHEN a.status IN ('present', 'late', 'excused') THEN 1 ELSE 0 END)::numeric
           / NULLIF(COUNT(*), 0),
           2
         ),
         0
       )
       FROM ${schema}.attendances_teacher a
       WHERE a.date >= CURRENT_DATE - INTERVAL '6 days') AS attendance_rate_7d,
      (SELECT MAX(COALESCE(a.checked_in_at, a.created_at))
       FROM ${schema}.attendances_teacher a) AS last_attendance_at
  `));

  const [metrics] = getRows<TenantMetricsRow>(metricsResult);

  return {
    active_users_48h: parseNumeric(metrics?.active_users_48h),
    active_teachers: parseNumeric(metrics?.active_teachers),
    attendance_rate_7d: parseNumeric(metrics?.attendance_rate_7d),
    last_attendance_at: metrics?.last_attendance_at ? new Date(metrics.last_attendance_at) : null,
  };
};

// ────────────────────────────────────────────────────────────────────────
// SECTION - TENANTS (CRUD, stats)
// ────────────────────────────────────────────────────────────────────────

/**
 * Écoles à risque (aucun pointage depuis 7 jours, ou schéma absent / illisible). Requête légère
 * par école (un seul MAX), au plus une fois par fenêtre de cache (`admin.tenant-churn.ts`).
 */
const computeTenantChurnIds = async (publicDb: TenantDb): Promise<string[]> => {
  const tenantsResult = await publicDb.execute<{ id: string; schema_name: string; schema_exists: boolean }>(sql`
    SELECT
      t.id::text AS id,
      t.schema_name,
      EXISTS (
        SELECT 1 FROM information_schema.schemata sc WHERE sc.schema_name = t.schema_name
      ) AS schema_exists
    FROM public.tenants t
  `);
  const tenants = getRows<{ id: string; schema_name: string; schema_exists: boolean }>(tenantsResult);
  const threshold = Date.now() - CHURN_WINDOW_MS;

  const flags = await mapWithConcurrency(tenants, TENANT_METRICS_CONCURRENCY, async (tenant) => {
    if (tenant.schema_exists === false) return true;
    try {
      quoteIdentifier(tenant.schema_name); // valide le nom de schéma (lève sinon)
      const result = await publicDb.execute<{ last_attendance_at: Date | string | null }>(sql`
        SELECT MAX(COALESCE(a.checked_in_at, a.created_at)) AS last_attendance_at
        FROM ${sql.identifier(tenant.schema_name)}.attendances_teacher a
      `);
      const last = getRows<{ last_attendance_at: Date | string | null }>(result)[0]?.last_attendance_at;
      if (!last) return true;
      return new Date(last).getTime() < threshold;
    } catch (error) {
      logger.warn(
        { schemaName: tenant.schema_name, err: error instanceof Error ? error.message : String(error) },
        '[admin] churn index unavailable for tenant'
      );
      return true;
    }
  });

  return tenants.filter((_, index) => flags[index]).map((tenant) => tenant.id);
};

export const listTenants = async (
  publicDb: TenantDb,
  query: ListTenantsQuery
): Promise<TenantListResult> => {
  // Audit F-T4-05 : filtre, tri et pagination en SQL ; métriques détaillées seulement pour la page.
  const atRiskCsv = (await getCachedTenantChurnIds(() => computeTenantChurnIds(publicDb))).join(',');
  const atRisk = sql`t.id = ANY(string_to_array(${atRiskCsv}::text, ',')::uuid[])`;

  const conditions: SQL[] = [];
  if (query.plan) conditions.push(sql`t.plan = ${query.plan}`);
  if (query.status) conditions.push(sql`t.status = ${query.status}`);
  if (typeof query.churnRisk === 'boolean') {
    conditions.push(query.churnRisk ? atRisk : sql`NOT (${atRisk})`);
  }
  const where = conditions.length > 0 ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``;

  const mrrByTenant = sql`
    LEFT JOIN (
      SELECT tenant_id, SUM(mrr_fcfa)::int AS estimated_mrr_fcfa
      FROM public.subscriptions
      WHERE status IN ('active', 'past_due')
      GROUP BY tenant_id
    ) s ON s.tenant_id = t.id
  `;

  // Résumé : toutes les écoles, quels que soient la page et les filtres.
  const summaryResult = await publicDb.execute<{
    active_tenants: number;
    trial_tenants: number;
    churn_risk_tenants: number;
    total_mrr: number;
  }>(sql`
    SELECT
      COUNT(*) FILTER (WHERE t.status = 'active')::int AS active_tenants,
      COUNT(*) FILTER (WHERE t.status = 'trial')::int AS trial_tenants,
      COUNT(*) FILTER (WHERE ${atRisk})::int AS churn_risk_tenants,
      COALESCE(SUM(COALESCE(s.estimated_mrr_fcfa, 0)), 0)::bigint AS total_mrr
    FROM public.tenants t
    ${mrrByTenant}
  `);
  const summaryRow = getRows<{
    active_tenants: number;
    trial_tenants: number;
    churn_risk_tenants: number;
    total_mrr: number;
  }>(summaryResult)[0];

  const countResult = await publicDb.execute<{ total: number }>(sql`
    SELECT COUNT(*)::int AS total FROM public.tenants t ${where}
  `);
  const total = parseNumeric(getRows<{ total: number }>(countResult)[0]?.total);

  const page = query.page;
  const limit = query.limit;
  const offset = (page - 1) * limit;

  const tenantsResult = await publicDb.execute<TenantRow>(sql`
    SELECT
      t.id,
      t.name,
      t.subdomain,
      t.schema_name,
      t.plan,
      t.status,
      COALESCE(s.estimated_mrr_fcfa, 0) AS estimated_mrr_fcfa,
      EXISTS (
        SELECT 1 FROM information_schema.schemata sc WHERE sc.schema_name = t.schema_name
      ) AS schema_exists
    FROM public.tenants t
    ${mrrByTenant}
    ${where}
    ORDER BY t.created_at DESC, t.id
    LIMIT ${limit}::int OFFSET ${offset}::int
  `);

  const tenantRows = getRows<TenantRow>(tenantsResult);

  const tenants = await mapWithConcurrency(
    tenantRows,
    TENANT_METRICS_CONCURRENCY,
    async (tenant) => {
      // Audit F-T4-04 : une école orpheline (schéma absent) ou une requête en
      // échec ne doit plus faire tomber toute la liste.
      const loadedMetrics = tenant.schema_exists === false
        ? null
        : await getTenantOverviewMetrics(publicDb, tenant.schema_name).catch((error: unknown) => {
            logger.warn(
              { schemaName: tenant.schema_name, err: error instanceof Error ? error.message : String(error) },
              '[admin] tenant metrics unavailable'
            );
            return null;
          });
      const metrics: TenantMetricsRow = loadedMetrics ?? EMPTY_TENANT_METRICS;
      const lastAttendanceAt = formatDateTime(metrics.last_attendance_at);

      return {
        id: tenant.id,
        name: tenant.name,
        subdomain: tenant.subdomain,
        schemaName: tenant.schema_name,
        plan: tenant.plan,
        status: tenant.status,
        activeUsers48h: metrics.active_users_48h,
        activeTeachers: metrics.active_teachers,
        attendanceRate7d: Number(metrics.attendance_rate_7d.toFixed(2)),
        lastAttendanceAt,
        estimatedMrrFcfa: parseNumeric(tenant.estimated_mrr_fcfa),
        churnRisk:
          !metrics.last_attendance_at ||
          metrics.last_attendance_at.getTime() < Date.now() - CHURN_WINDOW_MS,
        metricsUnavailable: loadedMetrics === null,
      } satisfies TenantListItem;
    }
  );

  return {
    tenants,
    summary: {
      activeTenants: parseNumeric(summaryRow?.active_tenants),
      trialTenants: parseNumeric(summaryRow?.trial_tenants),
      totalMrrFcfa: parseNumeric(summaryRow?.total_mrr),
      churnRiskTenants: parseNumeric(summaryRow?.churn_risk_tenants),
    },
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
  };
};

const getTenantById = async (publicDb: TenantDb, tenantId: string): Promise<TenantLookupRow> => {
  const result = await publicDb.execute<TenantLookupRow>(sql`
    SELECT id, name, schema_name, status
    FROM public.tenants
    WHERE id = ${tenantId}
    LIMIT 1
  `);

  const tenant = getRows<TenantLookupRow>(result)[0];
  if (!tenant) {
    throw new Error('Tenant not found');
  }

  return tenant;
};

export const getTenantStats = async (
  publicDb: TenantDb,
  tenantId: string
): Promise<TenantStatsResult> => {
  const tenant = await getTenantById(publicDb, tenantId);

  const statsHead = await withTenantSchema(tenant.schema_name, async (tenantDb) => {
    const result = await tenantDb.execute<TenantStatsHeadRow>(sql`
      SELECT
        COUNT(*) FILTER (WHERE u.is_active = true AND u.last_login_at >= NOW() - INTERVAL '24 hours')::int AS dau,
        COUNT(*) FILTER (WHERE u.is_active = true AND u.last_login_at >= NOW() - INTERVAL '7 days')::int AS wau,
        COUNT(*) FILTER (WHERE u.is_active = true AND u.last_login_at >= NOW() - INTERVAL '30 days')::int AS mau,
        (
          SELECT COUNT(*)::int
          FROM notifications_log n
          WHERE n.status IN ('sent', 'delivered')
            AND n.created_at >= NOW() - INTERVAL '30 days'
        ) AS sms_sent_30d
      FROM users u
    `);

    return getRows<TenantStatsHeadRow>(result)[0];
  });

  const attendanceRateByDay = await withTenantSchema(tenant.schema_name, async (tenantDb) => {
    const result = await tenantDb.execute<AttendanceDailyRow>(sql`
      WITH daily AS (
        SELECT
          a.date,
          COUNT(*)::int AS total,
          SUM(CASE WHEN a.status IN ('present', 'late', 'excused') THEN 1 ELSE 0 END)::int AS present_like
        FROM attendances_teacher a
        WHERE a.date >= CURRENT_DATE - INTERVAL '29 days'
        GROUP BY a.date
      )
      SELECT
        to_char(d.date::date, 'YYYY-MM-DD') AS date,
        COALESCE(ROUND((100.0 * d.present_like / NULLIF(d.total, 0))::numeric, 2), 0) AS attendance_rate,
        d.total
      FROM daily d
      ORDER BY d.date ASC
    `);

    return getRows<AttendanceDailyRow>(result).map((row) => ({
      date: row.date,
      attendanceRate: Number(parseNumeric(row.attendance_rate).toFixed(2)),
      total: parseNumeric(row.total),
    }));
  });

  const topTeachersByAbsence = await withTenantSchema(tenant.schema_name, async (tenantDb) => {
    const result = await tenantDb.execute<TopTeacherRow>(sql`
      SELECT
        t.id AS teacher_id,
        u.name AS teacher_name,
        COUNT(*)::int AS absence_count
      FROM attendances_teacher a
      JOIN teachers t ON t.id = a.teacher_id
      JOIN users u ON u.id = t.user_id
      WHERE a.date >= CURRENT_DATE - INTERVAL '29 days'
        AND a.status = 'absent'
      GROUP BY t.id, u.name
      ORDER BY absence_count DESC, u.name ASC
      LIMIT 5
    `);

    return getRows<TopTeacherRow>(result).map((row) => ({
      teacherId: row.teacher_id,
      teacherName: row.teacher_name,
      absenceCount: parseNumeric(row.absence_count),
    }));
  });

  return {
    tenantId,
    dau: parseNumeric(statsHead?.dau),
    wau: parseNumeric(statsHead?.wau),
    mau: parseNumeric(statsHead?.mau),
    smsSent30d: parseNumeric(statsHead?.sms_sent_30d),
    attendanceRateByDay,
    topTeachersByAbsence,
  };
};

type SchoolUsageMetrics = {
  nbUsers: number;
  lastConnection: string | null;
  activeUsers7d: number;
  teachersCount: number;
  studentsCount: number;
  attendanceRecords30d: number;
};

type SchoolSubscriptionSnapshot = {
  mrrFcfa: number;
  subscriptionStartedAt: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  billingCycle: 'monthly' | 'annual' | null;
  paidCurrentPeriodFcfa: number;
  remainingCurrentPeriodFcfa: number;
  nextDueDate: string | null;
};

const getSchoolUsageMetrics = async (
  publicDb: TenantDb,
  schemaName: string
): Promise<SchoolUsageMetrics> => {
  const schema = quoteIdentifier(schemaName);
  try {
    const result = await publicDb.execute<{
      nb_users: number;
      last_connection: Date | null;
      active_users_7d: number;
      teachers_count: number;
      students_count: number;
      attendance_records_30d: number;
    }>(sql.raw(`
      SELECT
        (SELECT COUNT(*)::int FROM ${schema}.users) AS nb_users,
        (SELECT MAX(last_login_at) FROM ${schema}.users) AS last_connection,
        (SELECT COUNT(*)::int FROM ${schema}.users WHERE last_login_at >= NOW() - INTERVAL '7 days') AS active_users_7d,
        (SELECT COUNT(*)::int FROM ${schema}.teachers) AS teachers_count,
        (SELECT COUNT(*)::int FROM ${schema}.students) AS students_count,
        (SELECT COUNT(*)::int FROM ${schema}.attendances_teacher WHERE date >= CURRENT_DATE - INTERVAL '29 days') AS attendance_records_30d
    `));

    const [row] = getRows<{
      nb_users: number;
      last_connection: Date | null;
      active_users_7d: number;
      teachers_count: number;
      students_count: number;
      attendance_records_30d: number;
    }>(result);

    return {
      nbUsers: parseNumeric(row?.nb_users),
      lastConnection: formatDateTime(row?.last_connection ?? null),
      activeUsers7d: parseNumeric(row?.active_users_7d),
      teachersCount: parseNumeric(row?.teachers_count),
      studentsCount: parseNumeric(row?.students_count),
      attendanceRecords30d: parseNumeric(row?.attendance_records_30d),
    };
  } catch (error) {
    logSwallowed('admin.tenant-metrics', error);
    // Keep admin school listing resilient when a tenant schema is partially provisioned or corrupted.
    return {
      nbUsers: 0,
      lastConnection: null,
      activeUsers7d: 0,
      teachersCount: 0,
      studentsCount: 0,
      attendanceRecords30d: 0,
    };
  }
};

const getSchoolConnectionHistory30d = async (
  publicDb: TenantDb,
  schemaName: string
): Promise<Array<{ date: string; uniqueUsers: number }>> => {
  const schema = quoteIdentifier(schemaName);
  try {
    const result = await publicDb.execute<{ date: string; unique_users: number }>(sql.raw(`
      SELECT
        to_char(date_trunc('day', u.last_login_at), 'YYYY-MM-DD') AS date,
        COUNT(DISTINCT u.id)::int AS unique_users
      FROM ${schema}.users u
      WHERE u.last_login_at >= NOW() - INTERVAL '30 days'
      GROUP BY 1
      ORDER BY 1 ASC
    `));

    return getRows<{ date: string; unique_users: number }>(result).map((row) => ({
      date: row.date,
      uniqueUsers: parseNumeric(row.unique_users),
    }));
  } catch (error) {
    logSwallowed('admin.daily-active-users', error);
    return [];
  }
};

const getSchoolLastPaymentReminderAt = async (
  publicDb: TenantDb,
  schemaName: string
): Promise<string | null> => {
  const schema = quoteIdentifier(schemaName);
  try {
    const result = await publicDb.execute<{ sent_at: string | null; created_at: string | null }>(
      sql.raw(`
        SELECT sent_at::text, created_at::text
        FROM ${schema}.notifications_log
        WHERE type = 'payment_reminder'
        ORDER BY COALESCE(sent_at, created_at) DESC
        LIMIT 1
      `)
    );

    const row = getRows<{ sent_at: string | null; created_at: string | null }>(result)[0];
    return row?.sent_at ?? row?.created_at ?? null;
  } catch (error) {
    logSwallowed('admin.last-payment-reminder', error);
    return null;
  }
};

const getSchoolContactForPaymentReminder = async (
  publicDb: TenantDb,
  schemaName: string
): Promise<SchoolContactRow | null> => {
  return withTenantSchema(schemaName, async (tenantDb) => {
    const directorResult = await tenantDb.execute<SchoolContactRow>(sql`
      SELECT name, phone, email
      FROM users
      WHERE is_active = true
        AND role = 'director'
      ORDER BY created_at ASC
      LIMIT 1
    `);

    const director = getRows<SchoolContactRow>(directorResult)[0];
    if (director?.phone) {
      return director;
    }

    const staffResult = await tenantDb.execute<SchoolContactRow>(sql`
      SELECT name, phone, email
      FROM users
      WHERE is_active = true
        AND role = 'staff'
        AND (phone IS NOT NULL OR email IS NOT NULL)
      ORDER BY created_at ASC
      LIMIT 1
    `);

    const staff = getRows<SchoolContactRow>(staffResult)[0];
    return staff ?? director ?? null;
  });
};

const getTenantDauLast7d = async (
  publicDb: TenantDb,
  schemaName: string
): Promise<Array<{ date: string; uniqueUsers: number }>> => {
  const schema = quoteIdentifier(schemaName);
  try {
    const result = await publicDb.execute<{ date: string; unique_users: number }>(sql.raw(`
      SELECT
        to_char(date_trunc('day', u.last_login_at), 'YYYY-MM-DD') AS date,
        COUNT(DISTINCT u.id)::int AS unique_users
      FROM ${schema}.users u
      WHERE u.last_login_at >= CURRENT_DATE - INTERVAL '6 days'
      GROUP BY 1
      ORDER BY 1 ASC
    `));

    return getRows<{ date: string; unique_users: number }>(result).map((row) => ({
      date: row.date,
      uniqueUsers: parseNumeric(row.unique_users),
    }));
  } catch (error) {
    logSwallowed('admin.daily-active-users', error);
    return [];
  }
};

const getSchoolSubscriptionSnapshot = async (
  publicDb: TenantDb,
  tenantId: string
): Promise<SchoolSubscriptionSnapshot> => {
  const result = await publicDb.execute<{
    mrr_fcfa: number;
    subscription_started_at: string | null;
    current_period_start: string | null;
    current_period_end: string | null;
    billing_cycle: 'monthly' | 'annual' | null;
    next_due_date: string | null;
    paid_current_period_fcfa: number;
  }>(sql`
    SELECT
      COALESCE(s.mrr_fcfa, 0)::int AS mrr_fcfa,
      s.created_at::text AS subscription_started_at,
      s.current_period_start::text AS current_period_start,
      s.current_period_end::text AS current_period_end,
      s.billing_cycle::text AS billing_cycle,
      s.current_period_end::text AS next_due_date,
      COALESCE((
        SELECT SUM(pe.amount_fcfa)::int
        FROM public.payment_events pe
        WHERE pe.subscription_id = s.id
          AND pe.status = 'success'
          AND pe.created_at >= s.current_period_start
          AND pe.created_at < (s.current_period_end + INTERVAL '1 day')
      ), 0)::int AS paid_current_period_fcfa
    FROM public.subscriptions s
    WHERE s.tenant_id = ${tenantId}
    ORDER BY s.created_at DESC
    LIMIT 1
  `);

  const row = getRows<{
    mrr_fcfa: number;
    subscription_started_at: string | null;
    current_period_start: string | null;
    current_period_end: string | null;
    billing_cycle: 'monthly' | 'annual' | null;
    next_due_date: string | null;
    paid_current_period_fcfa: number;
  }>(result)[0];
  const mrr = parseNumeric(row?.mrr_fcfa);
  const paidCurrentPeriodFcfa = parseNumeric(row?.paid_current_period_fcfa);
  return {
    mrrFcfa: mrr,
    subscriptionStartedAt: row?.subscription_started_at ?? null,
    currentPeriodStart: row?.current_period_start ?? null,
    currentPeriodEnd: row?.current_period_end ?? null,
    billingCycle: row?.billing_cycle ?? null,
    paidCurrentPeriodFcfa,
    remainingCurrentPeriodFcfa: Math.max(0, mrr - paidCurrentPeriodFcfa),
    nextDueDate: row?.next_due_date ?? null,
  };
};

// ────────────────────────────────────────────────────────────────────────
// SECTION - SCHOOLS (CRUD, users, config)
// ────────────────────────────────────────────────────────────────────────

/** Supprime un schéma d'école créé par l'appel en cours (échec de création, audit F-T7-35). */
const dropCreatedSchema = async (publicDb: TenantDb, schemaName: string): Promise<void> => {
  try {
    await publicDb.execute(sql.raw(`DROP SCHEMA IF EXISTS ${quoteIdentifier(schemaName)} CASCADE`));
  } catch (error) {
    logger.error({ err: error, schemaName }, '[admin] schéma de l\'école non supprimé après échec de création');
  }
};

export const createSchool = async (
  publicDb: TenantDb,
  payload: CreateSchoolBody
): Promise<{
  tenantId: string;
  schoolSchemaName: string;
  directorCredentials: {
    userId: string;
    name: string;
    phone: string;
    email: string | null;
    password: string;
  };
}> => {
  // Garantit que public.plan_catalog (et le reste de l'infra admin) existe avant
  // toute lecture/écriture. Sans cet appel, la création d'école échoue avec
  // "relation public.plan_catalog does not exist" tant qu'aucun autre endpoint
  // (updateSchoolConfig, activateSchoolSmsFeature, etc.) n'a été appelé au moins
  // une fois pour initialiser ces tables.
  await ensureAdminPublicInfrastructure(publicDb);

  const schemaName = toSchemaName(payload.subdomain);
  const directorPassword = generateDirectorInitialPassword();
  const passwordHash = await argon2.hash(directorPassword);

  // Audit F-T7-35 : un sous-domaine déjà pris est refusé AVANT toute écriture,
  // et le schéma est créé de façon exclusive (jamais de migrations ni de salles
  // par défaut rejouées sur une école existante).
  const subdomainTaken = () => new AdminModuleError(
    `Le sous-domaine « ${payload.subdomain} » est déjà utilisé par une autre école.`, 409, 'SUBDOMAIN_TAKEN'
  );
  const existing = await publicDb.execute<{ taken: boolean }>(sql`
    SELECT (
      EXISTS (SELECT 1 FROM public.tenants WHERE subdomain = ${payload.subdomain} OR schema_name = ${schemaName})
      OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = ${schemaName})
    ) AS taken
  `);
  if (getRows<{ taken: boolean }>(existing)[0]?.taken) throw subdomainTaken();

  try {
    await createTenantSchema(schemaName, { mustNotExist: true });
  } catch (error) {
    const pgError = error as { code?: string; cause?: { code?: string } };
    if ((pgError.code ?? pgError.cause?.code) === '42P06') throw subdomainTaken();
    // Schéma créé par cet appel mais migrations en échec : on ne laisse pas d'orphelin.
    await dropCreatedSchema(publicDb, schemaName);
    throw error;
  }

  const now = new Date();
  const trialEndsAt = payload.trial_days > 0 ? addDays(now, payload.trial_days) : null;
  const tenantStatus = payload.trial_days > 0 ? 'trial' : 'active';
  const subscriptionPeriodStart = trialEndsAt ?? now;
  const subscriptionPeriodEnd = addMonths(subscriptionPeriodStart, 1);

  const planRow = await publicDb.execute<{ max_users: number; max_admin_positions: number }>(sql`
    SELECT max_users, max_admin_positions
    FROM public.plan_catalog
    WHERE plan = ${payload.plan}
    LIMIT 1
  `);
  const planConfig = getRows<{ max_users: number; max_admin_positions: number }>(planRow)[0] ?? {
    max_users: 10,
    max_admin_positions: 5,
  };

  let tenantId: string | null = null;
  try {
    const tenantResult = await publicDb.execute<TenantLookupRow>(sql`
      INSERT INTO public.tenants (
        name,
        subdomain,
        schema_name,
        plan,
        status,
        city,
        address,
        teaching_type,
        max_admin_positions,
        max_users,
        active_school_year,
        mid_year_onboarding,
        trial_ends_at
      )
      VALUES (
        ${payload.name},
        ${payload.subdomain},
        ${schemaName},
        ${payload.plan},
        ${tenantStatus}::tenant_status,
        ${payload.city},
        ${payload.address},
        ${payload.teaching_type},
        ${planConfig.max_admin_positions},
        ${planConfig.max_users},
        ${payload.active_school_year},
        ${payload.midYearOnboarding},
        ${trialEndsAt}
      )
      RETURNING id, schema_name
    `);

    const tenant = getRows<TenantLookupRow>(tenantResult)[0];
    if (!tenant) {
      throw new Error('Unable to create tenant');
    }
    tenantId = tenant.id;

    const directorResult = await withTenantSchema(schemaName, async (tenantDb) => {
      const directorInsert = await tenantDb.execute<DirectorInsertRow>(sql`
        INSERT INTO users (role, name, phone, email, password_hash, is_active, must_change_password)
        VALUES (
          'director',
          ${payload.director_name},
          ${payload.director_phone},
          ${payload.director_email ?? null},
          ${passwordHash},
          true,
          -- Audit F-T7-36 : mot de passe initial communiqué par la plateforme.
          true
        )
        RETURNING id
      `);

      const director = getRows<DirectorInsertRow>(directorInsert)[0];
      if (!director) {
        throw new Error('Unable to create tenant director');
      }

      return director;
    });

    await publicDb.execute(sql`
      INSERT INTO public.subscriptions (
        tenant_id,
        status,
        mrr_fcfa,
        billing_cycle,
        current_period_start,
        current_period_end
      )
      VALUES (
        ${tenant.id},
        'active',
        0,
        'monthly',
        ${subscriptionPeriodStart},
        ${subscriptionPeriodEnd}
      )
    `);

    await ensureSchoolSmsFeatureMonetizationColumn(publicDb);
    await publicDb.execute(sql`
      INSERT INTO public.school_sms_features (
        tenant_id,
        is_enabled,
        commission_pct,
        sms_cap_per_student,
        monetize_parent_alerts,
        updated_at
      )
      VALUES (
        ${tenant.id},
        false,
        0,
        60,
        ${payload.monetizeParentAlerts},
        NOW()
      )
      ON CONFLICT (tenant_id)
      DO UPDATE SET
        monetize_parent_alerts = EXCLUDED.monetize_parent_alerts,
        updated_at = NOW()
    `);

    await invalidateTenantCache({ subdomain: payload.subdomain, schemaName });

    return {
      tenantId: tenant.id,
      schoolSchemaName: schemaName,
      directorCredentials: {
        userId: directorResult.id,
        name: payload.director_name,
        phone: payload.director_phone,
        email: payload.director_email ?? null,
        password: directorPassword,
      },
    };
  } catch (error) {
    // Audit F-T7-35 : aucune école à moitié créée (ligne publique ni schéma orphelin).
    if (tenantId) {
      await publicDb.execute(sql`DELETE FROM public.school_sms_features WHERE tenant_id = ${tenantId}::uuid`);
      await publicDb.execute(sql`DELETE FROM public.subscriptions WHERE tenant_id = ${tenantId}::uuid`);
      await publicDb.execute(sql`DELETE FROM public.admin_access_log WHERE tenant_id = ${tenantId}::uuid`);
      await publicDb.execute(sql`DELETE FROM public.tenants WHERE id = ${tenantId}::uuid`);
    }
    await dropCreatedSchema(publicDb, schemaName);
    const pgError = error as { code?: string; cause?: { code?: string; constraint?: string } };
    if ((pgError.code ?? pgError.cause?.code) === '23505' && !pgError.cause?.constraint?.startsWith('users_')) {
      throw subdomainTaken();
    }
    throw error;
  }
};

export const listSchools = async (
  publicDb: TenantDb,
  query: ListSchoolsQuery
): Promise<SchoolListResult> => {
  const page = query.page;
  const limit = query.limit;
  const offset = (page - 1) * limit;
  const plan = query.plan ?? null;
  const status = query.status ?? null;
  const search = query.search?.trim() ? query.search.trim() : null;

  const result = await publicDb.execute<SchoolListRow>(sql`
    WITH total AS (
      SELECT COUNT(*)::int AS cnt
      FROM public.tenants t
      WHERE (${plan}::text IS NULL OR t.plan::text = ${plan})
        AND (${status}::text IS NULL OR t.status::text = ${status})
        AND (${search}::text IS NULL OR t.name ILIKE '%' || ${search} || '%')
    )
    SELECT
      t.id,
      t.name,
      t.city,
      t.plan,
      t.status,
      0::int AS nb_users,
      COALESCE(s.mrr_fcfa, 0)::int AS mrr_fcfa,
      t.updated_at::text AS last_connection,
      total.cnt AS total_count
    FROM public.tenants t
    LEFT JOIN LATERAL (
      SELECT mrr_fcfa
      FROM public.subscriptions
      WHERE tenant_id = t.id
        AND status IN ('active', 'past_due')
      ORDER BY created_at DESC
      LIMIT 1
    ) s ON true
    CROSS JOIN total
    WHERE (${plan}::text IS NULL OR t.plan::text = ${plan})
      AND (${status}::text IS NULL OR t.status::text = ${status})
      AND (${search}::text IS NULL OR t.name ILIKE '%' || ${search} || '%')
    ORDER BY t.created_at DESC
    LIMIT ${limit} OFFSET ${offset}
  `);

  const rows = getRows<SchoolListRow>(result);
  const total = rows[0]?.total_count ?? 0;

  return {
    schools: rows.map((row) => ({
      tenantId: row.id,
      name: row.name,
      city: row.city,
      plan: row.plan,
      status: row.status,
      nbUsers: parseNumeric(row.nb_users),
      lastConnection: row.last_connection,
      mrrFcfa: parseNumeric(row.mrr_fcfa),
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
  };
};

export const getSchoolDetails = async (
  publicDb: TenantDb,
  tenantId: string
): Promise<SchoolDetailsResult> => {
  const result = await publicDb.execute<SchoolLookupRow>(sql`
    SELECT
      t.id,
      t.name,
      t.subdomain,
      t.schema_name,
      t.plan,
      t.status,
      t.city,
      t.address,
      t.teaching_type,
      t.max_admin_positions,
      t.max_users,
      COALESCE(t.max_sms_per_month, 2000) AS max_sms_per_month,
      COALESCE(t.student_label, 'Élève') AS student_label,
      COALESCE(t.director_title, 'Directeur') AS director_title,
      COALESCE(t.can_edit_sms_template, false) AS can_edit_sms_template,
      COALESCE(t.can_export_data, true) AS can_export_data,
      COALESCE(t.mid_year_onboarding, false) AS mid_year_onboarding,
      t.active_school_year,
      t.logo_url,
      t.created_at,
      t.updated_at,
      COALESCE(pc.monthly_price_fcfa, 0) AS plan_monthly_price_fcfa
    FROM public.tenants t
    LEFT JOIN public.plan_catalog pc ON pc.plan = t.plan
    WHERE t.id = ${tenantId}
    LIMIT 1
  `);

  const tenant = getRows<SchoolLookupRow>(result)[0];
  if (!tenant) {
    throw new Error('Tenant not found');
  }

  const [usage, subscription, connectionHistory30d, lastPaymentReminderAt] = await Promise.all([
    getSchoolUsageMetrics(publicDb, tenant.schema_name),
    getSchoolSubscriptionSnapshot(publicDb, tenant.id),
    getSchoolConnectionHistory30d(publicDb, tenant.schema_name),
    getSchoolLastPaymentReminderAt(publicDb, tenant.schema_name),
  ]);

  return {
    tenantId: tenant.id,
    metadata: {
      name: tenant.name,
      subdomain: tenant.subdomain,
      schemaName: tenant.schema_name,
      plan: tenant.plan,
      status: tenant.status,
      city: tenant.city,
      address: tenant.address,
      teachingType: tenant.teaching_type,
      maxAdminPositions: tenant.max_admin_positions,
      maxUsers: tenant.max_users,
      maxSmsPerMonth: tenant.max_sms_per_month,
      studentLabel: tenant.student_label,
      directorTitle: tenant.director_title,
      canEditSmsTemplate: tenant.can_edit_sms_template,
      canExportData: tenant.can_export_data,
      midYearOnboarding: Boolean(tenant.mid_year_onboarding),
      activeSchoolYear: tenant.active_school_year,
      logoUrl: tenant.logo_url,
      createdAt: formatDateTime(tenant.created_at) ?? new Date(0).toISOString(),
      updatedAt: formatDateTime(tenant.updated_at) ?? new Date(0).toISOString(),
    },
    usageStats: {
      nbUsers: usage.nbUsers,
      activeUsers7d: usage.activeUsers7d,
      teachersCount: usage.teachersCount,
      studentsCount: usage.studentsCount,
      attendanceRecords30d: usage.attendanceRecords30d,
      mrrFcfa: subscription.mrrFcfa,
      planMonthlyPriceFcfa: parseNumeric(tenant.plan_monthly_price_fcfa),
      subscriptionStartedAt: subscription.subscriptionStartedAt,
      currentPeriodStart: subscription.currentPeriodStart,
      currentPeriodEnd: subscription.currentPeriodEnd,
      billingCycle: subscription.billingCycle,
      paidCurrentPeriodFcfa: subscription.paidCurrentPeriodFcfa,
      remainingCurrentPeriodFcfa: subscription.remainingCurrentPeriodFcfa,
      nextDueDate: subscription.nextDueDate,
      lastPaymentReminderAt,
      lastConnection: usage.lastConnection,
    },
    connectionHistory30d,
  };
};

// ────────────────────────────────────────────────────────────────────────
// SECTION - ANNÉE SCOLAIRE (action super admin : bascule d'année)
// ────────────────────────────────────────────────────────────────────────

type SchoolYearRow = {
  id: string;
  label: string;
  start_date: string;
  end_date: string;
  end_of_year_review_start_date: string | null;
  grading_period_type: 'trimester' | 'semester';
  window_open: boolean;
};

type GradingPeriodTemplate = {
  label: string;
  orderIndex: number;
  startDate: string;
  reviewStartDate: string;
  endDate: string;
};

const buildGradingPeriodTemplates = (
  startDate: string,
  endDate: string,
  type: 'trimester' | 'semester'
): GradingPeriodTemplate[] => {
  const count = type === 'trimester' ? 3 : 2;
  const start = new Date(`${startDate}T00:00:00.000Z`);
  const end = new Date(`${endDate}T00:00:00.000Z`);
  const totalDays = Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1;

  const ends = Array.from({ length: count }, (_, index) => {
    const periodEnd = new Date(start);
    const periodEndOffset = index === count - 1
      ? totalDays - 1
      : Math.floor(((index + 1) * totalDays) / count) - 1;
    periodEnd.setUTCDate(periodEnd.getUTCDate() + periodEndOffset);
    return periodEnd.toISOString().slice(0, 10);
  });
  const reviewStarts: string[] = [];
  ends.forEach((periodEnd, index) => {
    const review = new Date(`${periodEnd}T00:00:00.000Z`);
    review.setUTCDate(review.getUTCDate() - 30);
    const periodStart = index === 0 ? startDate : reviewStarts[index - 1]!;
    reviewStarts.push(review.toISOString().slice(0, 10) < periodStart ? periodStart : review.toISOString().slice(0, 10));
  });
  return ends.map((periodEnd, index) => {
    const ordinal = index + 1;
    return {
      label: type === 'trimester' ? `${ordinal}${ordinal === 1 ? 'er' : 'e'} trimestre` : `${ordinal}${ordinal === 1 ? 'er' : 'e'} semestre`,
      orderIndex: ordinal,
      startDate: index === 0 ? startDate : reviewStarts[index - 1]!,
      reviewStartDate: reviewStarts[index]!,
      endDate: periodEnd,
    };
  });
};

// Même règle que le module academic (fin - 30 jours) ; dupliquée ici car les
// imports croisés entre modules sont interdits (voir AGENTS.md).
const defaultEndOfYearReviewStartDate = (endDate: string): string => {
  const date = new Date(`${endDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - 30);
  return date.toISOString().slice(0, 10);
};

const resolveTenantSchemaName = async (publicDb: TenantDb, tenantId: string): Promise<string> => {
  const result = await publicDb.execute<{ schema_name: string }>(sql`
    SELECT schema_name FROM public.tenants WHERE id = ${tenantId} LIMIT 1
  `);
  const row = getRows<{ schema_name: string }>(result)[0];
  if (!row) {
    throw new Error('Tenant not found');
  }
  return row.schema_name;
};

export const getSchoolYearStatus = async (
  publicDb: TenantDb,
  tenantId: string
): Promise<SchoolYearStatusResult> => {
  const schemaName = await resolveTenantSchemaName(publicDb, tenantId);

  return withTenantSchema(schemaName, async (tenantDb) => {
    const result = await tenantDb.execute<SchoolYearRow>(sql`
      SELECT id::text, label, start_date::text, end_date::text, grading_period_type,
             end_of_year_review_start_date::text,
             COALESCE(end_of_year_review_start_date, end_date) <= CURRENT_DATE AS window_open
      FROM school_years
      WHERE status = 'active'
      LIMIT 1
    `);
    const row = getRows<SchoolYearRow>(result)[0];

    return {
      hasActiveYear: Boolean(row),
      activeYear: row
        ? {
            id: row.id,
            label: row.label,
            startDate: row.start_date,
            endDate: row.end_date,
            endOfYearReviewStartDate: row.end_of_year_review_start_date,
            gradingPeriodType: row.grading_period_type,
          }
        : null,
      isEndOfYearWindowOpen: row?.window_open ?? false,
    };
  });
};

export const openSchoolYear = async (
  publicDb: TenantDb,
  tenantId: string,
  payload: OpenSchoolYearBody
): Promise<OpenedSchoolYear> => {
  const reviewStartDate =
    payload.end_of_year_review_start_date ?? defaultEndOfYearReviewStartDate(payload.end_date);

  if (payload.start_date >= payload.end_date) {
    throw new Error('La date de début doit précéder la date de fin');
  }
  if (reviewStartDate >= payload.end_date) {
    throw new Error('La revue de fin d\u2019année doit démarrer avant la fin de l\u2019année scolaire');
  }

  const schemaName = await resolveTenantSchemaName(publicDb, tenantId);

  const opened = await withTenantSchema(schemaName, async (tenantDb) => {
    return tenantDb.transaction(async (tx): Promise<OpenedSchoolYear> => {
      const txDb = tx as TenantDb;

      // Libellé unique par école : contrôle explicite avant insertion pour un
      // message clair (l'index unique reste le garde-fou).
      const existingLabel = await txDb.execute<{ id: string }>(sql`
        SELECT id::text FROM school_years WHERE label = ${payload.label} LIMIT 1
      `);
      if (getRows<{ id: string }>(existingLabel).length > 0) {
        throw new Error('Une année scolaire avec ce libellé existe déjà pour cette école');
      }

      const closedPrevious = await txDb.execute<{ label: string }>(sql`
        UPDATE school_years
        SET status = 'closed', updated_at = NOW()
        WHERE status = 'active'
        RETURNING label
      `);
      const previousLabel = getRows<{ label: string }>(closedPrevious)[0]?.label ?? null;

      const inserted = await txDb.execute<SchoolYearRow & { status: string }>(sql`
        INSERT INTO school_years (label, start_date, end_date, end_of_year_review_start_date, grading_period_type, status)
        VALUES (${payload.label}, ${payload.start_date}::date, ${payload.end_date}::date, ${reviewStartDate}::date, ${payload.period_type}::grading_period_type, 'active')
        RETURNING id::text, label, start_date::text, end_date::text,
                  end_of_year_review_start_date::text, grading_period_type, status
      `);
      const year = getRows<SchoolYearRow & { status: string }>(inserted)[0];
      if (!year) {
        throw new Error('Échec de la création de l\u2019année scolaire');
      }

      for (const period of buildGradingPeriodTemplates(payload.start_date, payload.end_date, payload.period_type)) {
        await txDb.execute(sql`
          INSERT INTO grading_periods (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
          VALUES (${year.id}::uuid, ${payload.period_type}::grading_period_type, ${period.orderIndex}, ${period.label}, ${period.startDate}::date, ${period.reviewStartDate}::date, ${period.endDate}::date)
        `);
      }

      return {
        id: year.id,
        label: year.label,
        startDate: year.start_date,
        endDate: year.end_date,
        endOfYearReviewStartDate: year.end_of_year_review_start_date,
        gradingPeriodType: year.grading_period_type,
        status: 'active',
        closedPreviousLabel: previousLabel,
      };
    });
  });

  // Synchronise l'affichage "année scolaire active" du tenant (format MM/YYYY - MM/YYYY)
  const monthYear = (isoDate: string): string => {
    const [year, month] = isoDate.split('-');
    return `${month}/${year}`;
  };
  await publicDb.execute(sql`
    UPDATE public.tenants
    SET active_school_year = ${`${monthYear(opened.startDate)} - ${monthYear(opened.endDate)}`},
        updated_at = NOW()
    WHERE id = ${tenantId}
  `);

  return opened;
};

export const updateSchoolSubscription = async (
  publicDb: TenantDb,
  tenantId: string,
  payload: { mrr_fcfa?: number; billing_cycle?: 'monthly' | 'annual' }
): Promise<void> => {
  // Crée la subscription si elle n'existe pas encore
  const existing = await publicDb.execute<{ id: string }>(sql`
    SELECT id FROM public.subscriptions WHERE tenant_id = ${tenantId} ORDER BY created_at DESC LIMIT 1
  `);
  const row = getRows<{ id: string }>(existing)[0];

  if (!row) {
    const now = new Date();
    const nextMonth = new Date(now);
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
    await publicDb.execute(sql`
      INSERT INTO public.subscriptions (tenant_id, status, mrr_fcfa, billing_cycle, current_period_start, current_period_end)
      VALUES (${tenantId}, 'active', ${payload.mrr_fcfa ?? 0}, ${payload.billing_cycle ?? 'monthly'}, ${now}, ${nextMonth})
    `);
  } else {
    if (payload.mrr_fcfa !== undefined) {
      await publicDb.execute(sql`
        UPDATE public.subscriptions SET mrr_fcfa = ${payload.mrr_fcfa} WHERE id = ${row.id}
      `);
    }
    if (payload.billing_cycle !== undefined) {
      await publicDb.execute(sql`
        UPDATE public.subscriptions SET billing_cycle = ${payload.billing_cycle} WHERE id = ${row.id}
      `);
    }
  }
};

export const getSchoolUsers = async (
  publicDb: TenantDb,
  tenantId: string
): Promise<SchoolUsersResult> => {
  const toSchoolRole = (
    role: string
  ): 'director' | 'teacher' | 'staff' | null => {
    if (role === 'secretary' || role === 'staff') {
      return 'staff';
    }
    if (role === 'director' || role === 'teacher') {
      return role;
    }
    return null;
  };

  const tenantResult = await publicDb.execute<TenantLookupRow>(sql`
    SELECT id, schema_name
    FROM public.tenants
    WHERE id = ${tenantId}
    LIMIT 1
  `);
  const tenant = getRows<TenantLookupRow>(tenantResult)[0];
  if (!tenant) {
    throw new Error('Tenant not found');
  }

  const rows = await withTenantSchema(tenant.schema_name, async (tenantDb) => {
    const result = await tenantDb.execute<SchoolUserRow>(sql`
      SELECT
        u.id::text,
        u.role::text,
        u.name,
        u.phone,
        u.email,
        t.username,
        COALESCE(ARRAY_REMOVE(ARRAY_AGG(DISTINCT ap.name), NULL), '{}')::text[] AS positions,
        u.last_login_at::text,
        u.is_active
      FROM users u
      LEFT JOIN teachers t ON t.user_id = u.id
      LEFT JOIN position_assignments pa ON pa.user_id = u.id
      LEFT JOIN admin_positions ap ON ap.id = pa.position_id
      WHERE u.role <> 'super_admin'
      GROUP BY u.id, u.role, u.name, u.phone, u.email, t.username, u.last_login_at, u.is_active
      ORDER BY u.role ASC, u.name ASC
    `);
    return getRows<SchoolUserRow>(result);
  });

  const mapped = rows
    .map((row) => {
      const role = toSchoolRole(row.role);
      if (!role) {
        return null;
      }
      return {
        id: row.id,
        role,
        name: row.name,
        phone: row.phone,
        email: row.email,
        username: row.username,
        positions: row.positions ?? [],
        lastLoginAt: row.last_login_at,
        isActive: row.is_active,
      };
    })
    .filter((item): item is SchoolUsersResult['staff'][number] => item !== null);

  const director = mapped.find((item) => item.role === 'director') ?? null;
  const staff = mapped.filter((item) => item.role === 'staff');
  const teachers = mapped.filter((item) => item.role === 'teacher');

  return { director, staff, teachers };
};

export const updateSchoolDirector = async (
  publicDb: TenantDb,
  tenantId: string,
  userId: string,
  payload: UpdateSchoolDirectorBody
): Promise<SchoolUsersResult['director']> => {
  const tenantResult = await publicDb.execute<TenantLookupRow>(sql`
    SELECT id, schema_name
    FROM public.tenants
    WHERE id = ${tenantId}
    LIMIT 1
  `);
  const tenant = getRows<TenantLookupRow>(tenantResult)[0];
  if (!tenant) {
    throw new Error('Tenant not found');
  }

  const row = await withTenantSchema(tenant.schema_name, async (tenantDb) => {
    const result = await tenantDb.execute<SchoolDirectorUpdateRow>(sql`
      UPDATE users
      SET
        name = CASE WHEN ${payload.name !== undefined} THEN ${payload.name ?? null} ELSE name END,
        phone = CASE WHEN ${payload.phone !== undefined} THEN ${payload.phone ?? null} ELSE phone END,
        email = CASE WHEN ${payload.email !== undefined} THEN ${payload.email ?? null} ELSE email END
      WHERE id = ${userId}
        AND role = 'director'
        AND is_active = true
      RETURNING id::text, role::text, name, phone, email, last_login_at::text, is_active
    `);
    return getRows<SchoolDirectorUpdateRow>(result)[0] ?? null;
  });

  if (!row) {
    throw new Error('Director not found');
  }

  return {
    id: row.id,
    role: 'director',
    name: row.name,
    phone: row.phone,
    email: row.email,
    username: null,
    positions: [],
    lastLoginAt: row.last_login_at,
    isActive: row.is_active,
  };
};

export const updateSchoolConfig = async (
  publicDb: TenantDb,
  tenantId: string,
  payload: UpdateSchoolConfigBody
): Promise<void> => {
  await ensureAdminPublicInfrastructure(publicDb);

  const result = await publicDb.execute<{ id: string }>(sql`
    UPDATE public.tenants
    SET
      name = CASE WHEN ${payload.name !== undefined} THEN ${payload.name ?? null} ELSE name END,
      plan = CASE WHEN ${payload.plan !== undefined} THEN ${payload.plan ?? null}::tenant_plan ELSE plan END,
      status = CASE WHEN ${payload.status !== undefined} THEN ${payload.status ?? null}::tenant_status ELSE status END,
      city = CASE WHEN ${payload.city !== undefined} THEN ${payload.city ?? null} ELSE city END,
      address = CASE WHEN ${payload.address !== undefined} THEN ${payload.address ?? null} ELSE address END,
      teaching_type = CASE WHEN ${payload.teaching_type !== undefined}
        THEN ${payload.teaching_type ?? null}::teaching_type
        ELSE teaching_type END,
      student_label = CASE WHEN ${payload.student_label !== undefined}
        THEN ${payload.student_label ?? null}
        ELSE student_label END,
      director_title = CASE WHEN ${payload.director_title !== undefined}
        THEN ${payload.director_title ?? null}
        ELSE director_title END,
      -- Audit F-T7-37 : un changement de plan applique les limites du catalogue,
      -- sauf valeur saisie explicitement dans la même requête.
      max_users = CASE WHEN ${payload.max_users !== undefined}
        THEN ${payload.max_users ?? null}::integer
        WHEN ${payload.plan !== undefined} THEN COALESCE(
          (SELECT pc.max_users FROM public.plan_catalog pc WHERE pc.plan::text = ${payload.plan ?? null}::text LIMIT 1),
          max_users)
        ELSE max_users END,
      max_admin_positions = CASE
        WHEN ${payload.max_admin_positions !== undefined}
          THEN ${payload.max_admin_positions ?? null}::integer
        WHEN ${payload.plan !== undefined} THEN COALESCE(
          (SELECT pc.max_admin_positions FROM public.plan_catalog pc WHERE pc.plan::text = ${payload.plan ?? null}::text LIMIT 1),
          max_admin_positions)
        ELSE max_admin_positions
      END,
      max_sms_per_month = CASE WHEN ${payload.max_sms_per_month !== undefined}
        THEN ${payload.max_sms_per_month ?? null}::integer
        ELSE max_sms_per_month END,
      can_edit_sms_template = CASE WHEN ${payload.can_edit_sms_template !== undefined}
        THEN ${payload.can_edit_sms_template ?? null}::boolean
        ELSE can_edit_sms_template END,
      can_export_data = CASE WHEN ${payload.can_export_data !== undefined}
        THEN ${payload.can_export_data ?? null}::boolean
        ELSE can_export_data END,
      active_school_year = CASE WHEN ${payload.active_school_year !== undefined}
        THEN ${payload.active_school_year ?? null}
        ELSE active_school_year END,
      logo_url = CASE WHEN ${payload.logo_url !== undefined}
        THEN ${payload.logo_url ?? null}
        ELSE logo_url END,
      updated_at = NOW()
    WHERE id = ${tenantId}
    RETURNING id
  `);

  if (!getRows<{ id: string }>(result)[0]) {
    throw new Error('Tenant not found');
  }

  if (payload.status !== undefined) {
    const tenantRow = await publicDb.execute<{ schema_name: string }>(sql`
      SELECT schema_name FROM public.tenants WHERE id = ${tenantId} LIMIT 1
    `);
    const schemaName = tenantRow.rows[0]?.schema_name;
    if (schemaName) await invalidateTenantStatusCache(schemaName);
  }
};

// ────────────────────────────────────────────────────────────────────────
// SECTION - METRICS & REVENUE
// ────────────────────────────────────────────────────────────────────────

export const getAdminMetrics = async (publicDb: TenantDb): Promise<AdminMetricsResult> => {
  const tenantsResult = await publicDb.execute<SchoolLookupRow>(sql`
    SELECT
      t.id,
      t.name,
      t.subdomain,
      t.schema_name,
      t.plan,
      t.status,
      t.city,
      t.teaching_type,
      t.max_admin_positions,
      t.max_users,
      COALESCE(t.max_sms_per_month, 2000) AS max_sms_per_month,
      COALESCE(t.student_label, 'Élève') AS student_label,
      COALESCE(t.director_title, 'Directeur') AS director_title,
      COALESCE(t.can_edit_sms_template, false) AS can_edit_sms_template,
      COALESCE(t.can_export_data, true) AS can_export_data,
      COALESCE(t.mid_year_onboarding, false) AS mid_year_onboarding,
      t.active_school_year,
      t.logo_url,
      t.created_at,
      t.updated_at
    FROM public.tenants t
  `);
  const tenants = getRows<SchoolLookupRow>(tenantsResult);

  const usageByTenant = await mapWithConcurrency(tenants, TENANT_METRICS_CONCURRENCY, async (tenant) => {
    return {
      tenantId: tenant.id,
      plan: tenant.plan,
      usage: await getSchoolUsageMetrics(publicDb, tenant.schema_name),
      dauLast7d: await getTenantDauLast7d(publicDb, tenant.schema_name),
    };
  });

  const schoolPlanResult = await publicDb.execute<SchoolPlanRow>(sql`
    SELECT plan, COUNT(*)::int AS count
    FROM public.tenants
    GROUP BY plan
    ORDER BY plan
  `);

  const mrrResult = await publicDb.execute<{ total_mrr: number }>(sql`
    SELECT COALESCE(SUM(s.mrr_fcfa), 0)::int AS total_mrr
    FROM public.subscriptions s
    WHERE s.status IN ('active', 'past_due')
  `);
  const [mrrRow] = getRows<{ total_mrr: number }>(mrrResult);

  const dauByDate = new Map<string, number>();
  for (const tenantUsage of usageByTenant) {
    for (const daily of tenantUsage.dauLast7d) {
      dauByDate.set(daily.date, (dauByDate.get(daily.date) ?? 0) + daily.uniqueUsers);
    }
  }

  const dauLast7d = Array.from({ length: 7 }, (_, idx) => {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() - (6 - idx));
    const key = date.toISOString().slice(0, 10);
    return {
      date: key,
      uniqueUsers: dauByDate.get(key) ?? 0,
    };
  });

  return {
    totalSchools: tenants.length,
    activeSchools: usageByTenant.filter((item) => {
      if (!item.usage.lastConnection) {
        return false;
      }
      return new Date(item.usage.lastConnection).getTime() >= Date.now() - 7 * 24 * 60 * 60 * 1000;
    }).length,
    mrrTotalFcfa: parseNumeric(mrrRow?.total_mrr),
    dauLast7d,
    schoolsByPlan: getRows<SchoolPlanRow>(schoolPlanResult).map((row) => ({
      plan: row.plan,
      count: parseNumeric(row.count),
    })),
  };
};

export const getRevenueMetrics = async (publicDb: TenantDb): Promise<RevenueMetricsResult> => {
  const result = await publicDb.execute<SchoolRevenueRow>(sql`
    WITH months AS (
      SELECT to_char(date_trunc('month', CURRENT_DATE) - (gs || ' months')::interval, 'YYYY-MM') AS month_key
      FROM generate_series(11, 0, -1) gs
    ),
    payments AS (
      SELECT
        to_char(date_trunc('month', pe.created_at), 'YYYY-MM') AS month_key,
        COUNT(*)::int AS payments_count,
        COALESCE(SUM(pe.amount_fcfa), 0)::int AS mrr_fcfa
      FROM public.payment_events pe
      WHERE pe.status = 'success'
        AND pe.created_at >= date_trunc('month', CURRENT_DATE) - INTERVAL '11 months'
      GROUP BY 1
    )
    SELECT
      m.month_key AS month,
      COALESCE(p.mrr_fcfa, 0)::int AS mrr_fcfa,
      COALESCE(p.payments_count, 0)::int AS payments_count
    FROM months m
    LEFT JOIN payments p ON p.month_key = m.month_key
    ORDER BY m.month_key ASC
  `);

  return getRows<SchoolRevenueRow>(result).map((row) => ({
    month: row.month,
    mrr_fcfa: parseNumeric(row.mrr_fcfa),
    payments_count: parseNumeric(row.payments_count),
  }));
};

export const getRevenueSummary = async (publicDb: TenantDb): Promise<RevenueSummaryResult> => {
  await ensureAdminPublicInfrastructure(publicDb);

  const [mrrResult, monthlyResult, schoolsResult, cardsResult] = await Promise.all([
    // MRR total (somme des MRR configurés sur les souscriptions actives)
    publicDb.execute<{ total_mrr: number }>(sql`
      SELECT COALESCE(SUM(s.mrr_fcfa), 0)::int AS total_mrr
      FROM public.subscriptions s
      WHERE s.status IN ('active', 'past_due')
    `),
    // Historique mensuel sur 12 mois : encaissements réels (payment_events) + MRR cumulé
    publicDb.execute<RevenueSummaryRow>(sql`
      WITH months AS (
        SELECT to_char(date_trunc('month', CURRENT_DATE) - (gs || ' months')::interval, 'YYYY-MM') AS month_key
        FROM generate_series(11, 0, -1) gs
      ),
      collected AS (
        SELECT
          to_char(date_trunc('month', pe.created_at), 'YYYY-MM') AS month_key,
          COALESCE(SUM(pe.amount_fcfa), 0)::int AS collected_fcfa
        FROM public.payment_events pe
        WHERE pe.created_at >= date_trunc('month', CURRENT_DATE) - INTERVAL '11 months'
        GROUP BY 1
      ),
      mrr_snap AS (
        SELECT
          to_char(date_trunc('month', CURRENT_DATE) - (gs || ' months')::interval, 'YYYY-MM') AS month_key,
          (
            SELECT COALESCE(SUM(s2.mrr_fcfa), 0)::int
            FROM public.subscriptions s2
            WHERE s2.status IN ('active', 'past_due')
              AND s2.created_at <= (date_trunc('month', CURRENT_DATE) - (gs || ' months')::interval + INTERVAL '1 month - 1 day')
          ) AS mrr_fcfa
        FROM generate_series(11, 0, -1) gs
      )
      SELECT
        m.month_key AS month,
        COALESCE(ms.mrr_fcfa, 0)::int AS mrr_fcfa,
        COALESCE(c.collected_fcfa, 0)::int AS collected_fcfa,
        COALESCE(c.collected_fcfa, 0)::int AS new_fcfa,
        0::int AS churn_fcfa
      FROM months m
      LEFT JOIN collected c ON c.month_key = m.month_key
      LEFT JOIN mrr_snap ms ON ms.month_key = m.month_key
      ORDER BY m.month_key ASC
    `),
    // Tableau par école : effective MRR (configuré ou plan catalog), encaissé cette année, mois impayés, retard FCFA
    publicDb.execute<RevenueSchoolRow>(sql`
      WITH sy_start AS (
        SELECT CASE
          WHEN EXTRACT(MONTH FROM CURRENT_DATE) >= 9
            THEN make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int, 9, 1)
          ELSE make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int - 1, 9, 1)
        END AS v
      ),
      effective_mrr AS (
        -- MRR réel configuré, sinon prix du plan catalog
        SELECT
          t.id AS tenant_id,
          COALESCE(
            NULLIF(s.mrr_fcfa, 0),
            pc.monthly_price_fcfa,
            0
          )::int AS effective_mrr,
          s.mrr_fcfa::int AS raw_mrr,
          COALESCE(pc.monthly_price_fcfa, 0)::int AS plan_price,
          s.momo_phone
        FROM public.tenants t
        LEFT JOIN LATERAL (
          SELECT mrr_fcfa, momo_phone
          FROM public.subscriptions
          WHERE tenant_id = t.id AND status IN ('active', 'past_due')
          ORDER BY created_at DESC LIMIT 1
        ) s ON true
        LEFT JOIN public.plan_catalog pc ON pc.plan = t.plan
      ),
      payments_ytd AS (
        SELECT
          s.tenant_id,
          COALESCE(SUM(pe.amount_fcfa), 0)::int AS collected_this_year,
          MAX(pe.created_at)::text AS last_payment_at,
          (
            SELECT pe2.amount_fcfa FROM public.payment_events pe2
            JOIN public.subscriptions s2 ON s2.id = pe2.subscription_id
            WHERE s2.tenant_id = s.tenant_id
            ORDER BY pe2.created_at DESC LIMIT 1
          ) AS last_payment_amount
        FROM public.payment_events pe
        JOIN public.subscriptions s ON s.id = pe.subscription_id
        WHERE pe.created_at >= (SELECT v FROM sy_start)
        GROUP BY s.tenant_id
      ),
      overdue_data AS (
        -- Mois passés sans paiement couvrant ce mois (utilise effective MRR)
        SELECT
          em.tenant_id,
          COUNT(*)::int AS overdue_months,
          (COUNT(*) * em.effective_mrr)::int AS overdue_fcfa
        FROM effective_mrr em
        JOIN public.subscriptions sub ON sub.tenant_id = em.tenant_id
          AND sub.status IN ('active', 'past_due')
        CROSS JOIN generate_series(
          (SELECT v FROM sy_start),
          date_trunc('month', CURRENT_DATE - INTERVAL '1 day')::date,
          '1 month'::interval
        ) AS gs(month_start)
        WHERE em.effective_mrr > 0
          AND NOT EXISTS (
            SELECT 1 FROM public.payment_events pe
            WHERE pe.subscription_id = sub.id
              AND pe.period_from IS NOT NULL
              AND pe.period_from <= (gs.month_start + INTERVAL '1 month - 1 day')::date
              AND pe.period_to   >= gs.month_start
          )
        GROUP BY em.tenant_id, em.effective_mrr
      )
      SELECT
        t.id::text AS tenant_id,
        t.name AS school,
        t.plan::text AS plan,
        t.status::text AS status,
        em.raw_mrr AS mrr_fcfa,
        em.plan_price AS plan_price_fcfa,
        em.effective_mrr,
        COALESCE(py.collected_this_year, 0)::int AS collected_this_year,
        COALESCE(od.overdue_months, 0)::int AS overdue_months,
        COALESCE(od.overdue_fcfa, 0)::int AS overdue_fcfa,
        py.last_payment_at,
        COALESCE(py.last_payment_amount, 0)::int AS last_payment_amount,
        CASE
          WHEN em.momo_phone IS NOT NULL AND em.momo_phone != '' THEN 'MoMo'
          ELSE 'Manuel'
        END AS payment_mode
      FROM public.tenants t
      JOIN effective_mrr em ON em.tenant_id = t.id
      LEFT JOIN payments_ytd py ON py.tenant_id = t.id
      LEFT JOIN overdue_data od ON od.tenant_id = t.id
      ORDER BY od.overdue_months DESC NULLS LAST, t.name ASC
    `),
    // KPIs globaux
    publicDb.execute<{
      new_subscriptions: number;
      churn: number;
      collected_this_month: number;
      collected_this_year: number;
      schools_with_overdue: number;
      total_overdue_fcfa: number;
    }>(sql`
      WITH sy_start AS (
        SELECT CASE
          WHEN EXTRACT(MONTH FROM CURRENT_DATE) >= 9
            THEN make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int, 9, 1)
          ELSE make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int - 1, 9, 1)
        END AS v
      ),
      overdue_summary AS (
        SELECT
          COUNT(DISTINCT sub.tenant_id)::int AS schools_count,
          SUM(
            COALESCE(NULLIF(sub.mrr_fcfa,0), pc.monthly_price_fcfa, 0) *
            (
              SELECT COUNT(*) FROM generate_series(
                (SELECT v FROM sy_start),
                date_trunc('month', CURRENT_DATE - INTERVAL '1 day')::date,
                '1 month'::interval
              ) AS gsi(ms)
              WHERE NOT EXISTS (
                SELECT 1 FROM public.payment_events pe2
                WHERE pe2.subscription_id = sub.id
                  AND pe2.period_from IS NOT NULL
                  AND pe2.period_from <= (gsi.ms + INTERVAL '1 month - 1 day')::date
                  AND pe2.period_to   >= gsi.ms
              )
            )
          )::int AS total_overdue_fcfa
        FROM public.subscriptions sub
        LEFT JOIN public.plan_catalog pc ON pc.plan = (
          SELECT t2.plan FROM public.tenants t2 WHERE t2.id = sub.tenant_id
        )
        WHERE sub.status IN ('active', 'past_due')
          AND COALESCE(NULLIF(sub.mrr_fcfa,0), pc.monthly_price_fcfa, 0) > 0
      )
      SELECT
        (
          SELECT COUNT(*)::int FROM public.subscriptions s
          WHERE date_trunc('month', s.created_at) = date_trunc('month', CURRENT_DATE)
        ) AS new_subscriptions,
        (
          SELECT COUNT(*)::int FROM public.subscriptions s
          WHERE s.status = 'cancelled'
            AND date_trunc('month', s.created_at) = date_trunc('month', CURRENT_DATE)
        ) AS churn,
        (
          SELECT COALESCE(SUM(pe.amount_fcfa), 0)::int FROM public.payment_events pe
          WHERE date_trunc('month', pe.created_at) = date_trunc('month', CURRENT_DATE)
        ) AS collected_this_month,
        (
          SELECT COALESCE(SUM(pe.amount_fcfa), 0)::int FROM public.payment_events pe
          WHERE pe.created_at >= (SELECT v FROM sy_start)
        ) AS collected_this_year,
        COALESCE((SELECT schools_count FROM overdue_summary), 0) AS schools_with_overdue,
        COALESCE((SELECT total_overdue_fcfa FROM overdue_summary), 0) AS total_overdue_fcfa
    `),
  ]);

  const mrr = parseNumeric(getRows<{ total_mrr: number }>(mrrResult)[0]?.total_mrr);
  const cards = getRows<{
    new_subscriptions: number;
    churn: number;
    collected_this_month: number;
    collected_this_year: number;
    schools_with_overdue: number;
    total_overdue_fcfa: number;
  }>(cardsResult)[0];

  return {
    cards: {
      mrrTotalFcfa: mrr,
      arrFcfa: mrr * 12,
      totalCollectedThisYearFcfa: parseNumeric(cards?.collected_this_year),
      totalCollectedThisMonthFcfa: parseNumeric(cards?.collected_this_month),
      schoolsWithOverdue: parseNumeric(cards?.schools_with_overdue),
      totalOverdueFcfa: parseNumeric(cards?.total_overdue_fcfa),
      newSubscriptionsThisMonth: parseNumeric(cards?.new_subscriptions),
      churnThisMonth: parseNumeric(cards?.churn),
    },
    monthly: getRows<RevenueSummaryRow>(monthlyResult).map((row) => ({
      month: row.month,
      mrr_fcfa: parseNumeric(row.mrr_fcfa),
      collected_fcfa: parseNumeric(row.collected_fcfa),
      new_fcfa: parseNumeric(row.new_fcfa),
      churn_fcfa: parseNumeric(row.churn_fcfa),
    })),
    schools: getRows<RevenueSchoolRow>(schoolsResult).map((row) => ({
      tenantId: row.tenant_id,
      school: row.school,
      plan: row.plan as TenantListItem['plan'],
      status: row.status as TenantListItem['status'],
      mrrFcfa: parseNumeric(row.mrr_fcfa),
      planPriceFcfa: parseNumeric(row.plan_price_fcfa),
      effectiveMrr: parseNumeric(row.effective_mrr),
      collectedThisYearFcfa: parseNumeric(row.collected_this_year),
      overdueMonths: parseNumeric(row.overdue_months),
      overdueFcfa: parseNumeric(row.overdue_fcfa),
      lastPaymentDate: row.last_payment_at ?? null,
      lastPaymentAmount: parseNumeric(row.last_payment_amount),
      paymentMode: row.payment_mode ?? null,
    })),
  };
};

// ────────────────────────────────────────────────────────────────────────
// SECTION - PLANS CATALOG
// ────────────────────────────────────────────────────────────────────────

export const listPlanCatalog = async (publicDb: TenantDb): Promise<PlanCatalogItem[]> => {
  await ensureAdminPublicInfrastructure(publicDb);
  const result = await publicDb.execute<PlanCatalogRow>(sql`
    SELECT
      plan::text AS plan,
      monthly_price_fcfa,
      max_users,
      max_admin_positions,
      updated_at::text
    FROM public.plan_catalog
    ORDER BY plan ASC
  `);

  return getRows<PlanCatalogRow>(result).map((row) => ({
    plan: row.plan,
    monthlyPriceFcfa: parseNumeric(row.monthly_price_fcfa),
    maxUsers: parseNumeric(row.max_users),
    maxAdminPositions: parseNumeric(row.max_admin_positions),
    updatedAt: row.updated_at,
  }));
};

export const updatePlanCatalog = async (
  publicDb: TenantDb,
  plan: TenantListItem['plan'],
  payload: UpdatePlanCatalogBody
): Promise<void> => {
  await ensureAdminPublicInfrastructure(publicDb);
  await publicDb.execute(sql`
    INSERT INTO public.plan_catalog (
      plan,
      monthly_price_fcfa,
      max_users,
      max_admin_positions,
      updated_at
    )
    VALUES (
      ${plan},
      ${payload.monthly_price_fcfa ?? 0},
      ${payload.max_users ?? 10},
      ${payload.max_admin_positions ?? 5},
      NOW()
    )
    ON CONFLICT (plan)
    DO UPDATE SET
      monthly_price_fcfa = CASE WHEN ${payload.monthly_price_fcfa !== undefined} THEN ${payload.monthly_price_fcfa ?? null}::integer ELSE plan_catalog.monthly_price_fcfa END,
      max_users = CASE WHEN ${payload.max_users !== undefined} THEN ${payload.max_users ?? null}::integer ELSE plan_catalog.max_users END,
      max_admin_positions = CASE WHEN ${payload.max_admin_positions !== undefined} THEN ${payload.max_admin_positions ?? null}::integer ELSE plan_catalog.max_admin_positions END,
      updated_at = NOW()
  `);
};

// ────────────────────────────────────────────────────────────────────────
// SECTION - PAYMENTS
// ────────────────────────────────────────────────────────────────────────

export const listSchoolPayments = async (
  publicDb: TenantDb,
  tenantId: string
): Promise<
  Array<{
    id: string;
    date: string;
    amountFcfa: number;
    provider: string;
    reference: string | null;
    status: string;
    periodFrom: string | null;
    periodTo: string | null;
  }>
> => {
  const result = await publicDb.execute<{
    id: string;
    date: string;
    amount_fcfa: number;
    provider: string;
    provider_ref: string | null;
    status: string;
    period_from: string | null;
    period_to: string | null;
  }>(sql`
    SELECT
      pe.id::text AS id,
      pe.created_at::text AS date,
      pe.amount_fcfa,
      pe.provider::text AS provider,
      pe.provider_ref,
      pe.status::text AS status,
      pe.period_from::text AS period_from,
      pe.period_to::text AS period_to
    FROM public.payment_events pe
    INNER JOIN public.subscriptions s ON s.id = pe.subscription_id
    WHERE s.tenant_id = ${tenantId}
    ORDER BY pe.created_at DESC
    LIMIT 100
  `);

  return getRows<{
    id: string;
    date: string;
    amount_fcfa: number;
    provider: string;
    provider_ref: string | null;
    status: string;
    period_from: string | null;
    period_to: string | null;
  }>(result).map((row) => ({
    id: row.id,
    date: row.date,
    amountFcfa: parseNumeric(row.amount_fcfa),
    provider: row.provider,
    reference: row.provider_ref,
    status: row.status,
    periodFrom: row.period_from ?? null,
    periodTo: row.period_to ?? null,
  }));
};

export const listAllRecentPayments = async (
  publicDb: TenantDb,
  tenantId?: string
): Promise<
  Array<{
    id: string;
    date: string;
    amountFcfa: number;
    provider: string;
    reference: string | null;
    status: string;
  }>
> => {
  const result = await publicDb.execute<{
    id: string;
    date: string;
    amount_fcfa: number;
    provider: string;
    provider_ref: string | null;
    status: string;
  }>(sql`
    SELECT
      pe.id::text AS id,
      pe.created_at::text AS date,
      pe.amount_fcfa,
      pe.provider::text AS provider,
      pe.provider_ref,
      pe.status::text AS status
    FROM public.payment_events pe
    INNER JOIN public.subscriptions s ON s.id = pe.subscription_id
    INNER JOIN public.tenants t ON t.id = s.tenant_id
    WHERE (
      (${tenantId ?? null}::uuid IS NOT NULL AND s.tenant_id = ${tenantId ?? null})
      OR (${tenantId ?? null}::uuid IS NULL AND t.status = 'active')
    )
    ORDER BY pe.created_at DESC
    LIMIT 100
  `);

  return getRows<{
    id: string;
    date: string;
    amount_fcfa: number;
    provider: string;
    provider_ref: string | null;
    status: string;
  }>(result).map((row) => ({
    id: row.id,
    date: row.date,
    amountFcfa: parseNumeric(row.amount_fcfa),
    provider: row.provider,
    reference: row.provider_ref,
    status: row.status,
  }));
};

export const addManualPayment = async (
  publicDb: TenantDb,
  tenantId: string,
  payload: {
    date: string;
    amount_fcfa: number;
    provider: 'manual' | 'mtn_momo' | 'orange_money';
    reference?: string;
    period_from?: string;
    period_to?: string;
  }
): Promise<void> => {
  const subscriptionResult = await publicDb.execute<{ id: string }>(sql`
    SELECT id
    FROM public.subscriptions
    WHERE tenant_id = ${tenantId}
    ORDER BY created_at DESC
    LIMIT 1
  `);
  let subscriptionId = getRows<{ id: string }>(subscriptionResult)[0]?.id;

  if (!subscriptionId) {
    const now = new Date();
    const nextMonth = new Date(now);
    nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);

    const createSubscriptionResult = await publicDb.execute<{ id: string }>(sql`
      INSERT INTO public.subscriptions (
        tenant_id,
        status,
        mrr_fcfa,
        billing_cycle,
        current_period_start,
        current_period_end
      )
      VALUES (
        ${tenantId},
        'active',
        0,
        'monthly',
        ${now},
        ${nextMonth}
      )
      RETURNING id
    `);

    subscriptionId = getRows<{ id: string }>(createSubscriptionResult)[0]?.id;
  }

  if (!subscriptionId) {
    throw new Error('Tenant not found');
  }

  await publicDb.execute(sql`
    INSERT INTO public.payment_events (subscription_id, amount_fcfa, provider, provider_ref, status, created_at, period_from, period_to)
    VALUES (
      ${subscriptionId},
      ${payload.amount_fcfa},
      ${payload.provider},
      ${payload.reference ?? null},
      'success',
      ${payload.date},
      ${payload.period_from ?? null},
      ${payload.period_to ?? null}
    )
  `);

  if (payload.period_from && payload.period_to) {
    await publicDb.execute(sql`
      UPDATE public.subscriptions
      SET current_period_start = ${payload.period_from},
          current_period_end = ${payload.period_to},
          status = 'active'
      WHERE id = ${subscriptionId}
    `);
  }

  const tenantResult = await publicDb.execute<{ schema_name: string; name: string }>(sql`
    SELECT schema_name, name
    FROM public.tenants
    WHERE id = ${tenantId}
    LIMIT 1
  `);
  const tenantRow = getRows<{ schema_name: string; name: string }>(tenantResult)[0];
  if (tenantRow) {
    emit('subscription.revenue_payout', {
      tenantId,
      schemaName: tenantRow.schema_name,
      schoolName: tenantRow.name,
      amountFcfa: payload.amount_fcfa,
      paymentDate: payload.date,
      provider: payload.provider,
      reference: payload.reference ?? null,
      periodFrom: payload.period_from ?? null,
      periodTo: payload.period_to ?? null,
    });
  }
};

const toDateLabel = (value: string | null): string => {
  if (!value) {
    return 'N/A';
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return 'N/A';
  }

  return parsed.toISOString().slice(0, 10);
};

export const sendSchoolPaymentReminder = async (
  publicDb: TenantDb,
  tenantId: string
): Promise<SchoolPaymentReminderResult> => {
  const tenant = await getTenantById(publicDb, tenantId);
  if (tenant.status === 'suspended' || tenant.status === 'cancelled') {
    throw new Error("Relance SMS indisponible: l'école est suspendue ou annulée");
  }

  const subscription = await getSchoolSubscriptionSnapshot(publicDb, tenantId);

  if (!subscription.nextDueDate || subscription.remainingCurrentPeriodFcfa <= 0) {
    throw new Error('Aucune relance requise pour cette école');
  }

  const dueDate = new Date(subscription.nextDueDate);
  if (Number.isNaN(dueDate.getTime())) {
    throw new Error('Date d’échéance invalide');
  }

  if (dueDate.getTime() > Date.now()) {
    throw new Error('Relance indisponible: échéance non dépassée');
  }

  const contact = await getSchoolContactForPaymentReminder(publicDb, tenant.schema_name);
  if (!contact?.phone) {
    throw new Error("Impossible d'envoyer la relance: aucun numéro responsable disponible");
  }

  const periodLabel = `${toDateLabel(subscription.currentPeriodStart)} -> ${toDateLabel(subscription.currentPeriodEnd)}`;

  emit('subscription.expired', {
    tenantId: tenant.id,
    schemaName: tenant.schema_name,
    schoolName: tenant.name ?? 'École',
    periodLabel,
    dueDate: toDateLabel(subscription.nextDueDate),
    remainingAmountFcfa: subscription.remainingCurrentPeriodFcfa,
    directorPhone: contact.phone,
    directorEmail: contact.email,
  });

  return {
    sentAt: new Date().toISOString(),
    recipientPhone: contact.phone,
  };
};

// ────────────────────────────────────────────────────────────────────────
// SECTION - SMS DASHBOARD, TEMPLATES, PROVIDER CONFIG
// ────────────────────────────────────────────────────────────────────────

export const getSmsDashboard = async (publicDb: TenantDb): Promise<SmsDashboardResult> => {
  await ensureAdminPublicInfrastructure(publicDb);

  const tenantsResult = await publicDb.execute<{ id: string; name: string; schema_name: string; max_sms_per_month: number }>(sql`
    SELECT id, name, schema_name, COALESCE(max_sms_per_month, 2000)::int AS max_sms_per_month
    FROM public.tenants
    ORDER BY name ASC
  `);
  const tenants = getRows<{
    id: string;
    name: string;
    schema_name: string;
    max_sms_per_month: number;
  }>(tenantsResult);

  const bySchool: SmsStatsBySchoolRow[] = [];
  const history: SmsHistoryRow[] = [];
  let sentThisMonth = 0;
  let delivered = 0;
  let total = 0;

  await processInBatches(
    tenants,
    10,
    async (tenant) => {
      try {
        const schema = quoteIdentifier(tenant.schema_name);
        const statsResult = await publicDb.execute<{ sent: number; delivered: number; total: number }>(sql.raw(`
          SELECT
            COUNT(*) FILTER (WHERE nl.status IN ('sent', 'delivered')
              AND date_trunc('month', COALESCE(nl.sent_at, nl.created_at)) = date_trunc('month', CURRENT_DATE))::int AS sent,
            COUNT(*) FILTER (WHERE nl.status = 'delivered')::int AS delivered,
            COUNT(*)::int AS total
          FROM ${schema}.notifications_log nl
        `));
        const stats = getRows<{ sent: number; delivered: number; total: number }>(statsResult)[0] ?? {
          sent: 0,
          delivered: 0,
          total: 0,
        };
        // Mutating shared accumulators is safe here: JS is single-threaded and
        // each batch's awaits resolve serially within the event loop tick that runs += .
        sentThisMonth += parseNumeric(stats.sent);
        delivered += parseNumeric(stats.delivered);
        total += parseNumeric(stats.total);

        const usedPct = tenant.max_sms_per_month > 0
          ? Math.min(100, Math.round((parseNumeric(stats.sent) / tenant.max_sms_per_month) * 100))
          : 0;

        bySchool.push({
          tenant_id: tenant.id,
          school: tenant.name,
          sent: parseNumeric(stats.sent),
          quota: tenant.max_sms_per_month,
          used_pct: usedPct,
        });

        // Audit F-T1-09 : identifiant et nom d'école liés en paramètres (plus d'échappement manuel) ;
        // schéma validé par quoteIdentifier (ci-dessus) puis échappé par drizzle (sql.identifier).
        const historyResult = await publicDb.execute<SmsHistoryRow>(sql`
          SELECT
            nl.id::text AS id,
            ${tenant.id}::text AS tenant_id,
            COALESCE(nl.sent_at, nl.created_at)::text AS date,
            ${tenant.name}::text AS school,
            nl.type::text AS type,
            nl.recipient_phone,
            nl.status::text AS status,
            nl.message
          FROM ${sql.identifier(tenant.schema_name)}.notifications_log nl
          ORDER BY COALESCE(nl.sent_at, nl.created_at) DESC
          LIMIT 20
        `);
        history.push(...getRows<SmsHistoryRow>(historyResult));
      } catch (error) {
        logSwallowed('admin.sms-stats', error);
        bySchool.push({
          tenant_id: tenant.id,
          school: tenant.name,
          sent: 0,
          quota: tenant.max_sms_per_month,
          used_pct: 0,
        });
      }
    }
  );

  history.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  return {
    sentThisMonth,
    deliveryRate: total > 0 ? Number(((delivered / total) * 100).toFixed(2)) : 0,
    activeSchools: bySchool.filter((row) => row.sent > 0).length,
    estimatedCostFcfa: sentThisMonth * 12,
    bySchool: bySchool.map((row) => ({
      tenantId: row.tenant_id,
      school: row.school,
      sent: row.sent,
      quota: row.quota,
      usedPct: row.used_pct,
    })),
    history: history.slice(0, 200).map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      date: row.date,
      school: row.school,
      type: row.type,
      recipientMasked: maskPhone(row.recipient_phone),
      status: row.status,
      message: row.message,
    })),
  };
};

export const listSmsTemplates = async (
  publicDb: TenantDb,
  tenantId?: string
): Promise<SmsTemplateItem[]> => {
  await ensureAdminPublicInfrastructure(publicDb);
  const result = await publicDb.execute<SmsTemplateRow>(sql`
    SELECT DISTINCT ON (type)
      id::text,
      tenant_id::text,
      type::text,
      message_template,
      variables,
      updated_at
    FROM public.sms_templates
    WHERE (${tenantId ?? null}::uuid IS NULL AND tenant_id IS NULL)
       OR (${tenantId ?? null}::uuid IS NOT NULL AND tenant_id = ${tenantId ?? null}::uuid)
    ORDER BY type ASC, updated_at DESC
  `);

  return getRows<SmsTemplateRow>(result).map((row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    type: row.type,
    messageTemplate: row.message_template,
    variables: row.variables ?? [],
    updatedAt: formatDateTime(row.updated_at) ?? new Date().toISOString(),
  }));
};

export const upsertSmsTemplate = async (
  publicDb: TenantDb,
  params: {
    tenantId: string | null;
    type: SmsTemplateType;
    body: UpdateSmsTemplateBody;
    adminId?: string;
  }
): Promise<void> => {
  await ensureAdminPublicInfrastructure(publicDb);
  if (params.tenantId === null) {
    const updateResult = await publicDb.execute(sql`
      UPDATE public.sms_templates
      SET
        message_template = ${params.body.message_template},
        variables = ${toTextArraySql(params.body.variables)},
        updated_at = NOW(),
        created_by = COALESCE(${params.adminId ?? null}::uuid, created_by)
      WHERE tenant_id IS NULL
        AND type = ${params.type}
    `);

    if ((updateResult.rowCount ?? 0) === 0) {
      await publicDb.execute(sql`
        INSERT INTO public.sms_templates (tenant_id, type, message_template, variables, created_by, updated_at)
        VALUES (
          NULL,
          ${params.type},
          ${params.body.message_template},
          ${toTextArraySql(params.body.variables)},
          ${params.adminId ?? null},
          NOW()
        )
      `);
    }

    return;
  }

  const updateResult = await publicDb.execute(sql`
    UPDATE public.sms_templates
    SET
      message_template = ${params.body.message_template},
      variables = ${toTextArraySql(params.body.variables)},
      updated_at = NOW(),
      created_by = COALESCE(${params.adminId ?? null}::uuid, created_by)
    WHERE tenant_id = ${params.tenantId}::uuid
      AND type = ${params.type}
  `);

  if ((updateResult.rowCount ?? 0) === 0) {
    await publicDb.execute(sql`
      INSERT INTO public.sms_templates (tenant_id, type, message_template, variables, created_by, updated_at)
      VALUES (
        ${params.tenantId}::uuid,
        ${params.type},
        ${params.body.message_template},
        ${toTextArraySql(params.body.variables)},
        ${params.adminId ?? null},
        NOW()
      )
    `);
  }
};

export const deleteTenantSmsTemplate = async (
  publicDb: TenantDb,
  tenantId: string,
  type: SmsTemplateType
): Promise<void> => {
  await ensureAdminPublicInfrastructure(publicDb);
  await publicDb.execute(sql`
    DELETE FROM public.sms_templates
    WHERE tenant_id = ${tenantId}
      AND type = ${type}
  `);
};

export const getSmsPlatformConfig = async (
  publicDb: TenantDb
): Promise<SmsPlatformConfigResult> => {
  await ensureAdminPublicInfrastructure(publicDb);
  const result = await publicDb.execute<SmsPlatformConfigRow>(sql`
    SELECT
      sms_provider,
      sms_api_base_url,
      sms_api_key_last4,
      sms_api_key_updated_at::text,
      sms_sender_id,
      sms_fallback_sender_id,
      sms_default_country_code,
      sms_alert_quota_threshold_pct,
      sms_alert_failure_threshold_count,
      sms_alert_email,
      sms_maintenance_mode,
      sms_maintenance_message,
      updated_at::text
    FROM public.app_settings
    ORDER BY updated_at DESC
    LIMIT 1
  `);
  const row = getRows<SmsPlatformConfigRow>(result)[0];
  return {
    provider: row?.sms_provider ?? 'mock',
    apiBaseUrl: row?.sms_api_base_url ?? null,
    hasApiKey: Boolean(row?.sms_api_key_last4),
    apiKeyLast4: row?.sms_api_key_last4 ?? null,
    apiKeyUpdatedAt: row?.sms_api_key_updated_at ?? null,
    senderId: row?.sms_sender_id ?? 'IvoirEdu',
    fallbackSenderId: row?.sms_fallback_sender_id ?? null,
    defaultCountryCode: row?.sms_default_country_code ?? '+225',
    alertQuotaThresholdPct: row?.sms_alert_quota_threshold_pct ?? 80,
    alertFailureThresholdCount: row?.sms_alert_failure_threshold_count ?? 5,
    alertEmail: row?.sms_alert_email ?? null,
    smsMaintenanceMode: row?.sms_maintenance_mode ?? false,
    smsMaintenanceMessage: row?.sms_maintenance_message ?? 'Service SMS en maintenance',
    updatedAt: row?.updated_at ?? new Date().toISOString(),
  };
};

export const updateSmsPlatformConfig = async (
  publicDb: TenantDb,
  payload: UpdateSmsPlatformConfigBody,
  adminId?: string
): Promise<void> => {
  await ensureAdminPublicInfrastructure(publicDb);

  let apiKeyLast4: string | null = null;
  if (payload.api_key !== undefined) {
    const compact = payload.api_key.trim();
    apiKeyLast4 = compact.slice(-4);
  }

  await publicDb.execute(sql`
    UPDATE public.app_settings
    SET
      sms_provider = CASE WHEN ${payload.provider !== undefined} THEN ${payload.provider ?? null}::varchar(50) ELSE sms_provider END,
      sms_api_base_url = CASE WHEN ${payload.api_base_url !== undefined} THEN ${payload.api_base_url ?? null}::varchar(255) ELSE sms_api_base_url END,
      sms_api_key = CASE WHEN ${payload.api_key !== undefined} THEN ${payload.api_key ?? null}::text ELSE sms_api_key END,
      sms_api_key_last4 = CASE WHEN ${payload.api_key !== undefined} THEN ${apiKeyLast4}::varchar(4) ELSE sms_api_key_last4 END,
      sms_api_key_updated_at = CASE WHEN ${payload.api_key !== undefined} THEN NOW() ELSE sms_api_key_updated_at END,
      sms_sender_id = CASE WHEN ${payload.sender_id !== undefined} THEN ${payload.sender_id ?? null}::varchar(20) ELSE sms_sender_id END,
      sms_fallback_sender_id = CASE WHEN ${payload.fallback_sender_id !== undefined} THEN ${payload.fallback_sender_id ?? null}::varchar(20) ELSE sms_fallback_sender_id END,
      sms_default_country_code = CASE WHEN ${payload.default_country_code !== undefined} THEN ${payload.default_country_code ?? null}::varchar(8) ELSE sms_default_country_code END,
      sms_alert_quota_threshold_pct = CASE WHEN ${payload.alert_quota_threshold_pct !== undefined} THEN ${payload.alert_quota_threshold_pct ?? null}::integer ELSE sms_alert_quota_threshold_pct END,
      sms_alert_failure_threshold_count = CASE WHEN ${payload.alert_failure_threshold_count !== undefined} THEN ${payload.alert_failure_threshold_count ?? null}::integer ELSE sms_alert_failure_threshold_count END,
      sms_alert_email = CASE WHEN ${payload.alert_email !== undefined} THEN ${payload.alert_email ?? null}::varchar(255) ELSE sms_alert_email END,
      sms_maintenance_mode = CASE WHEN ${payload.sms_maintenance_mode !== undefined} THEN ${payload.sms_maintenance_mode ?? null}::boolean ELSE sms_maintenance_mode END,
      sms_maintenance_message = CASE WHEN ${payload.sms_maintenance_message !== undefined} THEN ${payload.sms_maintenance_message ?? null}::text ELSE sms_maintenance_message END,
      updated_at = NOW()
    WHERE id = (SELECT id FROM public.app_settings ORDER BY updated_at DESC LIMIT 1)
  `);

  await publicDb.execute(sql`
    INSERT INTO public.sms_admin_audit_log (admin_id, action, details)
    VALUES (
      ${adminId ?? null},
      'sms_platform_config_updated',
      ${JSON.stringify({
        fields: Object.keys(payload),
      })}::jsonb
    )
  `);
};

export const listSmsPlatformAudit = async (
  publicDb: TenantDb,
  limit = 50
): Promise<SmsPlatformAuditItem[]> => {
  await ensureAdminPublicInfrastructure(publicDb);
  const result = await publicDb.execute<SmsPlatformAuditRow>(sql`
    SELECT id::text, action::text, admin_id::text, created_at::text, details
    FROM public.sms_admin_audit_log
    ORDER BY created_at DESC
    LIMIT ${limit}
  `);
  return getRows<SmsPlatformAuditRow>(result).map((row) => ({
    id: row.id,
    action: row.action,
    adminId: row.admin_id,
    createdAt: row.created_at,
    details: toRecord(row.details),
  }));
};

const monthStart = (month: string): string => `${month}-01`;
const monthFromDate = (date: Date): string =>
  `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;

const getTenantSmsFeatureConfig = async (
  publicDb: TenantDb,
  tenantId: string
): Promise<SchoolSmsFeatureConfigResult | null> => {
  await ensureSchoolSmsFeatureMonetizationColumn(publicDb);
  const result = await publicDb.execute<{
    is_enabled: boolean;
    commission_pct: string | number;
    sms_cap_per_student: number;
    monetize_parent_alerts: boolean;
    use_real_hours: boolean;
    geo_check_enabled: boolean;
  }>(sql`
    SELECT
      is_enabled,
      commission_pct,
      sms_cap_per_student,
      COALESCE(monetize_parent_alerts, false) AS monetize_parent_alerts,
      COALESCE(use_real_hours, false) AS use_real_hours,
      COALESCE(geo_check_enabled, false) AS geo_check_enabled
    FROM public.school_sms_features
    WHERE tenant_id = ${tenantId}::uuid
    LIMIT 1
  `);

  const row = getRows<{
    is_enabled: boolean;
    commission_pct: string | number;
    sms_cap_per_student: number;
    monetize_parent_alerts: boolean;
    use_real_hours: boolean;
    geo_check_enabled: boolean;
  }>(result)[0];
  if (!row) {
    return null;
  }

  return {
    is_enabled: row.is_enabled,
    commission_pct: parseNumeric(row.commission_pct),
    sms_cap_per_student: row.sms_cap_per_student,
    monetize_parent_alerts: row.monetize_parent_alerts,
    use_real_hours: row.use_real_hours,
    geo_check_enabled: row.geo_check_enabled,
  };
};

const ensureSchoolSmsFeatureMonetizationColumn = async (publicDb: TenantDb): Promise<void> => {
  await publicDb.execute(sql`
    ALTER TABLE public.school_sms_features
    ADD COLUMN IF NOT EXISTS monetize_parent_alerts boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS use_real_hours boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS geo_check_enabled boolean NOT NULL DEFAULT false
  `);
};

// ────────────────────────────────────────────────────────────────────────
// SECTION - SCHOOL-LEVEL SMS FEATURE + COMMISSIONS
// ────────────────────────────────────────────────────────────────────────

export const activateSchoolSmsFeature = async (
  publicDb: TenantDb,
  tenantId: string,
  payload: { commission_pct?: number },
  adminId?: string
): Promise<{ is_enabled: boolean; commission_pct: number; activated_at: string }> => {
  await ensureAdminPublicInfrastructure(publicDb);
  await getTenantById(publicDb, tenantId);

  const result = await publicDb.execute<{
    is_enabled: boolean;
    commission_pct: string | number;
    activated_at: string;
  }>(sql`
    INSERT INTO public.school_sms_features (
      tenant_id, is_enabled, commission_pct, activated_at, activated_by, updated_at
    )
    VALUES (${tenantId}::uuid, true, ${payload.commission_pct ?? DEFAULT_COMMISSION_PCT_AT_ACTIVATION}, NOW(), ${adminId ?? null}::uuid, NOW())
    ON CONFLICT (tenant_id)
    DO UPDATE SET
      is_enabled = true,
      -- Taux fourni > taux déjà défini (> 0) > taux par défaut à l'activation. 0 = jamais défini (valeur de départ).
      commission_pct = CASE
        WHEN ${payload.commission_pct !== undefined} THEN ${payload.commission_pct ?? 0}
        WHEN public.school_sms_features.commission_pct > 0 THEN public.school_sms_features.commission_pct
        ELSE ${DEFAULT_COMMISSION_PCT_AT_ACTIVATION}
      END,
      activated_at = NOW(),
      activated_by = EXCLUDED.activated_by,
      updated_at = NOW()
    RETURNING is_enabled, commission_pct, activated_at::text
  `);
  const row = getRows<{
    is_enabled: boolean;
    commission_pct: string | number;
    activated_at: string;
  }>(result)[0]!;
  return {
    is_enabled: row.is_enabled,
    commission_pct: parseNumeric(row.commission_pct),
    activated_at: row.activated_at,
  };
};

export const deactivateSchoolSmsFeature = async (
  publicDb: TenantDb,
  tenantId: string
): Promise<{ is_enabled: boolean }> => {
  await ensureAdminPublicInfrastructure(publicDb);
  await getTenantById(publicDb, tenantId);

  await publicDb.execute(sql`
    INSERT INTO public.school_sms_features (tenant_id, is_enabled, commission_pct, updated_at)
    VALUES (${tenantId}::uuid, false, 0, NOW())
    ON CONFLICT (tenant_id)
    DO UPDATE SET
      is_enabled = false,
      updated_at = NOW()
  `);

  return { is_enabled: false };
};

export const updateSchoolSmsFeatureConfig = async (
  publicDb: TenantDb,
  tenantId: string,
  payload: {
    commission_pct?: number;
    sms_cap_per_student?: number;
    monetizeParentAlerts?: boolean;
    useRealHours?: boolean;
    geoCheckEnabled?: boolean;
  },
  audit?: { actorId?: string | null; actorRole?: string | null }
): Promise<SchoolSmsFeatureConfigResult> => {
  await ensureAdminPublicInfrastructure(publicDb);
  await getTenantById(publicDb, tenantId);
  const before = await getTenantSmsFeatureConfig(publicDb, tenantId);

  await publicDb.execute(sql`
    INSERT INTO public.school_sms_features (
      tenant_id, is_enabled, commission_pct, sms_cap_per_student, monetize_parent_alerts,
      use_real_hours, geo_check_enabled, updated_at
    )
    VALUES (
      ${tenantId}::uuid,
      false,
      ${payload.commission_pct ?? 0},
      ${payload.sms_cap_per_student ?? 60},
      ${payload.monetizeParentAlerts ?? false},
      ${payload.useRealHours ?? false},
      ${payload.geoCheckEnabled ?? false},
      NOW()
    )
    ON CONFLICT (tenant_id)
    DO UPDATE SET
      commission_pct = CASE
        WHEN ${payload.commission_pct !== undefined}
          THEN ${payload.commission_pct ?? 0}
        ELSE public.school_sms_features.commission_pct
      END,
      sms_cap_per_student = CASE
        WHEN ${payload.sms_cap_per_student !== undefined}
          THEN ${payload.sms_cap_per_student ?? 60}
        ELSE public.school_sms_features.sms_cap_per_student
      END,
      monetize_parent_alerts = CASE
        WHEN ${payload.monetizeParentAlerts !== undefined}
          THEN ${payload.monetizeParentAlerts ?? false}
        ELSE public.school_sms_features.monetize_parent_alerts
      END,
      use_real_hours = CASE
        WHEN ${payload.useRealHours !== undefined}
          THEN ${payload.useRealHours ?? false}
        ELSE public.school_sms_features.use_real_hours
      END,
      geo_check_enabled = CASE
        WHEN ${payload.geoCheckEnabled !== undefined}
          THEN ${payload.geoCheckEnabled ?? false}
        ELSE public.school_sms_features.geo_check_enabled
      END,
      updated_at = NOW()
  `);

  const config = await getTenantSmsFeatureConfig(publicDb, tenantId);
  const resolved = (
    config ?? {
      is_enabled: false,
      commission_pct: payload.commission_pct ?? 0,
      sms_cap_per_student: payload.sms_cap_per_student ?? 60,
      monetize_parent_alerts: payload.monetizeParentAlerts ?? false,
      use_real_hours: payload.useRealHours ?? false,
      geo_check_enabled: payload.geoCheckEnabled ?? false,
    }
  );

  if (payload.monetizeParentAlerts !== undefined) {
    await publicDb.execute(sql`
      INSERT INTO public.audit_financial_events (
        tenant_id,
        actor_id,
        actor_role,
        action,
        payload_before,
        payload_after
      )
      VALUES (
        ${tenantId}::uuid,
        ${audit?.actorId ?? null}::uuid,
        ${audit?.actorRole ?? 'super_admin'},
        'update_monetize_parent_alerts',
        ${before ? JSON.stringify({ value: before.monetize_parent_alerts }) : null}::jsonb,
        ${JSON.stringify({ value: payload.monetizeParentAlerts })}::jsonb
      )
    `);
  }

  if (payload.useRealHours !== undefined || payload.geoCheckEnabled !== undefined) {
    await publicDb.execute(sql`
      INSERT INTO public.audit_financial_events (
        tenant_id,
        actor_id,
        actor_role,
        action,
        payload_before,
        payload_after
      )
      VALUES (
        ${tenantId}::uuid,
        ${audit?.actorId ?? null}::uuid,
        ${audit?.actorRole ?? 'super_admin'},
        'update_school_features',
        ${before ? JSON.stringify({
          use_real_hours: before.use_real_hours,
          geo_check_enabled: before.geo_check_enabled,
        }) : null}::jsonb,
        ${JSON.stringify({
          use_real_hours: resolved.use_real_hours,
          geo_check_enabled: resolved.geo_check_enabled,
        })}::jsonb
      )
    `);
  }

  return resolved;
};

export const syncSchoolSmsCommission = async (
  publicDb: TenantDb,
  tenantId: string,
  month: string,
  actor?: { actorId: string | null; actorRole: string }
): Promise<{
  tenant_id: string;
  period_month: string;
  total_subscriptions_fcfa: number;
  commission_pct: number;
  commission_due_fcfa: number;
  commission_paid_fcfa: number;
}> => {
  const tenant = await getTenantById(publicDb, tenantId);
  const config = await getTenantSmsFeatureConfig(publicDb, tenantId);
  const commissionPct = config?.commission_pct ?? 0;

  const revenue = await withTenantSchema(tenant.schema_name, async (tenantDb) => {
    const repository = new SubscriptionsRepository(tenantDb);
    return repository.computeMonthlyRevenue(month);
  });

  const total = revenue.total_subscriptions_fcfa;
  const due = Math.round((total * commissionPct) / 100);
  const periodMonth = monthStart(month);
  const beforeResult = await publicDb.execute<{
    period_month: string;
    total_subscriptions_fcfa: number;
    commission_pct: string | number;
    commission_due_fcfa: number;
    commission_paid_fcfa: number;
  }>(sql`
    SELECT
      period_month::text,
      total_subscriptions_fcfa,
      commission_pct,
      commission_due_fcfa,
      commission_paid_fcfa
    FROM public.edutrack_commission_records
    WHERE tenant_id = ${tenantId}::uuid
      AND period_month = ${periodMonth}::date
    LIMIT 1
  `);
  const beforeRow = getRows<{
    period_month: string;
    total_subscriptions_fcfa: number;
    commission_pct: string | number;
    commission_due_fcfa: number;
    commission_paid_fcfa: number;
  }>(beforeResult)[0] ?? null;

  const result = await publicDb.execute<{
    tenant_id: string;
    period_month: string;
    total_subscriptions_fcfa: number;
    commission_pct: string | number;
    commission_due_fcfa: number;
    commission_paid_fcfa: number;
  }>(sql`
    INSERT INTO public.edutrack_commission_records (
      tenant_id,
      period_month,
      total_subscriptions_fcfa,
      commission_pct,
      commission_due_fcfa,
      commission_paid_fcfa,
      created_at,
      updated_at
    )
    VALUES (
      ${tenantId}::uuid,
      ${periodMonth}::date,
      ${total},
      ${commissionPct},
      ${due},
      0,
      NOW(),
      NOW()
    )
    ON CONFLICT (tenant_id, period_month)
    DO UPDATE SET
      total_subscriptions_fcfa = EXCLUDED.total_subscriptions_fcfa,
      commission_pct = EXCLUDED.commission_pct,
      commission_due_fcfa = EXCLUDED.commission_due_fcfa,
      updated_at = NOW()
    RETURNING
      tenant_id::text,
      period_month::text,
      total_subscriptions_fcfa,
      commission_pct,
      commission_due_fcfa,
      commission_paid_fcfa
  `);

  const row = getRows<{
    tenant_id: string;
    period_month: string;
    total_subscriptions_fcfa: number;
    commission_pct: string | number;
    commission_due_fcfa: number;
    commission_paid_fcfa: number;
  }>(result)[0]!;
  const payloadAfter = {
    tenant_id: row.tenant_id,
    period_month: row.period_month,
    total_subscriptions_fcfa: row.total_subscriptions_fcfa,
    commission_pct: parseNumeric(row.commission_pct),
    commission_due_fcfa: row.commission_due_fcfa,
    commission_paid_fcfa: row.commission_paid_fcfa,
  };

  await publicDb.execute(sql`
    INSERT INTO public.audit_financial_events (
      tenant_id,
      actor_id,
      actor_role,
      action,
      payload_before,
      payload_after
    )
    VALUES (
      ${tenantId}::uuid,
      ${actor?.actorId ?? null}::uuid,
      ${actor?.actorRole ?? 'system'},
      ${'admin.sync_commission'},
      ${beforeRow ? JSON.stringify(beforeRow) : null}::jsonb,
      ${JSON.stringify(payloadAfter)}::jsonb
    )
  `);

  return payloadAfter;
};

export const recordSchoolCommissionReceived = async (
  publicDb: TenantDb,
  tenantId: string,
  payload: {
    period_month: string;
    amount_fcfa: number;
    payment_method?: 'cash' | 'momo_mtn' | 'momo_orange' | 'bank_transfer';
    notes?: string;
    idempotency_key: string;
  },
  actor: { actorId: string | null; actorRole: string }
): Promise<{
  period_month: string;
  commission_due_fcfa: number;
  commission_paid_fcfa: number;
  commission_remaining_fcfa: number;
  overpaid: boolean;
  idempotency_replayed: boolean;
}> => {
  const periodMonth = monthStart(payload.period_month);
  const action = 'admin.record_commission_received';
  await syncSchoolSmsCommission(publicDb, tenantId, payload.period_month, actor);

  return publicDb.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${action}:${tenantId}:${payload.idempotency_key}`}))`);

    const replay = await tx.execute<{ payload_after: unknown }>(sql`
      SELECT payload_after
      FROM public.audit_financial_events
      WHERE action = ${action}
        AND tenant_id = ${tenantId}::uuid
        AND idempotency_key = ${payload.idempotency_key}::uuid
      LIMIT 1
    `);
    const replayRow = getRows<{ payload_after: unknown }>(replay)[0];
    if (replayRow?.payload_after && typeof replayRow.payload_after === 'object') {
      return {
        ...(replayRow.payload_after as {
          period_month: string;
          commission_due_fcfa: number;
          commission_paid_fcfa: number;
          commission_remaining_fcfa: number;
          overpaid: boolean;
        }),
        idempotency_replayed: true,
      };
    }

    const beforeResult = await tx.execute<{
      period_month: string;
      commission_due_fcfa: number;
      commission_paid_fcfa: number;
    }>(sql`
      SELECT period_month::text, commission_due_fcfa, commission_paid_fcfa
      FROM public.edutrack_commission_records
      WHERE tenant_id = ${tenantId}::uuid
        AND period_month = ${periodMonth}::date
      LIMIT 1
    `);
    const beforeRow = getRows<{
      period_month: string;
      commission_due_fcfa: number;
      commission_paid_fcfa: number;
    }>(beforeResult)[0] ?? null;

    const result = await tx.execute<{
      period_month: string;
      commission_due_fcfa: number;
      commission_paid_fcfa: number;
    }>(sql`
      UPDATE public.edutrack_commission_records
      SET
        commission_paid_fcfa = commission_paid_fcfa + ${payload.amount_fcfa},
        last_payment_at = NOW(),
        notes = COALESCE(${payload.notes ?? null}, notes),
        updated_at = NOW()
      WHERE tenant_id = ${tenantId}::uuid
        AND period_month = ${periodMonth}::date
      RETURNING period_month::text, commission_due_fcfa, commission_paid_fcfa
    `);

    const row = getRows<{
      period_month: string;
      commission_due_fcfa: number;
      commission_paid_fcfa: number;
    }>(result)[0]!;
    const remaining = Math.max(0, row.commission_due_fcfa - row.commission_paid_fcfa);
    const overpaid = row.commission_paid_fcfa > row.commission_due_fcfa;
    const payloadAfter = {
      period_month: row.period_month,
      commission_due_fcfa: row.commission_due_fcfa,
      commission_paid_fcfa: row.commission_paid_fcfa,
      commission_remaining_fcfa: remaining,
      overpaid,
      amount_fcfa: payload.amount_fcfa,
      payment_method: payload.payment_method ?? null,
      notes: payload.notes ?? null,
    };

    await tx.execute(sql`
      INSERT INTO public.audit_financial_events (
        tenant_id,
        actor_id,
        actor_role,
        action,
        idempotency_key,
        payload_before,
        payload_after
      )
      VALUES (
        ${tenantId}::uuid,
        ${actor.actorId}::uuid,
        ${actor.actorRole},
        ${action},
        ${payload.idempotency_key}::uuid,
        ${beforeRow ? JSON.stringify(beforeRow) : null}::jsonb,
        ${JSON.stringify(payloadAfter)}::jsonb
      )
    `);

    return { ...payloadAfter, idempotency_replayed: false };
  });
};

export const listSchoolCommissionPayments = async (
  publicDb: TenantDb,
  tenantId: string,
  month?: string
): Promise<
  Array<{
    id: string;
    period_month: string;
    amount_fcfa: number;
    payment_method: string | null;
    notes: string | null;
    created_at: string;
  }>
> => {
  const targetMonth = month ?? monthFromDate(new Date());
  const result = await publicDb.execute<{
    id: string;
    period_month: string;
    amount_fcfa: number;
    payment_method: string | null;
    notes: string | null;
    created_at: string;
    payload_before: unknown;
    payload_after: unknown;
  }>(sql`
    SELECT
      id::text AS id,
      payload_after->>'period_month' AS period_month,
      COALESCE((payload_after->>'amount_fcfa')::int, 0) AS amount_fcfa,
      payload_after->>'payment_method' AS payment_method,
      payload_after->>'notes' AS notes,
      created_at::text AS created_at,
      payload_before,
      payload_after
    FROM public.audit_financial_events
    WHERE action IN ('admin.record_commission_received', 'subscriptions.record_commission_payment')
      AND tenant_id = ${tenantId}::uuid
      AND LEFT(COALESCE(payload_after->>'period_month', ''), 7) = ${targetMonth}
    ORDER BY created_at DESC
  `);
  const rows = getRows<{
    id: string;
    period_month: string;
    amount_fcfa: number;
    payment_method: string | null;
    notes: string | null;
    created_at: string;
    payload_before: unknown;
    payload_after: unknown;
  }>(result);

  const mapped = rows.map((row) => {
    if (row.amount_fcfa > 0) {
      return row;
    }
    const before =
      typeof row.payload_before === 'object' && row.payload_before !== null
        ? (row.payload_before as { commission_paid_fcfa?: number })
        : null;
    const after =
      typeof row.payload_after === 'object' && row.payload_after !== null
        ? (row.payload_after as { commission_paid_fcfa?: number })
        : null;
    const fallbackAmount = Math.max(
      0,
      Number(after?.commission_paid_fcfa ?? 0) - Number(before?.commission_paid_fcfa ?? 0)
    );
    return {
      ...row,
      amount_fcfa: fallbackAmount,
    };
  });

  // Si aucun événement d'audit trouvé pour ce mois, fallback sur edutrack_commission_records
  // (cas des reversements importés ou enregistrés avant la mise en place de l'audit trail)
  if (mapped.length === 0) {
    const monthDate = `${targetMonth}-01`;
    const fallbackResult = await publicDb.execute<{
      period_month: string;
      amount_fcfa: number;
      created_at: string;
    }>(sql`
      SELECT
        period_month::text AS period_month,
        commission_paid_fcfa::int AS amount_fcfa,
        COALESCE(last_payment_at, updated_at)::text AS created_at
      FROM public.edutrack_commission_records
      WHERE tenant_id = ${tenantId}::uuid
        AND period_month = ${monthDate}::date
        AND commission_paid_fcfa > 0
      LIMIT 1
    `);
    const fallbackRow = getRows<{ period_month: string; amount_fcfa: number; created_at: string }>(fallbackResult)[0];
    if (fallbackRow) {
      return [
        {
          id: `fallback-${tenantId}-${targetMonth}`,
          period_month: fallbackRow.period_month.slice(0, 7),
          amount_fcfa: fallbackRow.amount_fcfa,
          payment_method: null,
          notes: 'Historique importé (reversement cumulé)',
          created_at: fallbackRow.created_at,
        },
      ];
    }
    return [];
  }

  const ascByCreatedAt = [...rows].sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
  );
  const firstRow = ascByCreatedAt[0];
  const firstBefore =
    typeof firstRow?.payload_before === 'object' && firstRow.payload_before !== null
      ? Number((firstRow.payload_before as { commission_paid_fcfa?: number }).commission_paid_fcfa ?? 0)
      : 0;
  if (firstBefore > 0) {
    return [
      ...mapped,
      {
        id: `opening-${tenantId}-${targetMonth}`,
        period_month: targetMonth,
        amount_fcfa: firstBefore,
        payment_method: null,
        notes: 'Solde reporté (reversements antérieurs)',
        created_at: firstRow?.created_at ?? `${targetMonth}-01T00:00:00.000Z`,
      },
    ];
  }

  return mapped;
};

export const getSchoolSmsFeatureStats = async (
  publicDb: TenantDb,
  tenantId: string
): Promise<{
  config: SchoolSmsFeatureConfigResult;
  current_month: {
    subscriptions_active: number;
    subscriptions_new: number;
    total_collected_fcfa: number;
    commission_due_fcfa: number;
    commission_paid_fcfa: number;
    commission_remaining_fcfa: number;
  };
  history: Array<{
    month: string;
    subscriptions_active: number;
    subscriptions_new: number;
    total_collected_fcfa: number;
    commission_due_fcfa: number;
    commission_paid_fcfa: number;
    commission_remaining_fcfa: number;
  }>;
  sms_sent_this_month: number;
}> => {
  const tenant = await getTenantById(publicDb, tenantId);
  const config =
    (await getTenantSmsFeatureConfig(publicDb, tenantId)) ?? {
      is_enabled: false,
      commission_pct: 0,
      sms_cap_per_student: 60,
      monetize_parent_alerts: false,
      use_real_hours: false,
      geo_check_enabled: false,
    };
  const currentMonth = monthFromDate(new Date());

  const [currentMonthStats, history, smsSentThisMonth] = await withTenantSchema(
    tenant.schema_name,
    async (tenantDb) => {
      const repo = new SubscriptionsRepository(tenantDb);
      const current = await repo.getRevenueSummary({ tenantId, month: currentMonth });
      // Même règle que la page de l'école : parts mémorisées aux paiements (pas un taux fixe).
      const due = current.commission_due_fcfa;
      const currentStats = {
        subscriptions_active: current.subscriptions_active_count,
        subscriptions_new: current.subscriptions_new_this_month,
        total_collected_fcfa: current.total_collected_fcfa,
        commission_due_fcfa: due,
        commission_paid_fcfa: current.commission_paid_fcfa,
        commission_remaining_fcfa: Math.max(0, due - current.commission_paid_fcfa),
      };

      const historyItems: Array<{
        month: string;
        subscriptions_active: number;
        subscriptions_new: number;
        total_collected_fcfa: number;
        commission_due_fcfa: number;
        commission_paid_fcfa: number;
        commission_remaining_fcfa: number;
      }> = [];
      for (let i = 0; i < 12; i += 1) {
        const date = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - i, 1));
        const month = monthFromDate(date);
        const summary = await repo.getRevenueSummary({ tenantId, month });
        const commissionDue = summary.commission_due_fcfa;
        historyItems.push({
          month,
          subscriptions_active: summary.subscriptions_active_count,
          subscriptions_new: summary.subscriptions_new_this_month,
          total_collected_fcfa: summary.total_collected_fcfa,
          commission_due_fcfa: commissionDue,
          commission_paid_fcfa: summary.commission_paid_fcfa,
          commission_remaining_fcfa: Math.max(0, commissionDue - summary.commission_paid_fcfa),
        });
      }

      const smsResult = await tenantDb.execute<{ total: string | number }>(sql`
        SELECT COALESCE(SUM(sms_sent_count), 0) AS total
        FROM sms_usage_log
        WHERE month = ${currentMonth}
      `);

      return [
        currentStats,
        historyItems,
        Math.round(parseNumeric(getRows<{ total: string | number }>(smsResult)[0]?.total ?? 0)),
      ] as const;
    }
  );

  return {
    config,
    current_month: currentMonthStats,
    history,
    sms_sent_this_month: smsSentThisMonth,
  };
};

/**
 * Écoles traitées en parallèle par les statistiques globales. Chaque école tient une connexion d'école
 * et en demande une seconde (requêtes publiques) : au-delà de la moitié du pool, toutes attendent leur
 * seconde connexion en tenant la première (interblocage → expirations). Borné à (pool - 1) / 2, au plus 4.
 */
const GLOBAL_STATS_CONCURRENCY = Math.max(1, Math.min(4, Math.floor((Number(process.env.PG_POOL_MAX ?? 10) - 1) / 2)));

export const getSmsFeatureGlobalStats = async (
  publicDb: TenantDb,
  month?: string
): Promise<
  Array<{
    school_name: string;
    tenant_id: string;
    subscriptions_active: number;
    total_collected_fcfa: number;
    commission_pct: number;
    commission_due_fcfa: number;
    commission_paid_fcfa: number;
    commission_remaining_fcfa: number;
    // Cumul depuis sept (année scolaire)
    collected_ytd_fcfa: number;
    commission_ytd_fcfa: number;
    // SMS abonnements parents ce mois
    sms_sent_this_month: number;
    is_overdue: boolean;
    last_payment_at: string | null;
  }>
> => {
  const rows = await publicDb.execute<{ tenant_id: string; school_name: string; schema_name: string; commission_pct: string | number }>(sql`
    SELECT t.id::text AS tenant_id, t.name AS school_name, t.schema_name,
           f.commission_pct AS commission_pct
    FROM public.tenants t
    INNER JOIN public.school_sms_features f ON f.tenant_id = t.id
    WHERE f.is_enabled = true
    ORDER BY t.name ASC
  `);

  const schools = getRows<{ tenant_id: string; school_name: string; schema_name: string; commission_pct: string | number }>(rows);
  const targetMonth = month ?? monthFromDate(new Date());

  // Année scolaire courante : sept → août
  const now = new Date();
  const syYear = now.getMonth() >= 8 ? now.getFullYear() : now.getFullYear() - 1;
  const syStartMonth = `${syYear}-09`;

  // Audit T12 (F-T12-11) : une requête par école, toutes en parallèle, saturait le pool PostgreSQL
  // (« timeout exceeded when trying to connect ») et les écoles en échec disparaissaient de la liste.
  // Traitement par lots de taille bornée.
  const computeSchool = async (school: (typeof schools)[number]) => {
      const commissionPct = parseNumeric(school.commission_pct);
      try {
        const metrics = await withTenantSchema(school.schema_name, async (tenantDb) => {
          const repo = new SubscriptionsRepository(tenantDb);

          // Stats du mois ciblé
          const summary = await repo.getRevenueSummary({ tenantId: school.tenant_id, month: targetMonth });
          // Même règle que la page de l'école : parts mémorisées aux paiements, pas le taux actuel
          // appliqué rétroactivement (un changement de taux ne réécrit pas les mois passés).
          const due = summary.commission_due_fcfa;

          // Cumul annuel : encaissé depuis début d'année scolaire jusqu'au mois ciblé inclus
          const ytdResult = await tenantDb.execute<{ total: string | number }>(sql`
            SELECT COALESCE(SUM(sp.amount_fcfa), 0) AS total
            FROM subscription_payments sp
            WHERE DATE_TRUNC('month', sp.paid_at) >= ${syStartMonth + '-01'}::date
              AND DATE_TRUNC('month', sp.paid_at) <= ${targetMonth + '-01'}::date
          `);
          const collectedYtd = Math.round(parseNumeric(getRows<{ total: string | number }>(ytdResult)[0]?.total ?? 0));

          // SMS envoyés via abonnements parents (sms_usage_log = SMS de notification absence)
          const smsResult = await tenantDb.execute<{ total: string | number }>(sql`
            SELECT COALESCE(SUM(sms_sent_count), 0) AS total
            FROM sms_usage_log
            WHERE month = ${targetMonth}
          `);

          return {
            subscriptions_active: summary.subscriptions_active_count,
            total_collected_fcfa: summary.total_collected_fcfa,
            commission_due_fcfa: due,
            commission_paid_fcfa: summary.commission_paid_fcfa,
            commission_remaining_fcfa: Math.max(0, due - summary.commission_paid_fcfa),
            collected_ytd_fcfa: collectedYtd,
            commission_ytd_fcfa: await repo.getCommissionDue({ tenantId: school.tenant_id, fromMonth: syStartMonth, toMonth: targetMonth }),
            sms_sent_this_month: Math.round(parseNumeric(getRows<{ total: string | number }>(smsResult)[0]?.total ?? 0)),
          };
        });

        const monthDate = `${targetMonth}-01`;
        const lastPaymentResult = await publicDb.execute<{ last_payment_at: string | null }>(sql`
          SELECT last_payment_at::text
          FROM public.edutrack_commission_records
          WHERE tenant_id = ${school.tenant_id}::uuid
            AND period_month = ${monthDate}::date
          LIMIT 1
        `);
        const lastPaymentAt = lastPaymentResult.rows[0]?.last_payment_at ?? null;
        return {
          school_name: school.school_name,
          tenant_id: school.tenant_id,
          subscriptions_active: metrics.subscriptions_active,
          total_collected_fcfa: metrics.total_collected_fcfa,
          commission_pct: commissionPct,
          commission_due_fcfa: metrics.commission_due_fcfa,
          commission_paid_fcfa: metrics.commission_paid_fcfa,
          commission_remaining_fcfa: metrics.commission_remaining_fcfa,
          collected_ytd_fcfa: metrics.collected_ytd_fcfa,
          commission_ytd_fcfa: metrics.commission_ytd_fcfa,
          sms_sent_this_month: metrics.sms_sent_this_month,
          is_overdue: metrics.commission_remaining_fcfa > 0,
          last_payment_at: lastPaymentAt,
        };
      } catch (error) {
        logSwallowed('admin.commission-metrics', error, { tenantId: school.tenant_id });
        return null;
      }
  };
  const resolved: Array<Awaited<ReturnType<typeof computeSchool>>> = [];
  for (let index = 0; index < schools.length; index += GLOBAL_STATS_CONCURRENCY) {
    resolved.push(...await Promise.all(schools.slice(index, index + GLOBAL_STATS_CONCURRENCY).map(computeSchool)));
  }

  return resolved
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => b.commission_remaining_fcfa - a.commission_remaining_fcfa);
};

// Maintenance + admin cache utilities are now in admin.maintenance.service.ts.
export {
  getMaintenanceConfig,
  updateMaintenanceConfig,
  clearAdminCache,
} from './admin.maintenance.service.js';

// ────────────────────────────────────────────────────────────────────────
// SECTION - IMPERSONATION
// ────────────────────────────────────────────────────────────────────────

export const setMidYearFlag = async (
  publicDb: TenantDb,
  tenantId: string,
  enabled: boolean
): Promise<void> => {
  await publicDb.execute(sql`
    UPDATE public.tenants
    SET mid_year_onboarding = ${enabled}, updated_at = NOW()
    WHERE id = ${tenantId}
  `);
};
