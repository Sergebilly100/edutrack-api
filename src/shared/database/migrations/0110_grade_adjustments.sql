-- Notes spontanées (décision de Serge, nov. 2026) : chaque professeur choisit, à chaque note,
-- entre « note sur 20 » (évaluation d'un seul élève, avec son coefficient) et « bonus / malus »
-- (points ajoutés ou retirés à la note d'un devoir précédent ou du prochain devoir).
-- Les bonus / malus vivent dans leur propre table : ce ne sont pas des évaluations, et le signe
-- des points est enfin enregistré dans une colonne (il était caché dans le libellé).
--
-- Reprise des notes spontanées V1 (« Note spontanée +2 » / « Note spontanée -1 ») :
--   * bulletins déjà générés pour la classe et la période, ou matière déjà validée :
--     applies_to = 'average', l'ancien calcul est conservé (points ajoutés à la moyenne) ;
--   * sinon : bonus / malus en attente de devoir (evaluation_id NULL), à rattacher par le prof.
-- L'identifiant de l'ancienne évaluation est conservé (les alertes direction y font référence).
-- Idempotent (rejouée pour chaque école ; les notes « sur 20 » ne correspondent pas au motif V1).
CREATE TABLE IF NOT EXISTS "tenant"."grade_adjustments" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "student_id" uuid NOT NULL REFERENCES "tenant"."students"("id") ON DELETE CASCADE,
  "class_id" uuid NOT NULL REFERENCES "tenant"."classes"("id"),
  "subject_id" uuid NOT NULL REFERENCES "tenant"."subjects"("id"),
  "grading_period_id" uuid NOT NULL REFERENCES "tenant"."grading_periods"("id"),
  "teacher_id" uuid NOT NULL REFERENCES "tenant"."teachers"("id"),
  "lesson_slot_id" uuid REFERENCES "tenant"."schedules"("id"),
  "given_on" date NOT NULL,
  "points" numeric(8, 3) NOT NULL,
  "reason" text NOT NULL,
  "applies_to" varchar(16) DEFAULT 'evaluation' NOT NULL,
  "evaluation_id" uuid REFERENCES "tenant"."evaluations"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "grade_adjustments_points_range" CHECK ("points" <> 0 AND "points" BETWEEN -20 AND 20),
  CONSTRAINT "grade_adjustments_applies_to" CHECK ("applies_to" IN ('evaluation', 'average')),
  CONSTRAINT "grade_adjustments_average_without_evaluation" CHECK ("applies_to" = 'evaluation' OR "evaluation_id" IS NULL),
  CONSTRAINT "grade_adjustments_reason_present" CHECK (btrim("reason") <> '')
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_grade_adjustments_scope" ON "tenant"."grade_adjustments" ("grading_period_id", "class_id", "subject_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_grade_adjustments_evaluation" ON "tenant"."grade_adjustments" ("evaluation_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_grade_adjustments_student_period" ON "tenant"."grade_adjustments" ("student_id", "grading_period_id");--> statement-breakpoint
INSERT INTO "tenant"."grade_adjustments" (
  "id", "student_id", "class_id", "subject_id", "grading_period_id", "teacher_id", "lesson_slot_id",
  "given_on", "points", "reason", "applies_to", "evaluation_id", "created_at", "updated_at"
)
SELECT
  CASE WHEN legacy.position = 1 THEN legacy.evaluation_id ELSE gen_random_uuid() END,
  legacy.student_id, legacy.class_id, legacy.subject_id, legacy.grading_period_id, legacy.teacher_id,
  legacy.lesson_slot_id, legacy.given_on, legacy.points, legacy.reason,
  CASE
    WHEN EXISTS (
      SELECT 1 FROM "tenant"."report_cards" rc
      WHERE rc.class_id = legacy.class_id AND rc.grading_period_id = legacy.grading_period_id
    ) OR EXISTS (
      SELECT 1 FROM "tenant"."class_subject_completion" csc
      WHERE csc.class_id = legacy.class_id AND csc.subject_id = legacy.subject_id
        AND csc.grading_period_id = legacy.grading_period_id AND csc.status = 'completed'
    ) THEN 'average'
    ELSE 'evaluation'
  END,
  NULL, legacy.created_at, legacy.updated_at
FROM (
  SELECT e.id AS evaluation_id, eg.student_id, e.class_id, e.subject_id, e.grading_period_id, e.teacher_id,
    e.lesson_slot_id, COALESCE(e.evaluation_date, e.created_at::date) AS given_on,
    CASE WHEN e.label LIKE 'Note spontanée -%' THEN -eg.score ELSE eg.score END AS points,
    COALESCE(NULLIF(btrim(eg.comment), ''), 'Note spontanée') AS reason,
    eg.created_at, eg.updated_at,
    row_number() OVER (PARTITION BY e.id ORDER BY eg.created_at, eg.id) AS position
  FROM "tenant"."evaluations" e
  INNER JOIN "tenant"."evaluation_grades" eg ON eg.evaluation_id = e.id
  WHERE e.type = 'spontaneous'
    AND (e.label LIKE 'Note spontanée +%' OR e.label LIKE 'Note spontanée -%')
    AND eg.score > 0
) legacy
ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint
DELETE FROM "tenant"."evaluations" e
WHERE e.type = 'spontaneous'
  AND (e.label LIKE 'Note spontanée +%' OR e.label LIKE 'Note spontanée -%');
