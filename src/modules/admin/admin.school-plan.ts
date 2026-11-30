/**
 * Plan personnalisé d'une école (nov. 2026) : lecture et écriture des trois endroits où il vit.
 * - `public.tenants`             : quotas profs (`max_users`) et staff (`max_admin_positions`) ;
 * - `public.subscriptions`       : montant négocié, périodicité, équivalent mensuel (`mrr_fcfa`) ;
 * - `public.school_sms_features` : mode SMS (`is_enabled`, `monetize_parent_alerts`, `sms_enabled`)
 *                                  et commission négociée.
 * Chaque écriture ajoute aussi une version à `public.school_plan_history` (migration 0124) :
 * le montant de `subscriptions` est écrasé, l'historique garde l'attendu des années passées.
 * Règles (correspondances, équivalent mensuel) : `shared/utils/school-plan.ts`.
 */
import { sql } from 'drizzle-orm';

import type { TenantDb } from '../../shared/database/db.js';
import { getRowsUntyped } from '../../shared/utils/db-helpers.js';
import {
  BILLING_CYCLE_MONTHS,
  SCHOOL_PLAN_NUMBER,
  featureFlagsForSmsMode,
  monthlyEquivalentFcfa,
  smsModeFromFeature,
  type SchoolBillingCycle,
  type SchoolPlanConfig,
} from '../../shared/utils/school-plan.js';
import { ensureAdminPublicInfrastructure } from './admin.infrastructure.service.js';
import { AdminModuleError, type SchoolPlanConfigBody } from './admin.types.js';

type QueryExecutor = Pick<TenantDb, 'execute'>;

export type SchoolPlanView = SchoolPlanConfig & {
  planNumber: 1 | 2 | 3;
  periodMonths: number;
  monthlyEquivalentFcfa: number;
};

type SchoolPlanRow = {
  max_users: number;
  max_admin_positions: number;
  amount_per_period_fcfa: number | null;
  mrr_fcfa: number | null;
  billing_cycle: SchoolBillingCycle | null;
  is_enabled: boolean | null;
  monetize_parent_alerts: boolean | null;
  sms_enabled: boolean | null;
  commission_pct: string | number | null;
};

export const toSchoolPlanConfig = (body: SchoolPlanConfigBody): SchoolPlanConfig => ({
  amountFcfa: body.amount_fcfa,
  billingCycle: body.billing_cycle,
  maxTeachers: body.max_teachers,
  maxStaff: body.max_staff,
  smsMode: body.sms_mode,
  commissionPct: body.commission_pct ?? 0,
});

const toView = (config: SchoolPlanConfig): SchoolPlanView => ({
  ...config,
  planNumber: SCHOOL_PLAN_NUMBER[config.smsMode],
  periodMonths: BILLING_CYCLE_MONTHS[config.billingCycle],
  monthlyEquivalentFcfa: monthlyEquivalentFcfa(config.amountFcfa, config.billingCycle),
});

export const readSchoolPlan = async (db: QueryExecutor, tenantId: string): Promise<SchoolPlanView> => {
  const result = await db.execute(sql`
    SELECT
      t.max_users,
      t.max_admin_positions,
      s.amount_per_period_fcfa,
      s.mrr_fcfa,
      s.billing_cycle::text AS billing_cycle,
      f.is_enabled,
      f.monetize_parent_alerts,
      f.sms_enabled,
      f.commission_pct
    FROM public.tenants t
    LEFT JOIN LATERAL (
      SELECT amount_per_period_fcfa, mrr_fcfa, billing_cycle
      FROM public.subscriptions
      WHERE tenant_id = t.id
      ORDER BY created_at DESC
      LIMIT 1
    ) s ON true
    LEFT JOIN public.school_sms_features f ON f.tenant_id = t.id
    WHERE t.id = ${tenantId}::uuid
    LIMIT 1
  `);
  const row = getRowsUntyped<SchoolPlanRow>(result)[0];
  if (!row) throw new AdminModuleError('École introuvable', 404, 'TENANT_NOT_FOUND');

  const billingCycle = row.billing_cycle ?? 'monthly';
  const amountFcfa = row.amount_per_period_fcfa
    ?? Number(row.mrr_fcfa ?? 0) * BILLING_CYCLE_MONTHS[billingCycle];
  return toView({
    amountFcfa: Number(amountFcfa),
    billingCycle,
    maxTeachers: Number(row.max_users),
    maxStaff: Number(row.max_admin_positions),
    smsMode: smsModeFromFeature({
      isEnabled: row.is_enabled ?? false,
      monetizeParentAlerts: row.monetize_parent_alerts ?? false,
      smsEnabled: row.sms_enabled ?? true,
    }),
    commissionPct: Number(row.commission_pct ?? 0),
  });
};

