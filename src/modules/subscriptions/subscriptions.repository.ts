import { sql } from 'drizzle-orm';
import { confirmedSchoolStudent } from '../../shared/database/confirmed-school-membership.js';
import { foldedSql, foldSearchTerm } from '../../shared/database/search-fold.js';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { db as publicDb } from '../../shared/database/db.js';
import {
  addDaysIso,
  addMonthsIso,
  monthKeyInBusinessTimezone,
  todayInBusinessTimezone,
} from '../../shared/utils/business-time.js';
import type { NotificationChannel, SubscriptionStatus } from './subscriptions.types.js';
import { logSwallowed } from '../../shared/observability/logger.js';

type TenantDb = NodePgDatabase<Record<string, unknown>>;

export type EnrolledParentRow = {
  phone_key: string;
  parent_name: string | null;
  parent_email: string | null;
  students: Array<{ id: string; full_name: string; class_id: string; class_name: string; matricule: string | null }>;
  parent_id: string | null;
  subscription_id: string | null;
  subscription_status: string | null;
  subscription_ends_at: string | null;
};

type PublicFeatureRow = {
  tenant_id: string;
  is_enabled: boolean;
  monetize_parent_alerts: boolean;
  sms_cap_per_student: number;
  commission_pct: string | number;
  sms_unit_price_fcfa: number | null;
  mandatory_at_enrollment: boolean;
  imposed_duration_months: number | null;
  show_on_school_receipt: boolean;
  use_real_hours: boolean;
  geo_check_enabled: boolean;
  checkout_tolerance_minutes: number;
};

type ParentListRow = {
  parent_id: string;
  full_name: string;
  phone: string;
  email: string | null;
  access_sent_at: string | null;
  subscription_id: string | null;
  status: SubscriptionStatus | null;
  ends_at: string | null;
  starts_at: string | null;
  total_amount_fcfa: number | null;
  duration_months: number | null;
  created_at: string | null;
  active_total_amount_fcfa: number | null;
  active_duration_months: number | null;
  active_ends_at: string | null;
  month_total_amount_fcfa: number | null;
  month_duration_months: number | null;
  month_ends_at: string | null;
  month_starts_at: string | null;
  month_created_at: string | null;
  month_days_remaining: number | null;
  month_monthly_amount_fcfa: number | null;
  active_monthly_amount_fcfa: number | null;
  created_by: string | null;
  created_by_name: string | null;
  students: Array<{ id: string; full_name: string }>;
};

type ParentDetailRow = {
  id: string;
  full_name: string;
  phone: string;
  email: string | null;
  is_active: boolean;
  access_sent_at: string | null;
  created_at: string;
};

type ParentPhoneRow = { id: string };

/** Dernier abonnement de chaque enfant d'un parent (renouvellement par enfant). */
export type RenewalCandidateRow = {
  subscription_id: string;
  student_id: string;
  status: SubscriptionStatus;
  ends_at: string;
  auto_renew_alert: boolean;
  enrolled: boolean;
};
export type EnrollmentParentContextRow = {
  student_id: string;
  student_name: string;
  parent_id: string | null;
  parent_name: string | null;
  parent_phone: string | null;
  parent_email: string | null;
};

type SubscriptionRow = {
  id: string;
  status: SubscriptionStatus;
  unit_price_fcfa: number;
  student_count: number;
  total_amount_fcfa: number;
  duration_months: number;
  starts_at: string;
  ends_at: string;
  auto_renew_alert: boolean;
  renewed_count: number;
  created_at: string;
  cancelled_at: string | null;
  cancelled_by_name: string | null;
  created_by: string | null;
  created_by_name: string | null;
};

type StudentRow = {
  id: string;
  full_name: string;
  class_name: string | null;
  registration_number: string | null;
};
type ActorRow = { id: string };
type ClassCatalogRow = { id: string; name: string; students_count: number };
type ClassStudentCatalogRow = {
  id: string;
  full_name: string;
  class_id: string;
  class_name: string;
  registration_number: string | null;
};
type PaymentRow = {
  id: string;
  amount_fcfa: number;
  payment_method: string;
  paid_at: string;
  created_at: string;
  notes: string | null;
};

type RevenueSubscriptionDetailRow = {
  payment_id: string;
  parent_id: string;
  full_name: string;
  phone: string;
  subscription_id: string;
  paid_at: string;
  amount_fcfa: number;
  payment_method: string;
  duration_months: number;
  starts_at: string;
  ends_at: string;
  students_count: number;
};

type ActiveLinkRow = {
  subscription_id: string;
  parent_phone: string;
  parent_email: string | null;
  ends_at: string;
};

export type ParentAlertContactRow = {
  parent_id: string | null;
  subscription_id: string | null;
  parent_phone: string;
  parent_email: string | null;
  starts_at?: string | null;
  ends_at: string | null;
  subscription_status: SubscriptionStatus | null;
  priority?: number;
};


const firstDayOfMonth = (month: string): string => `${month}-01`;
const lastDayOfMonth = (month: string): string => {
  const [yearRaw, monthRaw] = month.split('-');
  const year = Number(yearRaw);
  const monthNumber = Number(monthRaw);
  return new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
};

/** Conflit d'écriture détecté dans une transaction d'abonnement (traduit en 409 par le service). */
export class SubscriptionWriteConflict extends Error {
  constructor(public readonly code: 'SUBSCRIPTION_ALREADY_RENEWED' | 'SUBSCRIPTION_ALREADY_ACTIVE', message: string) {
    super(message);
    this.name = 'SubscriptionWriteConflict';
  }
}

type SubscriptionTx = { execute: TenantDb['execute'] };

