import { studentInGradingPeriod } from '../../shared/database/period-membership.js';
import { sql } from 'drizzle-orm';
import { formatPersonName } from '../../shared/utils/person-name.js';
import { confirmedSchoolStudent } from '../../shared/database/confirmed-school-membership.js';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { QueryResult, QueryResultRow } from 'pg';
import type { EvaluationReviewOptions, EvaluationReviewOptionsQuery, EvaluationReviewQuery } from './evaluation-review.types.js';

type Db = NodePgDatabase<Record<string, unknown>>;

/** Note spontanée vue par la direction : `value` = note sur 20 (grade) ou points signés (bonus). */
export type SpontaneousReviewNote = {
  evaluationId: string;
  kind: 'grade' | 'bonus';
  date: string | null;
  value: number;
  coefficient: number | null;
  status: 'applied' | 'pending' | 'average' | null;
  target: { id: string; label: string } | null;
  teacher: { id: string; name: string; matricule: string | null };
  className: string;
  comment: string | null;
};
const rows = <T extends QueryResultRow>(result: QueryResult<T>): T[] => result.rows;

const scopeFilter = (query: EvaluationReviewQuery) => {
  const level = query.levelId ?? null;
  const selectedClass = query.classId ?? null;
  const subject = query.subjectId ?? null;
  const teacher = query.teacherId ?? null;
  return sql`e.grading_period_id = ${query.gradingPeriodId}::uuid AND c.school_year_id = ${query.schoolYearId}::uuid
    AND s.level_id = c.level_id
    AND (${level}::uuid IS NULL OR c.level_id = ${level}::uuid)
    AND (${selectedClass}::uuid IS NULL OR c.id = ${selectedClass}::uuid)
    AND (${subject}::uuid IS NULL OR e.subject_id = ${subject}::uuid)
    AND (${teacher}::uuid IS NULL OR e.teacher_id = ${teacher}::uuid)`;
};

/** Lignes de relance (individuelle ou groupée) concernant une évaluation. */
const reminderLogOf = (evaluationId: ReturnType<typeof sql>) => sql`(nl.channel = 'in_app' AND nl.type = 'custom'
  AND nl.metadata->>'kind' = 'evaluation_reminder'
  AND (nl.related_id = ${evaluationId} OR nl.metadata->'evaluationIds' @> to_jsonb(${evaluationId}::text)))`;

export class EvaluationReviewRepository {
  constructor(private readonly db: Db) {}

