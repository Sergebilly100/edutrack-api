import { describe, expect, it, vi } from 'vitest';

import { ParentPortalError, ParentPortalService } from '../../src/modules/parent-portal/parent-portal.service.js';

const activeContext = {
  schoolYearId: 'year-active',
  schoolYearLabel: '2026-2027',
  classId: 'class-one',
};

const periods = [
  { id: 'period-two', label: 'Trimestre 2', orderIndex: 2, isCurrent: true },
  { id: 'period-one', label: 'Trimestre 1', orderIndex: 1, isCurrent: false },
];

const subjectRows = [{
  id: 'subject-math',
  name: 'Mathématiques',
  average: 14.25,
  evaluationId: 'evaluation-one',
  evaluationLabel: 'Devoir surveillé',
  evaluationDate: '2026-10-15',
  evaluationType: 'scheduled' as const,
  coefficient: 2,
  score: 8.5,
  maxScore: 10,
}];

const createRepository = (overrides: Record<string, unknown> = {}) => ({
  parentCanAccessStudent: vi.fn().mockResolvedValue(true),
  getStudentActiveGradeContext: vi.fn().mockResolvedValue(activeContext),
  listGradePeriods: vi.fn().mockResolvedValue(periods),
  listAvailableSubjectGrades: vi.fn().mockResolvedValue(subjectRows),
  getStudentConductGrade: vi.fn().mockResolvedValue(14.5),
  hasApprovedGradeRevision: vi.fn().mockResolvedValue(false),
  listStudentGradeAdjustments: vi.fn().mockResolvedValue([]),
  ...overrides,
});

