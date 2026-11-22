-- Montant minimum personnalisé pour confirmer une inscription (nov. 2026).
-- Avant : la caisse exigeait toujours la première échéance du plan de frais, même pour un élève
-- bénéficiant d'une remise ou d'un échéancier négocié. Désormais, en créant l'accord, la direction
-- peut fixer le montant minimum à verser à l'inscription ; NULL = minimum du plan (comportement actuel).
-- Ne vaut que pour une inscription en attente de caisse : la confirmation consomme l'accord.
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "tenant"."enrollments"
  ADD COLUMN IF NOT EXISTS "custom_minimum_amount" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "tenant"."enrollments"
  DROP CONSTRAINT IF EXISTS "enrollments_custom_minimum_positive";--> statement-breakpoint
ALTER TABLE "tenant"."enrollments"
  ADD CONSTRAINT "enrollments_custom_minimum_positive"
  CHECK ("custom_minimum_amount" IS NULL OR "custom_minimum_amount" > 0);