  async options(query: EvaluationReviewOptionsQuery): Promise<EvaluationReviewOptions> {
    const year = query.schoolYearId ?? null;
    const period = query.gradingPeriodId ?? null;
    const level = query.levelId ?? null;
    const classId = query.classId ?? null;
    const subject = query.subjectId ?? null;
    const [years, periods, levels, classes, subjects, teachers] = await Promise.all([
      this.db.execute<{ id: string; label: string; active: boolean }>(sql`
        SELECT id::text, label, status = 'active' AS active FROM school_years
        WHERE status <> 'draft' ORDER BY start_date DESC`),
      this.db.execute<{ id: string; label: string; school_year_id: string; is_current: boolean; notes_entry_open: boolean; is_future: boolean; has_evaluations: boolean }>(sql`
        SELECT gp.id::text, gp.label, gp.school_year_id::text,
          CURRENT_DATE BETWEEN gp.start_date AND gp.end_date AS is_current,
          CURRENT_DATE >= gp.start_date AND CURRENT_DATE < gp.review_start_date AS notes_entry_open,
          gp.start_date > CURRENT_DATE AS is_future,
          EXISTS (SELECT 1 FROM evaluations e JOIN classes c ON c.id = e.class_id
            JOIN subjects s ON s.id = e.subject_id AND s.level_id = c.level_id
            WHERE e.grading_period_id = gp.id AND c.school_year_id = gp.school_year_id) AS has_evaluations
        FROM grading_periods gp WHERE gp.school_year_id = ${year}::uuid
        ORDER BY gp.start_date DESC, gp.order_index DESC`),
      this.db.execute<{ id: string; label: string }>(sql`
        SELECT DISTINCT l.id::text, l.name AS label FROM levels l
        JOIN classes c ON c.level_id = l.id
        WHERE c.school_year_id = ${year}::uuid ORDER BY label`),
      this.db.execute<{ id: string; label: string; level_id: string }>(sql`
        SELECT c.id::text, c.name AS label, c.level_id::text FROM classes c
        WHERE c.school_year_id = ${year}::uuid AND (${level}::uuid IS NULL OR c.level_id = ${level}::uuid)
        ORDER BY c.name`),
      this.db.execute<{ id: string; label: string; level_id: string }>(sql`
        SELECT DISTINCT s.id::text, s.name AS label, s.level_id::text FROM subjects s
        JOIN classes c ON c.level_id = s.level_id AND c.school_year_id = ${year}::uuid
        WHERE (${level}::uuid IS NULL OR c.level_id = ${level}::uuid)
          AND (${classId}::uuid IS NULL OR c.id = ${classId}::uuid)
          AND (${classId}::uuid IS NULL OR EXISTS (
            SELECT 1 FROM teacher_subject_assignments tsa WHERE tsa.class_id = c.id AND tsa.subject_id = s.id
            UNION SELECT 1 FROM evaluations e WHERE e.class_id = c.id AND e.subject_id = s.id
              AND (${period}::uuid IS NULL OR e.grading_period_id = ${period}::uuid)))
        ORDER BY label`),
      this.db.execute<{ id: string; label: string }>(sql`
        SELECT DISTINCT t.id::text, u.name AS label FROM teachers t JOIN users u ON u.id = t.user_id
        WHERE EXISTS (SELECT 1 FROM teacher_subject_assignments tsa JOIN classes c ON c.id = tsa.class_id
          WHERE tsa.teacher_id = t.id AND c.school_year_id = ${year}::uuid
            AND (${level}::uuid IS NULL OR c.level_id = ${level}::uuid)
            AND (${classId}::uuid IS NULL OR c.id = ${classId}::uuid)
            AND (${subject}::uuid IS NULL OR tsa.subject_id = ${subject}::uuid))
          OR EXISTS (SELECT 1 FROM evaluations e JOIN classes c ON c.id = e.class_id
            JOIN subjects s ON s.id = e.subject_id AND s.level_id = c.level_id
            WHERE e.teacher_id = t.id AND c.school_year_id = ${year}::uuid
              AND (${period}::uuid IS NULL OR e.grading_period_id = ${period}::uuid)
              AND (${level}::uuid IS NULL OR c.level_id = ${level}::uuid)
              AND (${classId}::uuid IS NULL OR c.id = ${classId}::uuid)
              AND (${subject}::uuid IS NULL OR e.subject_id = ${subject}::uuid))
        ORDER BY label`),
    ]);
    return {
      schoolYears: rows(years),
      gradingPeriods: rows(periods).map((p) => ({ id: p.id, label: p.label, schoolYearId: p.school_year_id,
        isCurrent: p.is_current, notesEntryOpen: p.notes_entry_open, isFuture: p.is_future, hasEvaluations: p.has_evaluations })),
      levels: rows(levels),
      classes: rows(classes).map((c) => ({ id: c.id, label: c.label, levelId: c.level_id })),
      subjects: rows(subjects).map((s) => ({ id: s.id, label: s.label, levelId: s.level_id })),
      teachers: rows(teachers),
    };
  }

