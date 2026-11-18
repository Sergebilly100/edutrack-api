-- Réclamations de bulletin : clôture explicite par la direction (retour de Serge, nov. 2026).
-- Avant génération des bulletins, la correction s'arrête à la réponse du professeur ; la direction
-- en prend acte puis clôture la réclamation. Tant qu'elle ne l'a pas fait, la réclamation reste
-- dans sa liste « à traiter » (alerte, pastille du menu). Après génération, le cycle se termine
-- tout seul à la republication des bulletins.
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "tenant"."report_card_claims" ADD COLUMN IF NOT EXISTS "closed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "tenant"."report_card_claims" ADD COLUMN IF NOT EXISTS "closed_by_user_id" uuid;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
    WHERE conname = 'report_card_claims_closed_by_user_id_users_id_fk'
      AND conrelid = '"tenant"."report_card_claims"'::regclass) THEN
    ALTER TABLE "tenant"."report_card_claims" ADD CONSTRAINT "report_card_claims_closed_by_user_id_users_id_fk"
      FOREIGN KEY ("closed_by_user_id") REFERENCES "tenant"."users"("id") ON DELETE no action ON UPDATE no action;
  END IF;
END $$;
