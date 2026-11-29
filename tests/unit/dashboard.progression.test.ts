import { describe, expect, it } from 'vitest';

import { buildProgression, type AcademicLevelRow } from '../../src/modules/dashboard/dashboard.progression.js';

const level = (overrides: Partial<AcademicLevelRow> = {}): AcademicLevelRow => ({
  level_id: 'l6', level_name: '6ème', order_index: 1, class_count: 1, expected_subjects: 6, completed_subjects: 6,
  students_with_average: 25, average_score: 12.5, average_sum: 312.5, grade_count: 100, grades_at_least_ten: 80, ...overrides,
});

describe('progression pédagogique — agrégation par niveau', () => {
  it('cas nominal : moyenne pondérée par élèves, évolution, matières, notes ≥ 10, cahier', () => {
    const result = buildProgression({
      period: { id: 'p3', label: 'Trimestre 3' },
      previousPeriod: { id: 'p2', label: 'Trimestre 2' },
      current: [level(), level({ level_id: 'l3', level_name: '3ème', completed_subjects: 5, students_with_average: 24, average_score: 12.6, average_sum: 302.4, grade_count: 96, grades_at_least_ten: 78 })],
      previous: [level({ average_score: 12.3, average_sum: 307.5 }), level({ level_id: 'l3', students_with_average: 24, average_score: 12.3, average_sum: 295.2 })],
      lessonLog: [{ level_id: 'l6', held: 16, written: 13, late: 2 }, { level_id: 'l3', held: 12, written: 8, late: 2 }],
    });
    expect(result.provisional).toBe(true);
    expect(result.totals.average).toBe(12.5);
    expect(result.totals.evolution).toBe(0.2); // 12,5 − 12,3 : même arrondi que l’écran
    expect(result.totals.subjects).toMatchObject({ completed: 11, total: 12, toClose: 1, levelsToClose: ['3ème'] });
    expect(result.totals.gradesAtLeastTen).toEqual({ count: 158, total: 196, rate: 81 });
    expect(result.totals.lessonLog).toEqual({ held: 28, written: 21, late: 4, rate: 75 });
    expect(result.levels[0]).toMatchObject({ evolution: 0.2, lessonLog: { rate: 81 } });
    expect(result.levels[1]?.subjects.toClose).toBe(1);
  });

  it('aucune note : moyenne et taux nuls (jamais 0 %), pas d’évaluation', () => {
    const result = buildProgression({
      period: { id: 'p1', label: 'Trimestre 1' }, previousPeriod: null,
      current: [level({ students_with_average: 0, average_score: null, average_sum: null, grade_count: 0, grades_at_least_ten: 0, completed_subjects: 0 })],
      previous: [], lessonLog: [],
    });
    expect(result.hasEvaluations).toBe(false);
    expect(result.totals.average).toBeNull();
    expect(result.totals.gradesAtLeastTen.rate).toBeNull();
    expect(result.totals.lessonLog.rate).toBeNull();
    expect(result.levels[0]?.average).toBeNull();
  });

  it('période précédente absente : évolution masquée (null)', () => {
    const result = buildProgression({ period: { id: 'p1', label: 'T1' }, previousPeriod: null, current: [level()], previous: [], lessonLog: [] });
    expect(result.totals.evolution).toBeNull();
    expect(result.levels[0]?.evolution).toBeNull();
    expect(result.provisional).toBe(false);
  });

  it('niveau sans élève noté à la période précédente : pas d’évolution pour ce niveau', () => {
    const result = buildProgression({
      period: { id: 'p2', label: 'T2' }, previousPeriod: { id: 'p1', label: 'T1' }, current: [level()],
      previous: [level({ students_with_average: 0, average_score: null, average_sum: null })], lessonLog: [],
    });
    expect(result.levels[0]?.evolution).toBeNull();
    expect(result.totals.evolution).toBeNull();
  });
});
