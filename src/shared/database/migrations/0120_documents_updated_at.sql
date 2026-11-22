-- Date de dernière modification d'un document partagé du dossier élève/professeur (nov. 2026).
-- Avant : le remplacement du fichier (replaceDocumentFile) ne laissait aucune trace datée, et le fil
-- d'activité du profil élève ne pouvait afficher que la date d'ajout initiale.
-- Reprise : la date d'ajout (aucune trace antérieure d'un éventuel remplacement).
-- Idempotent (rejouée pour chaque école) : la reprise ne touche que les lignes encore vides.
ALTER TABLE "tenant"."documents"
  ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone;--> statement-breakpoint
UPDATE "tenant"."documents"
SET "updated_at" = "created_at"
WHERE "updated_at" IS NULL;--> statement-breakpoint
ALTER TABLE "tenant"."documents"
  ALTER COLUMN "updated_at" SET DEFAULT now();--> statement-breakpoint
ALTER TABLE "tenant"."documents"
  ALTER COLUMN "updated_at" SET NOT NULL;
