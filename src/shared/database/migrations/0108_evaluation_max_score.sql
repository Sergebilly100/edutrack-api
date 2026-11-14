-- Audit F-T7-32 (décision de Serge : garder l'existant) : le barème est porté par l'évaluation.
-- Les évaluations dont toutes les notes ont le même barème le reçoivent ; celles qui mélangent
-- les barèmes sont marquées `mixed_scale` et restent telles quelles (aucune note réécrite,
-- moyennes inchangées). Le contrôle « même barème pour toutes les notes » s'applique aux saisies.
-- Idempotent.
ALTER TABLE "tenant"."evaluations" ADD COLUMN IF NOT EXISTS "max_score" numeric(8, 3);--> statement-breakpoint
ALTER TABLE "tenant"."evaluations" ADD COLUMN IF NOT EXISTS "mixed_scale" boolean DEFAULT false NOT NULL;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'evaluations_max_score_positive' AND conrelid = '"tenant"."evaluations"'::regclass
  ) THEN
    ALTER TABLE "tenant"."evaluations"
      ADD CONSTRAINT "evaluations_max_score_positive" CHECK ("max_score" IS NULL OR "max_score" > 0);
  END IF;
END $$;--> statement-breakpoint
UPDATE "tenant"."evaluations" e
SET "max_score" = g.max_score
FROM (
  SELECT evaluation_id, MIN(max_score) AS max_score
  FROM "tenant"."evaluation_grades"
  GROUP BY evaluation_id
  HAVING COUNT(DISTINCT max_score) = 1
) g
WHERE g.evaluation_id = e.id AND e."max_score" IS NULL AND e."mixed_scale" = false;--> statement-breakpoint
UPDATE "tenant"."evaluations" e
SET "mixed_scale" = true
FROM (
  SELECT evaluation_id
  FROM "tenant"."evaluation_grades"
  GROUP BY evaluation_id
  HAVING COUNT(DISTINCT max_score) > 1
) g
WHERE g.evaluation_id = e.id AND e."mixed_scale" = false;
