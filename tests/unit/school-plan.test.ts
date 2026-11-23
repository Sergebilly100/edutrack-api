import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';

import { schoolPlanConfigSchema } from '../../src/modules/admin/admin.types.js';
import {
  BILLING_CYCLE_MONTHS,
  SCHOOL_PLAN_NUMBER,
  billingCycleMonthsSql,
  SCHOOL_SMS_MODES,
  featureFlagsForSmsMode,
  monthlyEquivalentFcfa,
  smsModeFromFeature,
} from '../../src/shared/utils/school-plan.js';

describe('plan personnalisé : équivalent mensuel du montant négocié', () => {
  it.each([
    ['monthly', 50_000, 50_000],
    ['quarterly', 150_000, 50_000],
    ['semiannual', 300_000, 50_000],
    ['annual', 600_000, 50_000],
  ] as const)('%s : %i FCFA → %i FCFA / mois', (cycle, amount, expected) => {
    expect(monthlyEquivalentFcfa(amount, cycle)).toBe(expected);
  });

  it('arrondit au FCFA le plus proche (100 000 / trimestre)', () => {
    expect(monthlyEquivalentFcfa(100_000, 'quarterly')).toBe(33_333);
    expect(monthlyEquivalentFcfa(100_001, 'quarterly')).toBe(33_334);
  });

  it('un montant nul reste nul (école offerte)', () => {
    expect(monthlyEquivalentFcfa(0, 'annual')).toBe(0);
  });

  it('durées des périodes', () => {
    expect(BILLING_CYCLE_MONTHS).toEqual({ monthly: 1, quarterly: 3, semiannual: 6, annual: 12 });
  });
});

describe('plan personnalisé : mode SMS ↔ colonnes school_sms_features', () => {
  it('plan 1 : portail parent ouvert, aucun SMS', () => {
    expect(featureFlagsForSmsMode('disabled')).toEqual({ isEnabled: true, monetizeParentAlerts: false, smsEnabled: false });
  });

  it('plan 2 : SMS envoyés sans monétisation', () => {
    expect(featureFlagsForSmsMode('free')).toEqual({ isEnabled: true, monetizeParentAlerts: false, smsEnabled: true });
  });

  it('plan 3 : SMS via abonnement', () => {
    expect(featureFlagsForSmsMode('subscription')).toEqual({ isEnabled: true, monetizeParentAlerts: true, smsEnabled: true });
  });

  it.each(SCHOOL_SMS_MODES)('aller-retour sans perte pour le mode %s', (mode) => {
    expect(smsModeFromFeature(featureFlagsForSmsMode(mode))).toBe(mode);
  });

  it('service parents fermé (état antérieur au plan) = plan 1, même monétisé', () => {
    expect(smsModeFromFeature({ isEnabled: false, monetizeParentAlerts: false, smsEnabled: true })).toBe('disabled');
    expect(smsModeFromFeature({ isEnabled: false, monetizeParentAlerts: true, smsEnabled: true })).toBe('disabled');
  });

  it('SMS coupés : plan 1 même si la monétisation est restée cochée', () => {
    expect(smsModeFromFeature({ isEnabled: true, monetizeParentAlerts: true, smsEnabled: false })).toBe('disabled');
  });

  it('numéro de plan affiché', () => {
    expect(SCHOOL_PLAN_NUMBER).toEqual({ disabled: 1, free: 2, subscription: 3 });
  });
});

describe('plan personnalisé : validation de la saisie (étape 2 de la création)', () => {
  const base = { amount_fcfa: 120_000, billing_cycle: 'quarterly', max_teachers: 40, max_staff: 5 } as const;

  it('plan 1 et plan 2 : commission facultative', () => {
    expect(schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'disabled' }).success).toBe(true);
    expect(schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'free' }).success).toBe(true);
  });

  it('plan 3 : commission obligatoire, 0 % accepté (pas de reversement)', () => {
    const missing = schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'subscription' });
    expect(missing.success).toBe(false);
    expect(missing.error?.issues[0]?.path).toEqual(['commission_pct']);
    expect(schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'subscription', commission_pct: 0 }).success).toBe(true);
    expect(schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'subscription', commission_pct: 100 }).success).toBe(true);
  });

  it('bornes : commission 0–100, quotas ≥ 1, montant ≥ 0, périodicité connue', () => {
    expect(schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'subscription', commission_pct: 100.01 }).success).toBe(false);
    expect(schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'subscription', commission_pct: -1 }).success).toBe(false);
    expect(schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'free', max_teachers: 0 }).success).toBe(false);
    expect(schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'free', max_staff: 0 }).success).toBe(false);
    expect(schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'free', amount_fcfa: -1 }).success).toBe(false);
    expect(schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'free', amount_fcfa: 0 }).success).toBe(true);
    expect(schoolPlanConfigSchema.safeParse({ ...base, sms_mode: 'free', billing_cycle: 'weekly' }).success).toBe(false);
  });
});

describe('plan personnalisé : durée de période en SQL (fin d’essai)', () => {
  it('une branche par périodicité, valeurs liées en paramètres, mensuel par défaut', () => {
    const query = new PgDialect().sqlToQuery(billingCycleMonthsSql(sql`s.billing_cycle`));
    expect(query.sql).toBe(
      '(CASE s.billing_cycle::text WHEN $1 THEN $2::int WHEN $3 THEN $4::int WHEN $5 THEN $6::int WHEN $7 THEN $8::int ELSE 1 END)'
    );
    expect(query.params).toEqual(['monthly', 1, 'quarterly', 3, 'semiannual', 6, 'annual', 12]);
  });
});
