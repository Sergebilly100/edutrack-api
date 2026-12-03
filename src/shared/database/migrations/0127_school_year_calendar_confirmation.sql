-- Calendrier scolaire : les dates des périodes et l'ouverture des décisions de fin d'année sont
-- proposées automatiquement à l'ouverture de l'année. La direction confirme les avoir vérifiées.
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "tenant"."school_years" ADD COLUMN IF NOT EXISTS "calendar_confirmed_at" timestamp with time zone;