/** Audit F-T7-22 : sérialise les écritures d'abonnement d'un même parent. */
const lockParentSubscriptions = async (tx: SubscriptionTx, parentId: string): Promise<void> => {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`parent-subscriptions:${parentId}`}::text, 0))`);
};

/**
 * Audit F-T7-24 / Q-T7e-1 : un parent ne peut pas payer deux fois la même
 * période pour un même élève (le renouvellement est fait pour prolonger).
 */
const assertNoOverlappingSubscription = async (
  tx: SubscriptionTx,
  input: { parentId: string; studentIds: string[]; startsAt: string; endsAt: string }
): Promise<void> => {
  if (input.studentIds.length === 0) return;
  const result = await tx.execute<{ student_id: string }>(sql`
    SELECT student_id::text
    FROM parent_subscriptions
    WHERE parent_id = ${input.parentId}::uuid
      AND student_id IN (${sql.join(input.studentIds.map((id) => sql`${id}::uuid`), sql`, `)})
      AND status = 'active'
      AND starts_at <= ${input.endsAt}::date
      AND ends_at >= ${input.startsAt}::date
    LIMIT 1
  `);
  if (result.rows.length > 0) {
    throw new SubscriptionWriteConflict(
      'SUBSCRIPTION_ALREADY_ACTIVE',
      'Ce parent a déjà un abonnement en cours pour cet élève sur cette période : utilisez « Renouveler » à son échéance.'
    );
  }
};

/** Référence partagée entre le journal du rappel d'échéance et son job SMS. */
export const subscriptionExpiryQueueRef = (subscriptionId: string): string => `subscription-expiry-${subscriptionId}`;

export class SubscriptionsRepository {
  constructor(private readonly tenantDb: TenantDb) {}

  async resolveActorUserId(actorUserId: string): Promise<string | null> {
    const actorResult = await this.tenantDb.execute<ActorRow>(sql`
      SELECT id::text AS id
      FROM users
      WHERE id = ${actorUserId}::uuid
      LIMIT 1
    `);
    const actor = actorResult.rows[0]?.id;
    if (actor) {
      return actor;
    }

    const fallbackResult = await this.tenantDb.execute<ActorRow>(sql`
      SELECT id::text AS id
      FROM users
      WHERE role IN ('director', 'staff')
      ORDER BY created_at ASC
      LIMIT 1
    `);
    return fallbackResult.rows[0]?.id ?? null;
  }

  /**
   * Libellés des années scolaires qui chevauchent la période (mois `AAAA-MM`), de la plus ancienne à la plus récente.
   * Affichage seul (sous-titre du bilan PDF) : aucune règle de gestion.
   */
  async listSchoolYearLabelsOverlapping(periodFrom: string, periodTo: string): Promise<string[]> {
    const result = await this.tenantDb.execute<{ label: string }>(sql`
      SELECT label
      FROM school_years
      WHERE status <> 'draft'
        AND start_date <= (date_trunc('month', ${`${periodTo}-01`}::date) + interval '1 month - 1 day')::date
        AND end_date >= ${`${periodFrom}-01`}::date
      ORDER BY start_date ASC
    `);
    return result.rows.map((row) => row.label);
  }

  async getTenantIdBySchemaName(schemaName: string): Promise<string | null> {
    const result = await publicDb.execute<{ id: string }>(sql`
      SELECT id::text AS id
      FROM public.tenants
      WHERE schema_name = ${schemaName}
      LIMIT 1
    `);
    return result.rows[0]?.id ?? null;
  }

  async getSmsFeatureByTenantId(tenantId: string): Promise<PublicFeatureRow | null> {
    try {
      const result = await publicDb.execute<PublicFeatureRow>(sql`
        SELECT
          tenant_id::text,
          is_enabled,
          COALESCE(monetize_parent_alerts, false) AS monetize_parent_alerts,
          sms_cap_per_student,
          commission_pct,
          sms_unit_price_fcfa,
          COALESCE(mandatory_at_enrollment, false) AS mandatory_at_enrollment,
          imposed_duration_months,
          COALESCE(show_on_school_receipt, false) AS show_on_school_receipt,
          COALESCE(use_real_hours, false) AS use_real_hours,
          COALESCE(geo_check_enabled, false) AS geo_check_enabled,
          COALESCE(checkout_tolerance_minutes, 5)::int AS checkout_tolerance_minutes
        FROM public.school_sms_features
        WHERE tenant_id = ${tenantId}::uuid
        LIMIT 1
      `);
      return result.rows[0] ?? null;
    } catch (error) {
      if ((error as { cause?: { code?: string }; code?: string }).cause?.code !== '42703') {
        throw error;
      }
      const fallback = await publicDb.execute<Omit<PublicFeatureRow, 'monetize_parent_alerts' | 'use_real_hours' | 'geo_check_enabled' | 'checkout_tolerance_minutes' | 'mandatory_at_enrollment' | 'imposed_duration_months' | 'show_on_school_receipt'>>(sql`
        SELECT
          tenant_id::text,
          is_enabled,
          sms_cap_per_student,
          commission_pct,
          sms_unit_price_fcfa
        FROM public.school_sms_features
        WHERE tenant_id = ${tenantId}::uuid
        LIMIT 1
      `);
      const row = fallback.rows[0];
      return row
        ? {
            ...row,
            monetize_parent_alerts: false,
            mandatory_at_enrollment: false,
            imposed_duration_months: null,
            show_on_school_receipt: false,
            use_real_hours: false,
            geo_check_enabled: false,
            checkout_tolerance_minutes: 5,
          }
        : null;
    }
  }

  async getEnrollmentParentContext(studentId: string): Promise<EnrollmentParentContextRow | null> {
    const result = await this.tenantDb.execute<EnrollmentParentContextRow>(sql`
      SELECT
        s.id::text AS student_id,
        format_person_name(s.first_name, s.last_name) AS student_name,
        linked.id::text AS parent_id,
        COALESCE(linked.full_name, NULLIF(s.parent_name, ''), NULLIF(s.parent_name_2, '')) AS parent_name,
        COALESCE(linked.phone, NULLIF(s.parent_phone, ''), NULLIF(s.parent_phone_2, '')) AS parent_phone,
        COALESCE(linked.email, NULLIF(s.parent_email, '')) AS parent_email
      FROM students s
      LEFT JOIN LATERAL (
        SELECT p.id, p.full_name, p.phone, p.email
        FROM parent_student_links psl
        INNER JOIN parents p ON p.id = psl.parent_id
        WHERE psl.student_id = s.id
        ORDER BY (p.phone = s.parent_phone) DESC, p.created_at ASC
        LIMIT 1
      ) linked ON TRUE
      WHERE s.id = ${studentId}::uuid
      LIMIT 1
    `);
    return result.rows[0] ?? null;
  }

  async updateParentAlertSettingsByTenantId(
    tenantId: string,
    settings: {
      smsUnitPriceFcfa: number;
      mandatoryAtEnrollment: boolean;
      imposedDurationMonths: number | null;
      showOnSchoolReceipt: boolean;
    }
  ): Promise<PublicFeatureRow> {
    const result = await publicDb.execute<PublicFeatureRow>(sql`
      UPDATE public.school_sms_features
      SET sms_unit_price_fcfa = ${settings.smsUnitPriceFcfa},
          mandatory_at_enrollment = ${settings.mandatoryAtEnrollment},
          imposed_duration_months = ${settings.imposedDurationMonths},
          show_on_school_receipt = ${settings.showOnSchoolReceipt},
          updated_at = NOW()
      WHERE tenant_id = ${tenantId}::uuid
      RETURNING
        tenant_id::text,
        is_enabled,
        COALESCE(monetize_parent_alerts, false) AS monetize_parent_alerts,
        sms_cap_per_student,
        commission_pct,
        sms_unit_price_fcfa,
        mandatory_at_enrollment,
        imposed_duration_months,
        show_on_school_receipt,
        COALESCE(use_real_hours, false) AS use_real_hours,
        COALESCE(geo_check_enabled, false) AS geo_check_enabled,
        COALESCE(checkout_tolerance_minutes, 5)::int AS checkout_tolerance_minutes
    `);
    const row = result.rows[0];
    if (!row) {
      throw new Error('Les réglages des alertes parents ne sont pas initialisés.');
    }
    return row;
  }

  async updateSmsUnitPriceByTenantId(
    tenantId: string,
    smsUnitPriceFcfa: number
  ): Promise<PublicFeatureRow> {
    const result = await publicDb.execute<Omit<PublicFeatureRow, 'monetize_parent_alerts'>>(sql`
      INSERT INTO public.school_sms_features (
        tenant_id,
        is_enabled,
        commission_pct,
        sms_cap_per_student,
        sms_unit_price_fcfa,
        updated_at
      )
      VALUES (
        ${tenantId}::uuid,
        false,
        0,
        0,
        ${smsUnitPriceFcfa},
        NOW()
      )
      ON CONFLICT (tenant_id)
      DO UPDATE SET
        sms_unit_price_fcfa = EXCLUDED.sms_unit_price_fcfa,
        updated_at = NOW()
      RETURNING
        tenant_id::text,
        is_enabled,
        sms_cap_per_student,
        commission_pct,
        sms_unit_price_fcfa,
        COALESCE(use_real_hours, false) AS use_real_hours,
        COALESCE(geo_check_enabled, false) AS geo_check_enabled,
        COALESCE(checkout_tolerance_minutes, 5)::int AS checkout_tolerance_minutes
    `);

    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to update sms feature price');
    }
    return { ...row, monetize_parent_alerts: false };
  }

  async getActiveSubscriptionLinkByStudent(studentId: string): Promise<ActiveLinkRow | null> {
    const result = await this.tenantDb.execute<ActiveLinkRow>(sql`
      SELECT
        psl.subscription_id::text AS subscription_id,
        p.phone AS parent_phone,
        p.email AS parent_email,
        ps.ends_at::text AS ends_at
      FROM parent_student_links psl
      INNER JOIN parent_subscriptions ps ON ps.id = psl.subscription_id
      INNER JOIN parents p ON p.id = psl.parent_id
      WHERE psl.student_id = ${studentId}::uuid
        AND ps.status = 'active'
      ORDER BY ps.ends_at DESC
      LIMIT 1
    `);
    return result.rows[0] ?? null;
  }

  async listParentAlertContactsByStudent(
    studentId: string,
    options: { primaryParentOnly?: boolean } = {}
  ): Promise<ParentAlertContactRow[]> {
    const result = await this.tenantDb.execute<ParentAlertContactRow>(sql`
      WITH student_contacts AS (
        SELECT
          NULL::uuid AS parent_id,
          NULL::uuid AS subscription_id,
          NULLIF(BTRIM(parent_phone), '') AS parent_phone,
          NULL::varchar(255) AS parent_email,
          NULL::date AS starts_at,
          NULL::date AS ends_at,
          NULL::varchar(20) AS subscription_status,
          1 AS priority
        FROM students student
        WHERE student.id = ${studentId}::uuid
          AND NULLIF(BTRIM(parent_phone), '') IS NOT NULL
          AND ${confirmedSchoolStudent(sql`student.id`, sql`(SELECT id FROM school_years WHERE status = 'active' LIMIT 1)`)}
        UNION ALL
        SELECT
          NULL::uuid AS parent_id,
          NULL::uuid AS subscription_id,
          NULLIF(BTRIM(parent_phone_2), '') AS parent_phone,
          NULL::varchar(255) AS parent_email,
          NULL::date AS starts_at,
          NULL::date AS ends_at,
          NULL::varchar(20) AS subscription_status,
          2 AS priority
        FROM students student
        WHERE student.id = ${studentId}::uuid
          AND NULLIF(BTRIM(parent_phone_2), '') IS NOT NULL
          AND NULLIF(BTRIM(parent_phone), '') IS NULL
          AND ${confirmedSchoolStudent(sql`student.id`, sql`(SELECT id FROM school_years WHERE status = 'active' LIMIT 1)`)}
      ),
      linked_contacts AS (
        SELECT
          p.id AS parent_id,
          psl.subscription_id,
          NULLIF(BTRIM(p.phone), '') AS parent_phone,
          p.email AS parent_email,
          ps.starts_at,
          ps.ends_at,
          ps.status AS subscription_status,
          3 AS priority
        FROM parent_student_links psl
        INNER JOIN parents p ON p.id = psl.parent_id
        LEFT JOIN parent_subscriptions ps
          ON ps.id = psl.subscription_id
          AND ps.parent_id = p.id
        WHERE psl.student_id = ${studentId}::uuid
          AND p.is_active = true
          AND NULLIF(BTRIM(p.phone), '') IS NOT NULL
          ${options.primaryParentOnly
            ? sql`AND EXISTS (
                SELECT 1 FROM students primary_student
                WHERE primary_student.id = psl.student_id AND primary_student.parent_phone = p.phone
              )`
            : sql``}
          AND ${confirmedSchoolStudent(sql`psl.student_id`, sql`(SELECT id FROM school_years WHERE status = 'active' LIMIT 1)`)}
      )
      SELECT
        parent_id::text,
        subscription_id::text,
        parent_phone,
        parent_email,
        starts_at::text,
        ends_at::text,
        subscription_status::text,
        priority
      FROM (
        SELECT * FROM linked_contacts
        UNION ALL
        SELECT * FROM student_contacts
      ) contacts
      WHERE parent_phone IS NOT NULL
      ORDER BY priority ASC, parent_phone ASC
    `);
    return result.rows;
  }

  async getUsageByStudentMonth(studentId: string, month: string): Promise<{ sms: number; email: number }> {
    const result = await this.tenantDb.execute<{ sms_sent_count: number; email_sent_count: number }>(sql`
      SELECT sms_sent_count, email_sent_count
      FROM sms_usage_log
      WHERE student_id = ${studentId}::uuid
        AND month = ${month}
      LIMIT 1
    `);
    return {
      sms: result.rows[0]?.sms_sent_count ?? 0,
      email: result.rows[0]?.email_sent_count ?? 0,
    };
  }

  async incrementUsage(params: {
    studentId: string;
    subscriptionId: string;
    month: string;
    type: NotificationChannel;
  }): Promise<void> {
    if (params.type === 'sms') {
      await this.tenantDb.execute(sql`
        INSERT INTO sms_usage_log (subscription_id, student_id, month, sms_sent_count, email_sent_count, updated_at)
        VALUES (${params.subscriptionId}::uuid, ${params.studentId}::uuid, ${params.month}, 1, 0, NOW())
        ON CONFLICT (student_id, month)
        DO UPDATE SET
          sms_sent_count = sms_usage_log.sms_sent_count + 1,
          updated_at = NOW()
      `);
      return;
    }

    await this.tenantDb.execute(sql`
      INSERT INTO sms_usage_log (subscription_id, student_id, month, sms_sent_count, email_sent_count, updated_at)
      VALUES (${params.subscriptionId}::uuid, ${params.studentId}::uuid, ${params.month}, 0, 1, NOW())
      ON CONFLICT (student_id, month)
      DO UPDATE SET
        email_sent_count = sms_usage_log.email_sent_count + 1,
        updated_at = NOW()
    `);
  }

  async listParents(params: {
    page: number;
    limit: number;
    search?: string;
    status?: SubscriptionStatus;
    month?: string;
    createdBy?: string;
  }): Promise<{ rows: ParentListRow[]; total: number }> {
    const offset = (params.page - 1) * params.limit;
    const searchLike = params.search ? `%${params.search}%` : null;
    const statusFilter = params.status ?? null;
    const monthDate = params.month ? `${params.month}-01` : null;
    const createdByFilter = params.createdBy ?? null;
    const today = todayInBusinessTimezone();
    // Un parent n'entre dans la liste qu'avec un abonnement (même passé) ou un élève confirmé cette année :
    // une inscription en attente de caisse n'a rien à abonner et s'afficherait avec zéro élève.
    const isListableParent = sql`(ls.parent_id IS NOT NULL OR EXISTS (
      SELECT 1 FROM parent_student_links listed_link
      WHERE listed_link.parent_id = p.id
        AND ${confirmedSchoolStudent(sql`listed_link.student_id`, sql`(SELECT id FROM school_years WHERE status = 'active' LIMIT 1)`)}
    ))`;
    const countResult = await this.tenantDb.execute<{ total: number }>(sql`
      WITH latest_sub AS (
        SELECT DISTINCT ON (ps.parent_id)
          ps.parent_id,
          ps.status,
          ps.created_at,
          ps.ends_at,
          ps.created_by
        FROM parent_subscriptions ps
        ORDER BY ps.parent_id, ps.created_at DESC
      ),
      month_rollup AS (
        SELECT
          ps.parent_id,
          CASE
            WHEN BOOL_AND(ps.status = 'cancelled') THEN 'cancelled'
            WHEN MAX(ps.ends_at) >= ${today}::date AND BOOL_OR(ps.status = 'active') THEN 'active'
            ELSE 'expired'
          END::varchar(20) AS month_status,
          SUM(ps.total_amount_fcfa)::int AS month_total_amount_fcfa,
          -- Une ligne par enfant : la durée ne s'additionne pas entre enfants.
          MAX(ps.duration_months)::int AS month_duration_months,
          (SUM(ps.unit_price_fcfa * ps.student_count) FILTER (
            WHERE ps.status <> 'cancelled'
              AND ps.starts_at <= (${monthDate}::date + INTERVAL '1 month - 1 day')::date
              AND ps.ends_at >= ${monthDate}::date
          ))::int AS month_monthly_amount_fcfa,
          MAX(ps.ends_at)::text AS month_ends_at,
          MIN(ps.starts_at)::text AS month_starts_at,
          MIN(ps.created_at)::text AS month_created_at,
          GREATEST((MAX(ps.ends_at) - ${today}::date), 0)::int AS month_days_remaining
        FROM parent_subscriptions ps
        WHERE ${monthDate}::date IS NOT NULL
          AND ps.created_at < (${monthDate}::date + INTERVAL '1 month')
          AND EXISTS (
            SELECT 1
            FROM parent_subscriptions covered
            WHERE covered.parent_id = ps.parent_id
              AND covered.starts_at <= (${monthDate}::date + INTERVAL '1 month - 1 day')::date
              AND covered.ends_at >= ${monthDate}::date
          )
        GROUP BY ps.parent_id
      )
      SELECT COUNT(*)::int AS total
      FROM parents p
      LEFT JOIN latest_sub ls ON ls.parent_id = p.id
      LEFT JOIN month_rollup mr ON mr.parent_id = p.id
      WHERE ${isListableParent}
        AND (${searchLike}::text IS NULL OR p.full_name ILIKE ${searchLike} OR p.phone ILIKE ${searchLike})
        AND (${statusFilter}::text IS NULL OR COALESCE(mr.month_status, ls.status)::text = ${statusFilter})
        AND (${monthDate}::date IS NULL OR mr.parent_id IS NOT NULL)
    `);
    const total = countResult.rows[0]?.total ?? 0;

    const result = await this.tenantDb.execute<ParentListRow>(sql`
      WITH latest_sub AS (
        SELECT DISTINCT ON (ps.parent_id)
          ps.parent_id,
          ps.id AS subscription_id,
          ps.status,
          ps.starts_at,
          ps.ends_at,
          ps.total_amount_fcfa,
          ps.duration_months,
          ps.created_at,
          ps.created_by
        FROM parent_subscriptions ps
        ORDER BY ps.parent_id, ps.created_at DESC
      ),
      month_rollup AS (
        SELECT
          ps.parent_id,
          (ARRAY_AGG(ps.id ORDER BY ps.created_at DESC))[1] AS month_subscription_id,
          CASE
            WHEN BOOL_AND(ps.status = 'cancelled') THEN 'cancelled'
            WHEN MAX(ps.ends_at) >= ${today}::date AND BOOL_OR(ps.status = 'active') THEN 'active'
            ELSE 'expired'
          END::varchar(20) AS month_status,
          SUM(ps.total_amount_fcfa)::int AS month_total_amount_fcfa,
          -- Une ligne par enfant : la durée ne s'additionne pas entre enfants.
          MAX(ps.duration_months)::int AS month_duration_months,
          (SUM(ps.unit_price_fcfa * ps.student_count) FILTER (
            WHERE ps.status <> 'cancelled'
              AND ps.starts_at <= (${monthDate}::date + INTERVAL '1 month - 1 day')::date
              AND ps.ends_at >= ${monthDate}::date
          ))::int AS month_monthly_amount_fcfa,
          MAX(ps.ends_at)::text AS month_ends_at,
          MIN(ps.starts_at)::text AS month_starts_at,
          MIN(ps.created_at)::text AS month_created_at,
          GREATEST((MAX(ps.ends_at) - ${today}::date), 0)::int AS month_days_remaining
        FROM parent_subscriptions ps
        WHERE ${monthDate}::date IS NOT NULL
          AND ps.created_at < (${monthDate}::date + INTERVAL '1 month')
          AND EXISTS (
            SELECT 1
            FROM parent_subscriptions covered
            WHERE covered.parent_id = ps.parent_id
              AND covered.starts_at <= (${monthDate}::date + INTERVAL '1 month - 1 day')::date
              AND covered.ends_at >= ${monthDate}::date
          )
        GROUP BY ps.parent_id
      ),
      active_rollup AS (
        SELECT
          parent_id,
          SUM(total_amount_fcfa)::int AS active_total_amount_fcfa,
          MAX(duration_months)::int AS active_duration_months,
          SUM(unit_price_fcfa * student_count)::int AS active_monthly_amount_fcfa,
          MAX(ends_at)::text AS active_ends_at
        FROM parent_subscriptions
        WHERE status = 'active'
        GROUP BY parent_id
      )
      SELECT
        p.id::text AS parent_id,
        p.full_name,
        p.phone,
        p.email,
        p.access_sent_at::text AS access_sent_at,
        COALESCE(mr.month_subscription_id, ls.subscription_id)::text AS subscription_id,
        COALESCE(mr.month_status, ls.status) AS status,
        COALESCE(mr.month_ends_at, ls.ends_at::text) AS ends_at,
        COALESCE(mr.month_starts_at, ls.starts_at::text) AS starts_at,
        COALESCE(mr.month_total_amount_fcfa, ls.total_amount_fcfa) AS total_amount_fcfa,
        COALESCE(mr.month_duration_months, ls.duration_months) AS duration_months,
        COALESCE(mr.month_created_at, ls.created_at::text) AS created_at,
        ar.active_total_amount_fcfa,
        ar.active_duration_months,
        ar.active_ends_at,
        ar.active_monthly_amount_fcfa,
        mr.month_monthly_amount_fcfa,
        mr.month_total_amount_fcfa,
        mr.month_duration_months,
        mr.month_ends_at,
        mr.month_starts_at,
        mr.month_created_at,
        mr.month_days_remaining,
        ls.created_by::text AS created_by,
        (SELECT u.name FROM users u WHERE u.id = ls.created_by) AS created_by_name,
        COALESCE(
          (
            SELECT json_agg(json_build_object('id', s.id::text, 'full_name', format_person_name(s.first_name, s.last_name)))
            FROM parent_student_links psl
            INNER JOIN students s ON s.id = psl.student_id
            WHERE psl.parent_id = p.id
              AND ${confirmedSchoolStudent(sql`s.id`, sql`(SELECT id FROM school_years WHERE status = 'active' LIMIT 1)`)}
          ),
          '[]'::json
        ) AS students
      FROM parents p
      LEFT JOIN latest_sub ls ON ls.parent_id = p.id
      LEFT JOIN active_rollup ar ON ar.parent_id = p.id
      LEFT JOIN month_rollup mr ON mr.parent_id = p.id
      WHERE ${isListableParent}
        AND (${searchLike}::text IS NULL OR p.full_name ILIKE ${searchLike} OR p.phone ILIKE ${searchLike})
        AND (${statusFilter}::text IS NULL OR COALESCE(mr.month_status, ls.status)::text = ${statusFilter})
        AND (${monthDate}::date IS NULL OR mr.parent_id IS NOT NULL)
        AND (${createdByFilter}::uuid IS NULL OR ls.created_by = ${createdByFilter}::uuid)
      ORDER BY p.created_at DESC
      LIMIT ${params.limit}
      OFFSET ${offset}
    `);
    return { rows: result.rows, total };
  }

  async listRevenueSubscriptionDetails(month: string): Promise<RevenueSubscriptionDetailRow[]> {
    const monthDate = firstDayOfMonth(month);
    const result = await this.tenantDb.execute<RevenueSubscriptionDetailRow>(sql`
      WITH paid_subscriptions AS (
        SELECT
          ps.id AS subscription_id,
          ps.parent_id,
          SUM(sp.amount_fcfa)::int AS amount_fcfa,
          MAX(sp.paid_at) AS paid_at,
          (ARRAY_AGG(sp.payment_method ORDER BY sp.paid_at DESC))[1] AS payment_method,
          ps.duration_months,
          ps.starts_at,
          ps.ends_at
        FROM subscription_payments sp
        INNER JOIN parent_subscriptions ps ON ps.id = sp.subscription_id
        WHERE DATE_TRUNC('month', sp.paid_at)::date = ${monthDate}::date
          AND ps.status <> 'cancelled'
        GROUP BY ps.id, ps.parent_id, ps.duration_months, ps.starts_at, ps.ends_at
      )
      SELECT
        ('revenue-' || p.id::text || '-' || ${month}) AS payment_id,
        p.id::text AS parent_id,
        p.full_name,
        p.phone,
        (ARRAY_AGG(ps.subscription_id::text ORDER BY ps.paid_at DESC))[1] AS subscription_id,
        MAX(ps.paid_at)::text AS paid_at,
        SUM(ps.amount_fcfa)::int AS amount_fcfa,
        (ARRAY_AGG(ps.payment_method ORDER BY ps.paid_at DESC))[1] AS payment_method,
        SUM(ps.duration_months)::int AS duration_months,
        MIN(ps.starts_at)::text AS starts_at,
        MAX(ps.ends_at)::text AS ends_at,
        COALESCE(students.students_count, 0)::int AS students_count
      FROM paid_subscriptions ps
      INNER JOIN parents p ON p.id = ps.parent_id
      LEFT JOIN LATERAL (
        SELECT COUNT(DISTINCT psl.student_id)::int AS students_count
        FROM parent_student_links psl
        WHERE psl.parent_id = p.id
      ) students ON true
      GROUP BY p.id, p.full_name, p.phone, students.students_count
      ORDER BY MAX(ps.paid_at) DESC
    `);

    return result.rows;
  }

  async listSubscriptionClasses(params: {
    search?: string;
  }): Promise<Array<{ id: string; name: string; students_count: number }>> {
    const searchLike = params.search ? `%${params.search}%` : null;
    const result = await this.tenantDb.execute<ClassCatalogRow>(sql`
      SELECT
        c.id::text AS id,
        c.name,
        COUNT(s.id)::int AS students_count
      FROM classes c
      LEFT JOIN students s ON ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
      WHERE c.is_active = true
        AND (
          c.school_year_id IS NULL
          OR c.school_year_id = (SELECT id FROM school_years WHERE status = 'active' LIMIT 1)
        )
        AND (${searchLike}::text IS NULL OR c.name ILIKE ${searchLike})
      GROUP BY c.id, c.name
      ORDER BY c.name ASC
    `);

    return result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      students_count: row.students_count ?? 0,
    }));
  }

  async listSubscriptionStudentsByClass(params: {
    classId: string;
    page: number;
    limit: number;
    search?: string;
  }): Promise<{
    data: Array<{
      id: string;
      full_name: string;
      class_id: string;
      class_name: string;
      registration_number: string | null;
    }>;
    pagination: { page: number; limit: number; total: number; totalPages: number };
  }> {
    const offset = (params.page - 1) * params.limit;
    const searchLike = params.search ? `%${params.search}%` : null;

    const countResult = await this.tenantDb.execute<{ total: number }>(sql`
      SELECT COUNT(*)::int AS total
      FROM students s
      INNER JOIN classes c ON c.id = ${params.classId}::uuid
      WHERE ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
        AND (
          ${searchLike}::text IS NULL
          OR CONCAT(s.last_name, ' ', s.first_name) ILIKE ${searchLike}
          OR CONCAT(s.first_name, ' ', s.last_name) ILIKE ${searchLike}
          OR COALESCE(s.matricule, '') ILIKE ${searchLike}
        )
    `);
    const total = countResult.rows[0]?.total ?? 0;

    const result = await this.tenantDb.execute<ClassStudentCatalogRow>(sql`
      SELECT
        s.id::text AS id,
        format_person_name(s.first_name, s.last_name) AS full_name,
        c.id::text AS class_id,
        c.name AS class_name,
        s.matricule::text AS registration_number
      FROM students s
      INNER JOIN classes c ON c.id = ${params.classId}::uuid
      WHERE ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
        AND (
          ${searchLike}::text IS NULL
          OR CONCAT(s.last_name, ' ', s.first_name) ILIKE ${searchLike}
          OR CONCAT(s.first_name, ' ', s.last_name) ILIKE ${searchLike}
          OR COALESCE(s.matricule, '') ILIKE ${searchLike}
        )
      ORDER BY s.last_name ASC, s.first_name ASC
      LIMIT ${params.limit}
      OFFSET ${offset}
    `);

    return {
      data: result.rows.map((row) => ({
        id: row.id,
        full_name: row.full_name,
        class_id: row.class_id,
        class_name: row.class_name,
        registration_number: row.registration_number,
      })),
      pagination: {
        page: params.page,
        limit: params.limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / params.limit),
      },
    };
  }

  async createParent(params: {
    fullName: string;
    phone: string;
    email?: string;
    passwordHash: string;
  }): Promise<string> {
    const result = await this.tenantDb.execute<{ id: string }>(sql`
      INSERT INTO parents (full_name, phone, email, password_hash, must_change_password, is_active)
      VALUES (${params.fullName}, ${params.phone}, ${params.email ?? null}, ${params.passwordHash}, true, true)
      RETURNING id::text
    `);
    return result.rows[0]!.id;
  }

  async findParentByPhone(phone: string): Promise<ParentPhoneRow | null> {
    const result = await this.tenantDb.execute<ParentPhoneRow>(sql`
      SELECT id::text AS id
      FROM parents
      WHERE phone = ${phone}
      LIMIT 1
    `);
    return result.rows[0] ?? null;
  }

  /** Où en est le compte du parent titulaire, pour remettre ses identifiants juste après l'encaissement d'inscription. */
  async findParentAccessState(parentId: string): Promise<{ id: string; full_name: string; phone: string; email: string | null; has_access: boolean } | null> {
    const result = await this.tenantDb.execute<{ id: string; full_name: string; phone: string; email: string | null; has_access: boolean }>(sql`
      SELECT id::text AS id, full_name, phone, email,
        (access_sent_at IS NOT NULL OR must_change_password = false) AS has_access
      FROM parents
      WHERE id = ${parentId}::uuid
      LIMIT 1
    `);
    return result.rows[0] ?? null;
  }

  /** Personnes qui peuvent remettre un accès parent : le personnel habilité d'abord, puis la direction. */
  async listParentAccessManagers(): Promise<Array<{ name: string; position: string | null }>> {
    const result = await this.tenantDb.execute<{ name: string; position: string | null }>(sql`
      SELECT name, position FROM (
        SELECT u.name, string_agg(DISTINCT ap.name, ', ') AS position, 0 AS rank
        FROM users u
        INNER JOIN position_assignments pa ON pa.user_id = u.id
        INNER JOIN admin_positions ap ON ap.id = pa.position_id
        WHERE u.is_active = true AND u.role = 'staff'
          AND ap.permissions @> '["subscriptions.password.reset"]'::jsonb
        GROUP BY u.id, u.name
        UNION ALL
        SELECT u.name, 'Direction' AS position, 1 AS rank
        FROM users u
        WHERE u.is_active = true AND u.role = 'director'
      ) managers
      ORDER BY rank, name
      LIMIT 5
    `);
    return result.rows;
  }

  async getStudentsByIds(studentIds: string[]): Promise<StudentRow[]> {
    if (studentIds.length === 0) return [];
    const result = await this.tenantDb.execute<StudentRow>(sql`
      SELECT s.id::text AS id, format_person_name(s.first_name, s.last_name) AS full_name
      FROM students s
      WHERE s.id IN (${sql.join(studentIds.map((id) => sql`${id}::uuid`), sql`, `)})
        AND ${confirmedSchoolStudent(sql`s.id`, sql`(SELECT id FROM school_years WHERE status = 'active' LIMIT 1)`)}
    `);
    return result.rows;
  }

  async createSubscription(params: {
    parentId: string;
    unitPriceFcfa: number;
    studentCount: number;
    totalAmountFcfa: number;
    platformSharePct: number;
    durationMonths: number;
    startsAt: string;
    endsAt: string;
    createdBy: string;
    autoRenewAlert?: boolean;
    status?: SubscriptionStatus;
  }): Promise<string> {
    const result = await this.tenantDb.execute<{ id: string }>(sql`
      INSERT INTO parent_subscriptions (
        parent_id, unit_price_fcfa, student_count, total_amount_fcfa, duration_months,
        starts_at, ends_at, status, auto_renew_alert, renewed_count, created_by
      ) VALUES (
        ${params.parentId}::uuid,
        ${params.unitPriceFcfa},
        ${params.studentCount},
        ${params.totalAmountFcfa},
        ${params.durationMonths},
        ${params.startsAt},
        ${params.endsAt},
        ${params.status ?? 'active'},
        ${params.autoRenewAlert ?? false},
        0,
        ${params.createdBy}::uuid
      )
      RETURNING id::text
    `);
    return result.rows[0]!.id;
  }

  async createParentStudentLinks(params: {
    parentId: string;
    subscriptionId: string;
    studentIds: string[];
  }): Promise<void> {
    for (const studentId of params.studentIds) {
      await this.tenantDb.execute(sql`
        INSERT INTO parent_student_links (subscription_id, parent_id, student_id)
        VALUES (${params.subscriptionId}::uuid, ${params.parentId}::uuid, ${studentId}::uuid)
        ON CONFLICT (parent_id, student_id)
        DO UPDATE SET
          subscription_id = EXCLUDED.subscription_id
      `);
    }
  }

  async createPayment(params: {
    subscriptionId: string;
    amountFcfa: number;
    paymentMethod: string;
    recordedBy: string;
    notes?: string;
  }): Promise<void> {
    await this.tenantDb.execute(sql`
      INSERT INTO subscription_payments (subscription_id, amount_fcfa, payment_method, paid_at, recorded_by, notes)
      VALUES (
        ${params.subscriptionId}::uuid,
        ${params.amountFcfa},
        ${params.paymentMethod},
        NOW(),
        ${params.recordedBy}::uuid,
        ${params.notes ?? null}
      )
    `);
  }

  async getParentById(parentId: string): Promise<ParentDetailRow | null> {
    const result = await this.tenantDb.execute<ParentDetailRow>(sql`
      SELECT id::text, full_name, phone, email, is_active,
             access_sent_at::text AS access_sent_at, created_at::text
      FROM parents
      WHERE id = ${parentId}::uuid
      LIMIT 1
    `);
    return result.rows[0] ?? null;
  }

  async getParentSubscriptions(parentId: string): Promise<SubscriptionRow[]> {
    try {
      const result = await this.tenantDb.execute<SubscriptionRow>(sql`
        SELECT
          id::text,
          status::text AS status,
          unit_price_fcfa,
          student_count,
          total_amount_fcfa,
          duration_months,
          starts_at::text,
          ends_at::text,
          auto_renew_alert,
          renewed_count,
          created_at::text,
          cancelled_at::text,
          created_by::text AS created_by,
          (
            SELECT u.name
            FROM users u
            WHERE u.id = parent_subscriptions.created_by
            LIMIT 1
          ) AS created_by_name,
          (
            SELECT u.name
            FROM users u
            WHERE u.id = parent_subscriptions.cancelled_by
            LIMIT 1
          ) AS cancelled_by_name
        FROM parent_subscriptions
        WHERE parent_id = ${parentId}::uuid
        ORDER BY created_at DESC
      `);
      return result.rows;
    } catch (error) {
      logSwallowed('subscriptions.list-fallback-query', error);
      const fallback = await this.tenantDb.execute<SubscriptionRow>(sql`
        SELECT
          id::text,
          status::text AS status,
          unit_price_fcfa,
          student_count,
          total_amount_fcfa,
          duration_months,
          starts_at::text,
          ends_at::text,
          auto_renew_alert,
          renewed_count,
          created_at::text,
          NULL::text AS cancelled_at,
          created_by::text AS created_by,
          (
            SELECT u.name
            FROM users u
            WHERE u.id = parent_subscriptions.created_by
            LIMIT 1
          ) AS created_by_name,
          NULL::text AS cancelled_by_name
        FROM parent_subscriptions
        WHERE parent_id = ${parentId}::uuid
        ORDER BY created_at DESC
      `);
      return fallback.rows;
    }
  }

  async listSubscriptionCreators(): Promise<Array<{ id: string; name: string }>> {
    const result = await this.tenantDb.execute<{ id: string; name: string }>(sql`
      SELECT DISTINCT u.id::text AS id, u.name
      FROM parent_subscriptions ps
      INNER JOIN users u ON u.id = ps.created_by
      ORDER BY u.name ASC
    `);
    return result.rows;
  }

  async getSubscriptionStudents(subscriptionId: string): Promise<StudentRow[]> {
    const result = await this.tenantDb.execute<StudentRow>(sql`
      SELECT
        s.id::text AS id,
        format_person_name(s.first_name, s.last_name) AS full_name,
        c.name AS class_name,
        s.matricule::text AS registration_number
      FROM parent_student_links psl
      INNER JOIN students s ON s.id = psl.student_id
      INNER JOIN classes c ON ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
      INNER JOIN school_years sy ON sy.id = c.school_year_id AND sy.status = 'active'
      WHERE psl.subscription_id = ${subscriptionId}::uuid
      ORDER BY s.last_name, s.first_name
    `);
    return result.rows;
  }

  async getSubscriptionPayments(subscriptionId: string): Promise<PaymentRow[]> {
    const result = await this.tenantDb.execute<PaymentRow>(sql`
      SELECT
        id::text,
        amount_fcfa,
        payment_method,
        paid_at::text,
        created_at::text,
        notes
      FROM subscription_payments
      WHERE subscription_id = ${subscriptionId}::uuid
      ORDER BY paid_at DESC
    `);
    return result.rows;
  }

  // Variantes batch : récupèrent élèves/paiements pour PLUSIEURS abonnements en
  // une seule requête (évite le N+1 de getParentDetails). Chaque ligne porte son
  // subscription_id pour le regroupement côté service.
  async getSubscriptionStudentsForIds(
    subscriptionIds: string[]
  ): Promise<Array<StudentRow & { subscription_id: string }>> {
    if (subscriptionIds.length === 0) return [];
    // sql.join génère une vraie liste IN (...) : un placeholder par id. Drizzle ne
    // sérialise PAS un tableau JS en array PG dans un `sql` brut (il l'éclate en
    // ($1,$2)), d'où l'échec de ANY(...::uuid[]). On passe donc par IN + sql.join.
    const idList = sql.join(
      subscriptionIds.map((id) => sql`${id}::uuid`),
      sql`, `
    );
    const result = await this.tenantDb.execute<StudentRow & { subscription_id: string }>(sql`
      SELECT
        psl.subscription_id::text AS subscription_id,
        s.id::text AS id,
        format_person_name(s.first_name, s.last_name) AS full_name,
        c.name AS class_name,
        s.matricule::text AS registration_number
      FROM parent_student_links psl
      INNER JOIN students s ON s.id = psl.student_id
      INNER JOIN classes c ON ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
      INNER JOIN school_years sy ON sy.id = c.school_year_id AND sy.status = 'active'
      WHERE psl.subscription_id IN (${idList})
      ORDER BY s.last_name, s.first_name
    `);
    return result.rows;
  }

  async getSubscriptionPaymentsForIds(
    subscriptionIds: string[]
  ): Promise<Array<PaymentRow & { subscription_id: string }>> {
    if (subscriptionIds.length === 0) return [];
    const idList = sql.join(
      subscriptionIds.map((id) => sql`${id}::uuid`),
      sql`, `
    );
    const result = await this.tenantDb.execute<PaymentRow & { subscription_id: string }>(sql`
      SELECT
        subscription_id::text AS subscription_id,
        id::text,
        amount_fcfa,
        payment_method,
        paid_at::text,
        created_at::text,
        notes
      FROM subscription_payments
      WHERE subscription_id IN (${idList})
      ORDER BY paid_at DESC
    `);
    return result.rows;
  }

  async getLatestSubscription(parentId: string): Promise<SubscriptionRow | null> {
    const result = await this.tenantDb.execute<SubscriptionRow>(sql`
      SELECT
        id::text,
        status::text AS status,
        unit_price_fcfa,
        student_count,
        total_amount_fcfa,
        duration_months,
        starts_at::text,
        ends_at::text,
        auto_renew_alert,
        renewed_count,
        created_at::text
      FROM parent_subscriptions
      WHERE parent_id = ${parentId}::uuid
      ORDER BY created_at DESC
      LIMIT 1
    `);
    return result.rows[0] ?? null;
  }

  /**
   * Dernier abonnement de chaque enfant du parent. Le modèle est « un abonnement par
   * enfant » : renouveler à partir du seul dernier abonnement du parent ne prolongeait
   * qu'un enfant (revue Alertes Parents du 14/11). Les anciens abonnements groupés
   * (sans `student_id`) sont rattachés par leur lien parent-élève.
   */
  async listRenewalCandidates(parentId: string): Promise<RenewalCandidateRow[]> {
    const result = await this.tenantDb.execute<RenewalCandidateRow>(sql`
      SELECT DISTINCT ON (psl.student_id)
        ps.id::text AS subscription_id,
        psl.student_id::text AS student_id,
        ps.status::text AS status,
        ps.ends_at::text AS ends_at,
        ps.auto_renew_alert,
        EXISTS (
          SELECT 1
          FROM classes c
          INNER JOIN school_years sy ON sy.id = c.school_year_id AND sy.status = 'active'
          WHERE ${confirmedSchoolStudent(sql`psl.student_id`, sql`c.school_year_id`, sql`c.id`)}
        ) AS enrolled
      FROM parent_student_links psl
      INNER JOIN parent_subscriptions ps
        ON ps.parent_id = psl.parent_id
       AND (ps.student_id = psl.student_id OR (ps.student_id IS NULL AND ps.id = psl.subscription_id))
      WHERE psl.parent_id = ${parentId}::uuid
      ORDER BY psl.student_id, ps.ends_at DESC, ps.created_at DESC
    `);
    return result.rows;
  }

  async getActiveSubscriptionByParentId(parentId: string): Promise<{ id: string } | null> {
    const today = todayInBusinessTimezone();
    const result = await this.tenantDb.execute<{ id: string }>(sql`
      SELECT id::text AS id
      FROM parent_subscriptions
      WHERE parent_id = ${parentId}::uuid
        AND status = 'active'
        AND ends_at >= ${today}::date
      ORDER BY ends_at DESC, created_at DESC
      LIMIT 1
    `);
    return result.rows[0] ?? null;
  }

  async updateParentContact(params: {
    parentId: string;
    phone: string;
    email: string | null;
  }): Promise<ParentDetailRow> {
    const result = await this.tenantDb.execute<ParentDetailRow>(sql`
      UPDATE parents
      SET phone = ${params.phone},
          email = ${params.email}
      WHERE id = ${params.parentId}::uuid
      RETURNING id::text, full_name, phone, email, is_active, created_at::text
    `);
    const row = result.rows[0];
    if (!row) {
      throw new Error('Failed to update parent contact');
    }
    return row;
  }

  /** Retour Serge (14/11) : le tarif et les règles des Alertes Parents changent les montants encaissés. */
  async auditParentAlertSettings(params: {
    schemaName: string;
    actorId: string;
    actorRole: string;
    before: Record<string, unknown> | null;
    after: Record<string, unknown>;
  }): Promise<void> {
    await publicDb.execute(sql`
      INSERT INTO public.audit_financial_events (
        tenant_id, actor_id, actor_role, action, payload_before, payload_after
      )
      SELECT t.id, ${params.actorId}::uuid, ${params.actorRole}, 'parent_alerts.settings.updated',
             ${params.before === null ? null : JSON.stringify(params.before)}::jsonb,
             ${JSON.stringify(params.after)}::jsonb
      FROM public.tenants t
      WHERE t.schema_name = ${params.schemaName}
      LIMIT 1
    `);
  }

  async auditParentContactUpdate(params: {
    schemaName: string;
    actorId: string;
    actorRole: string;
    subscriptionId: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
  }): Promise<void> {
    const actorResult = await this.tenantDb.execute<{ actor_name: string | null; actor_position: string | null }>(sql`
      SELECT
        u.name AS actor_name,
        (
          SELECT p.name
          FROM position_assignments pa
          INNER JOIN admin_positions p ON p.id = pa.position_id
          WHERE pa.user_id = u.id
          ORDER BY pa.created_at DESC
          LIMIT 1
        ) AS actor_position
      FROM users u
      WHERE u.id = ${params.actorId}::uuid
      LIMIT 1
    `);
    const actor = actorResult.rows[0] ?? { actor_name: null, actor_position: null };
    await publicDb.execute(sql`
      INSERT INTO public.audit_financial_events (
        tenant_id,
        actor_id,
        actor_role,
        action,
        payload_before,
        payload_after
      )
      SELECT
        t.id,
        ${params.actorId}::uuid,
        ${actor.actor_position ?? params.actorRole},
        'subscription.parent_contact_updated',
        ${JSON.stringify(params.before)}::jsonb,
        ${JSON.stringify({
          ...params.after,
          subscriptionId: params.subscriptionId,
          actorName: actor.actor_name,
          actorRole: actor.actor_position ?? params.actorRole,
        })}::jsonb
      FROM public.tenants t
      WHERE t.schema_name = ${params.schemaName}
      LIMIT 1
    `);
  }

  async auditSubscriptionCancellation(params: {
    schemaName: string;
    actorId: string;
    actorRole: string;
    subscriptionId: string;
    reason: string;
    refundedAmountFcfa: number;
    withinWindow: boolean;
  }): Promise<void> {
    const actorResult = await this.tenantDb.execute<{ actor_name: string | null; actor_position: string | null }>(sql`
      SELECT
        u.name AS actor_name,
        (
          SELECT p.name
          FROM position_assignments pa
          INNER JOIN admin_positions p ON p.id = pa.position_id
          WHERE pa.user_id = u.id
          ORDER BY pa.created_at DESC
          LIMIT 1
        ) AS actor_position
      FROM users u
      WHERE u.id = ${params.actorId}::uuid
      LIMIT 1
    `);
    const actor = actorResult.rows[0] ?? { actor_name: null, actor_position: null };
    await publicDb.execute(sql`
      INSERT INTO public.audit_financial_events (
        tenant_id,
        actor_id,
        actor_role,
        action,
        payload_before,
        payload_after
      )
      SELECT
        t.id,
        ${params.actorId}::uuid,
        ${actor.actor_position ?? params.actorRole},
        'subscription.cancelled',
        ${JSON.stringify({ subscriptionId: params.subscriptionId })}::jsonb,
        ${JSON.stringify({
          subscriptionId: params.subscriptionId,
          reason: params.reason,
          refundedAmountFcfa: params.refundedAmountFcfa,
          withinWindow: params.withinWindow,
          actorName: actor.actor_name,
          actorRole: actor.actor_position ?? params.actorRole,
        })}::jsonb
      FROM public.tenants t
      WHERE t.schema_name = ${params.schemaName}
      LIMIT 1
    `);
  }

  async getSubscriptionById(subscriptionId: string): Promise<{
    id: string;
    parent_id: string;
    status: SubscriptionStatus;
    created_at: string;
    total_amount_fcfa: number;
  } | null> {
    const result = await this.tenantDb.execute<{
      id: string;
      parent_id: string;
      status: SubscriptionStatus;
      created_at: string;
      total_amount_fcfa: number;
    }>(sql`
      SELECT
        id::text,
        parent_id::text,
        status::text AS status,
        created_at::text AS created_at,
        total_amount_fcfa
      FROM parent_subscriptions
      WHERE id = ${subscriptionId}::uuid
      LIMIT 1
    `);
    return result.rows[0] ?? null;
  }

  async updateSubscriptionStatus(
    subscriptionId: string,
    status: SubscriptionStatus,
    actorUserId?: string
  ): Promise<void> {
    await this.tenantDb.execute(sql`
      WITH updated AS (
        UPDATE parent_subscriptions
        SET status = ${status}
        ${status === 'cancelled'
          ? sql`, cancelled_at = NOW(), cancelled_by = ${actorUserId ?? null}::uuid`
          : sql``}
        WHERE id = ${subscriptionId}::uuid
        RETURNING id
      )
      INSERT INTO parent_subscription_events (subscription_id, action, actor_user_id, metadata)
      SELECT id, ${status}, ${actorUserId ?? null}::uuid, '{}'::jsonb
      FROM updated
    `);
  }

  /**
   * Revenu proratisé du mois : chaque abonnement encaissé compte pour 1/N de ses
   * encaissements sur chacun de ses N mois, à partir du mois de début. L'ancienne
   * lecture ne retenait que les paiements du mois (un abonnement de 12 mois comptait
   * 1/12 le premier mois puis plus rien).
   */
  async computeMonthlyRevenue(month: string): Promise<{ total_subscriptions_fcfa: number; subscription_count: number }> {
    const monthDate = firstDayOfMonth(month);
    const result = await this.tenantDb.execute<{ total: string | number; count: number }>(sql`
      SELECT
        COALESCE(SUM((sp.amount_fcfa::numeric / NULLIF(ps.duration_months, 0))), 0) AS total,
        COUNT(DISTINCT ps.id)::int AS count
      FROM subscription_payments sp
      INNER JOIN parent_subscriptions ps ON ps.id = sp.subscription_id
      WHERE ps.status <> 'cancelled'
        AND ps.duration_months > 0
        AND DATE_TRUNC('month', ps.starts_at)::date <= ${monthDate}::date
        AND (DATE_TRUNC('month', ps.starts_at) + (ps.duration_months - 1) * INTERVAL '1 month')::date >= ${monthDate}::date
    `);
    return {
      total_subscriptions_fcfa: Math.round(Number(result.rows[0]?.total ?? 0)),
      subscription_count: result.rows[0]?.count ?? 0,
    };
  }

  /**
   * Commission IvoirEdu due sur les paiements encaissés entre deux mois (inclus) : SOURCE UNIQUE,
   * utilisée par la page « Revenus abonnements » de l'école et par les écrans d'administration.
   * Part mémorisée au paiement > taux de l'abonnement > taux ACTUEL de l'école (jamais un taux
   * codé en dur). Un changement de taux ne réécrit donc pas les paiements déjà enregistrés.
   */
  async getCommissionDue(params: { tenantId: string; fromMonth: string; toMonth: string }): Promise<number> {
    const rateResult = await publicDb.execute<{ pct: string | number }>(sql`
      SELECT commission_pct AS pct
      FROM public.school_sms_features
      WHERE tenant_id = ${params.tenantId}::uuid
      LIMIT 1
    `);
    const fallbackPct = rateResult.rows[0] ? Number(rateResult.rows[0].pct) : 0;
    const result = await this.tenantDb.execute<{ total: string | number }>(sql`
      SELECT COALESCE(SUM(
        COALESCE(
          sp.platform_share_amount_fcfa,
          ROUND(sp.amount_fcfa * COALESCE(ps.platform_share_pct, ${fallbackPct}::numeric) / 100)
        )
      ), 0) AS total
      FROM subscription_payments sp
      INNER JOIN parent_subscriptions ps ON ps.id = sp.subscription_id
      WHERE DATE_TRUNC('month', sp.paid_at)::date BETWEEN ${firstDayOfMonth(params.fromMonth)}::date AND ${firstDayOfMonth(params.toMonth)}::date
        AND ps.status <> 'cancelled'
    `);
    return Math.round(Number(result.rows[0]?.total ?? 0));
  }

  async getRevenueSummary(params: { tenantId: string; month: string }): Promise<{
    subscriptions_active_count: number;
    subscriptions_new_this_month: number;
    total_collected_fcfa: number;
    commission_due_fcfa: number;
    monthly_revenue_prorated_fcfa: number;
    commission_paid_fcfa: number;
  }> {
    const monthDate = firstDayOfMonth(params.month);
    const monthEnd = lastDayOfMonth(params.month);
    const activeResult = await this.tenantDb.execute<{ count: number }>(sql`
      SELECT COUNT(*)::int AS count
      FROM parent_subscriptions
      WHERE status <> 'cancelled'
        AND starts_at <= ${monthEnd}::date
        AND ends_at >= ${monthDate}::date
    `);
    const newResult = await this.tenantDb.execute<{ count: number }>(sql`
      SELECT COUNT(*)::int AS count
      FROM parent_subscriptions
      WHERE DATE_TRUNC('month', created_at)::date = ${monthDate}::date
        AND status <> 'cancelled'
    `);
    const collectedResult = await this.tenantDb.execute<{ total: string | number }>(sql`
      SELECT COALESCE(SUM(sp.amount_fcfa), 0) AS total
      FROM subscription_payments sp
      INNER JOIN parent_subscriptions ps ON ps.id = sp.subscription_id
      WHERE DATE_TRUNC('month', sp.paid_at)::date = ${monthDate}::date
        AND ps.status <> 'cancelled'
    `);
    const commission_due_fcfa = await this.getCommissionDue({
      tenantId: params.tenantId,
      fromMonth: params.month,
      toMonth: params.month,
    });
    const prorated = await this.computeMonthlyRevenue(params.month);
    const paidResult = await publicDb.execute<{ paid: number }>(sql`
      SELECT COALESCE(commission_paid_fcfa, 0)::int AS paid
      FROM public.edutrack_commission_records
      WHERE tenant_id = ${params.tenantId}::uuid
        AND period_month = ${monthDate}::date
      LIMIT 1
    `);
    return {
      subscriptions_active_count: activeResult.rows[0]?.count ?? 0,
      subscriptions_new_this_month: newResult.rows[0]?.count ?? 0,
      total_collected_fcfa: Math.round(Number(collectedResult.rows[0]?.total ?? 0)),
      commission_due_fcfa,
      monthly_revenue_prorated_fcfa: prorated.total_subscriptions_fcfa,
      commission_paid_fcfa: paidResult.rows[0]?.paid ?? 0,
    };
  }

  async upsertCommissionPayment(params: {
    tenantId: string;
    periodMonth: string;
    amountFcfa: number;
    notes?: string;
    commissionPct: number;
    dueFcfa: number;
  }): Promise<void> {
    const monthDate = firstDayOfMonth(params.periodMonth);
    await publicDb.execute(sql`
      INSERT INTO public.edutrack_commission_records (
        tenant_id,
        period_month,
        total_subscriptions_fcfa,
        commission_pct,
        commission_due_fcfa,
        commission_paid_fcfa,
        last_payment_at,
        notes,
        created_at,
        updated_at
      )
      VALUES (
        ${params.tenantId}::uuid,
        ${monthDate}::date,
        0,
        ${params.commissionPct},
        ${params.dueFcfa},
        ${params.amountFcfa},
        NOW(),
        ${params.notes ?? null},
        NOW(),
        NOW()
      )
      ON CONFLICT (tenant_id, period_month)
      DO UPDATE SET
        commission_paid_fcfa = public.edutrack_commission_records.commission_paid_fcfa + EXCLUDED.commission_paid_fcfa,
        last_payment_at = NOW(),
        notes = COALESCE(EXCLUDED.notes, public.edutrack_commission_records.notes),
        updated_at = NOW()
    `);
  }

  async findFinancialAuditReplay<T>(params: {
    tenantId: string;
    action: string;
    idempotencyKey: string;
  }): Promise<T | null> {
    const result = await publicDb.execute<{ payload_after: unknown }>(sql`
      SELECT payload_after
      FROM public.audit_financial_events
      WHERE tenant_id = ${params.tenantId}::uuid
        AND action = ${params.action}
        AND idempotency_key = ${params.idempotencyKey}::uuid
      LIMIT 1
    `);
    const payload = result.rows[0]?.payload_after;
    if (!payload || typeof payload !== 'object') {
      return null;
    }
    return payload as T;
  }

  async runCommissionPaymentWithAudit(params: {
    tenantId: string;
    periodMonth: string;
    amountFcfa: number;
    paymentMethod?: 'cash' | 'momo_mtn' | 'momo_orange' | 'bank_transfer';
    notes?: string;
    commissionPct: number;
    dueFcfa: number;
    action: string;
    idempotencyKey: string;
    actorId: string;
    actorRole: string;
  }): Promise<{ replayed: boolean }> {
    const monthDate = firstDayOfMonth(params.periodMonth);
    return publicDb.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(hashtext(${`${params.action}:${params.tenantId}:${params.idempotencyKey}`}))
      `);

      const replay = await tx.execute<{ payload_after: unknown }>(sql`
        SELECT payload_after
        FROM public.audit_financial_events
        WHERE tenant_id = ${params.tenantId}::uuid
          AND action = ${params.action}
          AND idempotency_key = ${params.idempotencyKey}::uuid
        LIMIT 1
      `);
      const replayPayload = replay.rows[0]?.payload_after;
      if (replayPayload && typeof replayPayload === 'object') {
        return { replayed: true };
      }

      const before = await tx.execute<{
        period_month: string;
        commission_due_fcfa: number;
        commission_paid_fcfa: number;
      }>(sql`
        SELECT period_month::text, commission_due_fcfa, commission_paid_fcfa
        FROM public.edutrack_commission_records
        WHERE tenant_id = ${params.tenantId}::uuid
          AND period_month = ${monthDate}::date
        LIMIT 1
      `);
      const beforeRow = before.rows[0] ?? null;

      await tx.execute(sql`
        INSERT INTO public.edutrack_commission_records (
          tenant_id,
          period_month,
          total_subscriptions_fcfa,
          commission_pct,
          commission_due_fcfa,
          commission_paid_fcfa,
          last_payment_at,
          notes,
          created_at,
          updated_at
        )
        VALUES (
          ${params.tenantId}::uuid,
          ${monthDate}::date,
          0,
          ${params.commissionPct},
          ${params.dueFcfa},
          ${params.amountFcfa},
          NOW(),
          ${params.notes ?? null},
          NOW(),
          NOW()
        )
        ON CONFLICT (tenant_id, period_month)
        DO UPDATE SET
          commission_paid_fcfa = public.edutrack_commission_records.commission_paid_fcfa + EXCLUDED.commission_paid_fcfa,
          last_payment_at = NOW(),
          notes = COALESCE(EXCLUDED.notes, public.edutrack_commission_records.notes),
          updated_at = NOW()
      `);

      const after = await tx.execute<{
        period_month: string;
        commission_due_fcfa: number;
        commission_paid_fcfa: number;
      }>(sql`
        SELECT period_month::text, commission_due_fcfa, commission_paid_fcfa
        FROM public.edutrack_commission_records
        WHERE tenant_id = ${params.tenantId}::uuid
          AND period_month = ${monthDate}::date
        LIMIT 1
      `);
      const afterRow = after.rows[0]!;

      const paidBefore = beforeRow?.commission_paid_fcfa ?? 0;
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
          ${params.tenantId}::uuid,
          ${params.actorId}::uuid,
          ${params.actorRole},
          ${params.action},
          ${params.idempotencyKey}::uuid,
          ${beforeRow ? JSON.stringify(beforeRow) : null}::jsonb,
          ${JSON.stringify({
            success: true,
            period_month: params.periodMonth,
            amount_fcfa: params.amountFcfa,
            payment_method: params.paymentMethod ?? null,
            notes: params.notes ?? null,
            commission_paid_before_fcfa: paidBefore,
            commission_paid_after_fcfa: afterRow.commission_paid_fcfa,
          })}::jsonb
        )
      `);

      void afterRow;
      return { replayed: false };
    });
  }

  async listCommissionPaymentsForMonth(params: {
    tenantId: string;
    month: string;
  }): Promise<Array<{ id: string; period_month: string; amount_fcfa: number; notes: string | null; created_at: string; payment_method: string | null }>> {
    const result = await publicDb.execute<{
      id: string;
      action: string;
      period_month: string;
      amount_fcfa: number;
      notes: string | null;
      created_at: string;
      payment_method: string | null;
      payload_before: unknown;
      payload_after: unknown;
    }>(sql`
      SELECT
        id::text AS id,
        action,
        payload_after->>'period_month' AS period_month,
        COALESCE((payload_after->>'amount_fcfa')::int, 0) AS amount_fcfa,
        payload_after->>'notes' AS notes,
        payload_after->>'payment_method' AS payment_method,
        created_at::text AS created_at,
        payload_before,
        payload_after
      FROM public.audit_financial_events
      WHERE tenant_id = ${params.tenantId}::uuid
        AND action IN ('subscriptions.record_commission_payment', 'admin.record_commission_received')
        AND LEFT(COALESCE(payload_after->>'period_month', ''), 7) = ${params.month}
      ORDER BY created_at DESC
    `);
    if (result.rows.length > 0) {
      const mapped = result.rows.map((row) => {
        if (row.amount_fcfa > 0) {
          return {
            id: row.id,
            period_month: row.period_month,
            amount_fcfa: row.amount_fcfa,
            notes: row.notes,
            created_at: row.created_at,
            payment_method: row.payment_method,
          };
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
          id: row.id,
          period_month: row.period_month,
          amount_fcfa: fallbackAmount,
          notes: row.notes,
          created_at: row.created_at,
          payment_method: row.payment_method,
        };
      });

      // Reconcile legacy carried balance: if the first event of the month already had paid amount,
      // expose it as an opening line so monthly reversement total matches commission_paid_fcfa.
      const ascByCreatedAt = [...result.rows].sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      );
      const firstRow = ascByCreatedAt[0];
      const firstBefore =
        typeof firstRow?.payload_before === 'object' && firstRow.payload_before !== null
          ? Number((firstRow.payload_before as { commission_paid_fcfa?: number }).commission_paid_fcfa ?? 0)
          : 0;
      if (firstBefore > 0) {
        const openingLine = {
          id: `opening-${params.tenantId}-${params.month}`,
          period_month: params.month,
          amount_fcfa: firstBefore,
          notes: 'Solde reporté (reversements antérieurs)',
          created_at: firstRow?.created_at ?? `${params.month}-01T00:00:00.000Z`,
          payment_method: null as string | null,
        };
        return [...mapped, openingLine];
      }

      return mapped;
    }

    const monthDate = `${params.month}-01`;
    const fallback = await publicDb.execute<{
      period_month: string;
      amount_fcfa: number;
      created_at: string;
    }>(sql`
      SELECT
        period_month::text AS period_month,
        commission_paid_fcfa::int AS amount_fcfa,
        COALESCE(last_payment_at, updated_at)::text AS created_at
      FROM public.edutrack_commission_records
      WHERE tenant_id = ${params.tenantId}::uuid
        AND period_month = ${monthDate}::date
        AND commission_paid_fcfa > 0
      LIMIT 1
    `);

    if (!fallback.rows[0]) {
      return [];
    }

    return [
      {
        id: `fallback-${params.tenantId}-${params.month}`,
        period_month: fallback.rows[0].period_month.slice(0, 7),
        amount_fcfa: fallback.rows[0].amount_fcfa,
        notes: 'Historique importé (reversement cumulé)',
        created_at: fallback.rows[0].created_at,
        payment_method: null,
      },
    ];
  }

  async listRevenueHistory(params: { tenantId: string; months: number }): Promise<
    Array<{
      month: string;
      subscriptions_active_count: number;
      subscriptions_new_this_month: number;
      total_collected_fcfa: number;
      monthly_revenue_prorated_fcfa: number;
      commission_due_fcfa: number;
      commission_paid_fcfa: number;
      commission_remaining_fcfa: number;
      payment_status: 'paid' | 'partial' | 'pending';
    }>
  > {
    const now = new Date();
    const months = Array.from({ length: params.months }, (_, i) => {
      const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      return monthKeyInBusinessTimezone(date);
    });

    const results = await Promise.all(
      months.map((month) => this.getRevenueSummary({ tenantId: params.tenantId, month }))
    );

    return results.map((summary, i) => {
      const month = months[i]!;
      const due = summary.commission_due_fcfa;
      // Pas de commission due si rien n'a été collecté ce mois
      const remaining = summary.total_collected_fcfa > 0 ? Math.max(0, due - summary.commission_paid_fcfa) : 0;
      return {
        month,
        subscriptions_active_count: summary.subscriptions_active_count,
        subscriptions_new_this_month: summary.subscriptions_new_this_month,
        total_collected_fcfa: summary.total_collected_fcfa,
        monthly_revenue_prorated_fcfa: summary.monthly_revenue_prorated_fcfa,
        commission_due_fcfa: due,
        commission_paid_fcfa: summary.commission_paid_fcfa,
        commission_remaining_fcfa: remaining,
        payment_status: summary.total_collected_fcfa === 0 ? 'paid' : remaining === 0 ? 'paid' : summary.commission_paid_fcfa > 0 ? 'partial' : 'pending',
      } as const;
    });
  }

  async expireOutdatedSubscriptions(): Promise<number> {
    const businessToday = todayInBusinessTimezone();
    const result = await this.tenantDb.execute<{ count: number }>(sql`
      WITH updated AS (
        UPDATE parent_subscriptions
        SET status = 'expired'
        WHERE status = 'active'
          AND ends_at < ${businessToday}::date
        RETURNING id
      ),
      logged AS (
        INSERT INTO parent_subscription_events (subscription_id, action, metadata)
        SELECT id, 'expired', jsonb_build_object('expiredAt', ${businessToday}::text)
        FROM updated
        RETURNING subscription_id
      )
      SELECT COUNT(*)::int AS count FROM logged
    `);
    return result.rows[0]?.count ?? 0;
  }

  async listRenewalAlertsInSevenDays(): Promise<Array<{
    subscriptionId: string;
    studentName: string;
    parentPhone: string;
    parentName: string;
    endsAt: string;
  }>> {
    const targetDate = addDaysIso(todayInBusinessTimezone(), 7);
    const result = await this.tenantDb.execute<{
      subscription_id: string;
      student_name: string;
      parent_phone: string;
      parent_name: string;
      ends_at: string;
    }>(sql`
      SELECT
        ps.id::text AS subscription_id,
        COALESCE(
          NULLIF(format_person_name(s.first_name, s.last_name), ''),
          linked.student_names,
          'votre enfant'
        ) AS student_name,
        p.phone AS parent_phone,
        p.full_name AS parent_name,
        ps.ends_at::text AS ends_at
      FROM parent_subscriptions ps
      INNER JOIN parents p ON p.id = ps.parent_id
      LEFT JOIN students s ON s.id = ps.student_id
      LEFT JOIN LATERAL (
        SELECT string_agg(format_person_name(linked_student.first_name, linked_student.last_name), ', ') AS student_names
        FROM parent_student_links psl
        INNER JOIN students linked_student ON linked_student.id = psl.student_id
        WHERE psl.subscription_id = ps.id
      ) linked ON TRUE
      WHERE ps.status = 'active'
        AND ps.ends_at = ${targetDate}::date
        AND p.phone IS NOT NULL
    `);
    return result.rows.map((row) => ({
      subscriptionId: row.subscription_id,
      studentName: row.student_name,
      parentPhone: row.parent_phone,
      parentName: row.parent_name,
      endsAt: row.ends_at,
    }));
  }

  /**
   * Le worker SMS met le journal à jour par `provider_ref = queueRef` : sans cette
   * référence, la ligne restait « en file » pour toujours (revue du 14/11).
   */
  async insertSubscriptionExpiryAlertLog(params: {
    subscriptionId: string;
    parentPhone: string;
    message: string;
  }): Promise<void> {
    await this.tenantDb.execute(sql`
      INSERT INTO notifications_log (type, recipient_phone, message, status, provider_ref, related_id)
      VALUES (
        'subscription_expiry_alert', ${params.parentPhone}, ${params.message}, 'queued',
        ${subscriptionExpiryQueueRef(params.subscriptionId)}, ${params.subscriptionId}::uuid
      )
    `);
  }

  async createParentWithSubscriptionTx(params: {
    fullName: string;
    phone: string;
    email?: string;
    passwordHash: string;
    unitPriceFcfa: number;
    studentCount: number;
    totalAmountFcfa: number;
    platformSharePct: number;
    durationMonths: number;
    startsAt: string;
    endsAt: string;
    createdBy: string;
    studentIds: string[];
    paidNow: boolean;
    paymentMethod: string;
  }): Promise<{ parentId: string; subscriptionId: string; subscriptionIds: string[]; parentCreated: boolean }> {
    return this.tenantDb.transaction(async (tx) => {
      const parentResult = await tx.execute<{ id: string; created: boolean }>(sql`
        INSERT INTO parents (full_name, phone, email, password_hash, must_change_password, is_active)
        VALUES (${params.fullName}, ${params.phone}, ${params.email ?? null}, ${params.passwordHash}, true, true)
        ON CONFLICT (phone)
        DO UPDATE SET
          email = COALESCE(parents.email, EXCLUDED.email),
          is_active = true
        RETURNING id::text, (xmax = 0) AS created
      `);
      const parentId = parentResult.rows[0]!.id;
      const parentCreated = parentResult.rows[0]!.created;
      await lockParentSubscriptions(tx, parentId);
      await assertNoOverlappingSubscription(tx, {
        parentId, studentIds: params.studentIds, startsAt: params.startsAt, endsAt: params.endsAt,
      });

      const subscriptionIds: string[] = [];
      for (const studentId of params.studentIds) {
        const studentAmount = params.unitPriceFcfa * params.durationMonths;
        const platformShareAmount = Math.round(studentAmount * params.platformSharePct / 100);
        const subResult = await tx.execute<{ id: string }>(sql`
          INSERT INTO parent_subscriptions (
            student_id, parent_id, unit_price_fcfa, student_count, total_amount_fcfa,
            platform_share_pct, platform_share_amount_fcfa, duration_months,
            starts_at, ends_at, status, auto_renew_alert, renewed_count, created_by
          ) VALUES (
            ${studentId}::uuid, ${parentId}::uuid, ${params.unitPriceFcfa}, 1, ${studentAmount},
            ${params.platformSharePct}, ${platformShareAmount}, ${params.durationMonths},
            ${params.startsAt}::date, ${params.endsAt}::date, 'active', false, 0,
            ${params.createdBy}::uuid
          )
          RETURNING id::text
        `);
        const subscriptionId = subResult.rows[0]?.id;
        if (!subscriptionId) throw new Error('Failed to create per-student parent subscription');
        subscriptionIds.push(subscriptionId);

        await tx.execute(sql`
          INSERT INTO parent_student_links (subscription_id, parent_id, student_id)
          VALUES (${subscriptionId}::uuid, ${parentId}::uuid, ${studentId}::uuid)
          ON CONFLICT (parent_id, student_id) DO UPDATE SET subscription_id = EXCLUDED.subscription_id
        `);

        if (params.paidNow) {
          await tx.execute(sql`
            INSERT INTO subscription_payments (
              subscription_id, amount_fcfa, platform_share_amount_fcfa, payment_purpose,
              payment_method, paid_at, recorded_by
            )
            VALUES (
              ${subscriptionId}::uuid, ${studentAmount}, ${platformShareAmount},
              'manual', ${params.paymentMethod}, NOW(), ${params.createdBy}::uuid
            )
          `);
        }
        await tx.execute(sql`
          INSERT INTO parent_subscription_events (subscription_id, action, actor_user_id, metadata)
          VALUES
            (${subscriptionId}::uuid, 'created', ${params.createdBy}::uuid,
              jsonb_build_object('studentId', ${studentId}::text)),
            (${subscriptionId}::uuid, 'activated', ${params.createdBy}::uuid,
              jsonb_build_object('startsAt', ${params.startsAt}::text, 'endsAt', ${params.endsAt}::text, 'paidNow', ${params.paidNow}::boolean))
        `);
      }

      return { parentId, subscriptionId: subscriptionIds[0]!, subscriptionIds, parentCreated };
    });
  }

  async renewSubscriptionTx(params: {
    parentId: string;
    unitPriceFcfa: number;
    studentCount: number;
    totalAmountFcfa: number;
    platformSharePct: number;
    durationMonths: number;
    startsAt: string;
    endsAt: string;
    createdBy: string;
    autoRenewAlert: boolean;
    /** Un renouvellement par enfant, rattaché à son dernier abonnement. */
    renewals: Array<{ studentId: string; previousSubscriptionId: string }>;
    paidNow: boolean;
    paymentMethod: string;
  }): Promise<{ subscriptionId: string; subscriptionIds: string[] }> {
    return this.tenantDb.transaction(async (tx) => {
      // Audit F-T7-22 : un double clic ou un rejeu ne renouvelle (et n'encaisse)
      // qu'une fois. L'éligibilité est relue sous le verrou du parent.
      await lockParentSubscriptions(tx, params.parentId);
      const previousIds = params.renewals.map((item) => item.previousSubscriptionId);
      if (previousIds.length > 0) {
        const already = await tx.execute<{ id: string }>(sql`
          SELECT id::text FROM parent_subscriptions
          WHERE parent_id = ${params.parentId}::uuid
            AND renewed_from_subscription_id IN (${sql.join(previousIds.map((id) => sql`${id}::uuid`), sql`, `)})
          LIMIT 1
        `);
        if (already.rows.length > 0) {
          throw new SubscriptionWriteConflict('SUBSCRIPTION_ALREADY_RENEWED', 'Cet abonnement a déjà été renouvelé.');
        }
      }
      await assertNoOverlappingSubscription(tx, {
        parentId: params.parentId,
        studentIds: params.renewals.map((item) => item.studentId),
        startsAt: params.startsAt,
        endsAt: params.endsAt,
      });
      const subscriptionIds: string[] = [];
      for (const { studentId, previousSubscriptionId } of params.renewals) {
        const studentAmount = params.unitPriceFcfa * params.durationMonths;
        const platformShareAmount = Math.round(studentAmount * params.platformSharePct / 100);
        const subResult = await tx.execute<{ id: string }>(sql`
          INSERT INTO parent_subscriptions (
            student_id, parent_id, unit_price_fcfa, student_count, total_amount_fcfa,
            platform_share_pct, platform_share_amount_fcfa, duration_months,
            renewed_from_subscription_id, starts_at, ends_at, status,
            auto_renew_alert, renewed_count, created_by
          ) VALUES (
            ${studentId}::uuid, ${params.parentId}::uuid, ${params.unitPriceFcfa}, 1, ${studentAmount},
            ${params.platformSharePct}, ${platformShareAmount}, ${params.durationMonths},
            ${previousSubscriptionId}::uuid,
            ${params.startsAt}::date, ${params.endsAt}::date, 'active',
            ${params.autoRenewAlert}, 0, ${params.createdBy}::uuid
          )
          RETURNING id::text
        `);
        const subscriptionId = subResult.rows[0]?.id;
        if (!subscriptionId) throw new Error('Failed to create per-student renewal subscription');
        await tx.execute(sql`
          INSERT INTO parent_student_links (subscription_id, parent_id, student_id)
          VALUES (${subscriptionId}::uuid, ${params.parentId}::uuid, ${studentId}::uuid)
          ON CONFLICT (parent_id, student_id) DO UPDATE SET subscription_id = EXCLUDED.subscription_id
        `);

        if (params.paidNow) {
          await tx.execute(sql`
            INSERT INTO subscription_payments (
              subscription_id, amount_fcfa, platform_share_amount_fcfa, payment_purpose,
              payment_method, paid_at, recorded_by
            )
            VALUES (
              ${subscriptionId}::uuid, ${studentAmount}, ${platformShareAmount}, 'renewal',
              ${params.paymentMethod}, NOW(), ${params.createdBy}::uuid
            )
          `);
        }
        await tx.execute(sql`
          INSERT INTO parent_subscription_events (subscription_id, action, actor_user_id, metadata)
          VALUES (${subscriptionId}::uuid, 'renewed', ${params.createdBy}::uuid,
            jsonb_build_object('previousSubscriptionId', ${previousSubscriptionId}::text,
              'studentId', ${studentId}::text, 'startsAt', ${params.startsAt}::text, 'endsAt', ${params.endsAt}::text,
              'paidNow', ${params.paidNow}::boolean))
        `);
        subscriptionIds.push(subscriptionId);
      }

      return { subscriptionId: subscriptionIds[0]!, subscriptionIds };
    });
  }

  async getActiveSchoolYearWindow(): Promise<{ id: string; label: string; endDate: string } | null> {
    const result = await this.tenantDb.execute<{ id: string; label: string; end_date: string }>(sql`
      SELECT id::text, label, end_date::text AS end_date FROM school_years WHERE status = 'active' LIMIT 1
    `);
    const row = result.rows[0];
    return row ? { id: row.id, label: row.label, endDate: row.end_date } : null;
  }

  /**
   * Parents des élèves inscrits (inscriptions confirmées de l'année active), lus sur la fiche élève comme
   * les dossiers d'inscription. Un parent est identifié par son téléphone (10 derniers chiffres) et n'apparaît
   * qu'une fois même avec plusieurs enfants. L'abonnement éventuel est rapproché par téléphone.
   */
  async listEnrolledParents(params: { page: number; limit: number; search?: string }): Promise<{
    rows: EnrolledParentRow[]; total: number;
  }> {
    const offset = (params.page - 1) * params.limit;
    const nameSearch = foldSearchTerm(params.search);
    const digits = params.search?.replace(/\D/g, '') ?? '';
    // phone_key = 10 derniers chiffres : un numéro saisi avec l'indicatif (225…) doit être ramené à cette forme.
    const nationalDigits = digits.length > 10 ? digits.slice(-10) : digits;
    const phoneSearch = nationalDigits.length >= 3 ? `%${nationalDigits}%` : null;
    const result = await this.tenantDb.execute<EnrolledParentRow & { total: number }>(sql`
      WITH active_year AS (SELECT id FROM school_years WHERE status = 'active' LIMIT 1),
      contacts AS (
        SELECT s.id AS student_id, format_person_name(s.first_name, s.last_name) AS student_name, c.id AS class_id, c.name AS class_name, s.matricule AS student_matricule,
               NULLIF(btrim(v.name), '') AS contact_name, NULLIF(btrim(v.email), '') AS contact_email,
               RIGHT(regexp_replace(COALESCE(v.phone, ''), '\D', '', 'g'), 10) AS phone_key
        FROM students s
        INNER JOIN active_year ay ON TRUE
        INNER JOIN enrollments e ON e.student_id = s.id AND e.school_year_id = ay.id AND e.status = 'confirmed'
        INNER JOIN classes c ON c.id = e.class_id AND c.school_year_id = e.school_year_id AND c.is_active = true
        CROSS JOIN LATERAL (VALUES (s.parent_name, s.parent_phone, s.parent_email), (s.parent_name_2, s.parent_phone_2, NULL::text)) AS v(name, phone, email)
        WHERE s.is_active = true
      ),
      grouped AS (
        SELECT phone_key,
               (ARRAY_AGG(contact_name ORDER BY length(contact_name) DESC NULLS LAST))[1] AS parent_name,
               (ARRAY_AGG(contact_email) FILTER (WHERE contact_email IS NOT NULL))[1] AS parent_email,
               jsonb_agg(DISTINCT jsonb_build_object('id', student_id::text, 'full_name', student_name, 'class_id', class_id::text, 'class_name', class_name, 'matricule', student_matricule)) AS students
        FROM contacts WHERE length(phone_key) = 10 GROUP BY phone_key
      )
      SELECT g.phone_key, g.parent_name, g.parent_email, g.students,
             p.id::text AS parent_id, ls.id::text AS subscription_id, ls.status::text AS subscription_status,
             ls.ends_at::text AS subscription_ends_at, COUNT(*) OVER()::int AS total
      FROM grouped g
      LEFT JOIN LATERAL (
        SELECT id FROM parents WHERE RIGHT(regexp_replace(phone, '\D', '', 'g'), 10) = g.phone_key LIMIT 1
      ) p ON TRUE
      LEFT JOIN LATERAL (
        SELECT id, status, ends_at FROM parent_subscriptions WHERE parent_id = p.id ORDER BY created_at DESC LIMIT 1
      ) ls ON TRUE
      WHERE (${nameSearch}::text IS NULL AND ${phoneSearch}::text IS NULL)
         OR (${nameSearch}::text IS NOT NULL AND ${foldedSql(sql`g.parent_name`)} LIKE ${nameSearch})
         OR (${phoneSearch}::text IS NOT NULL AND g.phone_key LIKE ${phoneSearch})
      ORDER BY g.parent_name ASC NULLS LAST, g.phone_key ASC
      LIMIT ${params.limit} OFFSET ${offset}
    `);
    return { rows: result.rows, total: result.rows[0]?.total ?? 0 };
  }

  computeStartsAndEnds(durationMonths: number): { startsAt: string; endsAt: string } {
    const startsAt = todayInBusinessTimezone();
    const endsAt = addMonthsIso(startsAt, durationMonths);
    return { startsAt, endsAt };
  }

  computeRenewalStartsAndEnds(lastEndsAt: string, durationMonths: number): { startsAt: string; endsAt: string } {
    const today = todayInBusinessTimezone();
    const dayAfterLastEnds = addDaysIso(lastEndsAt, 1);
    const startsAt = dayAfterLastEnds > today ? dayAfterLastEnds : today;
    const endsAt = addMonthsIso(startsAt, durationMonths);
    return { startsAt, endsAt };
  }
}
