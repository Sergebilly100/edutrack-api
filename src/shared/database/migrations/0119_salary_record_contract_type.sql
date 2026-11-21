-- Contrat du professeur mémorisé sur la fiche de salaire (audit incohérences, nov. 2026).
-- Avant : le recalcul d'une fiche lisait le contrat ACTUEL du professeur. Un permanent payé
-- 180 000 FCFA devenu vacataire voyait sa fiche passer à 0 au prochain recalcul du mois.
-- Désormais la fiche garde le contrat du mois ; NULL = inconnu (repli sur le contrat actuel).
-- Reprise : contrat actuel du professeur (exact pour qui n'a jamais changé de contrat).
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "tenant"."salary_records"
  ADD COLUMN IF NOT EXISTS "contract_type" "tenant"."teacher_type";--> statement-breakpoint
UPDATE "tenant"."salary_records" sr
SET "contract_type" = t."type"
FROM "tenant"."teachers" t
WHERE t."id" = sr."teacher_id"
  AND sr."contract_type" IS NULL;
