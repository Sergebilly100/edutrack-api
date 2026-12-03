import type { TenantDb } from '../../shared/database/db.js';
import { sql } from 'drizzle-orm';
import { confirmedSchoolStudent } from '../../shared/database/confirmed-school-membership.js';
import { studentInGradingPeriod } from '../../shared/database/period-membership.js';
import { studentGradeRiskCtes } from '../../shared/database/student-grade-risk-query.js';
import { computeStudentPresenceRates, courseNotHeldSql } from '../../shared/attendance/student-presence.js';
import { attendanceHoursFromSlotSql } from '../../shared/salary/salary-recompute.js';
import type { StudentAttendanceStats } from './dashboard.types.js';
import { heldSessionsSql, lessonLogLateCutoff, liveEntryJoinSql, sessionStatusSql } from '../../shared/lesson-log/lesson-log-status.js';
import { readLessonLogSettings } from '../../shared/lesson-log/lesson-log-settings.js';

const monthToBounds = (month: string): { monthStart: string; monthEnd: string } => {
  const [yearRaw, monthRaw] = month.split('-');
  const year = Number(yearRaw);
  const monthNumber = Number(monthRaw);

  if (!Number.isInteger(year) || !Number.isInteger(monthNumber) || monthNumber < 1 || monthNumber > 12) {
    throw new Error('Format de mois invalide (AAAA-MM attendu).');
  }

  const monthStart = `${yearRaw}-${monthRaw}-01`;
  const monthEnd = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  return { monthStart, monthEnd };
};

const minIsoDate = (a: string, b: string): string => (a <= b ? a : b);
const maxIsoDate = (a: string, b: string): string => (a >= b ? a : b);

