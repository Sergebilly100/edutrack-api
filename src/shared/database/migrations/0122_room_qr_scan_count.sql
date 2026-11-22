-- Suivi du nombre de scans du QR code d'une salle (nov. 2026).
-- Chaque scan de début/fin de cours d'un professeur incrémente ce compteur ; il repart à 0 quand le QR
-- est régénéré. Un nombre très élevé de scans signale un QR à renouveler (alerte dans « Salles & QR »).
-- Les salles existantes démarrent à 0 : le compteur ne couvre que les scans faits depuis cette migration.
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "tenant"."rooms"
  ADD COLUMN IF NOT EXISTS "qr_scan_count" integer NOT NULL DEFAULT 0;
