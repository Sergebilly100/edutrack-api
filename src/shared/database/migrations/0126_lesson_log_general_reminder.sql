-- Cahier de textes : modèle de rappel « Message général » (un seul message récapitulatif par
-- professeur quand il a beaucoup de séances à rédiger). Élargit la contrainte du modèle.
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "tenant"."lesson_log_reminders" DROP CONSTRAINT IF EXISTS "lesson_log_reminders_template";--> statement-breakpoint
ALTER TABLE "tenant"."lesson_log_reminders" ADD CONSTRAINT "lesson_log_reminders_template"
  CHECK ("template" IN ('courteous', 'urgent', 'period_end', 'general', 'automatic'));
