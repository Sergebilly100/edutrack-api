import { sql } from 'drizzle-orm';
import { confirmedSchoolStudent } from '../../shared/database/confirmed-school-membership.js';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { QueryResult, QueryResultRow } from 'pg';

import type {
  ClassDecisionItem,
  ClassDecisionValue,
  EndOfYearSchoolYear,
  LevelOption,
  ClassOption,
} from './class-decisions.types.js';

type ClassDecisionQueryExecutor = NodePgDatabase<Record<string, unknown>>;

type SchoolYearRow = {
  id: string;
  label: string;
  end_date: string;
  end_of_year_review_start_date: string;
};

type DecisionRow = {
  student_id: string;
  student_first_name: string;
  student_last_name: string;
  student_matricule: string | null;
  class_name: string;
  current_level_id: string;
  current_level_name: string;
  general_average: string | number | null;
  suggested_decision: ClassDecisionValue | null;
  final_decision: ClassDecisionValue | null;
  next_level_id: string | null;
  next_level_name: string | null;
  validated_at: Date | string | null;
};

type LevelRow = { id: string; name: string; order_index: number };

const getRows = <TRow extends QueryResultRow>(result: QueryResult<TRow>): TRow[] => result.rows;

const mapSchoolYear = (row: SchoolYearRow): EndOfYearSchoolYear => ({
  id: row.id,
  label: row.label,
  endDate: row.end_date,
  endOfYearReviewStartDate: row.end_of_year_review_start_date,
});

const mapDecision = (row: DecisionRow): ClassDecisionItem => ({
  studentId: row.student_id,
  studentFirstName: row.student_first_name,
  studentLastName: row.student_last_name,
  studentMatricule: row.student_matricule,
  className: row.class_name,
  currentLevelId: row.current_level_id,
  currentLevelName: row.current_level_name,
  generalAverage: row.general_average === null ? null : Number(row.general_average),
  suggestedDecision: row.suggested_decision,
  finalDecision: row.final_decision,
  nextLevelId: row.next_level_id,
  nextLevelName: row.next_level_name,
  validatedAt: row.validated_at ? new Date(row.validated_at).toISOString() : null,
});

type DecisionWriteInput = {
  studentId: string;
  schoolYearId: string;
  finalDecision: ClassDecisionValue;
  nextLevelId: string | null;
  validatedByUserId: string;
};

/**
 * Élève déjà inscrit (quel que soit l'état du dossier) dans une année qui
 * commence après l'année de la décision : sa décision ne peut plus changer.
 */
const laterYearEnrollmentSql = (studentRef: ReturnType<typeof sql>, schoolYearId: string) => sql`
  EXISTS (
    SELECT 1
    FROM enrollments later_enrollment
    INNER JOIN school_years later_year ON later_year.id = later_enrollment.school_year_id
    WHERE later_enrollment.student_id = ${studentRef}
      AND later_year.start_date > (SELECT start_date FROM school_years WHERE id = ${schoolYearId}::uuid)
  )
`;

/**
 * Enregistrement d'une décision (unitaire ou groupé). Audit F-T7-31 :
 * - refusé pour un élève déjà réinscrit l'année suivante ;
 * - tout changement de décision ou de niveau suivant est historisé
 *   (class_decision_history : avant, après, auteur).
 * Les CTE voient l'état d'avant l'écriture : `previous` est l'ancienne décision.
 */
