import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AcademicGradingRepository } from '../../src/modules/academic/academic-grading.repository.js';
import { isFinalPeriodCalculationStarted } from '../../src/modules/academic/pedagogical-entry-period.js';
import { AcademicGradingService, isEvaluationEditable, isGradeEntryOpen } from '../../src/modules/academic/academic-grading.service.js';

// Audit espace prof (nov. 2026) : un professeur corrige ou supprime une évaluation programmée.
const ids = {
  user: '550e8400-e29b-41d4-a716-446655440101',
  teacher: '550e8400-e29b-41d4-a716-446655440102',
  otherTeacher: '550e8400-e29b-41d4-a716-446655440103',
  subject: '550e8400-e29b-41d4-a716-446655440104',
  schoolClass: '550e8400-e29b-41d4-a716-446655440105',
  period: '550e8400-e29b-41d4-a716-446655440106',
  level: '550e8400-e29b-41d4-a716-446655440107',
  schoolYear: '550e8400-e29b-41d4-a716-446655440108',
  evaluation: '550e8400-e29b-41d4-a716-446655440109',
  slot: '550e8400-e29b-41d4-a716-446655440110',
  studentA: '550e8400-e29b-41d4-a716-446655440111',
  studentB: '550e8400-e29b-41d4-a716-446655440112',
};

const repository = {
  transaction: vi.fn(),
  findTeacherByUserId: vi.fn(),
  findEvaluation: vi.fn(),
  updateEvaluation: vi.fn(),
  deleteEvaluation: vi.fn(),
  // Notifications parents (outbox) : sans effet dans ces tests de règles de saisie.
  enqueueEvaluationPlanned: vi.fn(async () => undefined),
  cancelEvaluationFeed: vi.fn(async () => undefined),
  enqueueGradesAvailableIfComplete: vi.fn(async () => undefined),
  listEvaluationGrades: vi.fn(),
  listEvaluationAdjustments: vi.fn(),
  lockClassPeriod: vi.fn(),
  findGradingPeriod: vi.fn(),
  getClassScope: vi.fn(),
  getSchoolYear: vi.fn(),
  listGradingPeriods: vi.fn(),
  getSubjectCompletion: vi.fn(),
  findSubject: vi.fn(),
  getLessonSlotScope: vi.fn(),
  hasTeacherSubjectAssignment: vi.fn(),
  activeCorrectionClaimId: vi.fn(),
  appendAudit: vi.fn(),
  listStudentPeriodGrades: vi.fn(),
  listStudentPeriodAdjustments: vi.fn(),
  upsertAverage: vi.fn(),
  deleteAverage: vi.fn(),
  findConductForAverage: vi.fn(),
} as unknown as Record<keyof AcademicGradingRepository, ReturnType<typeof vi.fn>>;

const service = new AcademicGradingService(repository as unknown as AcademicGradingRepository);

const evaluation = {
  id: ids.evaluation, lessonSlotId: ids.slot, subjectId: ids.subject, classId: ids.schoolClass,
  gradingPeriodId: ids.period, teacherId: ids.teacher, type: 'scheduled' as const,
  coefficient: 1, label: 'Devoir 1', evaluationDate: '2026-10-19',
};