export function buildDashboardRepository(db: TenantDb) {
  /**
   * Performance académique par niveau pour une période (période en cours par défaut) : partagée par
   * le pilotage et la carte « Progression pédagogique ». `selected_period_id` = période retenue.
   */
  function academicLevelsQuery(schoolYearId?: string, gradingPeriodId?: string) {
    return db.execute<{ level_id: string; level_name: string; order_index: number; class_count: number; expected_subjects: number; completed_subjects: number; students_with_average: number; average_score: number | null; performing_students: number; attention_students: number; critical_students: number; grade_count: number; grades_at_least_ten: number; average_sum: number | null; selected_period_id: string | null }>(sql`
      WITH selected_year AS (
        SELECT id FROM school_years
        WHERE (${schoolYearId ?? null}::uuid IS NULL AND status = 'active') OR id = ${schoolYearId ?? null}::uuid
        ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END, start_date DESC
        LIMIT 1
      ), period_progress AS (
        SELECT gp.id AS grading_period_id,
               COALESCE(BOOL_AND(class_state.student_count > 0 AND class_state.card_count >= class_state.student_count), false) AS is_completed
        FROM grading_periods gp
        LEFT JOIN LATERAL (
          SELECT c.id,
                 COUNT(s.id)::int AS student_count,
                 COUNT(rc.id) FILTER (WHERE rc.status IN ('generated', 'published'))::int AS card_count
          FROM classes c
          LEFT JOIN students s ON ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
            AND ${studentInGradingPeriod(sql`s.id`, sql`c.id`, sql`gp.id`)}
          LEFT JOIN report_cards rc ON rc.student_id = s.id AND rc.class_id = c.id AND rc.grading_period_id = gp.id
          WHERE c.school_year_id = gp.school_year_id AND c.is_active = true
          GROUP BY c.id
        ) class_state ON true
        WHERE gp.school_year_id = (SELECT id FROM selected_year)
        GROUP BY gp.id
      ), selected_period AS (
        SELECT gp.id FROM grading_periods gp
        LEFT JOIN period_progress pp ON pp.grading_period_id = gp.id
        WHERE gp.school_year_id = (SELECT id FROM selected_year)
          AND (
            ${gradingPeriodId ?? null}::uuid IS NULL
            OR gp.id = ${gradingPeriodId ?? null}::uuid
          )
        -- Sans filtre explicite, la période en cours est prioritaire. Si
        -- l'année est terminée, on affiche la dernière période ayant des
        -- notes, puis la plus récente. La première période incomplète
        -- pouvait être une période à venir et affichait donc des zéros.
        ORDER BY
          CASE
            WHEN CURRENT_DATE BETWEEN gp.start_date AND gp.end_date THEN 0
            WHEN EXISTS (
              SELECT 1
              FROM evaluations e
              INNER JOIN evaluation_grades eg ON eg.evaluation_id = e.id
              WHERE e.grading_period_id = gp.id
            ) THEN 1
            WHEN COALESCE(pp.is_completed, false) THEN 2
            ELSE 3
          END,
          gp.order_index DESC
        LIMIT 1
      ), level_completions AS (
        SELECT l.id AS level_id, l.name AS level_name, l.order_index,
          COUNT(DISTINCT c.id)::int AS class_count,
          COUNT(DISTINCT (c.id, s.id)) FILTER (WHERE class_population.has_students)::int AS expected_subjects,
          COUNT(DISTINCT (csc.class_id, csc.subject_id)) FILTER (WHERE csc.status = 'completed' AND class_population.has_students)::int AS completed_subjects
        FROM classes c
        INNER JOIN levels l ON l.id = c.level_id
        LEFT JOIN LATERAL (
          SELECT EXISTS (
            SELECT 1 FROM students member
            WHERE ${confirmedSchoolStudent(sql`member.id`, sql`c.school_year_id`, sql`c.id`)}
          ) AS has_students
        ) class_population ON true
        LEFT JOIN subjects s ON s.level_id = l.id
        LEFT JOIN selected_period sp ON true
        LEFT JOIN class_subject_completion csc ON csc.class_id = c.id AND csc.subject_id = s.id AND csc.grading_period_id = sp.id
        WHERE c.is_active = true AND c.school_year_id = (SELECT id FROM selected_year)
        GROUP BY l.id, l.name, l.order_index
      ), grade_rows AS (
        SELECT
          l.id AS level_id,
          eg.student_id,
          e.subject_id,
          s.coefficient::numeric AS subject_coefficient,
          e.grading_period_id,
          e.type::text AS evaluation_type,
          e.coefficient::numeric AS evaluation_coefficient,
          -- Note retenue : note saisie + bonus / malus rattachés au devoir, bornée au barème
          -- (même règle que le calcul des moyennes, shared/utils/grade-adjustment.ts).
          (LEAST(eg.max_score::numeric, GREATEST(0::numeric, eg.score::numeric + COALESCE(bonus.points, 0)))
            / NULLIF(eg.max_score::numeric, 0)) * 20 AS normalized_score
        FROM evaluation_grades eg
        INNER JOIN evaluations e ON e.id = eg.evaluation_id
        INNER JOIN selected_period sp ON sp.id = e.grading_period_id
        LEFT JOIN LATERAL (
          SELECT SUM(ga.points)::numeric AS points
          FROM grade_adjustments ga
          WHERE ga.evaluation_id = e.id AND ga.student_id = eg.student_id AND ga.applies_to = 'evaluation'
        ) bonus ON true
        INNER JOIN subjects s ON s.id = e.subject_id
        INNER JOIN classes c ON c.id = e.class_id
        INNER JOIN levels l ON l.id = c.level_id
        INNER JOIN students st ON st.id = eg.student_id
        WHERE c.is_active = true AND c.school_year_id = (SELECT id FROM selected_year)
          AND e.class_id = c.id
          AND ${confirmedSchoolStudent(sql`st.id`, sql`c.school_year_id`, sql`c.id`)}
          AND ${studentInGradingPeriod(sql`st.id`, sql`c.id`, sql`e.grading_period_id`)}
      ), student_averages AS (
        -- Moyenne générale = celle des bulletins (student_period_averages, ligne sans matière) : elle inclut
        -- la note de conduite pondérée. Un élève n'est compté que s'il a au moins une moyenne de matière
        -- (une conduite seule ne fait pas de lui un élève « noté »).
        SELECT c.level_id, spa.student_id, spa.average::numeric AS general_average
        FROM student_period_averages spa
        INNER JOIN selected_period sp ON sp.id = spa.grading_period_id
        INNER JOIN classes c ON c.is_active = true AND c.school_year_id = (SELECT id FROM selected_year)
        INNER JOIN students st ON st.id = spa.student_id
          AND ${confirmedSchoolStudent(sql`st.id`, sql`c.school_year_id`, sql`c.id`)}
          AND ${studentInGradingPeriod(sql`st.id`, sql`c.id`, sql`sp.id`)}
        WHERE spa.subject_id IS NULL
          AND EXISTS (
            SELECT 1 FROM student_period_averages subject_average
            WHERE subject_average.student_id = spa.student_id
              AND subject_average.grading_period_id = spa.grading_period_id
              AND subject_average.subject_id IS NOT NULL
          )
      ), level_averages AS (
        SELECT level_id,
          COUNT(student_id)::int AS students_with_average,
          ROUND(AVG(general_average)::numeric, 1)::float AS average_score,
          SUM(general_average)::float AS average_sum,
          COUNT(*) FILTER (WHERE general_average >= 10)::int AS performing_students,
          COUNT(*) FILTER (WHERE general_average >= 8 AND general_average < 10)::int AS attention_students,
          COUNT(*) FILTER (WHERE general_average < 8)::int AS critical_students
        FROM student_averages
        GROUP BY level_id
      ), level_grade_counts AS (
        SELECT level_id,
          COUNT(*) FILTER (WHERE evaluation_type = 'scheduled')::int AS grade_count,
          COUNT(*) FILTER (WHERE evaluation_type = 'scheduled' AND normalized_score >= 10)::int AS grades_at_least_ten
        FROM grade_rows
        GROUP BY level_id
      )
      SELECT lc.level_id::text, lc.level_name, lc.order_index, lc.class_count, lc.expected_subjects, lc.completed_subjects,
        COALESCE(la.students_with_average, 0)::int AS students_with_average,
        la.average_score,
        COALESCE(la.performing_students, 0)::int AS performing_students,
        COALESCE(la.attention_students, 0)::int AS attention_students,
        COALESCE(la.critical_students, 0)::int AS critical_students,
        COALESCE(lgc.grade_count, 0)::int AS grade_count,
        COALESCE(lgc.grades_at_least_ten, 0)::int AS grades_at_least_ten,
        la.average_sum,
        (SELECT id::text FROM selected_period) AS selected_period_id
      FROM level_completions lc
      LEFT JOIN level_averages la ON la.level_id = lc.level_id
      LEFT JOIN level_grade_counts lgc ON lgc.level_id = lc.level_id
      ORDER BY lc.order_index, lc.level_name
      `);
  }

  async function getPilotageOverview(schoolYearId?: string, gradingPeriodId?: string) {
    const selectedYear = sql`COALESCE(${schoolYearId ?? null}::uuid, (SELECT id FROM school_years WHERE status = 'active' ORDER BY start_date DESC LIMIT 1))`;
    const gradeRiskCtes = studentGradeRiskCtes({
      schoolYearId: selectedYear,
      gradingPeriodId,
    });
    const [populationResult, academicResult, risksResult] = await Promise.all([
      db.execute<{ active_students: number; active_teachers: number; active_classes: number }>(sql`
        SELECT
          (SELECT COUNT(*)::int
           FROM students s
           WHERE ${confirmedSchoolStudent(sql`s.id`, selectedYear)}) AS active_students,
          (SELECT COUNT(*)::int FROM teachers t INNER JOIN users u ON u.id = t.user_id WHERE u.is_active = true) AS active_teachers,
          (SELECT COUNT(*)::int FROM classes c WHERE c.is_active = true AND c.school_year_id = ${selectedYear}) AS active_classes
      `),
      academicLevelsQuery(schoolYearId, gradingPeriodId),
      db.execute<{ student_absences: number; student_grades: number; student_payments: number; teacher_absences: number; teacher_lateness: number; teachers_at_risk: number }>(sql`
        WITH ${gradeRiskCtes},
        eligible_teacher_risks AS (
          SELECT trs.absences_signal, trs.lateness_signal
          FROM teacher_risk_status trs
          INNER JOIN teachers t ON t.id = trs.teacher_id AND t.is_blocked = false
          INNER JOIN users u ON u.id = t.user_id AND u.is_active = true
        )
        SELECT
          (SELECT COUNT(*)::int FROM student_risk_status srs WHERE absences_signal = true AND ${confirmedSchoolStudent(sql`srs.student_id`, selectedYear)}) AS student_absences,
          (SELECT COUNT(*)::int
           FROM student_grade_risks sgr
           INNER JOIN student_risk_status srs ON srs.student_id = sgr.student_id
           WHERE sgr.grades_signal = true
             AND ${confirmedSchoolStudent(sql`sgr.student_id`, selectedYear)}) AS student_grades,
          (SELECT COUNT(*)::int FROM student_risk_status srs WHERE payment_signal = true AND ${confirmedSchoolStudent(sql`srs.student_id`, selectedYear)}) AS student_payments,
          (SELECT COUNT(*)::int FROM eligible_teacher_risks WHERE absences_signal = true) AS teacher_absences,
          (SELECT COUNT(*)::int FROM eligible_teacher_risks WHERE lateness_signal = true) AS teacher_lateness,
          (SELECT COUNT(*)::int FROM eligible_teacher_risks WHERE absences_signal OR lateness_signal) AS teachers_at_risk
      `),
    ]);
    const population = populationResult.rows[0] ?? { active_students: 0, active_teachers: 0, active_classes: 0 };
    const risks = risksResult.rows[0] ?? { student_absences: 0, student_grades: 0, student_payments: 0, teacher_absences: 0, teacher_lateness: 0, teachers_at_risk: 0 };
    return {
      population: { activeStudents: population.active_students, activeTeachers: population.active_teachers, activeClasses: population.active_classes },
      academic: academicResult.rows.map((row) => ({
        levelId: row.level_id, levelName: row.level_name, classCount: row.class_count,
        expectedSubjects: row.expected_subjects, completedSubjects: row.completed_subjects,
        completionRate: row.expected_subjects > 0 ? Math.round((row.completed_subjects / row.expected_subjects) * 100) : 0,
        studentsWithAverage: row.students_with_average,
        averageScore: row.average_score,
        performingStudents: row.performing_students,
        attentionStudents: row.attention_students,
        criticalStudents: row.critical_students,
        gradeCount: row.grade_count,
        gradesAtLeastTen: row.grades_at_least_ten,
      })),
      risks: { studentAbsences: risks.student_absences, studentGrades: risks.student_grades, studentPayments: risks.student_payments, teacherAbsences: risks.teacher_absences, teacherLateness: risks.teacher_lateness, teachersAtRisk: risks.teachers_at_risk },
    };
  }

  /**
   * Calcule le taux de présence professeurs pour le jour donné
   * Les attendus viennent de l'EDT actif du jour, pas des seuls pointages existants.
   * Retourne les stats globales + détail vacataires/permanents
   */
  async function getTeacherAttendanceForDay(date: string) {
    const result = await db.execute<{
      teacher_type: 'vacataire' | 'permanent';
      expected: number;
      present: number;
    }>(sql`
      WITH active_period AS (
        SELECT id
        FROM schedule_periods
        WHERE is_active = true
          AND ${date}::date BETWEEN valid_from AND valid_to
        ORDER BY created_at DESC
        LIMIT 1
      ),
      expected_schedules AS (
        SELECT s.id AS schedule_id, t.type AS teacher_type
        FROM schedules s
        INNER JOIN active_period ap ON ap.id = s.schedule_period_id
        INNER JOIN teachers t ON t.id = s.teacher_id
        INNER JOIN users u ON u.id = t.user_id
        WHERE s.is_active = true
          AND u.is_active = true
          AND s.day_of_week = EXTRACT(ISODOW FROM ${date}::date)::int
          AND (s.start_date IS NULL OR s.start_date <= ${date}::date)
          AND (s.end_date IS NULL OR s.end_date > ${date}::date)
          AND NOT EXISTS (
            SELECT 1 FROM schedule_exceptions se
            WHERE se.schedule_id = s.id AND se.exception_date = ${date}::date
          )
      )
      SELECT
        es.teacher_type,
        COUNT(*)::int AS expected,
        COUNT(*) FILTER (WHERE at.status IN ('present', 'late', 'excused'))::int AS present
      FROM expected_schedules es
      LEFT JOIN attendances_teacher at
        ON at.schedule_id = es.schedule_id
       AND at.date = ${date}::date
      GROUP BY es.teacher_type
    `);

    const partTime = result.rows.find((row) => row.teacher_type === 'vacataire');
    const fullTime = result.rows.find((row) => row.teacher_type === 'permanent');
    const partTimeExpected = partTime?.expected ?? 0;
    const partTimePresent = partTime?.present ?? 0;
    const fullTimeExpected = fullTime?.expected ?? 0;
    const fullTimePresent = fullTime?.present ?? 0;

    const totalExpected = partTimeExpected + fullTimeExpected;
    const totalPresent = partTimePresent + fullTimePresent;

    return {
      globalRate: totalExpected > 0 ? (totalPresent / totalExpected) * 100 : 0,
      partTime: {
        rate: partTimeExpected > 0 ? (partTimePresent / partTimeExpected) * 100 : 0,
        present: partTimePresent,
        expected: partTimeExpected,
      },
      fullTime: {
        rate: fullTimeExpected > 0 ? (fullTimePresent / fullTimeExpected) * 100 : 0,
        present: fullTimePresent,
        expected: fullTimeExpected,
      },
    };
  }

  /**
   * Calcule le taux de présence professeurs sur les heures prévues du mois.
   * Mois passé : période complète. Mois courant : du 1er à la date courante.
   */
  async function getTeacherAttendanceForMonth(month: string, currentDate: string) {
    const { monthStart, monthEnd } = monthToBounds(month);
    const periodEnd = maxIsoDate(monthStart, minIsoDate(currentDate, monthEnd));
    const result = await db.execute<{
      teacher_type: 'vacataire' | 'permanent';
      planned_hours: string | number;
      completed_hours: string | number;
    }>(sql`
      WITH month_days AS (
        SELECT generate_series(${monthStart}::date, ${periodEnd}::date, interval '1 day')::date AS d
      ),
      active_period_by_day AS (
        SELECT md.d, sp.id AS period_id
        FROM month_days md
        LEFT JOIN LATERAL (
          SELECT id
          FROM schedule_periods
          WHERE is_active = true
            AND md.d BETWEEN valid_from AND valid_to
          ORDER BY created_at DESC
          LIMIT 1
        ) sp ON true
      ),
      expected_schedules AS (
        SELECT
          apd.d,
          s.id AS schedule_id,
          t.type AS teacher_type,
          (EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 3600.0) AS hours
        FROM active_period_by_day apd
        INNER JOIN schedules s
          ON s.schedule_period_id = apd.period_id
         AND s.is_active = true
         AND s.day_of_week = EXTRACT(ISODOW FROM apd.d)::int
         AND (s.start_date IS NULL OR s.start_date <= apd.d)
         AND (s.end_date IS NULL OR s.end_date > apd.d)
          AND NOT EXISTS (
            SELECT 1 FROM schedule_exceptions se
            WHERE se.schedule_id = s.id AND se.exception_date = apd.d
          )
        INNER JOIN teachers t ON t.id = s.teacher_id
        INNER JOIN users u ON u.id = t.user_id
        INNER JOIN time_slots ts ON ts.id = s.time_slot_id
        WHERE u.is_active = true
      )
      -- Heures effectuées : règle unique de paie (shared/salary, attendanceHoursSql),
      -- identique au salaire, au tableau de progression et à la carte « Économie du mois »
      -- (getSalaryStatsForMonth). Seules les séances présent/en retard/excusé comptent.
      SELECT
        es.teacher_type,
        COALESCE(SUM(es.hours), 0)::numeric(8,2) AS planned_hours,
        COALESCE(SUM(
          CASE
            WHEN at.status IN ('present', 'late', 'excused') THEN ${attendanceHoursFromSlotSql(sql`es.hours`)}
            ELSE 0
          END
        ), 0)::numeric(8,2) AS completed_hours
      FROM expected_schedules es
      LEFT JOIN attendances_teacher at
        ON at.schedule_id = es.schedule_id
       AND at.date = es.d
      GROUP BY es.teacher_type
    `);

    const partTime = result.rows.find((row) => row.teacher_type === 'vacataire');
    const fullTime = result.rows.find((row) => row.teacher_type === 'permanent');
    const partTimeExpected = Number(partTime?.planned_hours ?? 0);
    const partTimePresent = Number(partTime?.completed_hours ?? 0);
    const fullTimeExpected = Number(fullTime?.planned_hours ?? 0);
    const fullTimePresent = Number(fullTime?.completed_hours ?? 0);
    const totalExpected = partTimeExpected + fullTimeExpected;
    const totalPresent = partTimePresent + fullTimePresent;

    return {
      globalRate: totalExpected > 0 ? (totalPresent / totalExpected) * 100 : 0,
      partTime: {
        rate: partTimeExpected > 0 ? (partTimePresent / partTimeExpected) * 100 : 0,
        present: partTimePresent,
        expected: partTimeExpected,
      },
      fullTime: {
        rate: fullTimeExpected > 0 ? (fullTimePresent / fullTimeExpected) * 100 : 0,
        present: fullTimePresent,
        expected: fullTimeExpected,
      },
    };
  }

  /**
   * Présence élèves du jour donné, calculée sur les seuls appels faits.
   * Un cours non assuré (professeur absent, sans appel) sort des attendus :
   * ce n'est pas une absence des élèves. Un cours sans appel n'est compté ni
   * présent ni absent ; il reste visible comme « appel restant ».
   */
  async function getStudentAttendanceForDay(date: string): Promise<StudentAttendanceStats> {
    const result = await db.execute<{
      present: number;
      absent: number;
      excused: number;
      expected_students: number;
      marked_students: number;
      courses_total: number;
      courses_done: number;
      courses_not_held: number;
    }>(sql`
      WITH active_period AS (
        SELECT id
        FROM schedule_periods
        WHERE is_active = true
          AND ${date}::date BETWEEN valid_from AND valid_to
        ORDER BY created_at DESC
        LIMIT 1
      ),
      expected_rollcall AS (
        SELECT st.id AS student_id, s.id AS schedule_id
        FROM schedules s
        INNER JOIN active_period ap ON ap.id = s.schedule_period_id
        INNER JOIN classes c ON c.id = s.class_id
        INNER JOIN students st ON ${confirmedSchoolStudent(sql`st.id`, sql`c.school_year_id`, sql`s.class_id`)}
        WHERE s.is_active = true
          AND st.is_active = true
          AND s.day_of_week = EXTRACT(ISODOW FROM ${date}::date)::int
          AND (s.start_date IS NULL OR s.start_date <= ${date}::date)
          AND (s.end_date IS NULL OR s.end_date > ${date}::date)
          AND NOT EXISTS (
            SELECT 1 FROM schedule_exceptions se
            WHERE se.schedule_id = s.id AND se.exception_date = ${date}::date
          )
      ),
      rollcall_rows AS (
        SELECT er.schedule_id, ast.id AS attendance_id, ast.status
        FROM expected_rollcall er
        LEFT JOIN attendances_student ast
          ON ast.student_id = er.student_id
         AND ast.schedule_id = er.schedule_id
         AND ast.date = ${date}::date
      ),
      course_rows AS (
        SELECT
          rr.schedule_id,
          COUNT(rr.attendance_id) > 0 AS rollcall_done,
          ${courseNotHeldSql(sql`rr.schedule_id`, sql`${date}::date`)} AS teacher_absent,
          COUNT(*)::int AS expected_students,
          COUNT(rr.attendance_id)::int AS marked_students,
          COUNT(*) FILTER (WHERE rr.status = 'present')::int AS present,
          COUNT(*) FILTER (WHERE rr.status = 'absent')::int AS absent,
          COUNT(*) FILTER (WHERE rr.status = 'excused')::int AS excused
        FROM rollcall_rows rr
        GROUP BY rr.schedule_id
      )
      SELECT
        COALESCE(SUM(present), 0)::int AS present,
        COALESCE(SUM(absent), 0)::int AS absent,
        COALESCE(SUM(excused), 0)::int AS excused,
        -- Un appel fait est un fait et prime ; sinon un cours non assuré sort des attendus.
        COALESCE(SUM(expected_students) FILTER (WHERE rollcall_done OR NOT teacher_absent), 0)::int AS expected_students,
        COALESCE(SUM(marked_students), 0)::int AS marked_students,
        COUNT(*)::int AS courses_total,
        COUNT(*) FILTER (WHERE rollcall_done)::int AS courses_done,
        COUNT(*) FILTER (WHERE NOT rollcall_done AND teacher_absent)::int AS courses_not_held
      FROM course_rows
    `);
    const row = result.rows[0];
    const present = row?.present ?? 0;
    const absent = row?.absent ?? 0;
    const excused = row?.excused ?? 0;
    const expectedStudents = row?.expected_students ?? 0;
    const coursesTotal = row?.courses_total ?? 0;
    const coursesDone = row?.courses_done ?? 0;
    const coursesNotHeld = row?.courses_not_held ?? 0;

    return {
      rate: computeStudentPresenceRates({ present, absent, excused }).attendanceRate,
      present,
      absent,
      excused,
      notMarked: Math.max(0, expectedStudents - (row?.marked_students ?? 0)),
      total: expectedStudents,
      courses: {
        total: coursesTotal,
        rollcallDone: coursesDone,
        notHeld: coursesNotHeld,
        pending: Math.max(0, coursesTotal - coursesDone - coursesNotHeld),
      },
    };
  }

  /**
   * Calcule les stats salaires du mois en cours
   * - Total théorique du mois entier (tous créneaux EDT × taux horaire)
   * - Économie : heures prévues vs effectuées jusqu'à aujourd'hui
   */
  async function getSalaryStatsForMonth(month: string, currentDate: string) {
    const { monthStart, monthEnd } = monthToBounds(month);
    const periodEnd = maxIsoDate(monthStart, minIsoDate(currentDate, monthEnd));
    const salaryPaymentTotals = await getSalaryPaymentTotalsForMonth(monthStart);

    const partTimeTeachersResult = await db.execute<{
      id: string;
      hourly_rate: number | null;
    }>(sql`
      SELECT id::text AS id, hourly_rate
      FROM teachers
      WHERE type = 'vacataire'
    `);
    const partTimeTeachers = partTimeTeachersResult.rows;

    if (partTimeTeachers.length === 0) {
      const day = periodEnd.split('-')[2];
      const monthLabel = getMonthName(month);
      return {
        monthlyTotal: salaryPaymentTotals.totalPayroll,
        toPayCurrentPeriod: 0,
        totalPaid: salaryPaymentTotals.totalPaid,
        remainingToPay: salaryPaymentTotals.remainingToPay,
        economy: {
          label: `Du 1er au ${day} ${monthLabel}`,
          plannedHours: 0,
          completedHours: 0,
          savedAmount: 0,
        },
      };
    }

    const economyResult = await db.execute<{
      monthly_total_hours: string | number;
      planned_hours_until_period_end: string | number;
      completed_hours_until_period_end: string | number;
      attendance_monthly_total: string | number;
      to_pay_current_period: string | number;
      saved_amount: string | number;
    }>(sql`
      WITH month_days AS (
        SELECT generate_series(${monthStart}::date, ${monthEnd}::date, interval '1 day')::date AS d
      ),
      active_period_by_day AS (
        SELECT md.d, sp.id AS period_id
        FROM month_days md
        LEFT JOIN LATERAL (
          SELECT id
          FROM schedule_periods
          WHERE is_active = true
            AND md.d BETWEEN valid_from AND valid_to
          ORDER BY created_at DESC
          LIMIT 1
        ) sp ON true
      ),
      expected_schedules AS (
        SELECT
          apd.d,
          s.id AS schedule_id,
          s.teacher_id,
          (EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 3600.0) AS hours,
          COALESCE(t.hourly_rate, 0) AS hourly_rate
        FROM active_period_by_day apd
        INNER JOIN schedules s
          ON s.schedule_period_id = apd.period_id
         AND s.is_active = true
         AND s.day_of_week = EXTRACT(ISODOW FROM apd.d)::int
         AND (s.start_date IS NULL OR s.start_date <= apd.d)
         AND (s.end_date IS NULL OR s.end_date > apd.d)
         AND NOT EXISTS (
           SELECT 1 FROM schedule_exceptions se
           WHERE se.schedule_id = s.id AND se.exception_date = apd.d
         )
        INNER JOIN teachers t ON t.id = s.teacher_id
        INNER JOIN users u ON u.id = t.user_id
        INNER JOIN time_slots ts ON ts.id = s.time_slot_id
        WHERE t.type = 'vacataire'
          AND u.is_active = true
      )
      -- Heures réellement comptabilisées pour le paiement : règle unique de paie
      -- (shared/salary, attendanceHoursSql) — validées par la direction, en revue → 0,
      -- heures prévues avant l'activation des heures réelles, durée mesurée après.
      -- Heures économisées par l'école = hours prévues - hours payées pour les cours
      -- décidés (approbation à heures réduites, rejet, absence) ; un cours encore en
      -- attente de décision n'est ni payé ni économisé.
      SELECT
        COALESCE(SUM(es.hours), 0)::numeric(8,2) AS monthly_total_hours,
        COALESCE(SUM(es.hours) FILTER (WHERE es.d <= ${periodEnd}::date), 0)::numeric(8,2) AS planned_hours_until_period_end,
        COALESCE(SUM(
          CASE
            WHEN es.d > ${periodEnd}::date THEN 0
            WHEN at.status IN ('present', 'late', 'excused') THEN ${attendanceHoursFromSlotSql(sql`es.hours`)}
            ELSE 0
          END
        ), 0)::numeric(8,2) AS completed_hours_until_period_end,
        COALESCE(SUM(es.hours * es.hourly_rate), 0)::numeric(12,2) AS attendance_monthly_total,
        COALESCE(SUM(
          CASE
            WHEN es.d > ${periodEnd}::date THEN 0
            WHEN at.status IN ('present', 'late', 'excused')
              THEN (${attendanceHoursFromSlotSql(sql`es.hours`)}) * es.hourly_rate
            ELSE 0
          END
        ), 0)::numeric(12,2) AS to_pay_current_period,
        COALESCE(SUM(
          CASE
            WHEN es.d > ${periodEnd}::date THEN 0
            -- Approbation à heures réduites : la différence est une économie
            WHEN at.validation_status = 'approved'
              THEN GREATEST(0, es.hours - COALESCE(at.validated_hours, 0)) * es.hourly_rate
            -- Cours rejeté ou marqué absent : économie pleine
            WHEN at.validation_status = 'rejected' THEN es.hours * es.hourly_rate
            WHEN at.id IS NULL OR at.status = 'absent' THEN es.hours * es.hourly_rate
            ELSE 0
          END
        ), 0)::numeric(12,2) AS saved_amount
      FROM expected_schedules es
      LEFT JOIN attendances_teacher at
        ON at.schedule_id = es.schedule_id
       AND at.date = es.d
    `);
    const economyRow = economyResult.rows[0];
    const attendanceMonthlyTotal = Number(economyRow?.attendance_monthly_total ?? 0);
    const toPayCurrentPeriod = Number(economyRow?.to_pay_current_period ?? 0);
    const savedAmount = Number(economyRow?.saved_amount ?? 0);
    const monthlyTotal = salaryPaymentTotals.hasRecords
      ? salaryPaymentTotals.totalPayroll
      : attendanceMonthlyTotal;
    const remainingToPay = salaryPaymentTotals.hasRecords
      ? salaryPaymentTotals.remainingToPay
      : toPayCurrentPeriod;

    const day = periodEnd.split('-')[2];
    const monthLabel = getMonthName(month);

    return {
      monthlyTotal,
      toPayCurrentPeriod,
      totalPaid: salaryPaymentTotals.totalPaid,
      remainingToPay,
      economy: {
        label: `Du 1er au ${day} ${monthLabel}`,
        plannedHours: Number(economyRow?.planned_hours_until_period_end ?? 0),
        completedHours: Number(economyRow?.completed_hours_until_period_end ?? 0),
        savedAmount: Math.max(0, savedAmount),
      },
    };
  }

  async function getSalaryPaymentTotalsForMonth(monthStart: string) {
    const result = await db.execute<{
      record_id: string;
      total_fcfa: number;
      status: 'pending' | 'paid' | 'disputed';
      paid_amount: number;
    }>(sql`
      SELECT
        sr.id::text AS record_id,
        sr.total_fcfa::int AS total_fcfa,
        sr.status,
        COALESCE(SUM(sp.amount_fcfa), 0)::int AS paid_amount
      FROM salary_records sr
      LEFT JOIN salary_payments sp ON sp.salary_record_id = sr.id
      WHERE sr.period_month = ${monthStart}::date
      GROUP BY sr.id, sr.total_fcfa, sr.status
    `);
    const rows = result.rows;

    const totalPayroll = rows.reduce((sum, row) => sum + (row.total_fcfa ?? 0), 0);
    const totalPaid = rows.reduce((sum, row) => sum + Number(row.paid_amount ?? 0), 0);
    const remainingToPay = rows.reduce((sum, row) => {
      if (row.status === 'paid') {
        return sum;
      }
      return sum + Math.max(0, (row.total_fcfa ?? 0) - Number(row.paid_amount ?? 0));
    }, 0);

    return {
      hasRecords: rows.length > 0,
      totalPayroll,
      totalPaid,
      remainingToPay,
    };
  }

  /**
   * Calcule les stats abonnements parents du mois
   */
  async function getSubscriptionStatsForMonth(month: string) {
    const { monthStart, monthEnd } = monthToBounds(month);

    const activeSubs = await db.execute<{ active_subscribers: number; expected_amount: number }>(sql`
      SELECT
        COUNT(*)::int AS active_subscribers,
        COALESCE(SUM(total_amount_fcfa), 0)::int AS expected_amount
      FROM parent_subscriptions
      WHERE status <> 'cancelled'
        AND starts_at <= ${monthEnd}::date
        AND ends_at >= ${monthStart}::date
    `);
    const activeSubscribers = activeSubs.rows[0]?.active_subscribers ?? 0;
    const expectedAmount = activeSubs.rows[0]?.expected_amount ?? 0;

    const payments = await db.execute<{ collected_amount: number }>(sql`
      SELECT COALESCE(SUM(amount_fcfa), 0)::int AS collected_amount
      FROM subscription_payments
      WHERE paid_at >= ${monthStart}::timestamp
        AND paid_at < (${monthStart}::date + INTERVAL '1 month')::timestamp
    `);
    const collectedAmount = payments.rows[0]?.collected_amount ?? 0;

    const collectionRate = expectedAmount > 0 ? (collectedAmount / expectedAmount) * 100 : 0;

    return {
      isEnabled: await isSubscriptionRevenueEnabled(),
      collectedAmount,
      activeSubscribers,
      collectionRate,
      expectedAmount,
    };
  }

  async function isSubscriptionRevenueEnabled() {
    const result = await db.execute<{ is_enabled: boolean }>(sql`
      SELECT COALESCE(f.monetize_parent_alerts, false) AS is_enabled
      FROM public.tenants t
      LEFT JOIN public.school_sms_features f ON f.tenant_id = t.id
      WHERE t.schema_name = current_schema()
      LIMIT 1
    `);
    return result.rows[0]?.is_enabled ?? false;
  }

  /** Progression pédagogique : niveaux de la période retenue (même requête que le pilotage). */
  async function getAcademicLevels(schoolYearId?: string, gradingPeriodId?: string) {
    return (await academicLevelsQuery(schoolYearId, gradingPeriodId)).rows;
  }

  async function findPeriodContext(gradingPeriodId: string) {
    const result = await db.execute<{ id: string; label: string; school_year_id: string; previous_id: string | null; previous_label: string | null }>(sql`
      SELECT gp.id::text, gp.label, gp.school_year_id::text, prev.id::text AS previous_id, prev.label AS previous_label
      FROM grading_periods gp
      LEFT JOIN LATERAL (
        SELECT p.id, p.label FROM grading_periods p
        WHERE p.school_year_id = gp.school_year_id AND p.order_index < gp.order_index
        ORDER BY p.order_index DESC LIMIT 1
      ) prev ON true
      WHERE gp.id = ${gradingPeriodId}::uuid
    `);
    return result.rows[0] ?? null;
  }

  /** Cahier de textes par niveau : séances tenues, rédigées (envoyées ou publiées), en retard. */
  async function getLessonLogByLevel(schoolYearId: string, gradingPeriodId: string, now: Date) {
    const settings = await readLessonLogSettings(db);
    const lateCutoff = lessonLogLateCutoff(now, settings.lateThresholdHours);
    const result = await db.execute<{ level_id: string; held: number; written: number; late: number }>(sql`
      WITH h AS (${heldSessionsSql({ timeZone: settings.timezone, trackingStartDate: settings.trackingStartDate, now, schoolYearId, gradingPeriodId })}),
      sessions AS (
        SELECT h.level_id, ${sessionStatusSql(lateCutoff)} AS status FROM h ${liveEntryJoinSql}
      )
      SELECT level_id::text, COUNT(*)::int AS held,
        COUNT(*) FILTER (WHERE status IN ('to_validate', 'published'))::int AS written,
        COUNT(*) FILTER (WHERE status = 'late')::int AS late
      FROM sessions WHERE level_id IS NOT NULL GROUP BY level_id
    `);
    return result.rows;
  }

  return {
    getPilotageOverview,
    getAcademicLevels,
    findPeriodContext,
    getLessonLogByLevel,
    getTeacherAttendanceForDay,
    getTeacherAttendanceForMonth,
    getStudentAttendanceForDay,
    getSalaryStatsForMonth,
    getSubscriptionStatsForMonth,
  };
}

function getMonthName(month: string): string {
  const monthNames = [
    'janvier',
    'février',
    'mars',
    'avril',
    'mai',
    'juin',
    'juillet',
    'août',
    'septembre',
    'octobre',
    'novembre',
    'décembre',
  ];
  const [, monthNum] = month.split('-');
  const index = parseInt(monthNum ?? '1', 10) - 1;
  return monthNames[index] ?? 'janvier';
}

export type DashboardRepository = ReturnType<typeof buildDashboardRepository>;