const decisionWriteCtes = (input: DecisionWriteInput) => sql`
  eligible_student AS (
    SELECT s.id
    FROM students s
    INNER JOIN classes c ON c.school_year_id = ${input.schoolYearId}::uuid
      AND ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
    WHERE s.id = ${input.studentId}::uuid
      AND s.is_active = true
      AND c.is_active = true
      AND c.school_year_id = ${input.schoolYearId}::uuid
      AND NOT ${laterYearEnrollmentSql(sql`s.id`, input.schoolYearId)}
  ), previous AS (
    SELECT final_decision, next_level_id
    FROM class_decisions
    WHERE student_id = ${input.studentId}::uuid AND school_year_id = ${input.schoolYearId}::uuid
  ), upserted AS (
    INSERT INTO class_decisions (
      student_id,
      school_year_id,
      final_decision,
      next_level_id,
      validated_by_user_id,
      validated_at,
      updated_at
    )
    SELECT
      id,
      ${input.schoolYearId}::uuid,
      ${input.finalDecision}::class_decision_type,
      ${input.nextLevelId}::uuid,
      ${input.validatedByUserId}::uuid,
      now(),
      now()
    FROM eligible_student
    ON CONFLICT (student_id, school_year_id) DO UPDATE SET
      final_decision = EXCLUDED.final_decision,
      next_level_id = EXCLUDED.next_level_id,
      validated_by_user_id = EXCLUDED.validated_by_user_id,
      validated_at = EXCLUDED.validated_at,
      updated_at = now()
    RETURNING *
  ), history AS (
    INSERT INTO class_decision_history (
      student_id, school_year_id, previous_decision, previous_next_level_id,
      new_decision, new_next_level_id, changed_by_user_id
    )
    SELECT u.student_id, u.school_year_id, p.final_decision, p.next_level_id,
           u.final_decision, u.next_level_id, ${input.validatedByUserId}::uuid
    FROM upserted u
    LEFT JOIN previous p ON true
    WHERE p.final_decision IS DISTINCT FROM u.final_decision
       OR p.next_level_id IS DISTINCT FROM u.next_level_id
  )
`;

export class ClassDecisionsRepository {
  constructor(private readonly db: ClassDecisionQueryExecutor) {}

  async getActiveSchoolYear(): Promise<EndOfYearSchoolYear | null> {
    const result = await this.db.execute<SchoolYearRow>(sql`
      SELECT id, label, end_date::text, end_of_year_review_start_date::text
      FROM school_years
      WHERE status = 'active'
      LIMIT 1
    `);
    const row = getRows(result)[0];
    return row ? mapSchoolYear(row) : null;
  }

  async listForSchoolYear(schoolYearId: string, filters: { levelId?: string; classId?: string } = {}): Promise<ClassDecisionItem[]> {
    const result = await this.db.execute<DecisionRow>(sql`
      SELECT
        s.id AS student_id,
        s.first_name AS student_first_name,
        s.last_name AS student_last_name,
        s.matricule AS student_matricule,
        c.name AS class_name,
        current_level.id AS current_level_id,
        current_level.name AS current_level_name,
        period_average.average::text AS general_average,
        cd.suggested_decision,
        cd.final_decision,
        cd.next_level_id,
        next_level.name AS next_level_name,
        cd.validated_at
      FROM students s
      INNER JOIN classes c ON c.school_year_id = ${schoolYearId}::uuid
        AND ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
      INNER JOIN levels current_level ON current_level.id = c.level_id
      LEFT JOIN class_decisions cd
        ON cd.student_id = s.id
       AND cd.school_year_id = c.school_year_id
      LEFT JOIN levels next_level ON next_level.id = cd.next_level_id
      LEFT JOIN LATERAL (
        SELECT spa.average
        FROM (
          SELECT id
          FROM grading_periods
          WHERE school_year_id = ${schoolYearId}::uuid
          ORDER BY order_index DESC
          LIMIT 1
        ) latest_period
        INNER JOIN student_period_averages spa
          ON spa.student_id = s.id
         AND spa.grading_period_id = latest_period.id
         AND spa.subject_id IS NULL
        WHERE EXISTS (
          SELECT 1
          FROM subjects subject
          WHERE subject.level_id = c.level_id
        )
          AND NOT EXISTS (
            SELECT 1
            FROM subjects subject
            LEFT JOIN class_subject_completion completion
              ON completion.class_id = c.id
             AND completion.subject_id = subject.id
             AND completion.grading_period_id = latest_period.id
            WHERE subject.level_id = c.level_id
              AND COALESCE(completion.status, 'in_progress'::class_subject_completion_status)
                <> 'completed'::class_subject_completion_status
          )
      ) period_average ON true
      WHERE s.is_active = true
        AND c.is_active = true
        AND c.school_year_id = ${schoolYearId}::uuid
        AND (${filters.levelId ?? null}::uuid IS NULL OR c.level_id = ${filters.levelId ?? null}::uuid)
        AND (${filters.classId ?? null}::uuid IS NULL OR c.id = ${filters.classId ?? null}::uuid)
      ORDER BY c.name ASC, s.last_name ASC, s.first_name ASC
    `);
    return getRows(result).map(mapDecision);
  }

  async listLevels(): Promise<LevelOption[]> {
    const result = await this.db.execute<LevelRow>(sql`
      SELECT id, name, order_index
      FROM levels
      ORDER BY order_index ASC, name ASC
    `);
    return getRows(result).map((row) => ({ id: row.id, name: row.name, orderIndex: row.order_index }));
  }

