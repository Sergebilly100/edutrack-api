-- Instantané de la politique « heures réelles » au moment du pointage (retour de Serge, nov. 2026).
-- Avant : paie, tableau de progression et validations lisaient l'état ACTUEL de l'option
-- (school_sms_features.use_real_hours) pour toutes les séances. Activer ou désactiver l'option
-- changeait donc rétroactivement les heures des cours déjà faits.
-- Désormais chaque séance mémorise la règle en vigueur quand elle a été pointée ; l'option
-- actuelle ne sert plus qu'aux séances sans instantané (lignes créées hors pointage).
-- NULL = inconnu : repli sur l'option actuelle, comme avant.
-- Idempotent (rejouée pour chaque école).
ALTER TABLE "tenant"."attendances_teacher"
  ADD COLUMN IF NOT EXISTS "real_hours_enabled" boolean;--> statement-breakpoint
-- Reprise de l'historique : règle en vigueur à l'heure du pointage, reconstituée depuis le
-- journal des changements de réglage (action update_school_features). Dans l'ordre :
-- 1. dernier changement survenu au plus tard au pointage ;
-- 2. à défaut (pointage antérieur au premier changement) : valeur AVANT le premier changement ;
-- 3. à défaut (aucun journal) : option actuelle de l'école.
-- trim('"tenant"') donne le nom du schéma de l'école en cours (le lanceur remplace "tenant").
UPDATE "tenant"."attendances_teacher" att
SET "real_hours_enabled" = COALESCE(
  (
    SELECT (e."payload_after"->>'use_real_hours')::boolean
    FROM public."audit_financial_events" e
    WHERE e."tenant_id" = t."id"
      AND e."action" = 'update_school_features'
      AND e."payload_after"->>'use_real_hours' IS NOT NULL
      AND e."created_at" <= COALESCE(att."checked_in_at", att."created_at")
    ORDER BY e."created_at" DESC
    LIMIT 1
  ),
  (
    SELECT COALESCE((e."payload_before"->>'use_real_hours')::boolean, false)
    FROM public."audit_financial_events" e
    WHERE e."tenant_id" = t."id"
      AND e."action" = 'update_school_features'
      AND e."payload_after"->>'use_real_hours' IS NOT NULL
    ORDER BY e."created_at" ASC
    LIMIT 1
  ),
  COALESCE(f."use_real_hours", false)
)
FROM public."tenants" t
LEFT JOIN public."school_sms_features" f ON f."tenant_id" = t."id"
WHERE t."schema_name" = trim(both '"' from '"tenant"')
  AND att."real_hours_enabled" IS NULL;
