import { sql, type SQL } from 'drizzle-orm';

/**
 * Un élève fait-il partie d'une période de notation ? (décision de Serge, déc. 2026)
 *
 * L'inscription n'existe qu'à l'année : sans règle de période, un élève inscrit en novembre devient
 * « manquant » (notes, conduite, bulletin) sur les périodes terminées avant son arrivée.
 *
 * Règle d'appartenance, sur les seules dates : l'élève est HORS période quand sa date d'inscription
 * confirmée dans cette classe (jour d'Abidjan) est postérieure à la fin de la période. La présence de
 * notes, de conduite, de moyenne ou de bulletin n'y change rien : ces données restent en base comme
 * historique mais ne servent à aucun calcul de la période. Une date fausse se corrige sur
 * l'inscription (la reprise en cours d'année accepte une date par élève).
 *
 * Un élève DANS la période à qui il manque des données reste attendu : c'est une anomalie à traiter.
 *
 * À combiner avec `confirmedSchoolStudent` : cette règle ne remplace pas l'inscription à l'année.
 * Les alias internes (`pm_*`) évitent toute collision avec ceux de la requête appelante.
 */
export const studentInGradingPeriod = (studentId: SQL, classId: SQL, gradingPeriodId: SQL): SQL => sql`NOT EXISTS (
  SELECT 1
  FROM enrollments pm_enrollment
  INNER JOIN grading_periods pm_period
    ON pm_period.id = ${gradingPeriodId}
   AND pm_period.school_year_id = pm_enrollment.school_year_id
  WHERE pm_enrollment.student_id = ${studentId}
    AND pm_enrollment.class_id = ${classId}
    AND pm_enrollment.status = 'confirmed'
    AND (pm_enrollment.enrolled_at AT TIME ZONE 'Africa/Abidjan')::date > pm_period.end_date
)`;