/**
 * Écrit le plan d'une école (création ou modification). Sans souscription, en crée une
 * qui démarre à `periodStart` (fin de l'essai à la création).
 *
 * Version d'historique : en vigueur depuis la création de l'école (`school_creation`, ou la fin de l'essai gratuit :
 * aucune échéance pendant l'essai, Q2-U5-5), depuis le 1er du mois suivant (`next_month`, défaut d'une modification,
 * Q2-U5-1) ou depuis aujourd'hui (`today`, sur choix explicite). Deux écritures prenant effet le même jour : la
 * dernière remplace la première.
 *
 * La commission n'est écrite qu'en mode abonnement : la changer hors de ce mode réécrirait
 * rétroactivement la part des anciens paiements sans part mémorisée (`getCommissionDue`).
 */
export const writeSchoolPlan = async (
  db: QueryExecutor,
  tenantId: string,
  config: SchoolPlanConfig,
  options: {
    periodStart?: Date;
    effectiveFrom?: 'school_creation' | 'today' | 'next_month';
    /** Fin de l'essai gratuit : première date facturée à la création (Q2-U5-5). Absente : la création de l'école. */
    billedFrom?: Date | null;
    actorId?: string | null;
  } = {}
): Promise<void> => {
  const months = BILLING_CYCLE_MONTHS[config.billingCycle];
  const mrrFcfa = monthlyEquivalentFcfa(config.amountFcfa, config.billingCycle);
  const flags = featureFlagsForSmsMode(config.smsMode);
  const writesCommission = config.smsMode === 'subscription';

  const effectiveFrom = options.effectiveFrom ?? 'next_month';
  // Une première version PRISE D'EFFET PLUS TARD laisserait le mois en cours sans plan (« rien de dû avant la première
  // version ») : on mémorise d'abord le plan actuel, à la date de création de l'école, s'il n'y a pas encore d'historique.
  if (effectiveFrom === 'next_month') {
    const hasHistory = getRowsUntyped<{ present: boolean }>(await db.execute(sql`
      SELECT EXISTS (SELECT 1 FROM public.school_plan_history WHERE tenant_id = ${tenantId}::uuid) AS present
    `))[0]?.present === true;
    if (!hasHistory) {
      const current = await readSchoolPlan(db, tenantId);
      await db.execute(sql`
        INSERT INTO public.school_plan_history (
          tenant_id, effective_from, amount_per_period_fcfa, billing_cycle, monthly_equivalent_fcfa,
          max_teachers, max_staff, sms_mode, commission_pct, actor_id
        )
        SELECT t.id, t.created_at::date, ${current.amountFcfa}, ${current.billingCycle}, ${current.monthlyEquivalentFcfa},
               ${current.maxTeachers}, ${current.maxStaff}, ${current.smsMode}, ${current.commissionPct}, ${options.actorId ?? null}::uuid
        FROM public.tenants t WHERE t.id = ${tenantId}::uuid
        ON CONFLICT (tenant_id, effective_from) DO NOTHING
      `);
    }
  }

  const tenantResult = await db.execute(sql`
    UPDATE public.tenants
    SET max_users = ${config.maxTeachers}, max_admin_positions = ${config.maxStaff}, updated_at = NOW()
    WHERE id = ${tenantId}::uuid
    RETURNING id
  `);
  if (!getRowsUntyped<{ id: string }>(tenantResult)[0]) {
    throw new AdminModuleError('École introuvable', 404, 'TENANT_NOT_FOUND');
  }

  // Changement de périodicité : l'échéance en cours est recalée sur la nouvelle durée.
  const updated = await db.execute(sql`
    UPDATE public.subscriptions
    SET
      amount_per_period_fcfa = ${config.amountFcfa},
      mrr_fcfa = ${mrrFcfa},
      current_period_end = CASE
        WHEN billing_cycle::text IS DISTINCT FROM ${config.billingCycle}::text
          THEN current_period_start + make_interval(months => ${months}::int)
        ELSE current_period_end
      END,
      billing_cycle = ${config.billingCycle}::billing_cycle
    WHERE id = (
      SELECT id FROM public.subscriptions WHERE tenant_id = ${tenantId}::uuid
      ORDER BY created_at DESC LIMIT 1
    )
    RETURNING id
  `);
  if (!getRowsUntyped<{ id: string }>(updated)[0]) {
    const periodStart = options.periodStart ?? new Date();
    await db.execute(sql`
      INSERT INTO public.subscriptions (
        tenant_id, status, mrr_fcfa, amount_per_period_fcfa, billing_cycle,
        current_period_start, current_period_end
      )
      VALUES (
        ${tenantId}::uuid, 'active', ${mrrFcfa}, ${config.amountFcfa}, ${config.billingCycle}::billing_cycle,
        ${periodStart}, ${periodStart}::timestamptz + make_interval(months => ${months}::int)
      )
    `);
  }

  await db.execute(sql`
    INSERT INTO public.school_sms_features (
      tenant_id, is_enabled, monetize_parent_alerts, sms_enabled, commission_pct,
      sms_cap_per_student, activated_at, updated_at
    )
    VALUES (
      ${tenantId}::uuid, ${flags.isEnabled}, ${flags.monetizeParentAlerts}, ${flags.smsEnabled},
      ${writesCommission ? config.commissionPct : 0}, 60, NOW(), NOW()
    )
    ON CONFLICT (tenant_id)
    DO UPDATE SET
      is_enabled = EXCLUDED.is_enabled,
      monetize_parent_alerts = EXCLUDED.monetize_parent_alerts,
      sms_enabled = EXCLUDED.sms_enabled,
      commission_pct = CASE WHEN ${writesCommission}
        THEN EXCLUDED.commission_pct
        ELSE public.school_sms_features.commission_pct END,
      activated_at = COALESCE(public.school_sms_features.activated_at, NOW()),
      updated_at = NOW()
  `);

  // Commission lue après l'écriture : hors plan Medium, c'est la commission conservée.
  const fromSchoolCreation = effectiveFrom === 'school_creation';
  const fromNextMonth = effectiveFrom === 'next_month';
  const billedFrom = options.billedFrom ? options.billedFrom.toISOString().slice(0, 10) : null;
  await db.execute(sql`
    INSERT INTO public.school_plan_history (
      tenant_id, effective_from, amount_per_period_fcfa, billing_cycle, monthly_equivalent_fcfa,
      max_teachers, max_staff, sms_mode, commission_pct, actor_id
    )
    SELECT
      t.id,
      CASE
        WHEN ${fromSchoolCreation} THEN COALESCE(${billedFrom}::date, t.created_at::date)
        WHEN ${fromNextMonth} THEN (date_trunc('month', CURRENT_DATE) + INTERVAL '1 month')::date
        ELSE CURRENT_DATE
      END,
      ${config.amountFcfa}, ${config.billingCycle}, ${mrrFcfa},
      ${config.maxTeachers}, ${config.maxStaff}, ${config.smsMode},
      COALESCE(f.commission_pct, 0), ${options.actorId ?? null}::uuid
    FROM public.tenants t
    LEFT JOIN public.school_sms_features f ON f.tenant_id = t.id
    WHERE t.id = ${tenantId}::uuid
    ON CONFLICT (tenant_id, effective_from) DO UPDATE SET
      amount_per_period_fcfa = EXCLUDED.amount_per_period_fcfa,
      billing_cycle = EXCLUDED.billing_cycle,
      monthly_equivalent_fcfa = EXCLUDED.monthly_equivalent_fcfa,
      max_teachers = EXCLUDED.max_teachers,
      max_staff = EXCLUDED.max_staff,
      sms_mode = EXCLUDED.sms_mode,
      commission_pct = EXCLUDED.commission_pct,
      actor_id = EXCLUDED.actor_id,
      updated_at = NOW()
  `);
};

/** Modification du plan par le super admin, atomique et tracée dans `audit_financial_events`. */
export const updateSchoolPlan = async (
  publicDb: TenantDb,
  tenantId: string,
  body: SchoolPlanConfigBody,
  actorId: string | null
): Promise<SchoolPlanView> => {
  await ensureAdminPublicInfrastructure(publicDb);
  const config = toSchoolPlanConfig(body);

  return publicDb.transaction(async (tx) => {
    const before = await readSchoolPlan(tx, tenantId);
    await writeSchoolPlan(tx, tenantId, config, { actorId, effectiveFrom: body.effective_from ?? 'next_month' });
    const after = await readSchoolPlan(tx, tenantId);
    await tx.execute(sql`
      INSERT INTO public.audit_financial_events (
        tenant_id, actor_id, actor_role, action, payload_before, payload_after
      )
      VALUES (
        ${tenantId}::uuid, ${actorId}::uuid, 'super_admin', 'update_school_plan',
        ${JSON.stringify(before)}::jsonb, ${JSON.stringify(after)}::jsonb
      )
    `);
    return after;
  });
};
