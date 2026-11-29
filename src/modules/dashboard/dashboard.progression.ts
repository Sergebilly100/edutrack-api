/**
 * Carte « Progression pédagogique » (tableau de bord directeur) : agrégation pure, sans accès base.
 * Définitions : « Notes ≥ 10/20 » = part des notes saisies (devoirs programmés) ≥ 10 ; « rédigées » =
 * entrées envoyées ou publiées ; moyenne générale = moyenne des moyennes générales des élèves notés.
 */

export type AcademicLevelRow = {
  level_id: string;
  level_name: string;
  order_index: number;
  class_count: number;
  expected_subjects: number;
  completed_subjects: number;
  students_with_average: number;
  average_score: number | null;
  average_sum: number | null;
  grade_count: number;
  grades_at_least_ten: number;
};

export type LessonLogLevelRow = { level_id: string; held: number; written: number; late: number };

const round1 = (value: number): number => Math.round(value * 10) / 10;
const percent = (count: number, total: number): number | null => (total > 0 ? Math.round((count / total) * 100) : null);

export type ProgressionLevel = ReturnType<typeof toLevel>;

const toLevel = (row: AcademicLevelRow, previous: AcademicLevelRow | undefined, lessonLog: LessonLogLevelRow | undefined) => {
  const average = row.students_with_average > 0 && row.average_score !== null ? row.average_score : null;
  const previousAverage = previous && previous.students_with_average > 0 && previous.average_score !== null ? previous.average_score : null;
  const held = lessonLog?.held ?? 0;
  const written = lessonLog?.written ?? 0;
  return {
    levelId: row.level_id,
    levelName: row.level_name,
    classCount: row.class_count,
    studentsGraded: row.students_with_average,
    gradeCount: row.grade_count,
    average,
    evolution: average !== null && previousAverage !== null ? round1(average - previousAverage) : null,
    subjects: { completed: row.completed_subjects, total: row.expected_subjects, toClose: Math.max(0, row.expected_subjects - row.completed_subjects) },
    gradesAtLeastTen: { count: row.grades_at_least_ten, total: row.grade_count, rate: percent(row.grades_at_least_ten, row.grade_count) },
    lessonLog: { held, written, late: lessonLog?.late ?? 0, rate: percent(written, held) },
  };
};

const weightedAverage = (rows: readonly AcademicLevelRow[]): number | null => {
  const students = rows.reduce((sum, row) => sum + row.students_with_average, 0);
  if (students === 0) return null;
  const total = rows.reduce((sum, row) => sum + (row.average_sum ?? 0), 0);
  return round1(total / students);
};

export const buildProgression = (input: {
  period: { id: string; label: string } | null;
  previousPeriod: { id: string; label: string } | null;
  current: readonly AcademicLevelRow[];
  previous: readonly AcademicLevelRow[];
  lessonLog: readonly LessonLogLevelRow[];
}) => {
  const previousByLevel = new Map(input.previous.map((row) => [row.level_id, row]));
  const lessonByLevel = new Map(input.lessonLog.map((row) => [row.level_id, row]));
  const levels = input.current.map((row) => toLevel(row, previousByLevel.get(row.level_id), lessonByLevel.get(row.level_id)));
  const average = weightedAverage(input.current);
  const previousAverage = input.previous.length > 0 ? weightedAverage(input.previous) : null;
  const subjectsTotal = levels.reduce((sum, level) => sum + level.subjects.total, 0);
  const subjectsCompleted = levels.reduce((sum, level) => sum + level.subjects.completed, 0);
  const gradeCount = levels.reduce((sum, level) => sum + level.gradeCount, 0);
  const atLeastTen = levels.reduce((sum, level) => sum + level.gradesAtLeastTen.count, 0);
  const held = levels.reduce((sum, level) => sum + level.lessonLog.held, 0);
  const written = levels.reduce((sum, level) => sum + level.lessonLog.written, 0);
  const late = levels.reduce((sum, level) => sum + level.lessonLog.late, 0);
  const levelsToClose = levels.filter((level) => level.subjects.toClose > 0).map((level) => level.levelName);
  return {
    period: input.period,
    previousPeriod: input.previousPeriod,
    passThreshold: 10,
    provisional: subjectsCompleted < subjectsTotal,
    hasEvaluations: gradeCount > 0,
    totals: {
      studentsGraded: levels.reduce((sum, level) => sum + level.studentsGraded, 0),
      average,
      evolution: average !== null && previousAverage !== null ? round1(average - previousAverage) : null,
      subjects: { completed: subjectsCompleted, total: subjectsTotal, toClose: subjectsTotal - subjectsCompleted, levelsToClose },
      gradesAtLeastTen: { count: atLeastTen, total: gradeCount, rate: percent(atLeastTen, gradeCount) },
      lessonLog: { held, written, late, rate: percent(written, held) },
    },
    levels,
  };
};

export type ProgressionOverview = ReturnType<typeof buildProgression>;
