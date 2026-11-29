/**
 * Plan personnalisé d'une école (nov. 2026) : chaque école a son propre plan, défini à la
 * création par le super admin et modifiable ensuite. Il remplace le catalogue
 * Essential / Pro / Establishment (`public.plan_catalog`, plus lu).
 *
 * Un plan =
 * - un montant négocié, versé à une périodicité (mensuel, trimestriel, semestriel, annuel) ;
 * - un quota de professeurs (`tenants.max_users`) et de comptes staff (`tenants.max_admin_positions`) ;
 * - un mode SMS :
 *   1. `disabled`     : aucun SMS ne part pour l'école (e-mail, in-app et Web Push continuent) ;
 *   2. `free`         : SMS envoyés sans monétisation, aucun reversement ;
 *   3. `subscription` : alertes parents via abonnement, commission négociée (0 % = pas de reversement).
 *
 * Le mode SMS est stocké dans `public.school_sms_features` (colonnes existantes) :
 *   is_enabled (portail parent ouvert) / monetize_parent_alerts / sms_enabled (migration 0123).
 * Ce fichier est la seule correspondance entre les deux représentations.
 */

import { sql, type SQL } from 'drizzle-orm';

export const SCHOOL_BILLING_CYCLES = ['monthly', 'quarterly', 'semiannual', 'annual'] as const;
export type SchoolBillingCycle = (typeof SCHOOL_BILLING_CYCLES)[number];

export const BILLING_CYCLE_MONTHS: Readonly<Record<SchoolBillingCycle, number>> = {
  monthly: 1,
  quarterly: 3,
  semiannual: 6,
  annual: 12,
};

/** Nombre de mois d'une période en SQL, à partir d'une colonne `billing_cycle` (même table que ci-dessus). */
export const billingCycleMonthsSql = (column: SQL): SQL => sql`(CASE ${column}::text ${sql.join(
  SCHOOL_BILLING_CYCLES.map((cycle) => sql`WHEN ${cycle} THEN ${BILLING_CYCLE_MONTHS[cycle]}::int`),
  sql` `
)} ELSE 1 END)`;

export const SCHOOL_SMS_MODES = ['disabled', 'free', 'subscription'] as const;
export type SchoolSmsMode = (typeof SCHOOL_SMS_MODES)[number];

/** Bornes des quotas du plan (mêmes bornes à la création et à la modification). */
export const SCHOOL_PLAN_LIMITS = {
  maxTeachers: 5000,
  maxStaff: 500,
  maxAmountFcfa: 100_000_000,
} as const;

export type SchoolPlanConfig = {
  amountFcfa: number;
  billingCycle: SchoolBillingCycle;
  maxTeachers: number;
  maxStaff: number;
  smsMode: SchoolSmsMode;
  /** Commission IvoirEdu sur les abonnements parents ; significative en mode `subscription` seulement. */
  commissionPct: number;
};

export type SchoolSmsFeatureFlags = {
  isEnabled: boolean;
  monetizeParentAlerts: boolean;
  smsEnabled: boolean;
};

/** Numéro de plan affiché (1, 2, 3) : ordre de la grille commerciale. */
export const SCHOOL_PLAN_NUMBER: Readonly<Record<SchoolSmsMode, 1 | 2 | 3>> = {
  disabled: 1,
  subscription: 2,
  free: 3,
};

/** Équivalent mensuel du montant négocié (sert au MRR et au calendrier de paiement). */
export const monthlyEquivalentFcfa = (amountFcfa: number, billingCycle: SchoolBillingCycle): number =>
  Math.round(amountFcfa / BILLING_CYCLE_MONTHS[billingCycle]);

/**
 * Mode SMS d'une école à partir de ses colonnes. Une école dont le service parents est
 * fermé (`is_enabled = false`, état antérieur au plan personnalisé) n'envoie aucun SMS d'alerte
 * parent : elle est lue comme plan 1.
 */
export const smsModeFromFeature = (flags: SchoolSmsFeatureFlags): SchoolSmsMode => {
  if (!flags.isEnabled || !flags.smsEnabled) return 'disabled';
  return flags.monetizeParentAlerts ? 'subscription' : 'free';
};

/**
 * Mode SMS calculé en SQL, miroir exact de `smsModeFromFeature` ; la table
 * `public.school_sms_features` doit être jointe sous l'alias `f`.
 */
export const SMS_MODE_SQL = sql`(CASE
  WHEN COALESCE(f.is_enabled, false) = false OR COALESCE(f.sms_enabled, true) = false THEN 'disabled'
  WHEN COALESCE(f.monetize_parent_alerts, false) THEN 'subscription'
  ELSE 'free'
END)`;

/** Colonnes à écrire pour un mode SMS. Le portail parent reste ouvert quel que soit le plan. */
export const featureFlagsForSmsMode = (mode: SchoolSmsMode): SchoolSmsFeatureFlags => ({
  isEnabled: true,
  monetizeParentAlerts: mode === 'subscription',
  smsEnabled: mode !== 'disabled',
});
