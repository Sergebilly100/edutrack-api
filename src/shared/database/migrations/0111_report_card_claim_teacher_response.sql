-- Réclamations de bulletin (refonte nov. 2026, décisions de Serge) :
--   * le professeur répond à la réclamation : « note corrigée » ou « note maintenue » avec justification ;
--   * le demandeur peut annuler une réclamation qui n'a pas encore rouvert la matière (statut 'cancelled') ;
--   * avant génération des bulletins, une réclamation active par MATIÈRE (et non plus par classe) :
--     une erreur en anglais ne bloque plus une réclamation en mathématiques dans la même classe.
--     Après génération, la régénération porte sur toute la classe : un seul cycle de correction par classe.
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "tenant"."report_card_claims" ADD COLUMN IF NOT EXISTS "teacher_outcome" varchar(24);
--> statement-breakpoint
ALTER TABLE "tenant"."report_card_claims" ADD COLUMN IF NOT EXISTS "teacher_response" text;
--> statement-breakpoint
ALTER TABLE "tenant"."report_card_claims" ADD COLUMN IF NOT EXISTS "teacher_responded_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "tenant"."report_card_claims" ADD COLUMN IF NOT EXISTS "cancelled_at" timestamp with time zone;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conname = 'report_card_claims_teacher_outcome_check'
      AND conrelid = '"tenant"."report_card_claims"'::regclass) THEN
    ALTER TABLE "tenant"."report_card_claims" ADD CONSTRAINT "report_card_claims_teacher_outcome_check"
      CHECK ("teacher_outcome" IS NULL OR "teacher_outcome" IN ('corrected', 'grade_maintained'));
  END IF;
END $$;
--> statement-breakpoint
DROP INDEX IF EXISTS "tenant"."report_card_claims_open_scope_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "report_card_claims_active_subject_unique"
  ON "tenant"."report_card_claims" USING btree ("grading_period_id", "class_id", "subject_id")
  WHERE status IN ('open', 'pending_exceptional_authorization', 'approved');
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "report_card_claims_class_cycle_unique"
  ON "tenant"."report_card_claims" USING btree ("grading_period_id", "class_id")
  WHERE phase <> 'before' AND status IN ('open', 'pending_exceptional_authorization', 'approved', 'corrected', 'regenerated');
