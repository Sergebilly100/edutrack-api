-- Audit T5 (F-T5-04) : un paiement de salaire peut être envoyé hors ligne puis
-- rejoué (réponse perdue au retour du réseau). Chaque demande porte une clé
-- générée au clic côté application ; une même clé ne crée jamais deux
-- paiements pour la même fiche. Colonne nullable (paiements existants
-- inchangés), index partiel. Idempotent.
ALTER TABLE "tenant"."salary_payments" ADD COLUMN IF NOT EXISTS "client_request_id" uuid;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "salary_payments_record_request_unique"
  ON "tenant"."salary_payments" ("salary_record_id", "client_request_id")
  WHERE "client_request_id" IS NOT NULL;
