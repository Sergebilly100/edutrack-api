-- Tolérance de retard du professeur : réglage UNIQUE de l'école (retour de Serge, nov. 2026).
-- Elle décide si un pointage est « en retard » (statut, SMS au directeur, signal Retards)
-- et, en heures réelles, si un retard à l'arrivée fait passer le cours en heures courtes.
-- Elle remplace « Tolérance du pointage » des règles de risque (risk_alert_rules.late_minutes)
-- et « Tolérance de retard » de la carte Heures réelles (school_sms_features.late_arrival_tolerance_minutes),
-- deux colonnes conservées mais plus lues.
-- Colonne sur public.tenants (même modèle que allow_teacher_qr_skip). 15 min par défaut :
-- valeur historique du statut « en retard ».
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "public"."tenants"
  ADD COLUMN IF NOT EXISTS "teacher_late_tolerance_minutes" integer NOT NULL DEFAULT 15;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "public"."tenants"
    ADD CONSTRAINT "tenants_teacher_late_tolerance_range_check"
    CHECK ("teacher_late_tolerance_minutes" >= 0 AND "teacher_late_tolerance_minutes" <= 60);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
-- Reprise de la tolérance déjà réglée par l'école dans ses règles de risque, si elle existe.
-- trim('"tenant"') donne le nom du schéma de l'école en cours (le lanceur remplace "tenant").
UPDATE "public"."tenants" t
SET "teacher_late_tolerance_minutes" = LEAST(r."late_minutes", 60)
FROM "tenant"."risk_alert_rules" r
WHERE t."schema_name" = trim(both '"' from '"tenant"')
  AND r."subject_type" = 'teacher'
  AND r."signal_type" = 'lateness'
  AND r."late_minutes" IS NOT NULL;
