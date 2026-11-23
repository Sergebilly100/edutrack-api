-- Historique du plan personnalisé par école (nov. 2026). Le montant négocié de
-- public.subscriptions est écrasé à chaque modification du plan : cet historique permet de
-- recalculer l'attendu d'une année passée (fiche école > Facturation, console Revenus écoles).
-- Une ligne par jour de prise d'effet : deux modifications le même jour, la dernière vaut.
-- Règle « montant dû pour un mois » : src/shared/utils/school-billing.ts.
-- Idempotent (rejouée pour chaque école ; la reprise ne touche que l'école en cours).

CREATE TABLE IF NOT EXISTS "public"."school_plan_history" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL REFERENCES "public"."tenants"("id") ON DELETE CASCADE,
  "effective_from" date NOT NULL,
  "amount_per_period_fcfa" integer NOT NULL,
  "billing_cycle" varchar(20) NOT NULL,
  "monthly_equivalent_fcfa" integer NOT NULL,
  "max_teachers" integer NOT NULL,
  "max_staff" integer NOT NULL,
  "sms_mode" varchar(20) NOT NULL,
  "commission_pct" numeric(5, 2) NOT NULL DEFAULT 0,
  "actor_id" uuid,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "school_plan_history_tenant_day_unique" UNIQUE ("tenant_id", "effective_from"),
  CONSTRAINT "school_plan_history_amount_check" CHECK ("amount_per_period_fcfa" >= 0 AND "monthly_equivalent_fcfa" >= 0),
  CONSTRAINT "school_plan_history_cycle_check" CHECK ("billing_cycle" IN ('monthly', 'quarterly', 'semiannual', 'annual')),
  CONSTRAINT "school_plan_history_sms_mode_check" CHECK ("sms_mode" IN ('disabled', 'free', 'subscription'))
);--> statement-breakpoint

-- Reprise de l'école en cours (décision du 23/11/2026) : aucune année antérieure au plan
-- personnalisé n'existe, le plan actuel vaut depuis la création de l'école. Aucune ligne si
-- l'école a déjà un historique (rejeu, ou école créée après cette migration).
-- Montant, périodicité et mode SMS : mêmes lectures que readSchoolPlan (admin.school-plan.ts).
INSERT INTO "public"."school_plan_history" (
  "tenant_id", "effective_from", "amount_per_period_fcfa", "billing_cycle", "monthly_equivalent_fcfa",
  "max_teachers", "max_staff", "sms_mode", "commission_pct"
)
SELECT
  t."id",
  t."created_at"::date,
  p."amount",
  p."cycle",
  round(p."amount"::numeric / p."months")::int,
  t."max_users",
  t."max_admin_positions",
  CASE
    WHEN COALESCE(f."is_enabled", false) = false OR COALESCE(f."sms_enabled", true) = false THEN 'disabled'
    WHEN COALESCE(f."monetize_parent_alerts", false) THEN 'subscription'
    ELSE 'free'
  END,
  COALESCE(f."commission_pct", 0)
FROM "public"."tenants" t
LEFT JOIN LATERAL (
  SELECT "amount_per_period_fcfa", "mrr_fcfa", "billing_cycle"::text AS "billing_cycle"
  FROM "public"."subscriptions"
  WHERE "tenant_id" = t."id"
  ORDER BY "created_at" DESC
  LIMIT 1
) s ON true
CROSS JOIN LATERAL (
  SELECT
    COALESCE(s."billing_cycle", 'monthly') AS "cycle",
    CASE COALESCE(s."billing_cycle", 'monthly')
      WHEN 'quarterly' THEN 3 WHEN 'semiannual' THEN 6 WHEN 'annual' THEN 12 ELSE 1
    END AS "months"
) c
CROSS JOIN LATERAL (
  SELECT
    c."cycle",
    c."months",
    COALESCE(s."amount_per_period_fcfa", COALESCE(s."mrr_fcfa", 0) * c."months")::int AS "amount"
) p
LEFT JOIN "public"."school_sms_features" f ON f."tenant_id" = t."id"
WHERE t."schema_name" = trim(both '"' from '"tenant"')
  AND NOT EXISTS (SELECT 1 FROM "public"."school_plan_history" h WHERE h."tenant_id" = t."id")
ON CONFLICT ("tenant_id", "effective_from") DO NOTHING;