const period = {
  id: ids.period, schoolYearId: ids.schoolYear, type: 'trimester', orderIndex: 1, label: 'T1',
  startDate: '2026-09-01', reviewStartDate: '2026-12-01', endDate: '2026-12-20',
  isCompleted: false, closedClassIds: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-20T09:00:00.000Z'));
  repository.transaction.mockImplementation(async (work: (repo: AcademicGradingRepository) => Promise<unknown>) =>
    work(repository as unknown as AcademicGradingRepository));
  repository.findTeacherByUserId.mockResolvedValue(ids.teacher);
  repository.findEvaluation.mockResolvedValue(evaluation);
  repository.updateEvaluation.mockImplementation(async (_id: string, input: object) => ({ ...evaluation, ...input }));
  repository.listEvaluationGrades.mockResolvedValue([
    { studentId: ids.studentA, score: 12, maxScore: 20 },
    { studentId: ids.studentB, score: 8, maxScore: 20 },
  ]);
  repository.listEvaluationAdjustments.mockResolvedValue([{ id: 'adj-1', studentId: ids.studentA, points: 2 }]);
  repository.findGradingPeriod.mockResolvedValue(period);
  repository.getClassScope.mockResolvedValue({
    id: ids.schoolClass, levelId: ids.level, schoolYearId: ids.schoolYear, schoolYearStatus: 'active', isActive: true,
  });
  repository.getSchoolYear.mockResolvedValue({ startDate: '2026-09-01', endDate: '2027-06-30', status: 'active' });
  repository.listGradingPeriods.mockResolvedValue([period]);
  repository.getSubjectCompletion.mockResolvedValue(null);
  repository.findSubject.mockResolvedValue({ id: ids.subject, levelId: ids.level });
  repository.hasTeacherSubjectAssignment.mockResolvedValue(true);
  repository.activeCorrectionClaimId.mockResolvedValue(null);
  repository.listStudentPeriodGrades.mockResolvedValue([]);
  repository.listStudentPeriodAdjustments.mockResolvedValue([]);
  repository.findConductForAverage.mockResolvedValue(null);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('AcademicGradingService.updateEvaluation', () => {
  it('corrige le libellé sans recalculer les moyennes', async () => {
    const result = await service.updateEvaluation(ids.evaluation, { label: 'Devoir surveillé 1' }, ids.user);

    expect(result.evaluation.label).toBe('Devoir surveillé 1');
    expect(repository.updateEvaluation).toHaveBeenCalledWith(ids.evaluation, {
      label: 'Devoir surveillé 1', coefficient: 1, evaluationDate: '2026-10-19', lessonSlotId: ids.slot,
    });
    expect(repository.appendAudit).toHaveBeenCalledWith(expect.objectContaining({ operation: 'evaluation_updated' }));
    expect(repository.listStudentPeriodGrades).not.toHaveBeenCalled();
  });

  it('recalcule la moyenne de chaque élève noté quand le coefficient change', async () => {
    await service.updateEvaluation(ids.evaluation, { coefficient: 2 }, ids.user);

    expect(repository.listStudentPeriodGrades).toHaveBeenCalledTimes(2);
    expect(repository.listStudentPeriodGrades).toHaveBeenCalledWith(ids.studentA, ids.period);
    expect(repository.listStudentPeriodGrades).toHaveBeenCalledWith(ids.studentB, ids.period);
  });

  it('retire le créneau EDT quand la nouvelle date ne tombe plus le même jour', async () => {
    // 2026-10-19 est un lundi (1) ; 2026-10-22 un jeudi.
    repository.getLessonSlotScope.mockResolvedValue({
      id: ids.slot, teacherId: ids.teacher, classId: ids.schoolClass, dayOfWeek: 1, subjectId: ids.subject,
    });
    await service.updateEvaluation(ids.evaluation, { evaluationDate: '2026-10-22' }, ids.user);

    expect(repository.updateEvaluation).toHaveBeenCalledWith(ids.evaluation, expect.objectContaining({
      evaluationDate: '2026-10-22', lessonSlotId: null,
    }));
  });

  it('refuse une nouvelle date hors de la période de l’évaluation', async () => {
    await expect(service.updateEvaluation(ids.evaluation, { evaluationDate: '2027-01-10' }, ids.user))
      .rejects.toMatchObject({ code: 'EVALUATION_DATE_OUTSIDE_PERIOD', statusCode: 400 });
    expect(repository.updateEvaluation).not.toHaveBeenCalled();
  });

  it('refuse toute correction plus de 24 h après la date de l’évaluation', async () => {
    // Aujourd'hui : 2026-10-20 ; évaluation du 2026-10-18 → fenêtre close (le 19 était le dernier jour).
    repository.findEvaluation.mockResolvedValue({ ...evaluation, evaluationDate: '2026-10-18' });
    await expect(service.updateEvaluation(ids.evaluation, { label: 'X' }, ids.user))
      .rejects.toMatchObject({ code: 'EVALUATION_EDIT_WINDOW_CLOSED', statusCode: 409 });
    expect(repository.updateEvaluation).not.toHaveBeenCalled();
  });

  it('autorise la suppression même après la fenêtre de correction', async () => {
    repository.findEvaluation.mockResolvedValue({ ...evaluation, evaluationDate: '2026-09-15' });
    await expect(service.deleteEvaluation(ids.evaluation, ids.user)).resolves.toEqual({ deleted: true, deletedGrades: 2 });
  });

  it('refuse la correction après validation des moyennes de la matière', async () => {
    repository.getSubjectCompletion.mockResolvedValue({ status: 'completed' });
    await expect(service.updateEvaluation(ids.evaluation, { label: 'X' }, ids.user))
      .rejects.toMatchObject({ code: 'SUBJECT_AVERAGES_VALIDATED', statusCode: 409 });
  });

  it('refuse l’évaluation d’un autre professeur', async () => {
    repository.findEvaluation.mockResolvedValue({ ...evaluation, teacherId: ids.otherTeacher });
    await expect(service.updateEvaluation(ids.evaluation, { label: 'X' }, ids.user))
      .rejects.toMatchObject({ code: 'EVALUATION_SCOPE_FORBIDDEN', statusCode: 403 });
  });

  it('refuse de modifier une note spontanée', async () => {
    repository.findEvaluation.mockResolvedValue({ ...evaluation, type: 'spontaneous' });
    await expect(service.updateEvaluation(ids.evaluation, { label: 'X' }, ids.user))
      .rejects.toMatchObject({ code: 'EVALUATION_NOT_EDITABLE', statusCode: 409 });
  });
});

describe('AcademicGradingService.deleteEvaluation', () => {
  it('journalise l’instantané, supprime puis recalcule les élèves notés', async () => {
    const result = await service.deleteEvaluation(ids.evaluation, ids.user);

    expect(result).toEqual({ deleted: true, deletedGrades: 2 });
    expect(repository.appendAudit).toHaveBeenCalledWith(expect.objectContaining({
      operation: 'evaluation_deleted',
      oldValue: expect.objectContaining({
        evaluation,
        grades: expect.any(Array),
        detachedAdjustments: [{ id: 'adj-1', studentId: ids.studentA, points: 2 }],
      }),
    }));
    expect(repository.deleteEvaluation).toHaveBeenCalledWith(ids.evaluation);
    const deleteOrder = repository.deleteEvaluation.mock.invocationCallOrder[0]!;
    expect(repository.appendAudit.mock.invocationCallOrder[0]!).toBeLessThan(deleteOrder);
    expect(repository.listStudentPeriodGrades.mock.invocationCallOrder[0]!).toBeGreaterThan(deleteOrder);
    // Plus aucune note dans la matière : la moyenne enregistrée est retirée.
    expect(repository.deleteAverage).toHaveBeenCalledWith(ids.studentA, ids.period, ids.subject);
  });

  it('refuse la suppression après validation des moyennes', async () => {
    repository.getSubjectCompletion.mockResolvedValue({ status: 'completed' });
    await expect(service.deleteEvaluation(ids.evaluation, ids.user))
      .rejects.toMatchObject({ code: 'SUBJECT_AVERAGES_VALIDATED', statusCode: 409 });
    expect(repository.deleteEvaluation).not.toHaveBeenCalled();
  });
});

describe('règles de dates d’une évaluation', () => {
  it('se corrige jusqu’au lendemain de sa date inclus', () => {
    expect(isEvaluationEditable('2026-10-19', '2026-10-19')).toBe(true);
    expect(isEvaluationEditable('2026-10-19', '2026-10-20')).toBe(true);
    expect(isEvaluationEditable('2026-10-19', '2026-10-21')).toBe(false);
    expect(isEvaluationEditable('2026-10-25', '2026-10-20')).toBe(true);
  });

  it('ouvre la saisie des notes le jour même de l’évaluation', () => {
    expect(isGradeEntryOpen('2026-10-21', '2026-10-20')).toBe(false);
    expect(isGradeEntryOpen('2026-10-20', '2026-10-20')).toBe(true);
    expect(isGradeEntryOpen('2026-10-19', '2026-10-20')).toBe(true);
  });

  it('refuse une note avant la date de l’évaluation', async () => {
    repository.findEvaluation.mockResolvedValue({ ...evaluation, evaluationDate: '2026-10-25' });
    await expect(service.upsertGrade(ids.evaluation, { studentId: ids.studentA, score: 12, maxScore: 20 }, ids.user))
      .rejects.toMatchObject({ code: 'GRADE_BEFORE_EVALUATION_DATE', statusCode: 409 });
  });
});

describe('arrêt des notes de fin d’année', () => {
  const periods = (reviewStartDate: string) => [
    { id: 'p1', schoolYearId: ids.schoolYear, type: 'trimester', orderIndex: 1, label: 'T1', startDate: '2026-09-01', reviewStartDate: '2026-12-01', endDate: '2026-12-20', isCompleted: false, closedClassIds: [] },
    { id: 'p3', schoolYearId: ids.schoolYear, type: 'trimester', orderIndex: 3, label: 'T3', startDate: '2027-03-01', reviewStartDate, endDate: '2027-06-30', isCompleted: false, closedClassIds: [] },
  ] as unknown as Parameters<typeof isFinalPeriodCalculationStarted>[0];

  it('commence le jour du début de la revue de la dernière période', () => {
    expect(isFinalPeriodCalculationStarted(periods('2027-05-31'), '2027-05-30')).toBe(false);
    expect(isFinalPeriodCalculationStarted(periods('2027-05-31'), '2027-05-31')).toBe(true);
  });

  it('ne s’applique pas tant que la dernière période n’est pas la troisième (trimestres)', () => {
    expect(isFinalPeriodCalculationStarted(periods('2027-05-31').slice(0, 1), '2027-12-01')).toBe(false);
    expect(isFinalPeriodCalculationStarted([], '2027-12-01')).toBe(false);
  });

  it('indique sur chaque classe du contexte prof si de nouvelles évaluations sont possibles', async () => {
    const classes = [{ id: ids.schoolClass, name: '6A', levelId: ids.level, levelName: '6e', schoolYearId: ids.schoolYear, schoolYearLabel: '2026-2027', isHomeroomTeacher: false }];
    (repository as unknown as { listTeacherAcademicClasses: ReturnType<typeof vi.fn> }).listTeacherAcademicClasses = vi.fn().mockResolvedValue(classes);
    (repository as unknown as { listTeacherGradingPeriods: ReturnType<typeof vi.fn> }).listTeacherGradingPeriods = vi.fn().mockResolvedValue([]);
    repository.listGradingPeriods.mockResolvedValue(periods('2027-05-31'));

    vi.setSystemTime(new Date('2027-05-20T09:00:00.000Z'));
    expect((await service.getTeacherAcademicContext(ids.user)).classes[0]).toMatchObject({ newEvaluationsOpen: true });
    vi.setSystemTime(new Date('2027-06-02T09:00:00.000Z'));
    expect((await service.getTeacherAcademicContext(ids.user)).classes[0]).toMatchObject({ newEvaluationsOpen: false });
  });
});