  async periodBelongsToYear(periodId: string, yearId: string): Promise<boolean> {
    const result = rows(await this.db.execute<{ valid: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM grading_periods WHERE id = ${periodId}::uuid
        AND school_year_id = ${yearId}::uuid) AS valid`));
    return result[0]?.valid ?? false;
  }

  async list(query: EvaluationReviewQuery) {
    const { schoolYearId, page, pageSize } = query;
    const filter = sql`${scopeFilter(query)} AND e.type = 'scheduled'`;
    const policy = rows(await this.db.execute<{ grace_days: number; late_days: number }>(sql`
      SELECT evaluation_grace_days AS grace_days, evaluation_late_days AS late_days
      FROM public.tenants WHERE schema_name = current_schema() LIMIT 1`))[0] ?? { grace_days: 7, late_days: 14 };
    const summary = rows(await this.db.execute<{ evaluation_count: string; grade_count: string; missing_count: string; scored_count: string; at_least_ten_count: string }>(sql`
      WITH scoped AS (
        SELECT e.id, e.class_id, e.grading_period_id FROM evaluations e JOIN classes c ON c.id = e.class_id
        JOIN subjects s ON s.id = e.subject_id WHERE ${filter}
      ), eligible AS (
        SELECT DISTINCT en.class_id, en.student_id FROM enrollments en
        JOIN students st ON st.id = en.student_id AND st.is_active = true
        JOIN classes c ON c.id = en.class_id AND c.is_active = true AND c.school_year_id = en.school_year_id
        JOIN (SELECT DISTINCT class_id FROM scoped) classes_in_scope ON classes_in_scope.class_id = en.class_id
        WHERE en.school_year_id = ${schoolYearId}::uuid AND en.status = 'confirmed'
      ), enrolled AS (
        -- Effectif attendu par classe ET par période : un élève arrivé après la fin d'une période n'y doit aucune note.
        SELECT en.class_id, period_scope.grading_period_id, COUNT(*) AS student_count
        FROM eligible en
        JOIN (SELECT DISTINCT class_id, grading_period_id FROM scoped) period_scope ON period_scope.class_id = en.class_id
        WHERE ${studentInGradingPeriod(sql`en.student_id`, sql`en.class_id`, sql`period_scope.grading_period_id`)}
        GROUP BY en.class_id, period_scope.grading_period_id
      ), graded AS (
        SELECT eg.evaluation_id, COUNT(*) AS grade_count FROM (
          SELECT evaluation_id, student_id FROM evaluation_grades
          UNION ALL SELECT evaluation_id, student_id FROM evaluation_grade_statuses
        ) eg
        JOIN scoped e ON e.id = eg.evaluation_id
        JOIN eligible en ON en.student_id = eg.student_id AND en.class_id = e.class_id
        WHERE ${studentInGradingPeriod(sql`en.student_id`, sql`en.class_id`, sql`e.grading_period_id`)}
        GROUP BY eg.evaluation_id
      ), scores AS (
        -- Notes ≥ 10/20 (hors Absent/Dispensé) : note retenue = note + bonus/malus du devoir, bornée au barème,
        -- même règle que la carte « Progression pédagogique » du tableau de bord.
        SELECT COUNT(*) AS scored_count,
          COUNT(*) FILTER (WHERE (LEAST(g.max_score::numeric, GREATEST(0::numeric, g.score::numeric + COALESCE(bonus.points, 0)))
            / NULLIF(g.max_score::numeric, 0)) * 20 >= 10) AS at_least_ten_count
        FROM evaluation_grades g
        JOIN scoped e ON e.id = g.evaluation_id
        JOIN eligible en ON en.student_id = g.student_id AND en.class_id = e.class_id
        LEFT JOIN LATERAL (
          SELECT SUM(ga.points)::numeric AS points FROM grade_adjustments ga
          WHERE ga.evaluation_id = g.evaluation_id AND ga.student_id = g.student_id AND ga.applies_to = 'evaluation'
        ) bonus ON true
        WHERE ${studentInGradingPeriod(sql`en.student_id`, sql`en.class_id`, sql`e.grading_period_id`)}
      )
      SELECT COUNT(*)::text AS evaluation_count, COALESCE(SUM(COALESCE(graded.grade_count, 0)), 0)::text AS grade_count,
        COALESCE(SUM(GREATEST(COALESCE(enrolled.student_count, 0) - COALESCE(graded.grade_count, 0), 0)), 0)::text AS missing_count,
        (SELECT scored_count FROM scores)::text AS scored_count,
        (SELECT at_least_ten_count FROM scores)::text AS at_least_ten_count
      FROM scoped e LEFT JOIN enrolled ON enrolled.class_id = e.class_id AND enrolled.grading_period_id = e.grading_period_id
      LEFT JOIN graded ON graded.evaluation_id = e.id`))[0]!;
    const summaryPayload = {
      evaluations: Number(summary.evaluation_count), grades: Number(summary.grade_count), missing: Number(summary.missing_count),
      scored: Number(summary.scored_count ?? 0), atLeastTen: Number(summary.at_least_ten_count ?? 0),
    };
    const evaluations = rows(await this.db.execute<{
      id: string; label: string; evaluation_date: string | null; type: 'scheduled' | 'spontaneous'; coefficient: string;
      subject_id: string; subject_name: string; teacher_id: string; teacher_name: string; teacher_matricule: string | null;
      class_id: string; class_name: string; level_id: string; level_name: string; period_id: string; period_name: string;
      last_reminder_at: Date | null; expected_count: string; entered_count: string;
    }>(sql`
      WITH counts AS (
        SELECT e.id,
          COUNT(DISTINCT st.id)::text AS expected_count,
          COUNT(DISTINCT eg.student_id)::text AS entered_count
        FROM evaluations e JOIN classes c ON c.id = e.class_id
        JOIN subjects s ON s.id = e.subject_id
        LEFT JOIN enrollments en ON en.class_id = c.id AND en.school_year_id = c.school_year_id AND en.status = 'confirmed'
        LEFT JOIN students st ON st.id = en.student_id AND st.is_active = true AND c.is_active = true
          AND ${studentInGradingPeriod(sql`st.id`, sql`c.id`, sql`e.grading_period_id`)}
        LEFT JOIN (
          SELECT evaluation_id, student_id FROM evaluation_grades
          UNION ALL SELECT evaluation_id, student_id FROM evaluation_grade_statuses
        ) eg ON eg.evaluation_id = e.id AND eg.student_id = st.id
        WHERE ${filter}
        GROUP BY e.id
      )
      SELECT e.id::text, e.label, e.evaluation_date::text, e.type::text, e.coefficient::text,
        s.id::text AS subject_id, s.name AS subject_name, t.id::text AS teacher_id, u.name AS teacher_name, t.matricule AS teacher_matricule,
        c.id::text AS class_id, c.name AS class_name, l.id::text AS level_id, l.name AS level_name,
        gp.id::text AS period_id, gp.label AS period_name,
        counts.expected_count, counts.entered_count,
        (SELECT MAX(nl.created_at) FROM notifications_log nl
         WHERE ${reminderLogOf(sql`e.id`)}) AS last_reminder_at
      FROM evaluations e JOIN classes c ON c.id = e.class_id JOIN levels l ON l.id = c.level_id
      JOIN subjects s ON s.id = e.subject_id JOIN teachers t ON t.id = e.teacher_id
      JOIN users u ON u.id = t.user_id JOIN grading_periods gp ON gp.id = e.grading_period_id
      JOIN counts ON counts.id = e.id
      WHERE ${filter}
      ORDER BY ${query.sort === 'teacher' ? sql`u.name ASC, c.name ASC` : query.sort === 'class' ? sql`c.name ASC, u.name ASC` : sql`
        CASE
          WHEN counts.expected_count::int > counts.entered_count::int AND e.evaluation_date < CURRENT_DATE
            AND CURRENT_DATE - e.evaluation_date > ${policy.late_days} THEN 0
          WHEN counts.expected_count::int > counts.entered_count::int AND e.evaluation_date < CURRENT_DATE
            AND CURRENT_DATE - e.evaluation_date > ${policy.grace_days} THEN 1
          WHEN counts.expected_count::int > counts.entered_count::int AND e.evaluation_date <= CURRENT_DATE THEN 2
          WHEN counts.expected_count::int > 0 AND counts.expected_count::int = counts.entered_count::int THEN 3
          ELSE 4 END ASC,
        e.evaluation_date ASC NULLS LAST`}, e.created_at DESC, e.id DESC
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`));
    if (!evaluations.length) return { items: [], summary: summaryPayload, policy: { graceDays: policy.grace_days, lateDays: policy.late_days }, page, pageSize, total: Number(summary.evaluation_count) };
    const ids = evaluations.map((item) => item.id);
    const notes = rows(await this.db.execute<{
      evaluation_id: string; student_id: string; first_name: string; last_name: string; matricule: string | null;
      score: string | null; max_score: string | null; comment: string | null;
    }>(sql`
      WITH selected AS (SELECT id, class_id, grading_period_id FROM evaluations WHERE id = ANY(ARRAY[${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[])),
      eligible AS (
        SELECT DISTINCT en.class_id, en.student_id FROM enrollments en
        JOIN students st ON st.id = en.student_id AND st.is_active = true
        JOIN classes c ON c.id = en.class_id AND c.is_active = true AND c.school_year_id = en.school_year_id
        JOIN (SELECT DISTINCT class_id FROM selected) classes_in_scope ON classes_in_scope.class_id = en.class_id
        WHERE en.school_year_id = ${schoolYearId}::uuid AND en.status = 'confirmed'
      )
      SELECT e.id::text AS evaluation_id, st.id::text AS student_id, st.first_name, st.last_name, st.matricule,
        eg.score::text, eg.max_score::text, eg.comment
      FROM selected e JOIN eligible en ON en.class_id = e.class_id
      JOIN students st ON st.id = en.student_id
      LEFT JOIN evaluation_grades eg ON eg.evaluation_id = e.id AND eg.student_id = st.id
      WHERE ${studentInGradingPeriod(sql`st.id`, sql`e.class_id`, sql`e.grading_period_id`)}
      ORDER BY st.last_name, st.first_name, st.id`));
    const notesByEvaluation = new Map<string, Array<{ studentId: string; studentName: string; studentMatricule: string | null; score: number | null; maxScore: number | null; comment: string | null }>>();
    for (const note of notes) {
      const list = notesByEvaluation.get(note.evaluation_id) ?? [];
      list.push({ studentId: note.student_id, studentName: formatPersonName({ lastName: note.last_name, firstName: note.first_name }), studentMatricule: note.matricule, score: note.score === null ? null : Number(note.score), maxScore: note.max_score === null ? null : Number(note.max_score), comment: note.comment });
      notesByEvaluation.set(note.evaluation_id, list);
    }
    return {
      items: evaluations.map((e) => ({ id: e.id, label: e.label, date: e.evaluation_date, type: e.type,
        lastReminderAt: e.last_reminder_at, expectedCount: Number(e.expected_count), enteredCount: Number(e.entered_count),
        coefficient: Number(e.coefficient), subject: { id: e.subject_id, name: e.subject_name },
        teacher: { id: e.teacher_id, name: e.teacher_name, matricule: e.teacher_matricule }, class: { id: e.class_id, name: e.class_name },
        level: { id: e.level_id, name: e.level_name }, period: { id: e.period_id, name: e.period_name },
        notes: notesByEvaluation.get(e.id) ?? [] })),
      summary: summaryPayload,
      policy: { graceDays: policy.grace_days, lateDays: policy.late_days },
      page, pageSize, total: Number(summary.evaluation_count),
    };
  }

  /**
   * Relance un ou plusieurs évaluations. Un même professeur reçoit UNE seule notification :
   * 1 évaluation → message détaillé (matière, classe) ; plusieurs → message listant les classes.
   * La notification est tracée sur chaque évaluation (related_id + metadata.evaluationIds).
   */
  async remindMany(evaluationIds: string[], force = false): Promise<Array<{
    evaluationId: string; status: 'sent' | 'not_found' | 'not_due' | 'too_soon'; lastReminderAt?: string;
  }>> {
    return this.db.transaction(async (tx) => {
      for (const id of [...evaluationIds].sort()) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 0))`);
      }
      const idList = sql.join(evaluationIds.map((id) => sql`${id}::uuid`), sql`, `);
      const contexts = rows(await tx.execute<{
        id: string; label: string; subject_name: string; class_name: string; teacher_user_id: string;
        expected_count: string; entered_count: string; days_since: number | null;
        grace_days: number; reminded_recently: boolean; reminded_just_now: boolean;
      }>(sql`
        SELECT e.id::text, e.label, s.name AS subject_name, c.name AS class_name, t.user_id::text AS teacher_user_id,
          (SELECT COUNT(DISTINCT st.id)::text FROM enrollments en
           JOIN students st ON st.id = en.student_id AND st.is_active = true
           WHERE en.class_id = c.id AND en.school_year_id = c.school_year_id
             AND en.status = 'confirmed' AND c.is_active = true
             AND ${studentInGradingPeriod(sql`st.id`, sql`c.id`, sql`e.grading_period_id`)}) AS expected_count,
          (SELECT COUNT(DISTINCT eg.student_id)::text FROM (
             SELECT evaluation_id, student_id FROM evaluation_grades
             UNION ALL SELECT evaluation_id, student_id FROM evaluation_grade_statuses
           ) eg
           JOIN enrollments en ON en.student_id = eg.student_id AND en.class_id = c.id
             AND en.school_year_id = c.school_year_id AND en.status = 'confirmed'
           JOIN students st ON st.id = en.student_id AND st.is_active = true
           WHERE eg.evaluation_id = e.id AND c.is_active = true
             AND ${studentInGradingPeriod(sql`st.id`, sql`c.id`, sql`e.grading_period_id`)}) AS entered_count,
          CASE WHEN e.evaluation_date IS NULL THEN NULL ELSE CURRENT_DATE - e.evaluation_date END AS days_since,
          tenant.evaluation_grace_days AS grace_days,
          EXISTS (SELECT 1 FROM notifications_log nl WHERE ${reminderLogOf(sql`e.id`)}
            AND nl.created_at > NOW() - INTERVAL '24 hours') AS reminded_recently,
          EXISTS (SELECT 1 FROM notifications_log nl WHERE ${reminderLogOf(sql`e.id`)}
            AND nl.created_at > NOW() - INTERVAL '60 seconds') AS reminded_just_now
        FROM evaluations e JOIN classes c ON c.id = e.class_id
        JOIN subjects s ON s.id = e.subject_id JOIN teachers t ON t.id = e.teacher_id
        JOIN users u ON u.id = t.user_id AND u.is_active = true
        JOIN public.tenants tenant ON tenant.schema_name = current_schema()
        WHERE e.id IN (${idList}) AND e.type = 'scheduled'`));
      const byId = new Map(contexts.map((context) => [context.id, context]));
      const outcome = new Map<string, { status: 'sent' | 'not_found' | 'not_due' | 'too_soon'; lastReminderAt?: string }>();
      const eligibleByTeacher = new Map<string, typeof contexts>();
      for (const id of evaluationIds) {
        const context = byId.get(id);
        if (!context) { outcome.set(id, { status: 'not_found' }); continue; }
        if (Number(context.expected_count) === 0 || Number(context.expected_count) <= Number(context.entered_count)
          || context.days_since === null || context.days_since <= context.grace_days) { outcome.set(id, { status: 'not_due' }); continue; }
        // Anti-doublon : plancher de 60 s même confirmé ; 24 h sauf confirmation renforcée (force).
        if (context.reminded_just_now || (context.reminded_recently && !force)) { outcome.set(id, { status: 'too_soon' }); continue; }
        eligibleByTeacher.set(context.teacher_user_id, [...(eligibleByTeacher.get(context.teacher_user_id) ?? []), context]);
      }
      for (const [teacherUserId, items] of eligibleByTeacher) {
        const classNames = [...new Set(items.map((item) => item.class_name))];
        const message = items.length === 1
          ? `Bonjour, la direction attend l’avancement de la saisie des notes de ${items[0].label} en ${items[0].subject_name} (${items[0].class_name}). Pourriez-vous les renseigner dans l’application dès que possible ? Merci !`
          : `Bonjour, la direction attend l’avancement de la saisie des notes des évaluations réalisées avec les classes suivantes : ${classNames.join(', ')}. Pourriez-vous les renseigner dans l’application dès que possible ? Merci !`;
        const inserted = rows(await tx.execute<{ created_at: Date }>(sql`
          INSERT INTO notifications_log (type, channel, recipient_id, recipient_phone, message, status, related_id, metadata, sent_at)
          VALUES ('custom', 'in_app', ${teacherUserId}::uuid, '', ${message}, 'sent', ${items[0].id}::uuid,
            ${JSON.stringify({ kind: 'evaluation_reminder', url: '/academic/evaluations', evaluationIds: items.map((item) => item.id) })}::jsonb, NOW())
          RETURNING created_at`))[0];
        const lastReminderAt = new Date(inserted.created_at).toISOString();
        for (const item of items) outcome.set(item.id, { status: 'sent', lastReminderAt });
      }
      return evaluationIds.map((evaluationId) => ({ evaluationId, ...outcome.get(evaluationId)! }));
    });
  }

  /**
   * Notes spontanées (décision de Serge, nov. 2026) : notes sur 20 (évaluations d'un seul élève)
   * et bonus / malus (table grade_adjustments), présentées ensemble à la direction.
   */
  async listSpontaneous(query: EvaluationReviewQuery) {
    const { page, pageSize } = query;
    const filter = scopeFilter(query);
    const search = query.studentSearch ? `%${query.studentSearch}%` : null;
    const studentFilter = sql`(${search}::text IS NULL OR st.first_name ILIKE ${search}
      OR st.last_name ILIKE ${search} OR st.matricule ILIKE ${search}
      OR concat_ws(' ', st.first_name, st.last_name) ILIKE ${search}
      OR concat_ws(' ', st.last_name, st.first_name) ILIKE ${search})`;
    // Alias « e » : le filtre de périmètre commun (période, matière, professeur) s'applique tel quel.
    const notesFrom = sql`(
        SELECT e.id, 'grade'::text AS kind, eg.student_id, e.class_id, e.subject_id, e.teacher_id,
          e.grading_period_id, e.evaluation_date AS note_date, eg.score AS value, e.coefficient,
          eg.comment AS reason, NULL::text AS applies_to, NULL::uuid AS target_id, e.created_at
        FROM evaluations e JOIN evaluation_grades eg ON eg.evaluation_id = e.id
        WHERE e.type = 'spontaneous'
        UNION ALL
        SELECT ga.id, 'bonus'::text, ga.student_id, ga.class_id, ga.subject_id, ga.teacher_id,
          ga.grading_period_id, ga.given_on, ga.points, NULL::numeric, ga.reason, ga.applies_to::text,
          ga.evaluation_id, ga.created_at
        FROM grade_adjustments ga
      ) e
      JOIN classes c ON c.id = e.class_id
      JOIN subjects s ON s.id = e.subject_id
      JOIN students st ON st.id = e.student_id`;
    const total = rows(await this.db.execute<{ students: string; notes: string }>(sql`
      SELECT COUNT(DISTINCT e.student_id)::text AS students, COUNT(*)::text AS notes
      FROM ${notesFrom}
      WHERE ${filter} AND ${studentFilter}
        AND ${confirmedSchoolStudent(sql`st.id`, sql`c.school_year_id`, sql`c.id`)}`))[0]!;
    const students = rows(await this.db.execute<{ id: string; first_name: string; last_name: string; matricule: string | null }>(sql`
      SELECT DISTINCT st.id::text, st.first_name, st.last_name, st.matricule
      FROM ${notesFrom}
      WHERE ${filter} AND ${studentFilter}
        AND ${confirmedSchoolStudent(sql`st.id`, sql`c.school_year_id`, sql`c.id`)}
      ORDER BY st.last_name, st.first_name, st.id::text
      LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`));
    if (!students.length) {
      return { students: [], totalStudents: Number(total.students), totalNotes: Number(total.notes), page, pageSize };
    }
    const ids = students.map((student) => student.id);
    const notes = rows(await this.db.execute<{
      note_id: string; kind: 'grade' | 'bonus'; student_id: string; subject_id: string; subject_name: string;
      class_name: string; teacher_id: string; teacher_name: string; teacher_matricule: string | null;
      note_date: string | null; value: string; coefficient: string | null; comment: string | null;
      applies_to: 'evaluation' | 'average' | null; target_id: string | null; target_label: string | null;
    }>(sql`
      SELECT e.id::text AS note_id, e.kind, e.student_id::text, s.id::text AS subject_id,
        s.name AS subject_name, c.name AS class_name, t.id::text AS teacher_id,
        u.name AS teacher_name, t.matricule AS teacher_matricule, e.note_date::text,
        e.value::text, e.coefficient::text, e.reason AS comment, e.applies_to,
        e.target_id::text, target.label AS target_label
      FROM ${notesFrom}
      JOIN teachers t ON t.id = e.teacher_id JOIN users u ON u.id = t.user_id
      LEFT JOIN evaluations target ON target.id = e.target_id
      WHERE ${filter}
        AND ${confirmedSchoolStudent(sql`e.student_id`, sql`c.school_year_id`, sql`c.id`)}
        AND e.student_id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
      ORDER BY s.name, e.note_date DESC NULLS LAST, e.created_at DESC, e.id DESC`));
    const grouped = students.map((student) => ({
      id: student.id,
      name: formatPersonName({ lastName: student.last_name, firstName: student.first_name }),
      matricule: student.matricule,
      subjects: [] as Array<{ id: string; name: string; notes: SpontaneousReviewNote[] }>,
    }));
    const byStudent = new Map(grouped.map((student) => [student.id, student]));
    for (const note of notes) {
      const student = byStudent.get(note.student_id);
      if (!student) continue;
      let subject = student.subjects.find((item) => item.id === note.subject_id);
      if (!subject) {
        subject = { id: note.subject_id, name: note.subject_name, notes: [] };
        student.subjects.push(subject);
      }
      subject.notes.push({
        evaluationId: note.note_id,
        kind: note.kind,
        date: note.note_date,
        value: Number(note.value),
        coefficient: note.coefficient === null ? null : Number(note.coefficient),
        status: note.kind === 'grade' ? null
          : note.applies_to === 'average' ? 'average' : note.target_id ? 'applied' : 'pending',
        target: note.target_id && note.target_label ? { id: note.target_id, label: note.target_label } : null,
        teacher: { id: note.teacher_id, name: note.teacher_name, matricule: note.teacher_matricule },
        className: note.class_name,
        comment: note.comment,
      });
    }
    return { students: grouped, totalStudents: Number(total.students), totalNotes: Number(total.notes), page, pageSize };
  }
}