  async listClasses(schoolYearId: string): Promise<ClassOption[]> {
    const result = await this.db.execute<{ id: string; name: string; level_id: string }>(sql`
      SELECT id::text, name, level_id::text
      FROM classes
      WHERE school_year_id = ${schoolYearId}::uuid AND is_active = true
      ORDER BY name ASC
    `);
    return getRows(result).map((row) => ({ id: row.id, name: row.name, levelId: row.level_id }));
  }

  /** Audit F-T7-31 : élèves de l'année déjà inscrits dans une année suivante. */
  async listLaterYearEnrolledStudentIds(schoolYearId: string, studentIds: string[]): Promise<Set<string>> {
    if (studentIds.length === 0) return new Set();
    const result = await this.db.execute<{ student_id: string }>(sql`
      SELECT s.id::text AS student_id
      FROM students s
      WHERE s.id IN (${sql.join(studentIds.map((id) => sql`${id}::uuid`), sql`, `)})
        AND ${laterYearEnrollmentSql(sql`s.id`, schoolYearId)}
    `);
    return new Set(getRows(result).map((row) => row.student_id));
  }

  async levelExists(levelId: string): Promise<boolean> {
    const result = await this.db.execute<{ exists: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM levels WHERE id = ${levelId}::uuid) AS exists
    `);
    return getRows(result)[0]?.exists ?? false;
  }

  async validateDecision(input: {
    studentId: string;
    schoolYearId: string;
    finalDecision: ClassDecisionValue;
    nextLevelId: string | null;
    validatedByUserId: string;
  }): Promise<ClassDecisionItem | null> {
    const result = await this.db.execute<DecisionRow>(sql`
      WITH ${decisionWriteCtes(input)}
      SELECT
        s.id AS student_id,
        s.first_name AS student_first_name,
        s.last_name AS student_last_name,
        s.matricule AS student_matricule,
        c.name AS class_name,
        current_level.id AS current_level_id,
        current_level.name AS current_level_name,
        period_average.average::text AS general_average,
        cd.suggested_decision,
        cd.final_decision,
        cd.next_level_id,
        next_level.name AS next_level_name,
        cd.validated_at
      FROM upserted cd
      INNER JOIN students s ON s.id = cd.student_id
      INNER JOIN classes c ON c.school_year_id = cd.school_year_id
        AND ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
      INNER JOIN levels current_level ON current_level.id = c.level_id
      LEFT JOIN levels next_level ON next_level.id = cd.next_level_id
      LEFT JOIN LATERAL (
        SELECT spa.average
        FROM (
          SELECT id
          FROM grading_periods
          WHERE school_year_id = ${input.schoolYearId}::uuid
          ORDER BY order_index DESC
          LIMIT 1
        ) latest_period
        INNER JOIN student_period_averages spa
          ON spa.student_id = s.id
         AND spa.grading_period_id = latest_period.id
         AND spa.subject_id IS NULL
        WHERE EXISTS (
          SELECT 1
          FROM subjects subject
          WHERE subject.level_id = c.level_id
        )
          AND NOT EXISTS (
            SELECT 1
            FROM subjects subject
            LEFT JOIN class_subject_completion completion
              ON completion.class_id = c.id
             AND completion.subject_id = subject.id
             AND completion.grading_period_id = latest_period.id
            WHERE subject.level_id = c.level_id
              AND COALESCE(completion.status, 'in_progress'::class_subject_completion_status)
                <> 'completed'::class_subject_completion_status
          )
      ) period_average ON true
    `);
    const row = getRows(result)[0];
    return row ? mapDecision(row) : null;
  }

  async validateBulkDecisions(inputs: Array<{
    studentId: string;
    schoolYearId: string;
    finalDecision: ClassDecisionValue;
    nextLevelId: string | null;
    validatedByUserId: string;
  }>): Promise<void> {
    await this.db.transaction(async (tx) => {
      const transactionDb = tx as ClassDecisionQueryExecutor;
      for (const input of inputs) {
        const result = await transactionDb.execute<{ student_id: string }>(sql`
          WITH ${decisionWriteCtes(input)}
          SELECT student_id::text FROM upserted
        `);
        if (getRows(result).length !== 1) {
          throw new Error('Student is no longer eligible for the active school year');
        }
      }
    });
  }
}