describe('ParentPortalService.getStudentGrades', () => {
  it('préfère la période active et ne retourne que les champs parent autorisés', async () => {
    const repository = createRepository();
    const service = new ParentPortalService(repository as never);

    const result = await service.getStudentGrades(
      { studentId: 'student-one' },
      { parentId: 'parent-one', allowedStudentIds: ['student-one', 'student-two'] },
    );

    expect(result.selectedGradingPeriodId).toBe('period-two');
    expect(result.periods).toEqual([
      { id: 'period-two', label: 'Trimestre 2', isCurrent: true },
      { id: 'period-one', label: 'Trimestre 1', isCurrent: false },
    ]);
    expect(repository.listAvailableSubjectGrades).toHaveBeenCalledWith({
      studentId: 'student-one',
      classId: 'class-one',
      schoolYearId: 'year-active',
      gradingPeriodId: 'period-two',
    });
    expect(repository.getStudentConductGrade).toHaveBeenCalledWith({
      studentId: 'student-one',
      classId: 'class-one',
      schoolYearId: 'year-active',
      gradingPeriodId: 'period-two',
    });
    expect(result.conductGrade).toBe(14.5);
    expect(result.subjects).toEqual([{
      id: 'subject-math',
      name: 'Mathématiques',
      average: 14.25,
      evaluations: [{
        id: 'evaluation-one',
        label: 'Devoir surveillé',
        date: '2026-10-15',
        type: 'scheduled',
        coefficient: 2,
        score: 8.5,
        maxScore: 10,
      }],
      adjustments: [],
    }]);
    expect(JSON.stringify(result)).not.toMatch(/comment|rank|student-two/i);
  });

  it('expose le justificatif d\u2019une note spontanée mais jamais celui d\u2019une évaluation', async () => {
    const repository = createRepository({
      listAvailableSubjectGrades: vi.fn().mockResolvedValue([
        { ...subjectRows[0], spontaneousReason: 'Appréciation privée du professeur' },
        {
          ...subjectRows[0],
          evaluationId: 'spontaneous-grade',
          evaluationLabel: 'Note spontanée',
          evaluationType: 'spontaneous' as const,
          coefficient: 1,
          score: 15,
          maxScore: 20,
          spontaneousReason: 'Très bonne participation',
        },
        {
          ...subjectRows[0],
          evaluationId: 'spontaneous-no-reason',
          evaluationLabel: 'Note spontanée',
          evaluationType: 'spontaneous' as const,
          score: 12,
          maxScore: 20,
          spontaneousReason: null,
        },
      ]),
    });
    const service = new ParentPortalService(repository as never);

    const result = await service.getStudentGrades(
      { studentId: 'student-one' },
      { parentId: 'parent-one', allowedStudentIds: ['student-one'] },
    );

    const [scheduled, grade, withoutReason] = result.subjects[0]!.evaluations;
    expect(scheduled).not.toHaveProperty('reason');
    expect(grade).toMatchObject({ type: 'spontaneous', score: 15, coefficient: 1, reason: 'Très bonne participation' });
    expect(withoutReason).not.toHaveProperty('reason');
    expect(JSON.stringify(result)).not.toContain('Appréciation privée du professeur');
  });

  it('range les bonus / malus sous leur matière et calcule la note retenue du devoir', async () => {
    const repository = createRepository({
      listStudentGradeAdjustments: vi.fn().mockResolvedValue([
        { id: 'bonus-applied', subjectId: 'subject-math', date: '2026-10-10', points: 2, reason: 'Participation', appliesTo: 'evaluation', evaluationId: 'evaluation-one' },
        { id: 'bonus-pending', subjectId: 'subject-math', date: '2026-10-20', points: -1, reason: 'Travail non fait', appliesTo: 'evaluation', evaluationId: null },
        { id: 'bonus-legacy', subjectId: 'subject-math', date: '2026-09-20', points: 1, reason: 'Ancienne note', appliesTo: 'average', evaluationId: null },
        { id: 'bonus-hidden', subjectId: 'subject-math', date: '2026-10-21', points: 3, reason: 'Devoir non publié', appliesTo: 'evaluation', evaluationId: 'evaluation-hidden' },
        { id: 'bonus-other-subject', subjectId: 'subject-absent', date: '2026-10-21', points: 3, reason: 'Autre matière', appliesTo: 'evaluation', evaluationId: null },
      ]),
    });
    const service = new ParentPortalService(repository as never);

    const result = await service.getStudentGrades(
      { studentId: 'student-one' },
      { parentId: 'parent-one', allowedStudentIds: ['student-one'] },
    );

    const subject = result.subjects[0]!;
    // 8,5/10 + 2 points : la note retenue reste dans le barème du devoir.
    expect(subject.evaluations[0]).toMatchObject({ score: 8.5, retainedScore: 10 });
    expect(subject.adjustments.map((item) => [item.id, item.status])).toEqual([
      ['bonus-applied', 'applied'],
      ['bonus-pending', 'pending'],
      ['bonus-legacy', 'average'],
    ]);
  });

  it('choisit la période la plus récente lorsque aucune période ne couvre la date actuelle', async () => {
    const repository = createRepository({
      listGradePeriods: vi.fn().mockResolvedValue(periods.map((period) => ({ ...period, isCurrent: false }))),
    });
    const service = new ParentPortalService(repository as never);

    const result = await service.getStudentGrades(
      { studentId: 'student-one' },
      { parentId: 'parent-one', allowedStudentIds: ['student-one'] },
    );

    expect(result.selectedGradingPeriodId).toBe('period-two');
  });

  it('retourne les évaluations complètes sans exposer une moyenne encore non validée', async () => {
    const repository = createRepository({
      listAvailableSubjectGrades: vi.fn().mockResolvedValue([{
        ...subjectRows[0],
        average: null,
      }]),
    });
    const service = new ParentPortalService(repository as never);

    const result = await service.getStudentGrades(
      { studentId: 'student-one' },
      { parentId: 'parent-one', allowedStudentIds: ['student-one'] },
    );

    expect(result.subjects).toEqual([{
      id: 'subject-math',
      name: 'Mathématiques',
      average: null,
      evaluations: [{
        id: 'evaluation-one',
        label: 'Devoir surveillé',
        date: '2026-10-15',
        type: 'scheduled',
        coefficient: 2,
        score: 8.5,
        maxScore: 10,
      }],
      adjustments: [],
    }]);
  });

  it('refuse une période hors de l’année active avant de lire les notes', async () => {
    const repository = createRepository();
    const service = new ParentPortalService(repository as never);

    await expect(service.getStudentGrades(
      { studentId: 'student-one', gradingPeriodId: 'period-foreign' },
      { parentId: 'parent-one', allowedStudentIds: ['student-one'] },
    )).rejects.toMatchObject<Partial<ParentPortalError>>({
      code: 'GRADING_PERIOD_NOT_FOUND',
      statusCode: 404,
    });
    expect(repository.listAvailableSubjectGrades).not.toHaveBeenCalled();
  });

  it('refuse un enfant absent des autorisations même si la relation parent existe', async () => {
    const repository = createRepository();
    const service = new ParentPortalService(repository as never);

    await expect(service.getStudentGrades(
      { studentId: 'student-other' },
      { parentId: 'parent-one', allowedStudentIds: ['student-one'] },
    )).rejects.toMatchObject<Partial<ParentPortalError>>({
      code: 'STUDENT_ACCESS_DENIED',
      statusCode: 403,
    });
    expect(repository.getStudentActiveGradeContext).not.toHaveBeenCalled();
  });

  it('retourne un état neutre de révision sans nommer la matière', async () => {
    const repository = createRepository({
      listAvailableSubjectGrades: vi.fn().mockResolvedValue([]),
      hasApprovedGradeRevision: vi.fn().mockResolvedValue(true),
    });
    const service = new ParentPortalService(repository as never);

    const result = await service.getStudentGrades(
      { studentId: 'student-one' },
      { parentId: 'parent-one', allowedStudentIds: ['student-one'] },
    );

    expect(result).toMatchObject({ subjects: [], resultsInRevision: true });
  });
});
