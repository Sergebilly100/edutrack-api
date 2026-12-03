-- Étape 1 de la configuration initiale validée par le directeur (« Enregistrer et continuer »).
-- Tant qu'elle ne l'est pas, la présentation est reproposée. Colonne sur public.tenants. Idempotent.
ALTER TABLE "public"."tenants"
  ADD COLUMN IF NOT EXISTS "onboarding_school_info_confirmed_at" timestamp with time zone;--> statement-breakpoint
-- Écoles déjà arrêtées au-delà de l'étape 1 : leur étape 1 est tenue pour validée.
UPDATE "public"."tenants" SET "onboarding_school_info_confirmed_at" = NOW()
  WHERE "onboarding_school_info_confirmed_at" IS NULL AND "onboarding_step" >= 2;
