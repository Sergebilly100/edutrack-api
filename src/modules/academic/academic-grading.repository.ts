import { sql } from 'drizzle-orm';
import { confirmedSchoolStudent } from '../../shared/database/confirmed-school-membership.js';
import { studentInGradingPeriod } from '../../shared/database/period-membership.js';
import { teacherClassRelation } from '../../shared/database/teacher-class-relation.js';
import { cancelParentFeedItem, enqueueParentFeed, listClassStudentIdsForFeed } from '../../shared/parent-feed/parent-feed-outbox.js';
import { todayInBusinessTimezone } from '../../shared/utils/business-time.js';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { QueryResult, QueryResultRow } from 'pg';
import { getPeriodCapabilities } from './grading-period-capabilities.js';

import type { TeacherClaimAdjustment, TeacherClaimEvaluation, TeacherClaimItem,
  CompletionInput,
  CreateEvaluationInput,
  CreateGradingPeriodInput,
  CreateSubjectInput,
  GradingPeriodItem,
  SubjectItem,
  UpdateGradingCalendarInput,
  UpdateGradingPeriodInput,
  UpdateSubjectInput,
  UpsertEvaluationGradeInput,
  SpontaneousScoreInput,
} from './academic-grading.types.js';

export type AcademicGradingQueryExecutor = NodePgDatabase<Record<string, unknown>>;

const rows = <TRow extends QueryResultRow>(result: QueryResult<TRow>): TRow[] => result.rows;
const decimal = (value: string | number): number => Number(value);

type SubjectRow = {
  id: string;
  level_id: string;
  level_name: string;
  name: string;
  abbreviation: string | null;
  coefficient: string | number;
};

type PeriodRow = {
  id: string;
  school_year_id: string;
  type: 'trimester' | 'semester';
  order_index: number;
  label: string;
  start_date: string;
  review_start_date: string;
  end_date: string;
  is_completed?: boolean;
  school_year_status?: 'draft' | 'active' | 'closed';
};

const mapSubject = (row: SubjectRow): SubjectItem => ({
  id: row.id,
  levelId: row.level_id,
  levelName: row.level_name,
  name: row.name,
  abbreviation: row.abbreviation,
  coefficient: decimal(row.coefficient),
});

const mapPeriod = (row: PeriodRow): GradingPeriodItem => ({
  id: row.id,
  schoolYearId: row.school_year_id,
  schoolYearStatus: row.school_year_status ?? 'closed',
  type: row.type,
  orderIndex: row.order_index,
  label: row.label,
  startDate: row.start_date,
  reviewStartDate: row.review_start_date,
  endDate: row.end_date,
  ...getPeriodCapabilities({ startDate: row.start_date, reviewStartDate: row.review_start_date, endDate: row.end_date }, null, row.is_completed ?? false,
    undefined, row.school_year_status === 'active'),
  closedClassIds: [],
  correctionClassIds: [],
  hasGeneratedCards: false,
  isCompleted: row.is_completed ?? false,
  isCurrent: false,
});

export type EvaluationItem = {
  id: string;
  lessonSlotId: string | null;
  subjectId: string;
  classId: string;
  gradingPeriodId: string;
  teacherId: string;
  type: 'scheduled' | 'spontaneous';
  coefficient: number;
  label: string;
  evaluationDate: string | null;
};

type EvaluationRow = {
  id: string;
  lesson_slot_id: string | null;
  subject_id: string;
  class_id: string;
  grading_period_id: string;
  teacher_id: string;
  type: 'scheduled' | 'spontaneous';
  coefficient: string | number;
  label: string;
  evaluation_date: string | null;
};

const mapEvaluation = (row: EvaluationRow): EvaluationItem => ({
  id: row.id,
  lessonSlotId: row.lesson_slot_id,
  subjectId: row.subject_id,
  classId: row.class_id,
  gradingPeriodId: row.grading_period_id,
  teacherId: row.teacher_id,
  type: row.type,
  coefficient: decimal(row.coefficient),
  label: row.label,
  evaluationDate: row.evaluation_date,
});

export type GradeAdjustmentItem = {
  id: string;
  studentId: string;
  classId: string;
  subjectId: string;
  gradingPeriodId: string;
  teacherId: string;
  lessonSlotId: string | null;
  givenOn: string;
  points: number;
  reason: string;
  appliesTo: 'evaluation' | 'average';
  evaluationId: string | null;
  createdAt: string;
};

type GradeAdjustmentRow = {
  id: string; student_id: string; class_id: string; subject_id: string; grading_period_id: string;
  teacher_id: string; lesson_slot_id: string | null; given_on: string; points: string | number;
  reason: string; applies_to: 'evaluation' | 'average'; evaluation_id: string | null; created_at: string;
};

const GRADE_ADJUSTMENT_COLUMNS = sql`id::text, student_id::text, class_id::text, subject_id::text,
  grading_period_id::text, teacher_id::text, lesson_slot_id::text, given_on::text, points::text, reason,
  applies_to, evaluation_id::text, created_at::text`;

const mapGradeAdjustment = (row: GradeAdjustmentRow): GradeAdjustmentItem => ({
  id: row.id,
  studentId: row.student_id,
  classId: row.class_id,
  subjectId: row.subject_id,
  gradingPeriodId: row.grading_period_id,
  teacherId: row.teacher_id,
  lessonSlotId: row.lesson_slot_id,
  givenOn: row.given_on,
  points: decimal(row.points),
  reason: row.reason,
  appliesTo: row.applies_to,
  evaluationId: row.evaluation_id,
  createdAt: row.created_at,
});

export class AcademicGradingRepository {
  constructor(private readonly db: AcademicGradingQueryExecutor) {}

  async transaction<T>(work: (repository: AcademicGradingRepository) => Promise<T>): Promise<T> {
    return this.db.transaction((tx) => work(new AcademicGradingRepository(tx as AcademicGradingQueryExecutor)));
  }

