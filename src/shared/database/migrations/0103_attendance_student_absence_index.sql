-- Audit T4 (F-T4-01) : les statistiques et le détail des absences filtrent
-- `status IN ('absent','excused')` sur une plage de dates par élève. Sans cet
-- index partiel, PostgreSQL relit toutes les présences de l'élève (≈ 10 fois
-- plus de lignes) : 4,5 s → 1,2 s pour une année d'une école de 1 600 élèves.
-- Petit index (≈ 3,5 Mo par million d'appels). Idempotent.
CREATE INDEX IF NOT EXISTS "idx_att_student_absent_date"
  ON "tenant"."attendances_student" ("student_id", "date")
  WHERE "status" IN ('absent', 'excused');
