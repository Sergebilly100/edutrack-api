import { sql, type SQL } from 'drizzle-orm';

import { studentInGradingPeriod } from './period-membership.js';

/**
 * Moyenne générale ANNUELLE d'un élève (décision de Serge, nov. 2026).
 *
 * Distincte de la moyenne de la dernière période : c'est elle qui fonde la décision de passage.
 * Formule : moyenne simple des moyennes générales de chaque période de l'année
 * ((T1+T2+T3)/3 ou (S1+S2)/2), arrondie à 2 décimales comme à l'affichage — le seuil de décision
 * porte donc sur la valeur que l'utilisateur voit.
 *
 * Disponible (non NULL) uniquement si :
 *   1. l'élève a une moyenne générale sur CHAQUE période dont il fait partie
 *      (`studentInGradingPeriod` écarte les périodes antérieures à son arrivée) ;
 *   2. toutes les matières du niveau de la classe sont validées sur la dernière période
 *      (la moyenne générale est recalculée dès la saisie de la conduite, donc provisoire tant
 *      qu'une matière reste en cours).
 *
 * Sous-requête scalaire : alias internes `aa_*` pour éviter toute collision.
 */
export const annualGeneralAverage = (studentId: SQL, classId: SQL, schoolYearId: SQL): SQL => sql`(
  SELECT CASE
    WHEN COUNT(aa_period.id) > 0
     AND COUNT(aa_period.id) = COUNT(aa_average.average)
     AND NOT EXISTS (
       SELECT 1
       FROM classes aa_class
       INNER JOIN subjects aa_subject ON aa_subject.level_id = aa_class.level_id
       LEFT JOIN class_subject_completion aa_completion
         ON aa_completion.class_id = aa_class.id
        AND aa_completion.subject_id = aa_subject.id
        AND aa_completion.grading_period_id = (
          SELECT aa_last.id FROM grading_periods aa_last
          WHERE aa_last.school_year_id = ${schoolYearId}
          ORDER BY aa_last.order_index DESC LIMIT 1
        )
       WHERE aa_class.id = ${classId}
         AND COALESCE(aa_completion.status, 'in_progress'::class_subject_completion_status)
           <> 'completed'::class_subject_completion_status
     )
     AND EXISTS (
       SELECT 1 FROM subjects aa_level_subject
       INNER JOIN classes aa_level_class ON aa_level_class.level_id = aa_level_subject.level_id
       WHERE aa_level_class.id = ${classId}
     )
    THEN ROUND(AVG(aa_average.average), 2)
  END
  FROM grading_periods aa_period
  LEFT JOIN student_period_averages aa_average
    ON aa_average.student_id = ${studentId}
   AND aa_average.grading_period_id = aa_period.id
   AND aa_average.subject_id IS NULL
  WHERE aa_period.school_year_id = ${schoolYearId}
    AND ${studentInGradingPeriod(studentId, classId, sql`aa_period.id`)}
)`;

/**
 * Responsable des conduites d'une classe, au format « Nom (titre) », selon le mode de décision de l'année :
 * prof principal (« homeroom »), direction (« direction »), éducateur assigné à la classe puis
 * à son niveau (« delegated »). NULL si personne n'est désigné. Alias externes : aucun,
 * la classe est passée en paramètre.
 */
export const conductResponsibleName = (classId: SQL): SQL => sql`(
  SELECT CASE
    WHEN cr_year.conduct_decision_mode = 'homeroom' THEN (
      SELECT cr_teacher_user.name || ' (prof principal)'
      FROM teachers cr_teacher
      INNER JOIN users cr_teacher_user ON cr_teacher_user.id = cr_teacher.user_id
      WHERE cr_teacher.id = cr_class.homeroom_teacher_id
    )
    WHEN cr_year.conduct_decision_mode = 'direction' THEN (
      SELECT cr_director.name || ' (direction)' FROM users cr_director
      WHERE cr_director.role = 'director' AND cr_director.is_active = true
      ORDER BY cr_director.created_at ASC LIMIT 1
    )
    WHEN cr_year.conduct_decision_mode = 'delegated' THEN (
      SELECT cr_educator_user.name || ' (éducateur)'
      FROM educator_assignments cr_assignment
      INNER JOIN users cr_educator_user ON cr_educator_user.id = cr_assignment.user_id AND cr_educator_user.is_active = true
      WHERE cr_assignment.class_id = cr_class.id OR cr_assignment.level_id = cr_class.level_id
      ORDER BY (cr_assignment.class_id IS NOT NULL) DESC, cr_assignment.assigned_at ASC
      LIMIT 1
    )
  END
  FROM classes cr_class
  INNER JOIN school_years cr_year ON cr_year.id = cr_class.school_year_id
  WHERE cr_class.id = ${classId}
)`;


