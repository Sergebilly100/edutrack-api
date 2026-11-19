-- Moyenne générale ANNUELLE sur le bulletin de dernière période (retour de Serge, nov. 2026).
-- La décision de passage repose sur la moyenne annuelle (moyenne des périodes), pas sur celle de la
-- dernière période. Elle est figée sur le bulletin avec le nom du responsable des conduites de la classe,
-- comme les autres valeurs du bulletin (un bulletin publié ne change plus).
-- NULL pour les bulletins des périodes intermédiaires et les bulletins antérieurs à cette migration.
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "tenant"."report_cards" ADD COLUMN IF NOT EXISTS "annual_average" numeric(8, 3);--> statement-breakpoint
ALTER TABLE "tenant"."report_cards" ADD COLUMN IF NOT EXISTS "conduct_responsible_name" varchar(255);
