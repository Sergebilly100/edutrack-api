-- Audit espace prof (nov. 2026) : un professeur peut supprimer une évaluation créée par erreur.
-- Le journal academic_change_audit est en écriture seule (trigger academic_change_audit_immutable) :
-- ses lignes ne doivent jamais être modifiées, pas même par un « ON DELETE SET NULL ».
-- La clé étrangère vers evaluations est donc retirée : evaluation_id reste une référence
-- historique (l'instantané de l'évaluation supprimée est consigné dans « evaluation_deleted »).
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "tenant"."academic_change_audit" DROP CONSTRAINT IF EXISTS "academic_change_audit_evaluation_id_evaluations_id_fk";
