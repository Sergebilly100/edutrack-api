-- Plan personnalisé par école (nov. 2026) : le catalogue Essential / Pro / Establishment
-- (public.plan_catalog) n'est plus lu. Chaque école a son plan : montant négocié + périodicité,
-- quotas profs (tenants.max_users) et staff (tenants.max_admin_positions), mode SMS.
-- Règles et correspondances : src/shared/utils/school-plan.ts.
-- Idempotent (rejouée pour chaque école ; la reprise ne touche que l'école en cours).

-- 1. Périodicités trimestrielle et semestrielle du montant négocié.
ALTER TYPE "public"."billing_cycle" ADD VALUE IF NOT EXISTS 'quarterly';--> statement-breakpoint
ALTER TYPE "public"."billing_cycle" ADD VALUE IF NOT EXISTS 'semiannual';--> statement-breakpoint

-- 2. Montant négocié par période. mrr_fcfa reste l'équivalent mensuel (montant / nb de mois).
ALTER TABLE "public"."subscriptions"
  ADD COLUMN IF NOT EXISTS "amount_per_period_fcfa" integer;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "public"."subscriptions"
    ADD CONSTRAINT "subscriptions_amount_per_period_non_negative_check"
    CHECK ("amount_per_period_fcfa" IS NULL OR "amount_per_period_fcfa" >= 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint

-- 3. Envoi de SMS autorisé par le plan, séparé du portail parent (is_enabled).
--    false = plan 1 : aucun SMS ne part pour l'école ; le portail parent reste ouvert.
ALTER TABLE "public"."school_sms_features"
  ADD COLUMN IF NOT EXISTS "sms_enabled" boolean NOT NULL DEFAULT true;--> statement-breakpoint

-- 4. Reprise de l'école en cours (décision du 22/11/2026 : reprise automatique).
--    trim('"tenant"') donne le nom du schéma de l'école (le lanceur remplace "tenant").
--    Montant : MRR actuel, sinon prix catalogue du plan ; périodicité conservée.
--    plan_catalog n'est créé que par la console admin : il peut manquer (base neuve).
DO $$ BEGIN
  IF to_regclass('public.plan_catalog') IS NOT NULL THEN
    UPDATE "public"."subscriptions" s
    SET "mrr_fcfa" = pc."monthly_price_fcfa"
    FROM "public"."tenants" t
    JOIN "public"."plan_catalog" pc ON pc."plan" = t."plan"
    WHERE s."tenant_id" = t."id"
      AND t."schema_name" = trim(both '"' from '"tenant"')
      AND s."amount_per_period_fcfa" IS NULL
      AND COALESCE(s."mrr_fcfa", 0) = 0;
  END IF;
END $$;--> statement-breakpoint
UPDATE "public"."subscriptions" s
SET "amount_per_period_fcfa" = COALESCE(s."mrr_fcfa", 0)
  * CASE s."billing_cycle"::text WHEN 'annual' THEN 12 ELSE 1 END
FROM "public"."tenants" t
WHERE s."tenant_id" = t."id"
  AND t."schema_name" = trim(both '"' from '"tenant"')
  AND s."amount_per_period_fcfa" IS NULL;--> statement-breakpoint

--    Service parents fermé (ancien « SMS désactivé ») → plan 1 : portail ouvert, aucun SMS.
UPDATE "public"."school_sms_features" f
SET "is_enabled" = true, "monetize_parent_alerts" = false, "sms_enabled" = false, "updated_at" = NOW()
FROM "public"."tenants" t
WHERE f."tenant_id" = t."id"
  AND t."schema_name" = trim(both '"' from '"tenant"')
  AND f."is_enabled" = false;