  async lockClassPeriod(classId: string, gradingPeriodId: string): Promise<void> {
    await this.db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${classId}), hashtext(${gradingPeriodId}))`);
  }

  async listSubjects(levelId?: string): Promise<SubjectItem[]> {
    const result = await this.db.execute<SubjectRow>(sql`
      SELECT s.id, s.level_id, l.name AS level_name, s.name, s.abbreviation, s.coefficient
      FROM subjects s
      INNER JOIN levels l ON l.id = s.level_id
      WHERE (${levelId ?? null}::uuid IS NULL OR s.level_id = ${levelId ?? null}::uuid)
      ORDER BY l.order_index, s.name
    `);
    return rows(result).map(mapSubject);
  }

  async findSubject(id: string): Promise<SubjectItem | null> {
    const result = await this.db.execute<SubjectRow>(sql`
      SELECT s.id, s.level_id, l.name AS level_name, s.name, s.abbreviation, s.coefficient
      FROM subjects s INNER JOIN levels l ON l.id = s.level_id
      WHERE s.id = ${id}::uuid LIMIT 1
    `);
    const row = rows(result)[0];
    return row ? mapSubject(row) : null;
  }

  /**
   * F2-U3-04 : une évaluation de l'année scolaire en cours existe pour cette matière ? Le coefficient
   * est alors figé (les moyennes générales stockées l'ont déjà utilisé).
   */
  async subjectHasEvaluationsInActiveYear(subjectId: string): Promise<boolean> {
    const result = await this.db.execute<{ found: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1
        FROM evaluations e
        INNER JOIN grading_periods gp ON gp.id = e.grading_period_id
        INNER JOIN school_years sy ON sy.id = gp.school_year_id AND sy.status = 'active'
        WHERE e.subject_id = ${subjectId}::uuid
      ) AS found
    `);
    return rows(result)[0]?.found === true;
  }

  async createSubject(input: CreateSubjectInput & { name: string }): Promise<SubjectItem> {
    const result = await this.db.execute<SubjectRow>(sql`
      WITH inserted AS (
        INSERT INTO subjects (level_id, name, abbreviation, coefficient)
        VALUES (${input.levelId}::uuid, ${input.name}, ${input.abbreviation ?? null}, ${input.coefficient})
        RETURNING *
      )
      SELECT s.id, s.level_id, l.name AS level_name, s.name, s.abbreviation, s.coefficient
      FROM inserted s INNER JOIN levels l ON l.id = s.level_id
    `);
    const row = rows(result)[0];
    if (!row) throw new Error('Failed to create subject');
    return mapSubject(row);
  }

  async listSubjectConflicts(
    levelIds: string[],
    name: string
  ): Promise<Array<{ id: string; levelId: string; levelName: string }>> {
    if (levelIds.length === 0) return [];
    const result = await this.db.execute<{ id: string; level_id: string; level_name: string }>(sql`
      SELECT s.id::text, s.level_id::text, l.name AS level_name
      FROM subjects s
      INNER JOIN levels l ON l.id = s.level_id
      WHERE s.name = ${name}
        AND s.level_id = ANY(ARRAY[${sql.join(levelIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[])
      ORDER BY l.order_index, l.name
    `);
    return rows(result).map((row) => ({ id: row.id, levelId: row.level_id, levelName: row.level_name }));
  }

  async updateSubject(id: string, input: UpdateSubjectInput & { name?: string }): Promise<SubjectItem | null> {
    const result = await this.db.execute<SubjectRow>(sql`
      WITH updated AS (
        UPDATE subjects
        SET name = CASE WHEN ${input.name !== undefined} THEN ${input.name ?? null} ELSE name END,
            abbreviation = CASE WHEN ${input.abbreviation !== undefined} THEN ${input.abbreviation ?? null} ELSE abbreviation END,
            coefficient = CASE WHEN ${input.coefficient !== undefined} THEN ${input.coefficient ?? null} ELSE coefficient END,
            updated_at = now()
        WHERE id = ${id}::uuid
        RETURNING *
      )
      SELECT s.id, s.level_id, l.name AS level_name, s.name, s.abbreviation, s.coefficient
      FROM updated s INNER JOIN levels l ON l.id = s.level_id
    `);
    const row = rows(result)[0];
    return row ? mapSubject(row) : null;
  }

  async deleteSubject(id: string): Promise<boolean> {
    const result = await this.db.execute<{ id: string }>(sql`
      DELETE FROM subjects WHERE id = ${id}::uuid RETURNING id
    `);
    return rows(result).length > 0;
  }

  private async withPeriodStates(periods: PeriodRow[]): Promise<GradingPeriodItem[]> {
    if (periods.length === 0) return [];
    const periodIds = periods.map((period) => period.id);
    const result = await this.db.execute<{ grading_period_id: string; class_id: string; class_closed: boolean; has_cards: boolean }>(sql`
      WITH class_progress AS (
        SELECT gp.id AS grading_period_id,
               c.id AS class_id,
               COUNT(s.id)::int AS student_count,
               COUNT(rc.id) FILTER (WHERE rc.status IN ('generated', 'published'))::int AS card_count
        FROM grading_periods gp
        INNER JOIN classes c ON c.school_year_id = gp.school_year_id
          AND (c.is_active = true
            OR EXISTS (SELECT 1 FROM report_cards existing WHERE existing.class_id = c.id AND existing.grading_period_id = gp.id)
            OR EXISTS (SELECT 1 FROM grading_period_class_closures closure WHERE closure.class_id = c.id AND closure.grading_period_id = gp.id))
        LEFT JOIN students s ON ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
          AND ${studentInGradingPeriod(sql`s.id`, sql`c.id`, sql`gp.id`)}
        LEFT JOIN report_cards rc ON rc.student_id = s.id AND rc.grading_period_id = gp.id
        WHERE gp.id = ANY(ARRAY[${sql.join(periodIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[])
        GROUP BY gp.id, c.id
      )
      SELECT grading_period_id::text, class_id::text,
             (EXISTS (
               SELECT 1 FROM grading_period_class_closures closure
               WHERE closure.grading_period_id = class_progress.grading_period_id
                 AND closure.class_id = class_progress.class_id
             ) OR (student_count > 0 AND card_count >= student_count)) AS class_closed,
             EXISTS (
               SELECT 1 FROM report_cards existing
               WHERE existing.grading_period_id = class_progress.grading_period_id
                 AND existing.class_id = class_progress.class_id
             ) AS has_cards
      FROM class_progress
    `);
    // Classes dont une réclamation a rouvert des bulletins déjà générés (leur clôture a été supprimée).
    const correctionResult = await this.db.execute<{ grading_period_id: string; class_id: string }>(sql`
      SELECT DISTINCT r.grading_period_id::text, r.class_id::text
      FROM report_card_claims r
      WHERE r.grading_period_id = ANY(ARRAY[${sql.join(periodIds.map((id) => sql`${id}::uuid`), sql`, `)}]::uuid[])
        AND r.phase IS NOT NULL AND r.phase <> 'before'
        AND r.status IN ('approved', 'corrected', 'regenerated')
    `);
    const correctionByPeriod = new Map<string, string[]>();
    for (const row of rows(correctionResult)) {
      correctionByPeriod.set(row.grading_period_id, [...(correctionByPeriod.get(row.grading_period_id) ?? []), row.class_id]);
    }
    const closedByPeriod = new Map<string, string[]>();
    const cardsByPeriod = new Set<string>();
    const classCountByPeriod = new Map<string, number>();
    for (const row of rows(result)) {
      classCountByPeriod.set(row.grading_period_id, (classCountByPeriod.get(row.grading_period_id) ?? 0) + 1);
      if (row.class_closed) closedByPeriod.set(row.grading_period_id, [...(closedByPeriod.get(row.grading_period_id) ?? []), row.class_id]);
      if (row.has_cards) cardsByPeriod.add(row.grading_period_id);
    }
    const mapped = periods.map((period) => {
      const closedClassIds = closedByPeriod.get(period.id) ?? [];
      // Une classe dont la clôture a sauté à cause d'une réclamation reste « en correction », sans rouvrir la période.
      const correctionClassIds = (correctionByPeriod.get(period.id) ?? []).filter((classId) => !closedClassIds.includes(classId));
      const closedOrCorrecting = closedClassIds.length + correctionClassIds.length;
      const isCompleted = closedOrCorrecting > 0 && closedOrCorrecting === classCountByPeriod.get(period.id);
      return { ...mapPeriod({ ...period, is_completed: isCompleted }), closedClassIds, correctionClassIds, hasGeneratedCards: cardsByPeriod.has(period.id) };
    });
    const byYear = new Map<string, GradingPeriodItem[]>();
    for (const period of mapped) {
      const items = byYear.get(period.schoolYearId) ?? [];
      items.push(period);
      byYear.set(period.schoolYearId, items);
    }
    for (const yearPeriods of byYear.values()) {
      const ordered = [...yearPeriods].sort((left, right) => left.orderIndex - right.orderIndex);
      ordered.forEach((period, index) => {
        const previous = ordered[index - 1];
        Object.assign(period, getPeriodCapabilities(period, previous?.reviewStartDate ?? null, period.isCompleted,
          undefined, period.schoolYearStatus === 'active'));
        period.isCurrent = period.notesEntryOpen || period.conductReviewOpen;
      });
    }
    return mapped;
  }

  async listGradingPeriods(schoolYearId?: string): Promise<GradingPeriodItem[]> {
    const result = await this.db.execute<PeriodRow>(sql`
      SELECT gp.id, gp.school_year_id, gp.type, gp.order_index, gp.label,
        gp.start_date::text, gp.review_start_date::text, gp.end_date::text, sy.status AS school_year_status
      FROM grading_periods gp
      INNER JOIN school_years sy ON sy.id = gp.school_year_id AND sy.status <> 'draft'
      WHERE (${schoolYearId ?? null}::uuid IS NULL OR gp.school_year_id = ${schoolYearId ?? null}::uuid)
      ORDER BY gp.school_year_id, gp.order_index
    `);
    return this.withPeriodStates(rows(result));
  }

  async findGradingPeriod(id: string): Promise<GradingPeriodItem | null> {
    const result = await this.db.execute<PeriodRow>(sql`
      SELECT gp.id, gp.school_year_id, gp.type, gp.order_index, gp.label, gp.start_date::text,
        gp.review_start_date::text, gp.end_date::text, sy.status AS school_year_status
      FROM grading_periods gp INNER JOIN school_years sy ON sy.id = gp.school_year_id
      WHERE gp.id = ${id}::uuid LIMIT 1
    `);
    const row = rows(result)[0];
    if (!row) return null;
    const periodsInYear = await this.db.execute<PeriodRow>(sql`
      SELECT gp.id, gp.school_year_id, gp.type, gp.order_index, gp.label, gp.start_date::text,
        gp.review_start_date::text, gp.end_date::text, sy.status AS school_year_status
      FROM grading_periods gp INNER JOIN school_years sy ON sy.id = gp.school_year_id
      WHERE gp.school_year_id = ${row.school_year_id}::uuid
      ORDER BY order_index
    `);
    return (await this.withPeriodStates(rows(periodsInYear))).find((period) => period.id === id) ?? null;
  }

  async findNextGradingPeriod(id: string): Promise<GradingPeriodItem | null> {
    const result = await this.db.execute<PeriodRow>(sql`
      SELECT next_period.id,
             next_period.school_year_id,
             next_period.type,
             next_period.order_index,
             next_period.label,
             next_period.start_date::text,
             next_period.review_start_date::text,
             next_period.end_date::text, sy.status AS school_year_status
      FROM grading_periods current_period
      INNER JOIN grading_periods next_period
        ON next_period.school_year_id = current_period.school_year_id
       AND next_period.order_index > current_period.order_index
      INNER JOIN school_years sy ON sy.id = next_period.school_year_id
      WHERE current_period.id = ${id}::uuid
      ORDER BY next_period.order_index
      LIMIT 1
    `);
    const row = rows(result)[0];
    return row ? mapPeriod(row) : null;
  }

  async hasGeneratedCards(gradingPeriodId: string): Promise<boolean> {
    const result = await this.db.execute<{ exists: boolean }>(sql`
      SELECT EXISTS(SELECT 1 FROM report_cards
        WHERE grading_period_id = ${gradingPeriodId}::uuid AND status IN ('generated', 'published')) AS exists
    `);
    return rows(result)[0]?.exists ?? false;
  }

  async getSchoolYear(id: string): Promise<{ id: string; startDate: string; endDate: string; gradingPeriodType: 'trimester' | 'semester'; status: 'draft' | 'active' | 'closed' } | null> {
    const result = await this.db.execute<{ id: string; start_date: string; end_date: string; grading_period_type: 'trimester' | 'semester'; status: 'draft' | 'active' | 'closed' }>(sql`
      SELECT id, start_date::text, end_date::text, grading_period_type, status FROM school_years WHERE id = ${id}::uuid LIMIT 1
    `);
    const row = rows(result)[0];
    return row ? { id: row.id, startDate: row.start_date, endDate: row.end_date, gradingPeriodType: row.grading_period_type, status: row.status } : null;
  }

  async getPeriodTypeForYear(schoolYearId: string, excludedId?: string): Promise<'trimester' | 'semester' | null> {
    const result = await this.db.execute<{ type: 'trimester' | 'semester' }>(sql`
      SELECT type FROM grading_periods
      WHERE school_year_id = ${schoolYearId}::uuid
        AND (${excludedId ?? null}::uuid IS NULL OR id <> ${excludedId ?? null}::uuid)
      LIMIT 1
    `);
    return rows(result)[0]?.type ?? null;
  }

  async createGradingPeriod(input: CreateGradingPeriodInput): Promise<GradingPeriodItem> {
    const result = await this.db.execute<PeriodRow>(sql`
      INSERT INTO grading_periods (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
      VALUES (${input.schoolYearId}::uuid, ${input.type}::grading_period_type, ${input.orderIndex}, ${input.label}, ${input.startDate}::date, ${input.reviewStartDate}::date, ${input.endDate}::date)
      RETURNING id, school_year_id, type, order_index, label, start_date::text, review_start_date::text, end_date::text
    `);
    const row = rows(result)[0];
    if (!row) throw new Error('Failed to create grading period');
    return (await this.findGradingPeriod(row.id)) ?? mapPeriod(row);
  }

  async updateGradingPeriod(id: string, input: UpdateGradingPeriodInput): Promise<GradingPeriodItem | null> {
    const result = await this.db.execute<PeriodRow>(sql`
      UPDATE grading_periods
      SET order_index = CASE WHEN ${input.orderIndex !== undefined} THEN ${input.orderIndex ?? null} ELSE order_index END,
          label = CASE WHEN ${input.label !== undefined} THEN ${input.label ?? null} ELSE label END,
          start_date = CASE WHEN ${input.startDate !== undefined} THEN ${input.startDate ?? null}::date ELSE start_date END,
          review_start_date = CASE WHEN ${input.reviewStartDate !== undefined} THEN ${input.reviewStartDate ?? null}::date ELSE review_start_date END,
          end_date = CASE WHEN ${input.endDate !== undefined} THEN ${input.endDate ?? null}::date ELSE end_date END,
          updated_at = now()
      WHERE id = ${id}::uuid
      RETURNING id, school_year_id, type, order_index, label, start_date::text, review_start_date::text, end_date::text
    `);
    const row = rows(result)[0];
    return row ? this.findGradingPeriod(row.id) : null;
  }

  /** Tout ou rien : un calendrier à moitié enregistré pourrait rompre l'enchaînement des périodes. */
  async updateGradingCalendar(periods: UpdateGradingCalendarInput['periods']): Promise<void> {
    await this.db.transaction(async (tx) => {
      for (const period of periods) {
        await tx.execute(sql`
          UPDATE grading_periods
          SET start_date = ${period.startDate}::date, review_start_date = ${period.reviewStartDate}::date,
              end_date = ${period.endDate}::date, updated_at = now()
          WHERE id = ${period.id}::uuid
        `);
      }
    });
  }

  async deleteGradingPeriod(id: string): Promise<boolean> {
    const result = await this.db.execute<{ id: string }>(sql`
      DELETE FROM grading_periods WHERE id = ${id}::uuid RETURNING id
    `);
    return rows(result).length > 0;
  }

  async findTeacherByUserId(userId: string): Promise<string | null> {
    const result = await this.db.execute<{ id: string }>(sql`
      SELECT id FROM teachers WHERE user_id = ${userId}::uuid LIMIT 1
    `);
    return rows(result)[0]?.id ?? null;
  }

  async listTeacherAcademicClasses(teacherId: string): Promise<Array<{
    id: string;
    name: string;
    levelId: string;
    levelName: string;
    schoolYearId: string;
    schoolYearLabel: string;
    isHomeroomTeacher: boolean;
  }>> {
    const result = await this.db.execute<{
      id: string; name: string; level_id: string; level_name: string;
      school_year_id: string; school_year_label: string; homeroom_teacher_id: string | null;
    }>(sql`
      SELECT DISTINCT c.id::text, c.name, l.id::text AS level_id, l.name AS level_name,
             sy.id::text AS school_year_id, sy.label AS school_year_label,
             c.homeroom_teacher_id::text
      FROM classes c
      INNER JOIN levels l ON l.id = c.level_id
      INNER JOIN school_years sy ON sy.id = c.school_year_id AND sy.status <> 'draft'
      WHERE c.is_active = true AND ${teacherClassRelation(sql`${teacherId}::uuid`, sql`c.id`)}
      ORDER BY sy.label DESC, l.name, c.name
    `);
    return rows(result).map((row) => ({
      id: row.id,
      name: row.name,
      levelId: row.level_id,
      levelName: row.level_name,
      schoolYearId: row.school_year_id,
      schoolYearLabel: row.school_year_label,
      isHomeroomTeacher: row.homeroom_teacher_id === teacherId,
    }));
  }

  async listTeacherGradingPeriods(teacherId: string): Promise<GradingPeriodItem[]> {
    const result = await this.db.execute<PeriodRow>(sql`
      SELECT DISTINCT gp.id, gp.school_year_id, gp.type, gp.order_index, gp.label,
             gp.start_date::text, gp.review_start_date::text, gp.end_date::text
      FROM grading_periods gp
      INNER JOIN school_years sy ON sy.id = gp.school_year_id AND sy.status <> 'draft'
      WHERE EXISTS (
        SELECT 1
        FROM classes c
        WHERE c.school_year_id = gp.school_year_id AND c.is_active = true
          AND ${teacherClassRelation(sql`${teacherId}::uuid`, sql`c.id`)}
      )
      ORDER BY gp.start_date::text DESC, gp.order_index
    `);
    return this.withPeriodStates(rows(result));
  }

  async getLessonSlotScope(id: string): Promise<{
    id: string;
    teacherId: string;
    classId: string;
    classLevelId: string | null;
    classSchoolYearId: string | null;
    dayOfWeek: number;
    subjectId: string | null;
    subjectName: string;
    startTime: string;
    endTime: string;
  } | null> {
    const result = await this.db.execute<{
      id: string; teacher_id: string; class_id: string; day_of_week: number; level_id: string | null;
      school_year_id: string | null; subject: string; subject_id: string | null; start_time: string; end_time: string;
    }>(sql`
      SELECT s.id, s.teacher_id, s.class_id, s.day_of_week, c.level_id, c.school_year_id, s.subject, s.subject_id,
             ts.start_time::text, ts.end_time::text
      FROM schedules s
      INNER JOIN classes c ON c.id = s.class_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      WHERE s.id = ${id}::uuid LIMIT 1
    `);
    const row = rows(result)[0];
    return row ? {
      id: row.id, teacherId: row.teacher_id, classId: row.class_id,
      classLevelId: row.level_id, classSchoolYearId: row.school_year_id, dayOfWeek: row.day_of_week,
      subjectId: row.subject_id, subjectName: row.subject,
      startTime: row.start_time, endTime: row.end_time,
    } : null;
  }

  /** Renseigne un ancien créneau uniquement si son libellé désigne une unique matière déjà affectée. */
  async repairUnambiguousLessonSubject(slotId: string, teacherId: string, classId: string, subjectId: string): Promise<boolean> {
    const result = await this.db.execute<{ id: string }>(sql`
      UPDATE schedules sch SET subject_id = ${subjectId}::uuid
      WHERE sch.id = ${slotId}::uuid AND sch.subject_id IS NULL
        AND sch.teacher_id = ${teacherId}::uuid AND sch.class_id = ${classId}::uuid
        AND (
          SELECT COUNT(DISTINCT sub.id)
          FROM teacher_subject_assignments tsa
          INNER JOIN subjects sub ON sub.id = tsa.subject_id
          INNER JOIN classes c ON c.id = tsa.class_id AND c.level_id = sub.level_id
          WHERE tsa.teacher_id = sch.teacher_id AND tsa.class_id = sch.class_id
            AND sub.name = sch.subject
        ) = 1
        AND EXISTS (
          SELECT 1 FROM teacher_subject_assignments tsa
          INNER JOIN subjects sub ON sub.id = tsa.subject_id
          INNER JOIN classes c ON c.id = tsa.class_id AND c.level_id = sub.level_id
          WHERE tsa.teacher_id = sch.teacher_id AND tsa.class_id = sch.class_id
            AND sub.name = sch.subject AND sub.id = ${subjectId}::uuid
        )
      RETURNING sch.id::text
    `);
    return rows(result).length > 0;
  }

  async getClassScope(id: string): Promise<{ levelId: string | null; schoolYearId: string | null; schoolYearStatus: 'draft' | 'active' | 'closed' | null; isActive: boolean } | null> {
    const result = await this.db.execute<{ level_id: string | null; school_year_id: string | null; school_year_status: 'draft' | 'active' | 'closed' | null; is_active: boolean }>(sql`
      SELECT c.level_id, c.school_year_id, sy.status AS school_year_status, c.is_active
      FROM classes c LEFT JOIN school_years sy ON sy.id = c.school_year_id
      WHERE c.id = ${id}::uuid LIMIT 1
    `);
    const row = rows(result)[0];
    return row ? { levelId: row.level_id, schoolYearId: row.school_year_id, schoolYearStatus: row.school_year_status, isActive: row.is_active } : null;
  }

  async isLessonSlotOccurrence(slotId: string, date: string): Promise<boolean> {
    const result = await this.db.execute<{ exists: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM schedules s
        INNER JOIN schedule_periods sp ON sp.id = s.schedule_period_id
        INNER JOIN classes c ON c.id = s.class_id
        INNER JOIN school_years sy ON sy.id = c.school_year_id AND sy.status = 'active'
        WHERE s.id = ${slotId}::uuid
          AND s.is_active = true
          AND sy.start_date <= ${date}::date AND sy.end_date >= ${date}::date
          AND sp.valid_from <= ${date}::date AND sp.valid_to >= ${date}::date
          AND s.day_of_week = EXTRACT(ISODOW FROM ${date}::date)::int
          AND (s.start_date IS NULL OR s.start_date <= ${date}::date)
          AND (s.end_date IS NULL OR s.end_date > ${date}::date)
          AND NOT EXISTS (
            SELECT 1 FROM schedule_exceptions se
            WHERE se.schedule_id = s.id AND se.exception_date = ${date}::date
          )
      ) AS exists
    `);
    return rows(result)[0]?.exists ?? false;
  }

  async hasValidatedTeacherAttendance(slotId: string, teacherId: string, date: string): Promise<boolean> {
    const result = await this.db.execute<{ exists: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM attendances_teacher at
        WHERE at.schedule_id = ${slotId}::uuid
          AND at.teacher_id = ${teacherId}::uuid
          AND at.date = ${date}::date
          AND at.status IN ('present', 'late')
          AND at.checked_in_at IS NOT NULL
          AND at.validation_status IN ('not_required', 'approved')
      ) AS exists
    `);
    return rows(result)[0]?.exists ?? false;
  }

  async ensureTeacherSubjectAssignment(teacherId: string, subjectId: string, classId: string): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO teacher_subject_assignments (teacher_id, subject_id, class_id)
      SELECT ${teacherId}::uuid, ${subjectId}::uuid, ${classId}::uuid
      WHERE NOT EXISTS (
        SELECT 1 FROM teacher_subject_assignments other
        WHERE other.subject_id = ${subjectId}::uuid AND other.class_id = ${classId}::uuid
      )
      ON CONFLICT (teacher_id, subject_id, class_id) DO NOTHING
    `);
  }

  async listScheduleAssignmentsForLevel(levelId: string): Promise<Array<{
    teacherId: string;
    teacherName: string;
    teacherMatricule: string | null;
    classId: string;
    subjectName: string;
  }>> {
    const result = await this.db.execute<{
      teacher_id: string;
      teacher_name: string;
      teacher_matricule: string | null;
      class_id: string;
      subject: string;
    }>(sql`
      SELECT DISTINCT s.teacher_id, u.name AS teacher_name, t.matricule AS teacher_matricule, s.class_id, s.subject
      FROM schedules s
      INNER JOIN classes c ON c.id = s.class_id
      INNER JOIN teachers t ON t.id = s.teacher_id
      INNER JOIN users u ON u.id = t.user_id
      WHERE c.level_id = ${levelId}::uuid
    `);
    return rows(result).map((row) => ({
      teacherId: row.teacher_id,
      teacherName: row.teacher_name,
      teacherMatricule: row.teacher_matricule,
      classId: row.class_id,
      subjectName: row.subject,
    }));
  }

  async hasTeacherSubjectAssignment(teacherId: string, subjectId: string, classId: string): Promise<boolean> {
    const result = await this.db.execute<{ exists: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM teacher_subject_assignments
        WHERE teacher_id = ${teacherId}::uuid AND subject_id = ${subjectId}::uuid AND class_id = ${classId}::uuid
        UNION ALL
        SELECT 1 FROM schedules
        WHERE teacher_id = ${teacherId}::uuid AND subject_id = ${subjectId}::uuid
          AND class_id = ${classId}::uuid AND is_active = true
      ) AS exists
    `);
    return rows(result)[0]?.exists ?? false;
  }

  async listTeacherScheduleSubjects(teacherId: string, classId: string): Promise<Array<{ subjectId: string | null; subjectName: string }>> {
    const result = await this.db.execute<{ subject_id: string | null; subject_name: string }>(sql`
      SELECT DISTINCT subject_id::text, subject AS subject_name FROM schedules
      WHERE teacher_id = ${teacherId}::uuid AND class_id = ${classId}::uuid AND is_active = true
    `);
    return rows(result).map((row) => ({ subjectId: row.subject_id, subjectName: row.subject_name }));
  }

  async listTeacherAssignedSubjectsForClass(teacherId: string, classId: string): Promise<SubjectItem[]> {
    const result = await this.db.execute<SubjectRow>(sql`
      SELECT s.id, s.level_id, l.name AS level_name, s.name, s.abbreviation, s.coefficient
      FROM teacher_subject_assignments tsa
      INNER JOIN subjects s ON s.id = tsa.subject_id
      INNER JOIN levels l ON l.id = s.level_id
      WHERE tsa.teacher_id = ${teacherId}::uuid
        AND tsa.class_id = ${classId}::uuid
      ORDER BY s.name
    `);
    return rows(result).map(mapSubject);
  }

  async createEvaluation(input: CreateEvaluationInput, teacherId: string): Promise<EvaluationItem> {
    const result = await this.db.execute<EvaluationRow>(sql`
      INSERT INTO evaluations (lesson_slot_id, subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label, evaluation_date)
      VALUES (${input.lessonSlotId ?? null}::uuid, ${input.subjectId}::uuid, ${input.classId}::uuid, ${input.gradingPeriodId}::uuid, ${teacherId}::uuid, ${input.type}::evaluation_type, ${input.coefficient}, ${input.label}, ${input.evaluationDate ?? null}::date)
      RETURNING id, lesson_slot_id, subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label, evaluation_date::text
    `);
    const row = rows(result)[0];
    if (!row) throw new Error('Failed to create evaluation');
    return mapEvaluation(row);
  }

  /** Note spontanée « sur 20 » : une évaluation d'un seul élève, avec le coefficient choisi. */
  async createSpontaneousEvaluation(input: SpontaneousScoreInput, teacherId: string): Promise<EvaluationItem> {
    return this.createEvaluation({
      lessonSlotId: input.lessonSlotId,
      subjectId: input.subjectId,
      classId: input.classId,
      gradingPeriodId: input.gradingPeriodId,
      type: 'spontaneous',
      coefficient: input.coefficient,
      label: 'Note spontanée',
      evaluationDate: input.evaluationDate,
    }, teacherId);
  }

  async createGradeAdjustment(input: {
    studentId: string; classId: string; subjectId: string; gradingPeriodId: string; teacherId: string;
    lessonSlotId: string; givenOn: string; points: number; reason: string; evaluationId: string | null;
  }): Promise<GradeAdjustmentItem> {
    const result = await this.db.execute<GradeAdjustmentRow>(sql`
      INSERT INTO grade_adjustments (student_id, class_id, subject_id, grading_period_id, teacher_id,
        lesson_slot_id, given_on, points, reason, applies_to, evaluation_id)
      VALUES (${input.studentId}::uuid, ${input.classId}::uuid, ${input.subjectId}::uuid,
        ${input.gradingPeriodId}::uuid, ${input.teacherId}::uuid, ${input.lessonSlotId}::uuid,
        ${input.givenOn}::date, ${input.points}, ${input.reason}, 'evaluation', ${input.evaluationId}::uuid)
      RETURNING ${GRADE_ADJUSTMENT_COLUMNS}
    `);
    const row = rows(result)[0];
    if (!row) throw new Error('Failed to create grade adjustment');
    return mapGradeAdjustment(row);
  }

  async findGradeAdjustment(id: string): Promise<GradeAdjustmentItem | null> {
    const result = await this.db.execute<GradeAdjustmentRow>(sql`
      SELECT ${GRADE_ADJUSTMENT_COLUMNS} FROM grade_adjustments WHERE id = ${id}::uuid FOR UPDATE
    `);
    const row = rows(result)[0];
    return row ? mapGradeAdjustment(row) : null;
  }

  async attachGradeAdjustment(id: string, evaluationId: string | null): Promise<GradeAdjustmentItem> {
    const result = await this.db.execute<GradeAdjustmentRow>(sql`
      UPDATE grade_adjustments SET evaluation_id = ${evaluationId}::uuid, updated_at = now()
      WHERE id = ${id}::uuid
      RETURNING ${GRADE_ADJUSTMENT_COLUMNS}
    `);
    const row = rows(result)[0];
    if (!row) throw new Error('Failed to attach grade adjustment');
    return mapGradeAdjustment(row);
  }

  async deleteGradeAdjustment(id: string): Promise<void> {
    await this.db.execute(sql`DELETE FROM grade_adjustments WHERE id = ${id}::uuid`);
  }

  /** « Prochain devoir » : le premier devoir programmé du prof, à la date du bonus ou après. */
  async findNextScheduledEvaluation(input: {
    teacherId: string; classId: string; subjectId: string; gradingPeriodId: string; fromDate: string;
  }): Promise<EvaluationItem | null> {
    const result = await this.db.execute<EvaluationRow>(sql`
      SELECT id, lesson_slot_id, subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label, evaluation_date::text
      FROM evaluations
      WHERE teacher_id = ${input.teacherId}::uuid AND class_id = ${input.classId}::uuid
        AND subject_id = ${input.subjectId}::uuid AND grading_period_id = ${input.gradingPeriodId}::uuid
        AND type = 'scheduled' AND evaluation_date >= ${input.fromDate}::date
      ORDER BY evaluation_date, created_at, id
      LIMIT 1
    `);
    const row = rows(result)[0];
    return row ? mapEvaluation(row) : null;
  }

  /** Un nouveau devoir reçoit les bonus / malus « prochain devoir » donnés jusqu'à sa date. */
  async attachPendingAdjustmentsToEvaluation(evaluation: EvaluationItem): Promise<GradeAdjustmentItem[]> {
    if (evaluation.type !== 'scheduled' || !evaluation.evaluationDate) return [];
    const result = await this.db.execute<GradeAdjustmentRow>(sql`
      UPDATE grade_adjustments SET evaluation_id = ${evaluation.id}::uuid, updated_at = now()
      WHERE teacher_id = ${evaluation.teacherId}::uuid AND class_id = ${evaluation.classId}::uuid
        AND subject_id = ${evaluation.subjectId}::uuid AND grading_period_id = ${evaluation.gradingPeriodId}::uuid
        AND applies_to = 'evaluation' AND evaluation_id IS NULL
        AND given_on <= ${evaluation.evaluationDate}::date
      RETURNING ${GRADE_ADJUSTMENT_COLUMNS}
    `);
    return rows(result).map(mapGradeAdjustment);
  }

  /** Bonus / malus d'un élève sur une période, pour le calcul de ses moyennes. */
  async listStudentPeriodAdjustments(studentId: string, gradingPeriodId: string): Promise<GradeAdjustmentItem[]> {
    const result = await this.db.execute<GradeAdjustmentRow>(sql`
      SELECT ${GRADE_ADJUSTMENT_COLUMNS} FROM grade_adjustments
      WHERE student_id = ${studentId}::uuid AND grading_period_id = ${gradingPeriodId}::uuid
      ORDER BY given_on, created_at, id
    `);
    return rows(result).map(mapGradeAdjustment);
  }

  /** Bonus / malus d'une classe et d'une période donnés par le professeur (espace de notation). */
  async listTeacherGradeAdjustments(teacherId: string, classId: string, gradingPeriodId: string): Promise<GradeAdjustmentItem[]> {
    const result = await this.db.execute<GradeAdjustmentRow>(sql`
      SELECT ${GRADE_ADJUSTMENT_COLUMNS} FROM grade_adjustments
      WHERE teacher_id = ${teacherId}::uuid AND class_id = ${classId}::uuid
        AND grading_period_id = ${gradingPeriodId}::uuid
      ORDER BY given_on DESC, created_at DESC, id
    `);
    return rows(result).map(mapGradeAdjustment);
  }

  /** Élèves dont un bonus / malus attend encore un devoir : la validation de la matière est bloquée. */
  async listPendingAdjustmentStudents(classId: string, subjectId: string, gradingPeriodId: string): Promise<string[]> {
    const result = await this.db.execute<{ student_name: string }>(sql`
      SELECT DISTINCT format_person_name(st.first_name, st.last_name) AS student_name
      FROM grade_adjustments ga
      INNER JOIN students st ON st.id = ga.student_id
      INNER JOIN classes c ON c.id = ga.class_id
      WHERE ga.class_id = ${classId}::uuid AND ga.subject_id = ${subjectId}::uuid
        AND ga.grading_period_id = ${gradingPeriodId}::uuid
        AND ga.applies_to = 'evaluation' AND ga.evaluation_id IS NULL
        AND ${confirmedSchoolStudent(sql`st.id`, sql`c.school_year_id`, sql`c.id`)}
        AND ${studentInGradingPeriod(sql`st.id`, sql`c.id`, sql`ga.grading_period_id`)}
      ORDER BY student_name
    `);
    return rows(result).map((row) => row.student_name);
  }

  /** Élèves dont la moyenne de la matière dépend d'une note ou d'un bonus / malus de la période. */
  async listSubjectPeriodStudentIds(classId: string, subjectId: string, gradingPeriodId: string): Promise<string[]> {
    const result = await this.db.execute<{ student_id: string }>(sql`
      SELECT eg.student_id::text
      FROM evaluation_grades eg
      INNER JOIN evaluations e ON e.id = eg.evaluation_id
      WHERE e.class_id = ${classId}::uuid AND e.subject_id = ${subjectId}::uuid
        AND e.grading_period_id = ${gradingPeriodId}::uuid
        AND ${studentInGradingPeriod(sql`eg.student_id`, sql`e.class_id`, sql`e.grading_period_id`)}
      UNION
      SELECT ga.student_id::text
      FROM grade_adjustments ga
      WHERE ga.class_id = ${classId}::uuid AND ga.subject_id = ${subjectId}::uuid
        AND ga.grading_period_id = ${gradingPeriodId}::uuid
        AND ${studentInGradingPeriod(sql`ga.student_id`, sql`ga.class_id`, sql`ga.grading_period_id`)}
    `);
    return rows(result).map((row) => row.student_id);
  }

  async updateEvaluation(
    id: string,
    input: { label: string; coefficient: number; evaluationDate: string | null; lessonSlotId: string | null }
  ): Promise<EvaluationItem> {
    const result = await this.db.execute<EvaluationRow>(sql`
      UPDATE evaluations
      SET label = ${input.label}, coefficient = ${input.coefficient},
          evaluation_date = ${input.evaluationDate}::date, lesson_slot_id = ${input.lessonSlotId}::uuid,
          updated_at = now()
      WHERE id = ${id}::uuid
      RETURNING id, lesson_slot_id, subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label, evaluation_date::text
    `);
    const row = rows(result)[0];
    if (!row) throw new Error('Failed to update evaluation');
    return mapEvaluation(row);
  }

  async listEvaluationGrades(evaluationId: string): Promise<Array<{ studentId: string; score: number; maxScore: number }>> {
    const result = await this.db.execute<{ student_id: string; score: string; max_score: string }>(sql`
      SELECT student_id::text, score::text, max_score::text FROM evaluation_grades
      WHERE evaluation_id = ${evaluationId}::uuid ORDER BY student_id
    `);
    return rows(result).map((row) => ({ studentId: row.student_id, score: decimal(row.score), maxScore: decimal(row.max_score) }));
  }

  /** Moyennes par matière enregistrées (recalculées à chaque note) des élèves confirmés de la classe. */
  async listClassSubjectAverages(classId: string, gradingPeriodId: string): Promise<Array<{ studentId: string; subjectId: string; average: number }>> {
    const result = await this.db.execute<{ student_id: string; subject_id: string; average: string }>(sql`
      SELECT spa.student_id::text, spa.subject_id::text, spa.average::text
      FROM student_period_averages spa
      INNER JOIN classes c ON c.id = ${classId}::uuid
      WHERE spa.grading_period_id = ${gradingPeriodId}::uuid AND spa.subject_id IS NOT NULL
        AND ${confirmedSchoolStudent(sql`spa.student_id`, sql`c.school_year_id`, sql`c.id`)}
        AND ${studentInGradingPeriod(sql`spa.student_id`, sql`c.id`, sql`spa.grading_period_id`)}
    `);
    return rows(result).map((row) => ({ studentId: row.student_id, subjectId: row.subject_id, average: decimal(row.average) }));
  }

  /** Les notes partent avec l'évaluation (ON DELETE CASCADE) ; le journal, sans clé étrangère, reste intact (0109). */
  /** Bonus / malus rattachés à un devoir : ils redeviennent « en attente » quand il est supprimé (ON DELETE SET NULL, 0110). */
  async listEvaluationAdjustments(evaluationId: string): Promise<Array<{ id: string; studentId: string; points: number }>> {
    const result = await this.db.execute<{ id: string; student_id: string; points: string }>(sql`
      SELECT id::text, student_id::text, points::text FROM grade_adjustments
      WHERE evaluation_id = ${evaluationId}::uuid ORDER BY id
    `);
    return rows(result).map((row) => ({ id: row.id, studentId: row.student_id, points: decimal(row.points) }));
  }

  async deleteEvaluation(id: string): Promise<void> {
    await this.db.execute(sql`DELETE FROM evaluations WHERE id = ${id}::uuid`);
  }

  async findEvaluation(id: string): Promise<EvaluationItem | null> {
    const result = await this.db.execute<EvaluationRow>(sql`
      SELECT id, lesson_slot_id, subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label, evaluation_date::text
      FROM evaluations WHERE id = ${id}::uuid LIMIT 1
    `);
    const row = rows(result)[0];
    return row ? mapEvaluation(row) : null;
  }

  // ── Notifications parents (outbox partagée, même transaction que l'action) ──

  /** « Évaluation prévue / déplacée » : devoir programmé daté d'aujourd'hui ou plus tard. */
  async enqueueEvaluationPlanned(evaluation: EvaluationItem, moved: boolean): Promise<void> {
    if (evaluation.type !== 'scheduled' || !evaluation.evaluationDate) return;
    if (evaluation.evaluationDate < todayInBusinessTimezone()) {
      await cancelParentFeedItem(this.db, { type: 'evaluation.planifiee', itemId: evaluation.id });
      return;
    }
    const subject = await this.findSubject(evaluation.subjectId);
    await enqueueParentFeed(this.db, {
      type: 'evaluation.planifiee',
      itemId: evaluation.id,
      studentIds: await listClassStudentIdsForFeed(this.db, evaluation.classId, evaluation.gradingPeriodId),
      payload: { subjectName: subject?.name ?? 'Évaluation', date: evaluation.evaluationDate, moved },
    });
  }

  async cancelEvaluationFeed(evaluationId: string): Promise<void> {
    await cancelParentFeedItem(this.db, { type: 'evaluation.planifiee', itemId: evaluationId });
    await cancelParentFeedItem(this.db, { type: 'notes.disponibles', itemId: evaluationId });
  }

  /**
   * « Nouvelle note disponible » : la saisie du devoir est terminée, c'est-à-dire que chaque élève
   * inscrit a une note ou un statut Absent/Dispensé. C'est la règle qui rend le devoir visible au
   * portail parent (parent-portal.repository, F2-U3-02). Annoncé une seule fois par devoir.
   */
  async enqueueGradesAvailableIfComplete(evaluation: EvaluationItem): Promise<void> {
    if (evaluation.type !== 'scheduled') return;
    const result = await this.db.execute<{ expected: number; missing: number }>(sql`
      SELECT COUNT(*)::int AS expected,
        COUNT(*) FILTER (WHERE NOT EXISTS (
          SELECT 1 FROM evaluation_grades g WHERE g.evaluation_id = ${evaluation.id}::uuid AND g.student_id = s.id
        ) AND NOT EXISTS (
          SELECT 1 FROM evaluation_grade_statuses gs WHERE gs.evaluation_id = ${evaluation.id}::uuid AND gs.student_id = s.id
        ))::int AS missing
      FROM students s
      INNER JOIN classes c ON c.id = ${evaluation.classId}::uuid
      WHERE s.is_active = true AND s.lifecycle_status = 'active'
        AND ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
        AND ${studentInGradingPeriod(sql`s.id`, sql`c.id`, sql`${evaluation.gradingPeriodId}::uuid`)}
    `);
    const counts = rows(result)[0];
    if (!counts || counts.expected === 0 || counts.missing > 0) return;
    const subject = await this.findSubject(evaluation.subjectId);
    await enqueueParentFeed(this.db, {
      type: 'notes.disponibles',
      itemId: evaluation.id,
      studentIds: await listClassStudentIdsForFeed(this.db, evaluation.classId, evaluation.gradingPeriodId),
      payload: { subjectName: subject?.name ?? 'Évaluation', date: evaluation.evaluationDate },
      onlyIfNew: true,
    });
  }

  async studentBelongsToClass(studentId: string, classId: string): Promise<boolean> {
    const result = await this.db.execute<{ exists: boolean }>(sql`
      SELECT ${confirmedSchoolStudent(sql`${studentId}::uuid`, sql`c.school_year_id`, sql`c.id`)} AS exists
      FROM classes c WHERE c.id = ${classId}::uuid
    `);
    return rows(result)[0]?.exists ?? false;
  }

  async studentIsInPeriod(studentId: string, classId: string, gradingPeriodId: string): Promise<boolean> {
    const result = await this.db.execute<{ exists: boolean }>(sql`
      SELECT ${studentInGradingPeriod(sql`${studentId}::uuid`, sql`${classId}::uuid`, sql`${gradingPeriodId}::uuid`)} AS exists
    `);
    return rows(result)[0]?.exists ?? false;
  }

  async findGrade(evaluationId: string, studentId: string): Promise<{ score: number; maxScore: number; comment: string | null } | null> {
    const result = await this.db.execute<{ score: string; max_score: string; comment: string | null }>(sql`
      SELECT score::text, max_score::text, comment FROM evaluation_grades
      WHERE evaluation_id = ${evaluationId}::uuid AND student_id = ${studentId}::uuid FOR UPDATE
    `);
    const row = rows(result)[0];
    return row ? { score: Number(row.score), maxScore: Number(row.max_score), comment: row.comment } : null;
  }

  async activeCorrectionClaimId(classId: string, subjectId: string, gradingPeriodId: string): Promise<string | null> {
    const result = await this.db.execute<{ id: string }>(sql`
      SELECT id::text FROM report_card_claims
      WHERE class_id = ${classId}::uuid AND subject_id = ${subjectId}::uuid
        AND grading_period_id = ${gradingPeriodId}::uuid AND status = 'approved'
      LIMIT 1
    `);
    return rows(result)[0]?.id ?? null;
  }

  async listCorrectionStatuses(classId: string, gradingPeriodId: string): Promise<Array<{ subjectId: string; status: string }>> {
    const result = await this.db.execute<{ subject_id: string; status: string }>(sql`
      SELECT DISTINCT ON (subject_id) subject_id::text, status FROM report_card_claims
      WHERE class_id = ${classId}::uuid AND grading_period_id = ${gradingPeriodId}::uuid
        AND status IN ('open', 'pending_exceptional_authorization', 'approved', 'corrected', 'regenerated')
        AND closed_at IS NULL
      ORDER BY subject_id, created_at DESC, id DESC
    `);
    return rows(result).map((row) => ({ subjectId: row.subject_id, status: row.status }));
  }

  private claimSelect(teacherId: string, where: ReturnType<typeof sql>) {
    return sql`
      SELECT r.id::text, r.class_id::text, c.name AS class_name, r.subject_id::text, s.name AS subject_name,
        r.grading_period_id::text, gp.label AS period_label, r.student_id::text,
        CASE WHEN st.id IS NULL THEN NULL ELSE format_person_name(st.first_name, st.last_name) END AS student_name,
        r.reason, r.created_at::text, requester.name AS requested_by_name, r.decision_reason,
        r.decided_at::text, r.phase
      FROM report_card_claims r
      JOIN teacher_subject_assignments tsa ON tsa.class_id = r.class_id AND tsa.subject_id = r.subject_id
        AND tsa.teacher_id = ${teacherId}::uuid
      JOIN classes c ON c.id = r.class_id
      JOIN subjects s ON s.id = r.subject_id
      JOIN grading_periods gp ON gp.id = r.grading_period_id
      LEFT JOIN students st ON st.id = r.student_id
      LEFT JOIN users requester ON requester.id = r.requested_by_user_id
      WHERE ${where}
      ORDER BY r.decided_at ASC NULLS LAST, r.created_at ASC`;
  }

  private toTeacherClaim(row: {
    id: string; class_id: string; class_name: string; subject_id: string; subject_name: string;
    grading_period_id: string; period_label: string; student_id: string | null; student_name: string | null;
    reason: string; created_at: string; requested_by_name: string | null; decision_reason: string | null;
    decided_at: string | null; phase: string | null;
  }): TeacherClaimItem {
    return {
      id: row.id, classId: row.class_id, className: row.class_name, subjectId: row.subject_id,
      subjectName: row.subject_name, gradingPeriodId: row.grading_period_id, periodLabel: row.period_label,
      studentId: row.student_id, studentName: row.student_name, reason: row.reason, createdAt: row.created_at,
      requestedByName: row.requested_by_name, decisionReason: row.decision_reason,
      decidedAt: row.decided_at, phase: row.phase,
    };
  }

  /** Réclamations confiées au professeur (matière rouverte, en attente de sa réponse). */
  async listTeacherClaims(teacherId: string): Promise<TeacherClaimItem[]> {
    const result = await this.db.execute<Parameters<AcademicGradingRepository['toTeacherClaim']>[0]>(
      this.claimSelect(teacherId, sql`r.status = 'approved'`));
    return rows(result).map((row) => this.toTeacherClaim(row));
  }

  async findTeacherClaim(teacherId: string, claimId: string): Promise<TeacherClaimItem | null> {
    const result = await this.db.execute<Parameters<AcademicGradingRepository['toTeacherClaim']>[0]>(
      this.claimSelect(teacherId, sql`r.id = ${claimId}::uuid`));
    const row = rows(result)[0];
    return row ? this.toTeacherClaim(row) : null;
  }

  /** Évaluations de la matière sur la période, avec la note de l'élève visé (s'il y en a un). */
  async listClaimEvaluations(claim: { classId: string; subjectId: string; gradingPeriodId: string; studentId: string | null }): Promise<TeacherClaimEvaluation[]> {
    const result = await this.db.execute<{
      id: string; label: string; type: string; evaluation_date: string | null; coefficient: string;
      score: string | null; max_score: string | null; comment: string | null; graded_count: number; class_average: string | null;
    }>(sql`
      SELECT e.id::text, e.label, e.type::text, e.evaluation_date::text, e.coefficient::text,
        g.score::text, g.max_score::text, g.comment,
        (SELECT count(*)::int FROM evaluation_grades x WHERE x.evaluation_id = e.id) AS graded_count,
        (SELECT round(avg(x.score / NULLIF(x.max_score, 0) * 20), 2)::text FROM evaluation_grades x WHERE x.evaluation_id = e.id) AS class_average
      FROM evaluations e
      LEFT JOIN evaluation_grades g ON g.evaluation_id = e.id AND g.student_id = ${claim.studentId}::uuid
      WHERE e.class_id = ${claim.classId}::uuid AND e.subject_id = ${claim.subjectId}::uuid
        AND e.grading_period_id = ${claim.gradingPeriodId}::uuid
      ORDER BY e.evaluation_date NULLS LAST, e.created_at, e.id
    `);
    return rows(result).map((row) => ({
      id: row.id, label: row.label, type: row.type, evaluationDate: row.evaluation_date,
      coefficient: Number(row.coefficient), score: row.score === null ? null : Number(row.score),
      maxScore: row.max_score === null ? null : Number(row.max_score), comment: row.comment,
      gradedCount: row.graded_count, classAverage: row.class_average === null ? null : Number(row.class_average),
    }));
  }

  /** Bonus / malus de l'élève visé dans la matière et la période. */
  async listClaimAdjustments(claim: { classId: string; subjectId: string; gradingPeriodId: string; studentId: string | null }): Promise<TeacherClaimAdjustment[]> {
    if (!claim.studentId) return [];
    const result = await this.db.execute<{ id: string; points: string; reason: string; applies_to: string; evaluation_id: string | null }>(sql`
      SELECT id::text, points::text, reason, applies_to, evaluation_id::text
      FROM grade_adjustments
      WHERE student_id = ${claim.studentId}::uuid AND class_id = ${claim.classId}::uuid
        AND subject_id = ${claim.subjectId}::uuid AND grading_period_id = ${claim.gradingPeriodId}::uuid
      ORDER BY given_on, created_at
    `);
    return rows(result).map((row) => ({
      id: row.id, points: Number(row.points), reason: row.reason, appliesTo: row.applies_to, evaluationId: row.evaluation_id,
    }));
  }

  async findClaimForResponse(claimId: string): Promise<{ id: string; classId: string; subjectId: string; gradingPeriodId: string; status: string } | null> {
    const result = await this.db.execute<{ id: string; class_id: string; subject_id: string; grading_period_id: string; status: string }>(sql`
      SELECT id::text, class_id::text, subject_id::text, grading_period_id::text, status
      FROM report_card_claims WHERE id = ${claimId}::uuid FOR UPDATE
    `);
    const row = rows(result)[0];
    return row ? { id: row.id, classId: row.class_id, subjectId: row.subject_id, gradingPeriodId: row.grading_period_id, status: row.status } : null;
  }

  async recordClaimResponse(input: { claimId: string; userId: string; outcome: 'corrected' | 'grade_maintained'; comment: string | null }): Promise<void> {
    await this.db.execute(sql`
      WITH changed AS (
        UPDATE report_card_claims SET teacher_outcome = ${input.outcome}, teacher_response = ${input.comment},
          teacher_responded_at = now()
        WHERE id = ${input.claimId}::uuid AND status = 'approved'
        RETURNING id, class_id, subject_id, grading_period_id
      )
      INSERT INTO academic_change_audit (actor_user_id, class_id, subject_id, grading_period_id,
        claim_id, operation, old_value, new_value)
      SELECT ${input.userId}::uuid, class_id, subject_id, grading_period_id, id, 'teacher_responded', NULL,
        jsonb_build_object('outcome', ${input.outcome}::text, 'comment', ${input.comment}::text) FROM changed
    `);
  }

  async markClaimCorrected(claimId: string, userId: string): Promise<void> {
    await this.db.execute(sql`
      WITH changed AS (
        UPDATE report_card_claims SET status = 'corrected', revalidated_at = now()
        WHERE id = ${claimId}::uuid AND status = 'approved'
        RETURNING id, class_id, subject_id, grading_period_id
      )
      INSERT INTO academic_change_audit (actor_user_id, class_id, subject_id, grading_period_id,
        claim_id, operation, old_value, new_value)
      SELECT ${userId}::uuid, class_id, subject_id, grading_period_id, id,
        'claim_corrected', '"approved"'::jsonb, '"corrected"'::jsonb FROM changed
    `);
  }

  async appendAudit(input: {
    actorUserId: string; classId: string; subjectId: string; gradingPeriodId: string;
    evaluationId?: string | null; studentId?: string; claimId?: string | null;
    operation: string; oldValue: unknown; newValue: unknown;
  }): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO academic_change_audit (actor_user_id, class_id, subject_id, grading_period_id,
        evaluation_id, student_id, claim_id, operation, old_value, new_value)
      VALUES (${input.actorUserId}::uuid, ${input.classId}::uuid, ${input.subjectId}::uuid,
        ${input.gradingPeriodId}::uuid, ${input.evaluationId ?? null}::uuid,
        ${input.studentId ?? null}::uuid, ${input.claimId ?? null}::uuid, ${input.operation},
        ${JSON.stringify(input.oldValue)}::jsonb, ${JSON.stringify(input.newValue)}::jsonb)
    `);
  }

  /**
   * Audit F-T7-32 : barème porté par l'évaluation. Verrouille la ligne de l'évaluation et fixe son
   * barème à la première note ; si la note saisie est (ou serait) la seule de l'évaluation, son
   * barème peut encore changer. Une évaluation historique mixte n'est jamais contrainte.
   * `ok: false` : la note n'est pas sur le barème de l'évaluation (`maxScore`).
   */
  async lockEvaluationScale(
    evaluationId: string,
    studentId: string,
    maxScore: number
  ): Promise<{ ok: boolean; maxScore: number | null }> {
    const result = await this.db.execute<{ max_score: string | null; mixed_scale: boolean }>(sql`
      UPDATE evaluations e
      SET max_score = CASE
        WHEN e.mixed_scale THEN e.max_score
        WHEN NOT EXISTS (
          SELECT 1 FROM evaluation_grades eg
          WHERE eg.evaluation_id = e.id AND eg.student_id <> ${studentId}::uuid
        ) THEN ${maxScore}::numeric
        ELSE COALESCE(e.max_score, ${maxScore}::numeric)
      END
      WHERE e.id = ${evaluationId}::uuid
      RETURNING e.max_score::text, e.mixed_scale
    `);
    const row = rows(result)[0];
    if (!row || row.mixed_scale || row.max_score === null) {
      return { ok: true, maxScore: row?.max_score === null || !row ? null : Number(row.max_score) };
    }
    const fixed = Number(row.max_score);
    return { ok: Math.abs(fixed - maxScore) < 0.0005, maxScore: fixed };
  }

  async upsertGrade(evaluationId: string, input: UpsertEvaluationGradeInput) {
    if (input.score === null) {
      await this.db.execute(sql`DELETE FROM evaluation_grades WHERE evaluation_id = ${evaluationId}::uuid AND student_id = ${input.studentId}::uuid`);
      // Le statut (absent / dispensé) remplace la note ; sans statut, l'élève redevient « à saisir ».
      if (input.status) {
        await this.db.execute(sql`
          INSERT INTO evaluation_grade_statuses (evaluation_id, student_id, status)
          VALUES (${evaluationId}::uuid, ${input.studentId}::uuid, ${input.status})
          ON CONFLICT (evaluation_id, student_id) DO UPDATE SET status = EXCLUDED.status, updated_at = now()
        `);
      } else {
        await this.db.execute(sql`DELETE FROM evaluation_grade_statuses WHERE evaluation_id = ${evaluationId}::uuid AND student_id = ${input.studentId}::uuid`);
      }
      return null;
    }
    await this.db.execute(sql`DELETE FROM evaluation_grade_statuses WHERE evaluation_id = ${evaluationId}::uuid AND student_id = ${input.studentId}::uuid`);
    const result = await this.db.execute<{
      id: string; evaluation_id: string; student_id: string; score: string | number;
      max_score: string | number; comment: string | null;
    }>(sql`
      INSERT INTO evaluation_grades (evaluation_id, student_id, score, max_score, comment)
      VALUES (${evaluationId}::uuid, ${input.studentId}::uuid, ${input.score}, ${input.maxScore}, ${input.comment ?? null})
      ON CONFLICT (evaluation_id, student_id) DO UPDATE
      SET score = EXCLUDED.score, max_score = EXCLUDED.max_score, comment = EXCLUDED.comment, updated_at = now()
      RETURNING id, evaluation_id, student_id, score, max_score, comment
    `);
    const row = rows(result)[0];
    if (!row) throw new Error('Failed to save grade');
    return { id: row.id, evaluationId: row.evaluation_id, studentId: row.student_id, score: decimal(row.score), maxScore: decimal(row.max_score), comment: row.comment };
  }

  async deleteAverage(studentId: string, gradingPeriodId: string, subjectId: string | null): Promise<void> {
    await this.db.execute(sql`
      DELETE FROM student_period_averages WHERE student_id = ${studentId}::uuid
        AND grading_period_id = ${gradingPeriodId}::uuid
        AND subject_id IS NOT DISTINCT FROM ${subjectId}::uuid
    `);
  }

  async listStudentPeriodGrades(studentId: string, gradingPeriodId: string): Promise<Array<{
    evaluationId: string; subjectId: string; subjectCoefficient: number; score: number; maxScore: number; coefficient: number;
  }>> {
    const result = await this.db.execute<{
      evaluation_id: string; subject_id: string; subject_coefficient: string | number; score: string | number;
      max_score: string | number; evaluation_coefficient: string | number;
    }>(sql`
      SELECT e.id::text AS evaluation_id, e.subject_id, s.coefficient AS subject_coefficient, eg.score, eg.max_score,
             e.coefficient AS evaluation_coefficient
      FROM evaluation_grades eg
      INNER JOIN evaluations e ON e.id = eg.evaluation_id
      INNER JOIN classes c ON c.id = e.class_id
      INNER JOIN grading_periods gp ON gp.id = e.grading_period_id AND gp.school_year_id = c.school_year_id
      INNER JOIN subjects s ON s.id = e.subject_id
      WHERE eg.student_id = ${studentId}::uuid AND e.grading_period_id = ${gradingPeriodId}::uuid
        AND ${confirmedSchoolStudent(sql`eg.student_id`, sql`c.school_year_id`, sql`c.id`)}
      ORDER BY e.subject_id, e.created_at
    `);
    return rows(result).map((row) => ({
      evaluationId: row.evaluation_id,
      subjectId: row.subject_id,
      subjectCoefficient: decimal(row.subject_coefficient),
      score: decimal(row.score),
      maxScore: decimal(row.max_score),
      coefficient: decimal(row.evaluation_coefficient),
    }));
  }

  async upsertAverage(studentId: string, gradingPeriodId: string, subjectId: string | null, average: number): Promise<void> {
    if (subjectId) {
      await this.db.execute(sql`
        INSERT INTO student_period_averages (student_id, subject_id, grading_period_id, average, computed_at)
        VALUES (${studentId}::uuid, ${subjectId}::uuid, ${gradingPeriodId}::uuid, ${average}, now())
        ON CONFLICT (student_id, subject_id, grading_period_id) WHERE subject_id IS NOT NULL
        DO UPDATE SET average = EXCLUDED.average, rank = NULL, computed_at = now()
      `);
      return;
    }

    await this.db.execute(sql`
      INSERT INTO student_period_averages (student_id, subject_id, grading_period_id, average, computed_at)
      VALUES (${studentId}::uuid, NULL, ${gradingPeriodId}::uuid, ${average}, now())
      ON CONFLICT (student_id, grading_period_id) WHERE subject_id IS NULL
      DO UPDATE SET average = EXCLUDED.average, rank = NULL, computed_at = now()
    `);
  }

  async findConductForAverage(studentId: string, gradingPeriodId: string): Promise<{ note: number; coefficient: number } | null> {
    const result = await this.db.execute<{ note: string; coefficient: string }>(sql`
      SELECT cg.note::text, sy.conduct_coefficient::text AS coefficient
      FROM conduct_grades cg
      INNER JOIN grading_periods gp ON gp.id = cg.grading_period_id
      INNER JOIN school_years sy ON sy.id = gp.school_year_id
      WHERE cg.student_id = ${studentId}::uuid AND cg.grading_period_id = ${gradingPeriodId}::uuid
      LIMIT 1
    `);
    const row = rows(result)[0];
    return row ? { note: Number(row.note), coefficient: Number(row.coefficient) } : null;
  }

  async upsertCompletion(input: CompletionInput) {
    const result = await this.db.execute<{
      id: string; class_id: string; subject_id: string; grading_period_id: string;
      status: 'in_progress' | 'completed'; completed_at: Date | string | null;
    }>(sql`
      INSERT INTO class_subject_completion (class_id, subject_id, grading_period_id, status, completed_at)
      VALUES (${input.classId}::uuid, ${input.subjectId}::uuid, ${input.gradingPeriodId}::uuid,
              ${input.status}::class_subject_completion_status,
              CASE WHEN ${input.status} = 'completed' THEN now() ELSE NULL END)
      ON CONFLICT (class_id, subject_id, grading_period_id) DO UPDATE
      SET status = EXCLUDED.status,
          no_evaluation = false,
          completed_at = CASE WHEN EXCLUDED.status = 'completed' THEN COALESCE(class_subject_completion.completed_at, now()) ELSE NULL END,
          updated_at = now()
      RETURNING id, class_id, subject_id, grading_period_id, status, completed_at
    `);
    const row = rows(result)[0];
    if (!row) throw new Error('Failed to save completion status');
    return { ...row, completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null };
  }

  /** Évaluations (toutes natures) et bonus / malus de la matière : une matière « sans évaluation » n'en a aucun. */
  async countSubjectNotes(classId: string, subjectId: string, gradingPeriodId: string): Promise<number> {
    const result = await this.db.execute<{ total: number }>(sql`
      SELECT ((SELECT count(*) FROM evaluations WHERE class_id = ${classId}::uuid AND subject_id = ${subjectId}::uuid
                 AND grading_period_id = ${gradingPeriodId}::uuid)
            + (SELECT count(*) FROM grade_adjustments WHERE class_id = ${classId}::uuid AND subject_id = ${subjectId}::uuid
                 AND grading_period_id = ${gradingPeriodId}::uuid))::int AS total
    `);
    return rows(result)[0]?.total ?? 0;
  }

  async declareSubjectWithoutEvaluation(input: CompletionInput) {
    const result = await this.db.execute<{
      id: string; class_id: string; subject_id: string; grading_period_id: string;
      status: 'in_progress' | 'completed'; completed_at: Date | string | null;
    }>(sql`
      INSERT INTO class_subject_completion (class_id, subject_id, grading_period_id, status, completed_at, no_evaluation)
      VALUES (${input.classId}::uuid, ${input.subjectId}::uuid, ${input.gradingPeriodId}::uuid, 'completed', now(), true)
      ON CONFLICT (class_id, subject_id, grading_period_id) DO UPDATE
      SET status = 'completed', completed_at = COALESCE(class_subject_completion.completed_at, now()),
          no_evaluation = true, updated_at = now()
      RETURNING id, class_id, subject_id, grading_period_id, status, completed_at
    `);
    return rows(result)[0]!;
  }

  async getSubjectCompletion(classId: string, subjectId: string, gradingPeriodId: string): Promise<{
    status: 'in_progress' | 'completed';
  } | null> {
    const result = await this.db.execute<{ status: 'in_progress' | 'completed' }>(sql`
      SELECT status
      FROM class_subject_completion
      WHERE class_id = ${classId}::uuid
        AND subject_id = ${subjectId}::uuid
        AND grading_period_id = ${gradingPeriodId}::uuid
      LIMIT 1
    `);
    return rows(result)[0] ?? null;
  }

  async countMissingScheduledGrades(
    teacherId: string,
    classId: string,
    subjectId: string,
    gradingPeriodId: string
  ): Promise<number> {
    const result = await this.db.execute<{ missing_count: string }>(sql`
      SELECT COUNT(*)::text AS missing_count
      FROM evaluations e
      INNER JOIN classes c ON c.id = e.class_id
      CROSS JOIN students s
      LEFT JOIN evaluation_grades eg
        ON eg.evaluation_id = e.id AND eg.student_id = s.id
      WHERE e.teacher_id = ${teacherId}::uuid
        AND e.class_id = ${classId}::uuid
        AND e.subject_id = ${subjectId}::uuid
        AND e.grading_period_id = ${gradingPeriodId}::uuid
        AND e.type = 'scheduled'
        AND ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
        AND ${studentInGradingPeriod(sql`s.id`, sql`c.id`, sql`e.grading_period_id`)}
        AND eg.id IS NULL
        AND NOT EXISTS (SELECT 1 FROM evaluation_grade_statuses gs WHERE gs.evaluation_id = e.id AND gs.student_id = s.id)
    `);
    return Number(rows(result)[0]?.missing_count ?? 0);
  }

  async countScheduledEvaluations(
    teacherId: string,
    classId: string,
    subjectId: string,
    gradingPeriodId: string
  ): Promise<number> {
    const result = await this.db.execute<{ evaluation_count: string }>(sql`
      SELECT COUNT(*)::text AS evaluation_count
      FROM evaluations
      WHERE teacher_id = ${teacherId}::uuid
        AND class_id = ${classId}::uuid
        AND subject_id = ${subjectId}::uuid
        AND grading_period_id = ${gradingPeriodId}::uuid
        AND type = 'scheduled'
    `);
    return Number(rows(result)[0]?.evaluation_count ?? 0);
  }

  async getScheduledGradeProgress(teacherId: string, classId: string, gradingPeriodId: string): Promise<Array<{
    subjectId: string; evaluationCount: number; expectedGrades: number; enteredGrades: number;
  }>> {
    const result = await this.db.execute<{
      subject_id: string; evaluation_count: string; expected_grades: string; entered_grades: string;
    }>(sql`
      WITH eligible_students AS (
        SELECT s.id FROM students s
        INNER JOIN classes c ON c.id = ${classId}::uuid
        WHERE ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
          AND ${studentInGradingPeriod(sql`s.id`, sql`c.id`, sql`${gradingPeriodId}::uuid`)}
      ), scheduled AS (
        SELECT e.id, e.subject_id FROM evaluations e
        WHERE e.teacher_id = ${teacherId}::uuid AND e.class_id = ${classId}::uuid
          AND e.grading_period_id = ${gradingPeriodId}::uuid AND e.type = 'scheduled'
      )
      SELECT e.subject_id::text AS subject_id,
             COUNT(DISTINCT e.id)::text AS evaluation_count,
             COUNT(s.id)::text AS expected_grades,
             COUNT(eg.id)::text AS entered_grades
      FROM scheduled e
      LEFT JOIN eligible_students s ON true
      LEFT JOIN (
        SELECT evaluation_id, student_id, id FROM evaluation_grades
        UNION ALL
        SELECT evaluation_id, student_id, id FROM evaluation_grade_statuses
      ) eg ON eg.evaluation_id = e.id AND eg.student_id = s.id
      GROUP BY e.subject_id
    `);
    return rows(result).map((row) => ({
      subjectId: row.subject_id,
      evaluationCount: Number(row.evaluation_count),
      expectedGrades: Number(row.expected_grades),
      enteredGrades: Number(row.entered_grades),
    }));
  }

  async getCompletion(classId: string, gradingPeriodId: string) {
    const result = await this.db.execute<{
      subject_id: string; subject_name: string; subject_coefficient: string | number;
      teacher_id: string | null; teacher_name: string | null; teacher_matricule: string | null;
      status: 'in_progress' | 'completed'; completed_at: Date | string | null;
      calculation_started: boolean; no_evaluation: boolean; evaluation_count: number;
    }>(sql`
      SELECT s.id AS subject_id, s.name AS subject_name, s.coefficient AS subject_coefficient,
             tsa.teacher_id, u.name AS teacher_name, t.matricule AS teacher_matricule,
             COALESCE(csc.status, 'in_progress'::class_subject_completion_status) AS status,
             csc.completed_at,
             csc.id IS NOT NULL AS calculation_started,
             COALESCE(csc.no_evaluation, false) AS no_evaluation,
             ((SELECT count(*) FROM evaluations ev WHERE ev.class_id = c.id AND ev.subject_id = s.id
                 AND ev.grading_period_id = ${gradingPeriodId}::uuid)
              + (SELECT count(*) FROM grade_adjustments ga WHERE ga.class_id = c.id AND ga.subject_id = s.id
                 AND ga.grading_period_id = ${gradingPeriodId}::uuid))::int AS evaluation_count
      FROM classes c
      INNER JOIN subjects s ON s.level_id = c.level_id
      LEFT JOIN teacher_subject_assignments tsa ON tsa.class_id = c.id AND tsa.subject_id = s.id
      LEFT JOIN teachers t ON t.id = tsa.teacher_id
      LEFT JOIN users u ON u.id = t.user_id
      LEFT JOIN class_subject_completion csc
        ON csc.class_id = c.id AND csc.subject_id = s.id AND csc.grading_period_id = ${gradingPeriodId}::uuid
      WHERE c.id = ${classId}::uuid
      ORDER BY s.name, u.name
    `);
    return rows(result).map((row) => ({
      subjectId: row.subject_id,
      subjectName: row.subject_name,
      subjectCoefficient: decimal(row.subject_coefficient),
      teacher: row.teacher_id ? { id: row.teacher_id, name: row.teacher_name, matricule: row.teacher_matricule } : null,
      status: row.status,
      completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
      calculationStarted: row.calculation_started,
      noEvaluation: row.no_evaluation,
      evaluationCount: row.evaluation_count,
    }));
  }

  /** Créneaux de cours du prof pour une classe (base des évaluations rattachées). */
  async listTeacherLessonSlotsForClass(teacherId: string, classId: string, date?: string): Promise<
    Array<{
      id: string;
      dayOfWeek: number;
      startTime: string;
      endTime: string;
      subjectId: string | null;
      subjectName: string;
      roomName: string;
    }>
  > {
    const result = await this.db.execute<{
      id: string; day_of_week: number; start_time: string; end_time: string; subject: string; subject_id: string | null; room_name: string;
    }>(sql`
      SELECT sch.id::text, sch.day_of_week, ts.start_time::text, ts.end_time::text, sch.subject, sch.subject_id::text,
             r.name AS room_name
      FROM schedules sch
      INNER JOIN time_slots ts ON ts.id = sch.time_slot_id
      INNER JOIN rooms r ON r.id = sch.room_id
      INNER JOIN schedule_periods sp ON sp.id = sch.schedule_period_id
      WHERE sch.teacher_id = ${teacherId}::uuid
        AND sch.class_id = ${classId}::uuid
        AND sch.is_active = true
        AND sp.is_active = true
        AND sp.valid_from <= COALESCE(${date ?? null}::date, CURRENT_DATE)
        AND sp.valid_to >= COALESCE(${date ?? null}::date, CURRENT_DATE)
        AND (sch.start_date IS NULL OR sch.start_date <= COALESCE(${date ?? null}::date, CURRENT_DATE))
        AND (sch.end_date IS NULL OR sch.end_date > COALESCE(${date ?? null}::date, CURRENT_DATE))
        ${date ? sql`AND sch.day_of_week = EXTRACT(ISODOW FROM ${date}::date)::int` : sql``}
      ORDER BY sch.day_of_week, ts.start_time
    `);
    return rows(result).map((row) => ({
      id: row.id,
      dayOfWeek: row.day_of_week,
      startTime: row.start_time.slice(0, 5),
      endTime: row.end_time.slice(0, 5),
      subjectName: row.subject,
      subjectId: row.subject_id,
      roomName: row.room_name,
    }));
  }

  async findTeacherClassScope(teacherId: string, classId: string): Promise<{ levelId: string | null } | null> {
    const result = await this.db.execute<{ level_id: string | null }>(sql`
      SELECT c.level_id::text AS level_id
      FROM classes c
      WHERE c.id = ${classId}::uuid
        AND c.is_active = true
        AND ${teacherClassRelation(sql`${teacherId}::uuid`, sql`c.id`)}
      LIMIT 1
    `);
    const row = rows(result)[0];
    return row ? { levelId: row.level_id } : null;
  }

  /** Évaluations du prof pour une classe/période, avec les notes saisies. */
  async listEvaluationsWithGrades(
    teacherId: string,
    classId: string,
    gradingPeriodId: string
  ): Promise<Array<{
    id: string; label: string; type: 'scheduled' | 'spontaneous'; coefficient: number;
    subjectId: string | null; subjectName: string | null;
    dayOfWeek: number | null; startTime: string; endTime: string; roomName: string;
    grades: Array<{ studentId: string; score: number; maxScore: number; comment: string | null }>;
    statuses: Array<{ studentId: string; status: 'absent' | 'exempt' }>;
  }>> {
    const evaluationRows = rows(await this.db.execute<{
      id: string; label: string; type: string; coefficient: string; evaluation_date: string | null;
      subject_id: string | null; subject_name: string | null;
      day_of_week: number | null; start_time: string | null; end_time: string | null; room_name: string | null;
    }>(sql`
      SELECT e.id::text, e.label, e.type::text, e.coefficient::text, e.evaluation_date::text,
             sub.id::text AS subject_id, sub.name AS subject_name,
             sch.day_of_week, ts.start_time::text, ts.end_time::text, r.name AS room_name
      FROM evaluations e
      LEFT JOIN subjects sub ON sub.id = e.subject_id
      LEFT JOIN schedules sch ON sch.id = e.lesson_slot_id
      LEFT JOIN time_slots ts ON ts.id = sch.time_slot_id
      LEFT JOIN rooms r ON r.id = sch.room_id
      WHERE e.teacher_id = ${teacherId}::uuid
        AND e.class_id = ${classId}::uuid
        AND e.grading_period_id = ${gradingPeriodId}::uuid
      ORDER BY e.created_at DESC
    `));

    if (evaluationRows.length === 0) return [];

    const gradeRows = rows(await this.db.execute<{
      evaluation_id: string; student_id: string; score: string; max_score: string; comment: string | null;
    }>(sql`
      SELECT eg.evaluation_id::text, eg.student_id::text, eg.score::text, eg.max_score::text, eg.comment
      FROM evaluation_grades eg
      INNER JOIN evaluations e ON e.id = eg.evaluation_id
      WHERE e.teacher_id = ${teacherId}::uuid
        AND e.class_id = ${classId}::uuid
        AND e.grading_period_id = ${gradingPeriodId}::uuid
    `));
    const gradesByEvaluation = new Map<string, Array<{ studentId: string; score: number; maxScore: number; comment: string | null }>>();
    for (const grade of gradeRows) {
      const list = gradesByEvaluation.get(grade.evaluation_id) ?? [];
      list.push({ studentId: grade.student_id, score: decimal(grade.score), maxScore: decimal(grade.max_score), comment: grade.comment });
      gradesByEvaluation.set(grade.evaluation_id, list);
    }

    const statusRows = rows(await this.db.execute<{ evaluation_id: string; student_id: string; status: string }>(sql`
      SELECT gs.evaluation_id::text, gs.student_id::text, gs.status
      FROM evaluation_grade_statuses gs
      INNER JOIN evaluations e ON e.id = gs.evaluation_id
      WHERE e.teacher_id = ${teacherId}::uuid
        AND e.class_id = ${classId}::uuid
        AND e.grading_period_id = ${gradingPeriodId}::uuid
    `));
    const statusesByEvaluation = new Map<string, Array<{ studentId: string; status: 'absent' | 'exempt' }>>();
    for (const row of statusRows) {
      const list = statusesByEvaluation.get(row.evaluation_id) ?? [];
      list.push({ studentId: row.student_id, status: row.status === 'exempt' ? 'exempt' : 'absent' });
      statusesByEvaluation.set(row.evaluation_id, list);
    }

    return evaluationRows.map((row) => ({
      id: row.id,
      label: row.label,
      type: row.type as 'scheduled' | 'spontaneous',
      coefficient: decimal(row.coefficient),
      subjectId: row.subject_id,
      subjectName: row.subject_name,
      dayOfWeek: row.day_of_week,
      startTime: row.start_time?.slice(0, 5) ?? '',
      endTime: row.end_time?.slice(0, 5) ?? '',
      roomName: row.room_name ?? '',
      evaluationDate: row.evaluation_date,
      grades: gradesByEvaluation.get(row.id) ?? [],
      statuses: statusesByEvaluation.get(row.id) ?? [],
    }));
  }
}
