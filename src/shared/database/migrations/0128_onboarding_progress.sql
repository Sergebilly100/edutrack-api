-- Reprise de la configuration initiale : présentation déjà vue et étape quittée par le directeur.
-- Gardées côté serveur pour suivre le directeur d'un appareil à l'autre.
-- Colonnes sur public.tenants, à côté de onboarding_completed. Idempotent (rejouée pour chaque école).
ALTER TABLE "public"."tenants"
  ADD COLUMN IF NOT EXISTS "onboarding_intro_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "public"."tenants"
  ADD COLUMN IF NOT EXISTS "onboarding_step" smallint;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "public"."tenants"
    ADD CONSTRAINT "tenants_onboarding_step_range_check"
    CHECK ("onboarding_step" BETWEEN 1 AND 5);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
