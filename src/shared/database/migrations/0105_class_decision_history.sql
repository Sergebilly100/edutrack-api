-- Audit T7g (F-T7-31) : historique des décisions de fin d'année. Chaque
-- enregistrement qui change la décision (ou le niveau suivant) d'un élève
-- conserve la valeur précédente, la nouvelle et l'auteur. Idempotent.
CREATE TABLE IF NOT EXISTS "tenant"."class_decision_history" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "student_id" uuid NOT NULL,
  "school_year_id" uuid NOT NULL,
  "previous_decision" "tenant"."class_decision_type",
  "previous_next_level_id" uuid,
  "new_decision" "tenant"."class_decision_type" NOT NULL,
  "new_next_level_id" uuid,
  "changed_by_user_id" uuid,
  "changed_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "class_decision_history_student_year_idx"
  ON "tenant"."class_decision_history" ("student_id", "school_year_id", "changed_at");
