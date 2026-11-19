-- Tolérance de retard à l'arrivée (heures réelles), distincte de la tolérance check-out
-- (retour de Serge, nov. 2026). Un cours passe en « heures courtes » si le prof arrive
-- plus de `late_arrival_tolerance_minutes` après le début, OU termine plus de
-- `checkout_tolerance_minutes` avant la fin du créneau.
-- Colonne sur public.school_sms_features (même modèle que checkout_tolerance_minutes).
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "public"."school_sms_features"
  ADD COLUMN IF NOT EXISTS "late_arrival_tolerance_minutes" integer NOT NULL DEFAULT 5;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "public"."school_sms_features"
    ADD CONSTRAINT "school_sms_features_late_arrival_tolerance_range_check"
    CHECK ("late_arrival_tolerance_minutes" >= 0 AND "late_arrival_tolerance_minutes" <= 30);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