/**
 * Dernière période de l'année : la moyenne annuelle, la décision de passage et le responsable des conduites
 * y sont affichés. Pour un bulletin généré avant leur introduction (valeur figée absente), ils sont lus en direct.
 * Alias externes : rc (report_cards), gp (grading_periods).
 */
export const isLastPeriodSql = sql`gp.order_index = (SELECT MAX(lp.order_index) FROM grading_periods lp WHERE lp.school_year_id = gp.school_year_id)`;
export const effectiveAnnualAverage = sql`COALESCE(rc.annual_average, CASE WHEN ${isLastPeriodSql}
  THEN ${annualGeneralAverage(sql`rc.student_id`, sql`rc.class_id`, sql`gp.school_year_id`)} END)`;
export const effectiveConductResponsible = sql`COALESCE(rc.conduct_responsible_name, ${conductResponsibleName(sql`rc.class_id`)})`;
export const effectiveDecision = sql`COALESCE(cd.final_decision::text, CASE WHEN ${isLastPeriodSql} THEN (
  SELECT live.final_decision::text FROM class_decisions live
  WHERE live.student_id = rc.student_id AND live.school_year_id = gp.school_year_id
    AND live.final_decision IS NOT NULL AND live.validated_at IS NOT NULL LIMIT 1) END)`;


/** Périodes (libellés) de l'élève sans moyenne générale : explique l'absence de moyenne annuelle. */
export const periodsWithoutGeneralAverage = (studentId: SQL, classId: SQL, schoolYearId: SQL): SQL => sql`(
  SELECT string_agg(pw_period.label, ', ' ORDER BY pw_period.order_index)
  FROM grading_periods pw_period
  WHERE pw_period.school_year_id = ${schoolYearId}
    AND ${studentInGradingPeriod(studentId, classId, sql`pw_period.id`)}
    AND NOT EXISTS (
      SELECT 1 FROM student_period_averages pw_average
      WHERE pw_average.student_id = ${studentId} AND pw_average.grading_period_id = pw_period.id
        AND pw_average.subject_id IS NULL
    )
)`;

/** Nombre de matières du niveau non validées sur la dernière période de l'année. */
export const lastPeriodPendingSubjects = (classId: SQL, schoolYearId: SQL): SQL => sql`(
  SELECT COUNT(*)::int
  FROM classes ps_class
  INNER JOIN subjects ps_subject ON ps_subject.level_id = ps_class.level_id
  LEFT JOIN class_subject_completion ps_completion
    ON ps_completion.class_id = ps_class.id AND ps_completion.subject_id = ps_subject.id
   AND ps_completion.grading_period_id = (
     SELECT ps_last.id FROM grading_periods ps_last WHERE ps_last.school_year_id = ${schoolYearId}
     ORDER BY ps_last.order_index DESC LIMIT 1)
  WHERE ps_class.id = ${classId}
    AND COALESCE(ps_completion.status, 'in_progress'::class_subject_completion_status) <> 'completed'::class_subject_completion_status
)`;

/** Décision de fin d'année validée de l'élève, lue en direct (dernière période uniquement). Alias externes : rc, gp. */
export const liveYearEndDecision = sql`CASE WHEN ${isLastPeriodSql} THEN (
  SELECT live.final_decision::text FROM class_decisions live
  WHERE live.student_id = rc.student_id AND live.school_year_id = gp.school_year_id
    AND live.final_decision IS NOT NULL AND live.validated_at IS NOT NULL LIMIT 1) END`;
