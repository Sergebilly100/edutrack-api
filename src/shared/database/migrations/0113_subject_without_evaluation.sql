-- Matière sans évaluation (retour de Serge, nov. 2026) : un professeur sans évaluation bloquait le calcul
-- des moyennes, donc les bulletins de toute la classe. Le professeur ou la direction peut désormais
-- déclarer la matière « sans évaluation » pour une classe et une période : elle est validée à vide, n'a
-- pas de moyenne, n'entre pas dans la moyenne générale et n'apparaît pas sur le bulletin.
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "tenant"."class_subject_completion" ADD COLUMN IF NOT EXISTS "no_evaluation" boolean DEFAULT false NOT NULL;
