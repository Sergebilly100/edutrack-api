import { sql, type SQL } from 'drizzle-orm';

/**
 * Un élève fait-il partie d'une période de notation ? (décision de Serge, nov. 2026)
 *
 * L'inscription n'existe qu'à l'année : sans règle de période, un élève inscrit en novembre devient
 * « manquant » (notes, conduite, bulletin) sur les périodes terminées avant son arrivée, et bloque
 * leurs bulletins, notamment après une réclamation, alors que plus personne ne peut saisir de conduite.
 *
 * Règle : l'élève est HORS période seulement si les deux conditions sont réunies :
 *   1. sa date d'inscription confirmée dans cette classe est postérieure à la fin de la période ;
 *   2. il n'a aucune donnée sur cette période (note, avis ou note de conduite, moyenne, bulletin).
 * Un élève qui a des données n'est donc jamais retiré (protège les élèves importés tardivement).
 *
 * À combiner avec `confirmedSchoolStudent` : cette règle ne remplace pas l'inscription à l'année.
 * Les alias internes (`pm_*`) évitent toute collision avec ceux de la requête appelante.
 */
export const studentInGradingPeriod = (studentId: SQL, classId: SQL, gradingPeriodId: SQL): SQL => sql`(
  NOT EXISTS (
    SELECT 1
    FROM enrollments pm_enrollment
    INNER JOIN grading_periods pm_period
      ON pm_period.id = ${gradingPeriodId}
     AND pm_period.school_year_id = pm_enrollment.school_year_id
    WHERE pm_enrollment.student_id = ${studentId}
      AND pm_enrollment.class_id = ${classId}
      AND pm_enrollment.status = 'confirmed'
      AND (pm_enrollment.enrolled_at AT TIME ZONE 'Africa/Abidjan')::date > pm_period.end_date
  )
  OR EXISTS (SELECT 1 FROM conduct_grades pm_conduct
    WHERE pm_conduct.student_id = ${studentId} AND pm_conduct.grading_period_id = ${gradingPeriodId})
  OR EXISTS (SELECT 1 FROM teacher_conduct_inputs pm_input
    WHERE pm_input.student_id = ${studentId} AND pm_input.grading_period_id = ${gradingPeriodId})
  OR EXISTS (SELECT 1 FROM student_period_averages pm_average
    WHERE pm_average.student_id = ${studentId} AND pm_average.grading_period_id = ${gradingPeriodId})
  OR EXISTS (SELECT 1 FROM report_cards pm_card
    WHERE pm_card.student_id = ${studentId} AND pm_card.grading_period_id = ${gradingPeriodId})
  OR EXISTS (SELECT 1 FROM evaluation_grades pm_grade
    INNER JOIN evaluations pm_evaluation ON pm_evaluation.id = pm_grade.evaluation_id
    WHERE pm_grade.student_id = ${studentId} AND pm_evaluation.grading_period_id = ${gradingPeriodId})
)`;
