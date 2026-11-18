-- Absent / Dispensé à la saisie des notes (retour de Serge, nov. 2026) : une note vide ne disait pas
-- pourquoi l'élève n'avait pas de note. Le professeur peut maintenant déclarer l'élève « absent » ou
-- « dispensé » pour un devoir. Le statut remplace la note (jamais les deux), compte comme « saisi »
-- dans la complétude du devoir et n'entre dans aucune moyenne (pas de 0 inventé).
-- Idempotent (rejouée pour chaque école).
CREATE TABLE IF NOT EXISTS "tenant"."evaluation_grade_statuses" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "evaluation_id" uuid NOT NULL REFERENCES "tenant"."evaluations"("id") ON DELETE CASCADE,
  "student_id" uuid NOT NULL REFERENCES "tenant"."students"("id") ON DELETE CASCADE,
  "status" varchar(16) NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "evaluation_grade_statuses_status" CHECK ("status" IN ('absent', 'exempt')),
  CONSTRAINT "evaluation_grade_statuses_evaluation_student_unique" UNIQUE ("evaluation_id", "student_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_evaluation_grade_statuses_student" ON "tenant"."evaluation_grade_statuses" ("student_id");
