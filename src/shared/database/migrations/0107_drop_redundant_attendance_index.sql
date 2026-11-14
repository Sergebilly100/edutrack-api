-- Audit F-T4-07 : "idx_attendances_validation_status" (validation_status) WHERE pending est un
-- préfixe exact de "idx_att_teacher_validation_pending" (validation_status, date) WHERE pending,
-- avec le même prédicat : il ne sert à aucune requête et coûte à chaque écriture de présence.
-- Idempotent : l'index couvrant est d'abord garanti (migration 0039), puis le doublon supprimé.
-- Aucun autre index n'est touché (recouvrements non stricts conservés).
CREATE INDEX IF NOT EXISTS "idx_att_teacher_validation_pending"
  ON "tenant"."attendances_teacher" ("validation_status", "date")
  WHERE "validation_status" = 'pending';--> statement-breakpoint
DROP INDEX IF EXISTS "tenant"."idx_attendances_validation_status";
