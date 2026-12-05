import { canonicalizeSubject, normalizeSubjectKey } from '../../shared/utils/subject-normalization.js';
import { addDaysIso, todayInBusinessTimezone } from '../../shared/utils/business-time.js';
import {
  calculateGeneralAverage,
  calculateStudentSubjectAverages,
} from './academic-grading.calculations.js';
import { AcademicGradingRepository, type GradeAdjustmentItem } from './academic-grading.repository.js';
import { isClassClosedInPeriod, validatePeriodChange, validatePeriodSequence } from './grading-period-capabilities.js';
import { isFinalPeriodCalculationStarted, resolvePedagogicalEntryPeriod } from './pedagogical-entry-period.js';
import type {
  ClaimResponseInput,
  TeacherClaimDetail,
  CompletionInput,
  CreateEvaluationInput,
  CreateGradingPeriodInput,
  CreateSubjectInput,
  CreateSubjectsBulkInput,
  UpdateSubjectsBulkInput,
  UpdateGradingCalendarInput,
  UpdateGradingPeriodInput,
  UpdateSubjectInput,
  UpdateEvaluationInput,
  UpsertEvaluationGradeInput,
  SpontaneousBonusInput,
  SpontaneousGradeInput,
  SpontaneousScoreInput,
  UpdateGradeAdjustmentInput,
} from './academic-grading.types.js';

export class AcademicGradingError extends Error {
  constructor(message: string, public readonly statusCode: number, public readonly code: string) {
    super(message);
    this.name = 'AcademicGradingError';
  }
}

const dbCode = (error: unknown): string => {
  let current = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (!current || typeof current !== 'object') return '';
    if ('code' in current && typeof current.code === 'string') return current.code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return '';
};

export type PreparationReason = 'PERIOD_CLOSED' | 'SCHOOL_YEAR_CLOSED' | 'CLASS_INACTIVE' | 'NO_EVALUATIONS' | 'GRADES_INCOMPLETE' | 'ADJUSTMENTS_PENDING' | 'SUBJECT_COMPLETED';

export function subjectPreparation(input: {
  evaluationCount: number; expectedGrades: number; enteredGrades: number;
  /** Bonus / malus encore en attente d'un devoir (ils bloquent le calcul comme une note manquante). */
  pendingAdjustments?: number;
  calculationStarted: boolean; status: 'in_progress' | 'completed'; periodClosed: boolean;
  closureReason?: 'SCHOOL_YEAR_CLOSED' | 'CLASS_INACTIVE' | 'PERIOD_CLOSED' | null;
}) {
  const missingGrades = Math.max(0, input.expectedGrades - input.enteredGrades);
  const reasons: PreparationReason[] = [];
  if (input.periodClosed) reasons.push(input.closureReason ?? 'PERIOD_CLOSED');
  if (input.status === 'completed' && input.calculationStarted) reasons.push('SUBJECT_COMPLETED');
  if (input.evaluationCount === 0) reasons.push('NO_EVALUATIONS');
  if (missingGrades > 0) reasons.push('GRADES_INCOMPLETE');
  const pendingAdjustments = input.pendingAdjustments ?? 0;
  if (pendingAdjustments > 0) reasons.push('ADJUSTMENTS_PENDING');
  const ready = reasons.length === 0;
  return {
    evaluationCount: input.evaluationCount,
    expectedGrades: input.expectedGrades,
    enteredGrades: input.enteredGrades,
    missingGrades,
    pendingAdjustments,
    reasons,
    canStartCalculation: ready && !input.calculationStarted,
    canRecalculate: ready && input.calculationStarted,
    canFinalize: ready && input.calculationStarted,
  };
}

const assertPeriodOrder = (type: 'trimester' | 'semester', orderIndex: number): void => {
  const maximum = type === 'trimester' ? 3 : 2;
  if (orderIndex > maximum) {
    throw new AcademicGradingError(
      `${type === 'trimester' ? 'Trimester' : 'Semester'} order must be between 1 and ${maximum}`,
      400,
      'INVALID_GRADING_PERIOD_ORDER'
    );
  }
};

const toSlotDateTime = (date: string, time: string): Date =>
  new Date(`${date}T${time.slice(0, 5)}:00.000Z`);

const dayOfWeekFromIsoDate = (date: string): number => {
  const day = new Date(`${date}T00:00:00.000Z`).getUTCDay();
  return day === 0 ? 7 : day;
};

export const isWithinSpontaneousGradeWindow = (
  evaluationDate: string,
  slotStartTime: string,
  slotEndTime: string,
  now = new Date()
): boolean => {
  const slotStart = toSlotDateTime(evaluationDate, slotStartTime);
  const slotEnd = toSlotDateTime(evaluationDate, slotEndTime);
  const deadline = new Date(slotEnd.getTime() + 24 * 60 * 60 * 1000);
  return now >= slotStart && now <= deadline;
};

const formatFrDate = (isoDate: string): string => isoDate.split('-').reverse().join('/');

/** Décision de Serge (nov. 2026) : l'évaluation se corrige jusqu'à 24 h après sa date ; ensuite, suppression seulement. */
export const isEvaluationEditable = (evaluationDate: string | null, today = todayInBusinessTimezone()): boolean =>
  evaluationDate === null || today <= addDaysIso(evaluationDate, 1);

/** Décision de Serge (nov. 2026) : les notes se saisissent à partir du jour de l'évaluation. */
export const isGradeEntryOpen = (evaluationDate: string | null, today = todayInBusinessTimezone()): boolean =>
  evaluationDate === null || evaluationDate <= today;

export class AcademicGradingService {
  constructor(private readonly repository: AcademicGradingRepository) {}

  private async syncAssignmentsFromSchedule(subject: { id: string; levelId: string; name: string }): Promise<void> {
    const candidates = await this.repository.listScheduleAssignmentsForLevel(subject.levelId);
    const subjectKey = normalizeSubjectKey(subject.name);
    for (const candidate of candidates) {
      if (normalizeSubjectKey(candidate.subjectName) === subjectKey) {
        await this.repository.ensureTeacherSubjectAssignment(
          candidate.teacherId,
          subject.id,
          candidate.classId
        );
      }
    }
  }

  async listSubjects(levelId?: string) {
    return { subjects: await this.repository.listSubjects(levelId) };
  }

  /** À la création, une matière déjà connue sous une autre graphie garde celle de l'école (pas de doublon). */
  private async canonicalNewSubjectName(value: string): Promise<string> {
    const known = await this.repository.listSubjects();
    return canonicalizeSubject(value, known.map((subject) => subject.name));
  }

  async createSubject(input: CreateSubjectInput) {
    const name = await this.canonicalNewSubjectName(input.name);
    try {
      const subject = await this.repository.createSubject({ ...input, name });
      await this.syncAssignmentsFromSchedule(subject);
      return subject;
    } catch (error) {
      if (dbCode(error) === '23503') {
        throw new AcademicGradingError('Niveau introuvable', 400, 'SUBJECT_LEVEL_NOT_FOUND');
      }
      if (dbCode(error) === '23505') {
        throw new AcademicGradingError('Cette matière existe déjà pour ce niveau', 409, 'SUBJECT_CONFLICT');
      }
      throw error;
    }
  }

  async createSubjectsBulk(input: CreateSubjectsBulkInput) {
    const name = await this.canonicalNewSubjectName(input.name);
    const levelIds = input.assignments.map((assignment) => assignment.levelId);
    const conflicts = await this.repository.listSubjectConflicts(levelIds, name);
    if (conflicts.length > 0) {
      throw new AcademicGradingError(
        `Cette matière existe déjà pour : ${conflicts.map((item) => item.levelName).join(', ')}`,
        409,
        'SUBJECT_BATCH_CONFLICT'
      );
    }

    try {
      const subjects = [];
      for (const assignment of input.assignments) {
        const subject = await this.repository.createSubject({
          levelId: assignment.levelId,
          name,
          abbreviation: input.abbreviation,
          coefficient: assignment.coefficient,
        });
        await this.syncAssignmentsFromSchedule(subject);
        subjects.push(subject);
      }
      return subjects;
    } catch (error) {
      if (dbCode(error) === '23503') {
        throw new AcademicGradingError('Niveau introuvable', 400, 'SUBJECT_LEVEL_NOT_FOUND');
      }
      if (dbCode(error) === '23505') {
        throw new AcademicGradingError('Cette matière existe déjà pour l’un des niveaux choisis', 409, 'SUBJECT_BATCH_CONFLICT');
      }
      throw error;
    }
  }

  async updateSubjectsBulk(input: UpdateSubjectsBulkInput) {
    const name = canonicalizeSubject(input.name);
    const existingAssignments = input.assignments.filter((assignment) => assignment.subjectId !== undefined);
    const newAssignments = input.assignments.filter((assignment) => assignment.subjectId === undefined);
    const currentSubjects = await Promise.all(
      existingAssignments.map(async (assignment) => ({
        assignment,
        subject: await this.repository.findSubject(assignment.subjectId!),
      }))
    );
    const missingSubject = currentSubjects.find((item) => !item.subject);
    if (missingSubject) {
      throw new AcademicGradingError('Matière introuvable', 404, 'SUBJECT_NOT_FOUND');
    }

    const originalNameKeys = new Set(
      currentSubjects.map((item) => normalizeSubjectKey(item.subject!.name))
    );
    if (originalNameKeys.size !== 1) {
      throw new AcademicGradingError(
        'Les matières sélectionnées ne forment pas un même groupe',
        400,
        'SUBJECT_BATCH_GROUP_MISMATCH'
      );
    }

    const levelMismatch = currentSubjects.find(
      (item) => item.subject!.levelId !== item.assignment.levelId
    );
    if (levelMismatch) {
      throw new AcademicGradingError(
        'Le niveau d’une matière existante ne peut pas être modifié',
        400,
        'SUBJECT_LEVEL_IMMUTABLE'
      );
    }

    const selectedSubjectIds = new Set(existingAssignments.map((assignment) => assignment.subjectId));
    const conflicts = (await this.repository.listSubjectConflicts(
      input.assignments.map((assignment) => assignment.levelId),
      name
    )).filter((conflict) => !selectedSubjectIds.has(conflict.id));
    if (conflicts.length > 0) {
      throw new AcademicGradingError(
        `Cette matière existe déjà pour : ${conflicts.map((item) => item.levelName).join(', ')}`,
        409,
        'SUBJECT_BATCH_CONFLICT'
      );
    }

    for (const { assignment, subject } of currentSubjects) {
      await this.assertCoefficientEditable(subject, assignment.coefficient);
    }

    try {
      const subjects = [];
      for (const { assignment } of currentSubjects) {
        const subject = await this.repository.updateSubject(assignment.subjectId!, {
          name,
          abbreviation: input.abbreviation,
          coefficient: assignment.coefficient,
        });
        if (!subject) throw new AcademicGradingError('Matière introuvable', 404, 'SUBJECT_NOT_FOUND');
        await this.syncAssignmentsFromSchedule(subject);
        subjects.push(subject);
      }
      for (const assignment of newAssignments) {
        const subject = await this.repository.createSubject({
          levelId: assignment.levelId,
          name,
          abbreviation: input.abbreviation,
          coefficient: assignment.coefficient,
        });
        await this.syncAssignmentsFromSchedule(subject);
        subjects.push(subject);
      }
      return subjects;
    } catch (error) {
      if (error instanceof AcademicGradingError) throw error;
      if (dbCode(error) === '23503') {
        throw new AcademicGradingError('Niveau introuvable', 400, 'SUBJECT_LEVEL_NOT_FOUND');
      }
      if (dbCode(error) === '23505') {
        throw new AcademicGradingError('Cette matière existe déjà pour l’un des niveaux choisis', 409, 'SUBJECT_BATCH_CONFLICT');
      }
      throw error;
    }
  }

  /**
   * F2-U3-04 (Q2-U3-2) : le coefficient d'une matière est figé dès la première évaluation de l'année scolaire en cours.
   * Avant, il se modifie librement (aucune moyenne ne l'a encore utilisé) ; après, 409.
   */
  private async assertCoefficientEditable(subject: { id: string; coefficient: number } | null, nextCoefficient: number | undefined) {
    if (!subject || nextCoefficient === undefined || Number(nextCoefficient) === Number(subject.coefficient)) return;
    if (await this.repository.subjectHasEvaluationsInActiveYear(subject.id)) {
      throw new AcademicGradingError(
        'Le coefficient de cette matière ne peut plus changer : des évaluations de l’année en cours l’ont déjà utilisé.',
        409,
        'SUBJECT_COEFFICIENT_LOCKED'
      );
    }
  }

  async updateSubject(id: string, input: UpdateSubjectInput) {
    try {
      await this.assertCoefficientEditable(await this.repository.findSubject(id), input.coefficient);
      const subject = await this.repository.updateSubject(id, {
        ...input,
        ...(input.name ? { name: canonicalizeSubject(input.name) } : {}),
      });
      if (!subject) throw new AcademicGradingError('Matière introuvable', 404, 'SUBJECT_NOT_FOUND');
      await this.syncAssignmentsFromSchedule(subject);
      return subject;
    } catch (error) {
      if (error instanceof AcademicGradingError) throw error;
      if (dbCode(error) === '23505') {
        throw new AcademicGradingError('Cette matière existe déjà pour ce niveau', 409, 'SUBJECT_CONFLICT');
      }
      throw error;
    }
  }

  async deleteSubject(id: string) {
    try {
      if (!(await this.repository.deleteSubject(id))) {
        throw new AcademicGradingError('Matière introuvable', 404, 'SUBJECT_NOT_FOUND');
      }
    } catch (error) {
      if (error instanceof AcademicGradingError) throw error;
      if (dbCode(error) === '23503') {
        throw new AcademicGradingError('Cette matière est utilisée : elle ne peut pas être supprimée', 409, 'SUBJECT_IN_USE');
      }
      throw error;
    }
  }

  async listGradingPeriods(schoolYearId?: string) {
    return { gradingPeriods: await this.repository.listGradingPeriods(schoolYearId) };
  }

  private async assertPeriod(input: CreateGradingPeriodInput): Promise<void> {
    assertPeriodOrder(input.type, input.orderIndex);
    const schoolYear = await this.repository.getSchoolYear(input.schoolYearId);
    if (!schoolYear) {
      throw new AcademicGradingError('Année scolaire introuvable', 400, 'GRADING_PERIOD_SCHOOL_YEAR_NOT_FOUND');
    }
    if (schoolYear.status !== 'active') {
      throw new AcademicGradingError('L’année scolaire doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
    }
    if (schoolYear.startDate > new Date().toISOString().slice(0, 10)) {
      throw new AcademicGradingError('Cette année scolaire n’a pas encore commencé.', 409, 'SCHOOL_YEAR_NOT_STARTED');
    }
    if (input.startDate < schoolYear.startDate || input.endDate > schoolYear.endDate) {
      throw new AcademicGradingError('La période doit être comprise dans son année scolaire', 400, 'GRADING_PERIOD_OUTSIDE_SCHOOL_YEAR');
    }
    if (schoolYear.gradingPeriodType !== input.type) {
      throw new AcademicGradingError('La période doit suivre le découpage de l’année scolaire (trimestres ou semestres)', 409, 'GRADING_PERIOD_TYPE_CONFLICT');
    }
    const existing = await this.repository.listGradingPeriods(input.schoolYearId);
    const error = validatePeriodSequence([...existing.filter((period) => period.orderIndex !== input.orderIndex), input]);
    if (error) throw new AcademicGradingError(error, 409, 'GRADING_PERIOD_SEQUENCE_INVALID');
  }

  async createGradingPeriod(input: CreateGradingPeriodInput) {
    await this.assertPeriod(input);
    try {
      return await this.repository.createGradingPeriod(input);
    } catch (error) {
      if (dbCode(error) === '23505') {
        throw new AcademicGradingError('Cette période existe déjà', 409, 'GRADING_PERIOD_CONFLICT');
      }
      throw error;
    }
  }

  async updateGradingPeriod(id: string, input: UpdateGradingPeriodInput) {
    const current = await this.repository.findGradingPeriod(id);
    if (!current) throw new AcademicGradingError('Période introuvable', 404, 'GRADING_PERIOD_NOT_FOUND');
    if (await this.repository.hasGeneratedCards(id)) {
      throw new AcademicGradingError('Le calendrier est figé depuis la génération des bulletins', 409, 'GRADING_PERIOD_CARDS_EXIST');
    }
    const merged = {
      schoolYearId: current.schoolYearId,
      type: current.type,
      orderIndex: input.orderIndex ?? current.orderIndex,
      label: input.label ?? current.label,
      startDate: input.startDate ?? current.startDate,
      reviewStartDate: input.reviewStartDate ?? current.reviewStartDate,
      endDate: input.endDate ?? current.endDate,
    };
    if (merged.startDate > merged.endDate) {
      throw new AcademicGradingError('La date de fin doit être postérieure ou égale à la date de début.', 400, 'INVALID_GRADING_PERIOD_DATES');
    }
    if (merged.reviewStartDate < merged.startDate || merged.reviewStartDate > merged.endDate) {
      throw new AcademicGradingError('Le début de revue doit se situer entre le début et la fin de la période.', 400, 'INVALID_GRADING_PERIOD_DATES');
    }
    assertPeriodOrder(merged.type, merged.orderIndex);
    const schoolYear = await this.repository.getSchoolYear(merged.schoolYearId);
    if (!schoolYear || merged.startDate < schoolYear.startDate || merged.endDate > schoolYear.endDate) {
      throw new AcademicGradingError('La période doit être comprise dans son année scolaire', 400, 'GRADING_PERIOD_OUTSIDE_SCHOOL_YEAR');
    }
    if (schoolYear.status !== 'active') {
      throw new AcademicGradingError('L’année scolaire doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
    }
    const periods = await this.repository.listGradingPeriods(merged.schoolYearId);
    const error = validatePeriodChange([...periods.filter((period) => period.id !== id), merged], merged.orderIndex);
    if (error) throw new AcademicGradingError(error, 409, 'GRADING_PERIOD_SEQUENCE_INVALID');
    try {
      return await this.repository.updateGradingPeriod(id, input);
    } catch (error) {
      if (dbCode(error) === '23505') {
        throw new AcademicGradingError('Cette période existe déjà', 409, 'GRADING_PERIOD_CONFLICT');
      }
      throw error;
    }
  }

  /**
   * Enregistre plusieurs périodes d'une même année en une fois. Modifiées une par une, certaines dates
   * obligeaient à commencer par la période suivante pour garder le recouvrement.
   */
  async updateGradingCalendar(schoolYearId: string, input: UpdateGradingCalendarInput) {
    const schoolYear = await this.repository.getSchoolYear(schoolYearId);
    if (!schoolYear) throw new AcademicGradingError('Année scolaire introuvable', 404, 'GRADING_PERIOD_SCHOOL_YEAR_NOT_FOUND');
    if (schoolYear.status !== 'active') {
      throw new AcademicGradingError('L’année scolaire doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
    }
    const periods = await this.repository.listGradingPeriods(schoolYearId);
    const changes = new Map(input.periods.map((period) => [period.id, period]));
    if (input.periods.some((change) => !periods.some((period) => period.id === change.id))) {
      throw new AcademicGradingError('Période introuvable', 404, 'GRADING_PERIOD_NOT_FOUND');
    }
    const merged = periods.map((period) => ({ ...period, ...changes.get(period.id) }));
    for (const period of merged.filter((candidate) => changes.has(candidate.id))) {
      if (await this.repository.hasGeneratedCards(period.id)) {
        throw new AcademicGradingError(`Le calendrier de ${period.label} est figé depuis la génération des bulletins`, 409, 'GRADING_PERIOD_CARDS_EXIST');
      }
      if (period.startDate < schoolYear.startDate || period.endDate > schoolYear.endDate) {
        throw new AcademicGradingError(`${period.label} doit être comprise dans son année scolaire`, 400, 'GRADING_PERIOD_OUTSIDE_SCHOOL_YEAR');
      }
      const error = validatePeriodChange(merged, period.orderIndex);
      if (error) throw new AcademicGradingError(`${period.label} : ${error}`, 409, 'GRADING_PERIOD_SEQUENCE_INVALID');
    }
    await this.repository.updateGradingCalendar(input.periods);
    return this.listGradingPeriods(schoolYearId);
  }

  async deleteGradingPeriod(id: string) {
    try {
      const period = await this.repository.findGradingPeriod(id);
      if (period) {
        const schoolYear = await this.repository.getSchoolYear(period.schoolYearId);
        if (schoolYear?.status !== 'active') {
          throw new AcademicGradingError('L’année scolaire doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
        }
      }
      if (!(await this.repository.deleteGradingPeriod(id))) {
        throw new AcademicGradingError('Période introuvable', 404, 'GRADING_PERIOD_NOT_FOUND');
      }
    } catch (error) {
      if (error instanceof AcademicGradingError) throw error;
      if (dbCode(error) === '23503') {
        throw new AcademicGradingError('Cette période est utilisée : elle ne peut pas être supprimée', 409, 'GRADING_PERIOD_IN_USE');
      }
      throw error;
    }
  }

  private async teacherIdForUser(userId: string): Promise<string> {
    const teacherId = await this.repository.findTeacherByUserId(userId);
    if (!teacherId) throw new AcademicGradingError('Profil professeur introuvable', 403, 'TEACHER_PROFILE_NOT_FOUND');
    return teacherId;
  }

  private async assertSubjectOpen(
    classId: string,
    subjectId: string,
    gradingPeriodId: string,
  ): Promise<void> {
    await this.repository.lockClassPeriod(classId, gradingPeriodId);
    const [period, schoolClass] = await Promise.all([
      this.repository.findGradingPeriod(gradingPeriodId),
      this.repository.getClassScope(classId),
    ]);
    if (!period) {
      throw new AcademicGradingError('Période introuvable', 400, 'GRADING_PERIOD_NOT_FOUND');
    }
    if (schoolClass?.schoolYearStatus === 'closed') {
      throw new AcademicGradingError('L’année scolaire est clôturée', 409, 'SCHOOL_YEAR_CLOSED');
    }
    if (schoolClass?.schoolYearStatus !== 'active') {
      throw new AcademicGradingError('L’année scolaire doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
    }
    const schoolYear = schoolClass.schoolYearId
      ? await this.repository.getSchoolYear(schoolClass.schoolYearId) : null;
    if (!schoolYear || schoolYear.startDate > new Date().toISOString().slice(0, 10)) {
      throw new AcademicGradingError('Cette année scolaire n’a pas encore commencé.', 409, 'SCHOOL_YEAR_NOT_STARTED');
    }
    if (schoolClass?.isActive === false) {
      throw new AcademicGradingError('La classe est inactive', 409, 'CLASS_INACTIVE');
    }
    if (isClassClosedInPeriod(period, classId)) {
      throw new AcademicGradingError(
        'Cette période est finalisée : ses bulletins ont déjà été générés',
        409,
        'GRADING_PERIOD_COMPLETED'
      );
    }
    const completion = await this.repository.getSubjectCompletion(classId, subjectId, gradingPeriodId);
    if (completion?.status === 'completed') {
      throw new AcademicGradingError(
        'La saisie est clôturée pour cette classe, cette matière et cette période',
        409,
        'SUBJECT_AVERAGES_VALIDATED'
      );
    }
  }

  async getTeacherAcademicContext(userId: string) {
    const teacherId = await this.teacherIdForUser(userId);
    const [classes, gradingPeriods] = await Promise.all([
      this.repository.listTeacherAcademicClasses(teacherId),
      this.repository.listTeacherGradingPeriods(teacherId),
    ]);
    // Arrêt des notes de fin d'année : calculé une fois par année scolaire, indiqué sur chaque classe pour
    // que l'interface masque « Programmer une évaluation » et « Note spontanée ».
    const closedYears = new Set<string>();
    for (const yearId of new Set(classes.map((item) => item.schoolYearId))) {
      if (isFinalPeriodCalculationStarted(await this.repository.listGradingPeriods(yearId))) closedYears.add(yearId);
    }
    return {
      classes: classes.map((item) => ({ ...item, newEvaluationsOpen: !closedYears.has(item.schoolYearId) })),
      gradingPeriods,
    };
  }

  async getEntryPeriod(classId: string, date: string, userId: string) {
    const teacherId = await this.teacherIdForUser(userId);
    if (!(await this.repository.findTeacherClassScope(teacherId, classId))) {
      throw new AcademicGradingError('Cette classe ne fait pas partie de vos classes', 403, 'EVALUATION_SCOPE_FORBIDDEN');
    }
    return this.resolveEntryPeriodForClass(classId, date);
  }

  private async resolveEntryPeriodForClass(classId: string, date: string) {
    const schoolClass = await this.repository.getClassScope(classId);
    if (!schoolClass?.schoolYearId || !schoolClass.isActive || schoolClass.schoolYearStatus !== 'active') {
      return { period: null, state: 'unavailable' as const, code: 'CLASS_OR_YEAR_NOT_OPEN' as const };
    }
    const schoolYear = await this.repository.getSchoolYear(schoolClass.schoolYearId);
    if (!schoolYear || schoolYear.startDate > new Date().toISOString().slice(0, 10)) {
      return { period: null, state: 'unavailable' as const, code: 'SCHOOL_YEAR_NOT_STARTED' as const };
    }
    return resolvePedagogicalEntryPeriod(
      await this.repository.listGradingPeriods(schoolClass.schoolYearId), date, classId,
    );
  }

  /** Espace de saisie prof : créneaux, matières et évaluations d'une classe/période. */
  async listEvaluationsForTeacher(classId: string, gradingPeriodId: string, userId: string, date?: string) {
    const teacherId = await this.teacherIdForUser(userId);
    const scope = await this.repository.findTeacherClassScope(teacherId, classId);
    if (!scope) {
      throw new AcademicGradingError('Cette classe ne fait pas partie de vos classes', 403, 'EVALUATION_SCOPE_FORBIDDEN');
    }
    const [schoolClass, period] = await Promise.all([
      this.repository.getClassScope(classId),
      this.repository.findGradingPeriod(gradingPeriodId),
    ]);
    if (!schoolClass || !period || schoolClass.schoolYearId !== period.schoolYearId) {
      throw new AcademicGradingError('Cette période ne correspond pas à l’année de la classe', 403, 'EVALUATION_PERIOD_FORBIDDEN');
    }
    if (schoolClass.schoolYearStatus === 'draft') {
      throw new AcademicGradingError('L’année scolaire doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
    }
    const [rawLessonSlots, assignedSubjects, scheduledSubjects, levelSubjects, evaluations, completion, correctionStatuses, gradeProgress, savedAverages, adjustments] = await Promise.all([
      this.repository.listTeacherLessonSlotsForClass(teacherId, classId, date),
      this.repository.listTeacherAssignedSubjectsForClass(teacherId, classId),
      this.repository.listTeacherScheduleSubjects(teacherId, classId),
      scope.levelId ? this.repository.listSubjects(scope.levelId) : Promise.resolve([]),
      this.repository.listEvaluationsWithGrades(teacherId, classId, gradingPeriodId),
      this.repository.getCompletion(classId, gradingPeriodId),
      this.repository.listCorrectionStatuses(classId, gradingPeriodId),
      this.repository.getScheduledGradeProgress(teacherId, classId, gradingPeriodId),
      this.repository.listClassSubjectAverages(classId, gradingPeriodId),
      this.repository.listTeacherGradeAdjustments(teacherId, classId, gradingPeriodId),
    ]);
    const pendingAdjustmentsBySubject = new Map<string, number>();
    for (const adjustment of adjustments) {
      if (adjustment.appliesTo === 'evaluation' && !adjustment.evaluationId) {
        pendingAdjustmentsBySubject.set(adjustment.subjectId, (pendingAdjustmentsBySubject.get(adjustment.subjectId) ?? 0) + 1);
      }
    }
    const assignedSubjectIds = new Set(assignedSubjects.map((subject) => subject.id));
    const scheduledSubjectIds = new Set(scheduledSubjects.map((item) => item.subjectId).filter((id): id is string => Boolean(id)));
    const scheduledSubjectKeys = new Set(scheduledSubjects.map((item) => normalizeSubjectKey(item.subjectName)));
    const subjects = levelSubjects.filter(
      (subject) => assignedSubjectIds.has(subject.id) || scheduledSubjectIds.has(subject.id)
        || scheduledSubjectKeys.has(normalizeSubjectKey(subject.name))
    );
    const lessonSlots = rawLessonSlots.map((slot) => ({
      ...slot,
      subjectId: slot.subjectId,
    }));
    const subjectIds = new Set(subjects.map((subject) => subject.id));
    const progressBySubject = new Map(gradeProgress.map((item) => [item.subjectId, item]));
    const closureReason = schoolClass.schoolYearStatus === 'closed' ? 'SCHOOL_YEAR_CLOSED'
      : schoolClass.isActive === false ? 'CLASS_INACTIVE'
        : isClassClosedInPeriod(period, classId) ? 'PERIOD_CLOSED' : null;
    const periodClosed = closureReason !== null;
    return {
      lessonSlots,
      subjects,
      evaluations,
      // Bonus / malus du professeur : rattachés à un devoir, en attente, ou anciens (sur la moyenne).
      adjustments: adjustments.filter((item) => subjectIds.has(item.subjectId)),
      completion: completion.filter((item) => subjectIds.has(item.subjectId)),
      correctionStatuses: correctionStatuses.filter((item) => subjectIds.has(item.subjectId)),
      // Moyennes enregistrées par le serveur : l'écran de calcul les affiche sans les recalculer.
      averages: savedAverages.filter((item) => subjectIds.has(item.subjectId)),
      periodState: {
        isClosed: periodClosed,
        schoolYearStatus: schoolClass.schoolYearStatus,
        classActive: schoolClass.isActive,
        notesEntryOpen: period.notesEntryOpen,
        reviewOpen: period.conductReviewOpen,
        reason: closureReason,
      },
      preparation: subjects.map((subject) => {
        const state = completion.find((item) => item.subjectId === subject.id);
        const counts = progressBySubject.get(subject.id);
        const correction = correctionStatuses.find((item) => item.subjectId === subject.id);
        return {
          subjectId: subject.id,
          subjectName: subject.name,
          status: state?.status ?? 'in_progress',
          calculationStarted: state?.calculationStarted ?? false,
          /** Matière déclarée « sans évaluation » : validée à vide, sans moyenne. */
          noEvaluation: state?.noEvaluation ?? false,
          correctionStatus: correction?.status ?? null,
          ...subjectPreparation({
            evaluationCount: counts?.evaluationCount ?? 0,
            expectedGrades: counts?.expectedGrades ?? 0,
            enteredGrades: counts?.enteredGrades ?? 0,
            pendingAdjustments: pendingAdjustmentsBySubject.get(subject.id) ?? 0,
            calculationStarted: state?.calculationStarted ?? false,
            status: state?.status ?? 'in_progress',
            periodClosed,
            closureReason,
          }),
        };
      }),
    };
  }

  private async assertEvaluationScope(
    input: CreateEvaluationInput,
    teacherId: string,
  ): Promise<void> {
    const [initialSlot, subject, period, schoolClass] = await Promise.all([
      input.lessonSlotId ? this.repository.getLessonSlotScope(input.lessonSlotId) : Promise.resolve(null),
      this.repository.findSubject(input.subjectId),
      this.repository.findGradingPeriod(input.gradingPeriodId),
      this.repository.getClassScope(input.classId),
    ]);
    let slot = initialSlot;
    if (!subject) throw new AcademicGradingError('Matière introuvable', 400, 'SUBJECT_NOT_FOUND');
    if (!period) throw new AcademicGradingError('Période introuvable', 400, 'GRADING_PERIOD_NOT_FOUND');
    if (!schoolClass) throw new AcademicGradingError('Classe introuvable', 400, 'CLASS_NOT_FOUND');
    if (input.evaluationDate && (input.evaluationDate < period.startDate || input.evaluationDate > period.endDate)) {
      throw new AcademicGradingError('La date de l’évaluation doit être comprise dans la période', 400, 'EVALUATION_DATE_OUTSIDE_PERIOD');
    }
    if (schoolClass.levelId !== subject.levelId || schoolClass.schoolYearId !== period.schoolYearId) {
      throw new AcademicGradingError('La matière ou la période ne correspond pas à la classe', 400, 'EVALUATION_SCOPE_MISMATCH');
    }
    const entry = await this.resolveEntryPeriodForClass(input.classId, input.evaluationDate ?? '');
    if (!entry.period || entry.period.id !== input.gradingPeriodId) {
      throw new AcademicGradingError(
        entry.code === 'FINAL_PERIOD_CALCULATION_STARTED'
          ? 'Le calcul des moyennes de la dernière période a commencé : aucune nouvelle évaluation ni note spontanée ne peut être créée pour cette année.'
          : entry.code === 'SCHOOL_YEAR_NOT_STARTED'
            ? 'Cette année scolaire n’a pas encore commencé.'
          : 'La période de saisie pour cette date est indisponible ou différente. Vérifiez le calendrier auprès de la direction.',
        409,
        entry.code ?? 'ENTRY_PERIOD_MISMATCH',
      );
    }
    const assigned = await this.repository.hasTeacherSubjectAssignment(teacherId, subject.id, input.classId);
    if (!assigned) {
      throw new AcademicGradingError('Cette matière ne vous est pas attribuée dans cette classe', 403, 'EVALUATION_SCOPE_FORBIDDEN');
    }
    if (input.lessonSlotId && !slot) throw new AcademicGradingError('Créneau introuvable', 400, 'LESSON_SLOT_NOT_FOUND');
    if (slot && (slot.teacherId !== teacherId || slot.classId !== input.classId)) {
      throw new AcademicGradingError('Ce créneau ne fait pas partie de votre emploi du temps', 403, 'EVALUATION_SCOPE_FORBIDDEN');
    }
    if (input.type === 'spontaneous' && slot && !slot.subjectId && input.lessonSlotId) {
      const repaired = await this.repository.repairUnambiguousLessonSubject(
        input.lessonSlotId, teacherId, input.classId, input.subjectId,
      );
      if (repaired) slot = await this.repository.getLessonSlotScope(input.lessonSlotId);
    }
    if (slot && !slot.subjectId) {
      throw new AcademicGradingError('Corrigez la matière officielle de ce créneau auprès de la direction', 409, 'SCHEDULE_SUBJECT_REPAIR_REQUIRED');
    }
    if (slot && slot.subjectId !== subject.id) {
      throw new AcademicGradingError('La matière ne correspond pas à celle du créneau', 400, 'EVALUATION_SUBJECT_MISMATCH');
    }

    await this.assertSubjectOpen(input.classId, input.subjectId, input.gradingPeriodId);

  }

  async createEvaluation(input: CreateEvaluationInput, userId: string) {
    return this.repository.transaction((repository) =>
      new AcademicGradingService(repository).createEvaluationInTransaction(input, userId));
  }

  private async createEvaluationInTransaction(input: CreateEvaluationInput, userId: string) {
    const teacherId = await this.teacherIdForUser(userId);
    await this.assertEvaluationScope(input, teacherId);
    const evaluation = await this.repository.createEvaluation(input, teacherId);
    await this.repository.enqueueEvaluationPlanned(evaluation, false);
    const claimId = await this.repository.activeCorrectionClaimId(input.classId, input.subjectId, input.gradingPeriodId);
    await this.repository.appendAudit({
      actorUserId: userId, classId: input.classId, subjectId: input.subjectId,
      gradingPeriodId: input.gradingPeriodId, evaluationId: evaluation.id,
      claimId,
      operation: 'evaluation_created', oldValue: null, newValue: evaluation,
    });
    // Les bonus / malus « prochain devoir » donnés jusqu'à cette date s'y rattachent. Ils
    // compteront dès que la note de l'élève sera saisie (aucune moyenne ne change ici).
    const attached = await this.repository.attachPendingAdjustmentsToEvaluation(evaluation);
    if (attached.length > 0) {
      await this.repository.appendAudit({
        actorUserId: userId, classId: input.classId, subjectId: input.subjectId,
        gradingPeriodId: input.gradingPeriodId, evaluationId: evaluation.id, claimId,
        operation: 'adjustments_attached', oldValue: null, newValue: attached.map((item) => item.id),
      });
    }
    return { evaluation, routedToPeriod: null, attachedAdjustments: attached.length };
  }

  /**
   * Évaluation appartenant au professeur. Corrections : devoirs programmés seulement.
   * Suppression : aussi une note spontanée sur 20 donnée par erreur.
   */
  private async ownedScheduledEvaluation(evaluationId: string, teacherId: string, options: { allowSpontaneous?: boolean } = {}) {
    const evaluation = await this.repository.findEvaluation(evaluationId);
    if (!evaluation) throw new AcademicGradingError('Évaluation introuvable', 404, 'EVALUATION_NOT_FOUND');
    if (evaluation.teacherId !== teacherId) {
      throw new AcademicGradingError('Cette évaluation ne fait pas partie de vos évaluations', 403, 'EVALUATION_SCOPE_FORBIDDEN');
    }
    if (evaluation.type !== 'scheduled' && !options.allowSpontaneous) {
      throw new AcademicGradingError('Une note spontanée ne se modifie pas depuis les évaluations', 409, 'EVALUATION_NOT_EDITABLE');
    }
    return evaluation;
  }

  private async recalculateEvaluationStudents(studentIds: string[], gradingPeriodId: string, subjectId: string) {
    for (const studentId of studentIds) {
      await this.recalculateStudentPeriod(studentId, gradingPeriodId, subjectId);
    }
  }

  async updateEvaluation(evaluationId: string, input: UpdateEvaluationInput, userId: string) {
    return this.repository.transaction((repository) =>
      new AcademicGradingService(repository).updateEvaluationInTransaction(evaluationId, input, userId));
  }

  private async updateEvaluationInTransaction(evaluationId: string, input: UpdateEvaluationInput, userId: string) {
    const teacherId = await this.teacherIdForUser(userId);
    const evaluation = await this.ownedScheduledEvaluation(evaluationId, teacherId);
    if (!isEvaluationEditable(evaluation.evaluationDate)) {
      throw new AcademicGradingError(
        'L’évaluation a eu lieu il y a plus de 24 h : elle ne se modifie plus, elle peut seulement être supprimée.',
        409,
        'EVALUATION_EDIT_WINDOW_CLOSED'
      );
    }
    const label = input.label ?? evaluation.label;
    const coefficient = input.coefficient ?? evaluation.coefficient;
    const evaluationDate = input.evaluationDate ?? evaluation.evaluationDate;
    let lessonSlotId = evaluation.lessonSlotId;
    if (input.evaluationDate !== undefined && input.evaluationDate !== evaluation.evaluationDate) {
      // Le créneau EDT est facultatif : il est retiré s'il ne tombe plus le jour de la nouvelle date.
      if (lessonSlotId) {
        const slot = await this.repository.getLessonSlotScope(lessonSlotId);
        if (!slot || slot.dayOfWeek !== dayOfWeekFromIsoDate(input.evaluationDate)) lessonSlotId = null;
      }
      // Même contrôle qu'à la création : la nouvelle date reste dans la période de saisie de l'évaluation.
      await this.assertEvaluationScope({
        ...(lessonSlotId ? { lessonSlotId } : {}),
        subjectId: evaluation.subjectId, classId: evaluation.classId, gradingPeriodId: evaluation.gradingPeriodId,
        type: 'scheduled', coefficient, label, evaluationDate: input.evaluationDate,
      }, teacherId);
    } else {
      await this.assertSubjectOpen(evaluation.classId, evaluation.subjectId, evaluation.gradingPeriodId);
    }
    const updated = await this.repository.updateEvaluation(evaluationId, { label, coefficient, evaluationDate, lessonSlotId });
    if (evaluationDate !== evaluation.evaluationDate) await this.repository.enqueueEvaluationPlanned(updated, true);
    await this.repository.appendAudit({
      actorUserId: userId, classId: evaluation.classId, subjectId: evaluation.subjectId,
      gradingPeriodId: evaluation.gradingPeriodId, evaluationId,
      claimId: await this.repository.activeCorrectionClaimId(evaluation.classId, evaluation.subjectId, evaluation.gradingPeriodId),
      operation: 'evaluation_updated', oldValue: evaluation, newValue: updated,
    });
    if (coefficient !== evaluation.coefficient) {
      const grades = await this.repository.listEvaluationGrades(evaluationId);
      await this.recalculateEvaluationStudents(grades.map((grade) => grade.studentId), evaluation.gradingPeriodId, evaluation.subjectId);
    }
    return { evaluation: updated };
  }

  async deleteEvaluation(evaluationId: string, userId: string) {
    return this.repository.transaction((repository) =>
      new AcademicGradingService(repository).deleteEvaluationInTransaction(evaluationId, userId));
  }

  private async deleteEvaluationInTransaction(evaluationId: string, userId: string) {
    const teacherId = await this.teacherIdForUser(userId);
    const evaluation = await this.ownedScheduledEvaluation(evaluationId, teacherId, { allowSpontaneous: true });
    await this.assertSubjectOpen(evaluation.classId, evaluation.subjectId, evaluation.gradingPeriodId);
    const grades = await this.repository.listEvaluationGrades(evaluationId);
    // F2-U3-05 : les bonus / malus rattachés redeviennent « en attente » ; le journal nomme ceux qui sont détachés.
    const detachedAdjustments = await this.repository.listEvaluationAdjustments(evaluationId);
    // L'instantané (évaluation + notes + bonus détachés) reste dans le journal, qui n'est jamais modifié.
    await this.repository.appendAudit({
      actorUserId: userId, classId: evaluation.classId, subjectId: evaluation.subjectId,
      gradingPeriodId: evaluation.gradingPeriodId, evaluationId,
      claimId: await this.repository.activeCorrectionClaimId(evaluation.classId, evaluation.subjectId, evaluation.gradingPeriodId),
      operation: 'evaluation_deleted', oldValue: { evaluation, grades, detachedAdjustments }, newValue: null,
    });
    await this.repository.deleteEvaluation(evaluationId);
    await this.repository.cancelEvaluationFeed(evaluationId);
    await this.recalculateEvaluationStudents(grades.map((grade) => grade.studentId), evaluation.gradingPeriodId, evaluation.subjectId);
    return { deleted: true, deletedGrades: grades.length };
  }

  async upsertGrade(evaluationId: string, input: UpsertEvaluationGradeInput, userId: string) {
    return this.repository.transaction((repository) =>
      new AcademicGradingService(repository).upsertGradeInTransaction(evaluationId, input, userId));
  }

  private async upsertGradeInTransaction(evaluationId: string, input: UpsertEvaluationGradeInput, userId: string) {
    const teacherId = await this.teacherIdForUser(userId);
    const evaluation = await this.repository.findEvaluation(evaluationId);
    if (!evaluation) throw new AcademicGradingError('Évaluation introuvable', 404, 'EVALUATION_NOT_FOUND');
    if (evaluation.teacherId !== teacherId) {
      throw new AcademicGradingError('Cette évaluation ne fait pas partie de vos évaluations', 403, 'EVALUATION_SCOPE_FORBIDDEN');
    }
    if (evaluation.type === 'scheduled' && (input.score !== null || input.status) && !isGradeEntryOpen(evaluation.evaluationDate)) {
      throw new AcademicGradingError(
        `La saisie des notes ouvre le jour de l’évaluation, le ${formatFrDate(evaluation.evaluationDate!)}.`,
        409,
        'GRADE_BEFORE_EVALUATION_DATE'
      );
    }
    const period = await this.repository.findGradingPeriod(evaluation.gradingPeriodId);
    if (!period) throw new AcademicGradingError('Période introuvable', 400, 'GRADING_PERIOD_NOT_FOUND');
    await this.assertSubjectOpen(evaluation.classId, evaluation.subjectId, evaluation.gradingPeriodId);
    if (!(await this.repository.studentBelongsToClass(input.studentId, evaluation.classId))) {
      throw new AcademicGradingError('Cet élève n’est pas inscrit dans la classe de l’évaluation', 400, 'STUDENT_CLASS_MISMATCH');
    }
    // L'effacement reste permis : il ne fait que retirer une donnée saisie avant la correction d'une date.
    if (input.score !== null || input.status) {
      await this.assertStudentInPeriod(input.studentId, evaluation.classId, evaluation.gradingPeriodId);
    }

    if (input.score !== null) {
      // Audit F-T7-32 : toutes les notes d'une évaluation sur le même barème.
      const scale = await this.repository.lockEvaluationScale(evaluationId, input.studentId, input.maxScore);
      if (!scale.ok) {
        throw new AcademicGradingError(
          `Cette évaluation est notée sur ${scale.maxScore} : toutes ses notes doivent être sur ${scale.maxScore}.`,
          400,
          'GRADE_MAX_SCORE_MISMATCH'
        );
      }
    }
    const oldValue = await this.repository.findGrade(evaluationId, input.studentId);
    const grade = await this.repository.upsertGrade(evaluationId, input);
    const claimId = await this.repository.activeCorrectionClaimId(evaluation.classId, evaluation.subjectId, evaluation.gradingPeriodId);
    await this.repository.appendAudit({
      actorUserId: userId, classId: evaluation.classId, subjectId: evaluation.subjectId,
      gradingPeriodId: evaluation.gradingPeriodId, evaluationId, studentId: input.studentId,
      claimId,
      operation: input.score === null ? 'grade_deleted' : oldValue ? 'grade_updated' : 'grade_created',
      oldValue, newValue: grade ? { score: grade.score, maxScore: grade.maxScore, comment: grade.comment } : input.status ? { status: input.status } : null,
    });
    const averages = await this.recalculateStudentPeriod(input.studentId, evaluation.gradingPeriodId, evaluation.subjectId);
    if (input.score !== null || input.status) await this.repository.enqueueGradesAvailableIfComplete(evaluation);
    if (claimId) await this.repository.appendAudit({
      actorUserId: userId, classId: evaluation.classId, subjectId: evaluation.subjectId,
      gradingPeriodId: evaluation.gradingPeriodId, evaluationId, studentId: input.studentId,
      claimId, operation: 'averages_recalculated', oldValue: null, newValue: averages,
    });
    return { grade, averages };
  }

  async createSpontaneousGrade(input: SpontaneousGradeInput, userId: string) {
    return this.repository.transaction((repository) =>
      new AcademicGradingService(repository).createSpontaneousGradeInTransaction(input, userId));
  }

  private async createSpontaneousGradeInTransaction(input: SpontaneousGradeInput, userId: string) {
    const teacherId = await this.teacherIdForUser(userId);
    const slot = await this.repository.getLessonSlotScope(input.lessonSlotId);
    if (!slot || slot.teacherId !== teacherId || slot.classId !== input.classId) {
      throw new AcademicGradingError('Ce créneau ne fait pas partie de votre emploi du temps', 403, 'EVALUATION_SCOPE_FORBIDDEN');
    }
    if (!(await this.repository.isLessonSlotOccurrence(input.lessonSlotId, input.evaluationDate))) {
      throw new AcademicGradingError('Aucun cours réel ne correspond à ce créneau et à cette date.', 409, 'LESSON_OCCURRENCE_UNAVAILABLE');
    }
    if (
      dayOfWeekFromIsoDate(input.evaluationDate) !== slot.dayOfWeek ||
      !isWithinSpontaneousGradeWindow(input.evaluationDate, slot.startTime, slot.endTime)
    ) {
      throw new AcademicGradingError(
        'La note spontanée est disponible pendant le cours et pendant les 24 heures qui suivent',
        409,
        'SPONTANEOUS_GRADE_WINDOW_CLOSED'
      );
    }
    if (!(await this.repository.hasValidatedTeacherAttendance(input.lessonSlotId, teacherId, input.evaluationDate))) {
      throw new AcademicGradingError(
        'La présence du professeur à ce cours doit être confirmée et validée avant toute note spontanée.',
        409,
        'TEACHER_ATTENDANCE_NOT_VALIDATED'
      );
    }
    await this.assertEvaluationScope({
      lessonSlotId: input.lessonSlotId,
      subjectId: input.subjectId,
      classId: input.classId,
      gradingPeriodId: input.gradingPeriodId,
      type: 'spontaneous',
      coefficient: input.kind === 'grade' ? input.coefficient : 1,
      label: 'Note spontanée',
      evaluationDate: input.evaluationDate,
    }, teacherId);
    if (!(await this.repository.studentBelongsToClass(input.studentId, input.classId))) {
      throw new AcademicGradingError('Cet élève n’est pas inscrit dans la classe du cours', 400, 'STUDENT_CLASS_MISMATCH');
    }
    await this.assertStudentInPeriod(input.studentId, input.classId, input.gradingPeriodId);
    return input.kind === 'grade'
      ? this.createSpontaneousScore(input, teacherId, userId)
      : this.createSpontaneousBonus(input, teacherId, userId);
  }

  /** Note sur 20 : une évaluation d'un seul élève, qui compte avec son coefficient. */
  private async createSpontaneousScore(input: SpontaneousScoreInput, teacherId: string, userId: string) {
    const evaluation = await this.repository.createSpontaneousEvaluation(input, teacherId);
    const claimId = await this.repository.activeCorrectionClaimId(input.classId, input.subjectId, input.gradingPeriodId);
    await this.repository.appendAudit({
      actorUserId: userId, classId: input.classId, subjectId: input.subjectId,
      gradingPeriodId: input.gradingPeriodId, evaluationId: evaluation.id, claimId,
      operation: 'evaluation_created', oldValue: null, newValue: evaluation,
    });
    const grade = await this.repository.upsertGrade(evaluation.id, {
      studentId: input.studentId,
      score: input.score,
      maxScore: 20,
      comment: input.comment,
    });
    await this.repository.appendAudit({
      actorUserId: userId, classId: input.classId, subjectId: input.subjectId,
      gradingPeriodId: input.gradingPeriodId, evaluationId: evaluation.id, studentId: input.studentId, claimId,
      operation: 'grade_created', oldValue: null,
      newValue: { score: input.score, maxScore: 20, comment: input.comment },
    });
    const averages = await this.recalculateAndAudit(input.studentId, input.gradingPeriodId, input.subjectId, {
      userId, classId: input.classId, evaluationId: evaluation.id, claimId,
    });
    return { kind: 'grade' as const, evaluation, grade, averages };
  }

  /** Bonus / malus : rattaché au devoir choisi, ou au prochain devoir du professeur (en attente sinon). */
  private async createSpontaneousBonus(input: SpontaneousBonusInput, teacherId: string, userId: string) {
    const scope = { classId: input.classId, subjectId: input.subjectId, gradingPeriodId: input.gradingPeriodId };
    const target = input.evaluationId
      ? await this.adjustmentTarget(input.evaluationId, teacherId, scope)
      : await this.repository.findNextScheduledEvaluation({ teacherId, ...scope, fromDate: input.evaluationDate });
    const adjustment = await this.repository.createGradeAdjustment({
      studentId: input.studentId,
      classId: input.classId,
      subjectId: input.subjectId,
      gradingPeriodId: input.gradingPeriodId,
      teacherId,
      lessonSlotId: input.lessonSlotId,
      givenOn: input.evaluationDate,
      points: input.points,
      reason: input.comment,
      evaluationId: target?.id ?? null,
    });
    const claimId = await this.repository.activeCorrectionClaimId(input.classId, input.subjectId, input.gradingPeriodId);
    await this.repository.appendAudit({
      actorUserId: userId, classId: input.classId, subjectId: input.subjectId,
      gradingPeriodId: input.gradingPeriodId, evaluationId: target?.id ?? null, studentId: input.studentId, claimId,
      operation: 'adjustment_created', oldValue: null, newValue: adjustment,
    });
    const averages = await this.recalculateAndAudit(input.studentId, input.gradingPeriodId, input.subjectId, {
      userId, classId: input.classId, evaluationId: target?.id ?? null, claimId,
    });
    return { kind: 'bonus' as const, adjustment, target: target ? describeTarget(target) : null, averages };
  }

  /** Le devoir visé par un bonus / malus : un devoir programmé du même prof, classe, matière et période. */
  private async adjustmentTarget(
    evaluationId: string,
    teacherId: string,
    scope: { classId: string; subjectId: string; gradingPeriodId: string },
  ) {
    const evaluation = await this.repository.findEvaluation(evaluationId);
    if (
      !evaluation || evaluation.type !== 'scheduled' || evaluation.teacherId !== teacherId
      || evaluation.classId !== scope.classId || evaluation.subjectId !== scope.subjectId
      || evaluation.gradingPeriodId !== scope.gradingPeriodId
    ) {
      throw new AcademicGradingError(
        'Choisissez un de vos devoirs de cette classe, de cette matière et de cette période.',
        400,
        'ADJUSTMENT_TARGET_MISMATCH'
      );
    }
    return evaluation;
  }

  /** Bonus / malus modifiable par son auteur tant que la matière n'est pas validée. */
  private async ownedOpenAdjustment(adjustmentId: string, teacherId: string): Promise<GradeAdjustmentItem> {
    const adjustment = await this.repository.findGradeAdjustment(adjustmentId);
    if (!adjustment) throw new AcademicGradingError('Bonus / malus introuvable', 404, 'ADJUSTMENT_NOT_FOUND');
    if (adjustment.teacherId !== teacherId) {
      throw new AcademicGradingError('Ce bonus / malus ne fait pas partie des vôtres', 403, 'ADJUSTMENT_SCOPE_FORBIDDEN');
    }
    if (adjustment.appliesTo === 'average') {
      throw new AcademicGradingError(
        'Cette ancienne note spontanée est déjà comptée dans une moyenne validée : elle ne se modifie plus.',
        409,
        'ADJUSTMENT_LEGACY_LOCKED'
      );
    }
    await this.assertSubjectOpen(adjustment.classId, adjustment.subjectId, adjustment.gradingPeriodId);
    return adjustment;
  }

  async updateGradeAdjustment(adjustmentId: string, input: UpdateGradeAdjustmentInput, userId: string) {
    return this.repository.transaction((repository) =>
      new AcademicGradingService(repository).updateGradeAdjustmentInTransaction(adjustmentId, input, userId));
  }

  private async updateGradeAdjustmentInTransaction(adjustmentId: string, input: UpdateGradeAdjustmentInput, userId: string) {
    const teacherId = await this.teacherIdForUser(userId);
    const current = await this.ownedOpenAdjustment(adjustmentId, teacherId);
    const scope = { classId: current.classId, subjectId: current.subjectId, gradingPeriodId: current.gradingPeriodId };
    const target = input.evaluationId
      ? await this.adjustmentTarget(input.evaluationId, teacherId, scope)
      : await this.repository.findNextScheduledEvaluation({ teacherId, ...scope, fromDate: current.givenOn });
    const adjustment = await this.repository.attachGradeAdjustment(adjustmentId, target?.id ?? null);
    const claimId = await this.repository.activeCorrectionClaimId(current.classId, current.subjectId, current.gradingPeriodId);
    await this.repository.appendAudit({
      actorUserId: userId, classId: current.classId, subjectId: current.subjectId,
      gradingPeriodId: current.gradingPeriodId, evaluationId: target?.id ?? null, studentId: current.studentId, claimId,
      operation: 'adjustment_attached', oldValue: current, newValue: adjustment,
    });
    const averages = await this.recalculateAndAudit(current.studentId, current.gradingPeriodId, current.subjectId, {
      userId, classId: current.classId, evaluationId: target?.id ?? null, claimId,
    });
    return { adjustment, target: target ? describeTarget(target) : null, averages };
  }

  async cancelGradeAdjustment(adjustmentId: string, userId: string) {
    return this.repository.transaction((repository) =>
      new AcademicGradingService(repository).cancelGradeAdjustmentInTransaction(adjustmentId, userId));
  }

  private async cancelGradeAdjustmentInTransaction(adjustmentId: string, userId: string) {
    const teacherId = await this.teacherIdForUser(userId);
    const current = await this.ownedOpenAdjustment(adjustmentId, teacherId);
    const claimId = await this.repository.activeCorrectionClaimId(current.classId, current.subjectId, current.gradingPeriodId);
    // L'instantané reste dans le journal, qui n'est jamais modifié.
    await this.repository.appendAudit({
      actorUserId: userId, classId: current.classId, subjectId: current.subjectId,
      gradingPeriodId: current.gradingPeriodId, evaluationId: current.evaluationId, studentId: current.studentId, claimId,
      operation: 'adjustment_cancelled', oldValue: current, newValue: null,
    });
    await this.repository.deleteGradeAdjustment(adjustmentId);
    const averages = await this.recalculateAndAudit(current.studentId, current.gradingPeriodId, current.subjectId, {
      userId, classId: current.classId, evaluationId: current.evaluationId, claimId,
    });
    return { cancelled: true, averages };
  }

  /** Recalcul d'un élève ; pendant une correction de bulletin, le recalcul est consigné. */
  private async recalculateAndAudit(
    studentId: string,
    gradingPeriodId: string,
    subjectId: string,
    context: { userId: string; classId: string; evaluationId: string | null; claimId: string | null },
  ) {
    const averages = await this.recalculateStudentPeriod(studentId, gradingPeriodId, subjectId);
    if (context.claimId) await this.repository.appendAudit({
      actorUserId: context.userId, classId: context.classId, subjectId,
      gradingPeriodId, evaluationId: context.evaluationId, studentId,
      claimId: context.claimId, operation: 'averages_recalculated', oldValue: null, newValue: averages,
    });
    return averages;
  }

  private async assertStudentInPeriod(studentId: string, classId: string, gradingPeriodId: string): Promise<void> {
    if (await this.repository.studentIsInPeriod(studentId, classId, gradingPeriodId)) return;
    throw new AcademicGradingError(
      'Cet élève a été inscrit après la fin de la période : il n’en fait pas partie.',
      409,
      'STUDENT_NOT_IN_PERIOD'
    );
  }

  /**
   * Cascade de calcul à DEUX niveaux de coefficient :
   * 1. Moyenne par matière = moyenne pondérée des notes retenues par coefficient
   *    d'ÉVALUATION (devoirs et notes spontanées sur 20 ; bonus / malus inclus dans la note du devoir).
   * 2. Moyenne générale = moyenne des moyennes de matières pondérée par le
   *    coefficient de MATIÈRE (défini au niveau, partagé par toutes les classes).
   * Chaque écriture de note ou de bonus / malus déclenche un recalcul complet de l'élève/période.
   */
  private async recalculateStudentPeriod(studentId: string, gradingPeriodId: string, changedSubjectId?: string) {
    const [gradeRows, adjustments] = await Promise.all([
      this.repository.listStudentPeriodGrades(studentId, gradingPeriodId),
      this.repository.listStudentPeriodAdjustments(studentId, gradingPeriodId),
    ]);
    const subjects = calculateStudentSubjectAverages(gradeRows, adjustments);
    for (const subject of subjects) {
      await this.repository.upsertAverage(studentId, gradingPeriodId, subject.subjectId, subject.average);
    }
    if (changedSubjectId && !subjects.some((subject) => subject.subjectId === changedSubjectId)) {
      await this.repository.deleteAverage(studentId, gradingPeriodId, changedSubjectId);
    }
    const conduct = await this.repository.findConductForAverage(studentId, gradingPeriodId);
    const generalAverage = calculateGeneralAverage(conduct
      ? [...subjects, { average: conduct.note, coefficient: conduct.coefficient }]
      : subjects);
    if (generalAverage !== null) {
      await this.repository.upsertAverage(studentId, gradingPeriodId, null, generalAverage);
    } else {
      await this.repository.deleteAverage(studentId, gradingPeriodId, null);
    }
    return { subjects, generalAverage };
  }

  /** Réclamations de bulletin que la direction a confiées au professeur connecté. */
  async listTeacherClaims(userId: string) {
    return this.repository.listTeacherClaims(await this.teacherIdForUser(userId));
  }

  /**
   * Déclare la matière « sans évaluation » sur la période (décision de Serge, nov. 2026) : validée à vide,
   * sans moyenne, absente du bulletin. Refusé s'il existe déjà une évaluation ou un bonus / malus.
   */
  async declareSubjectWithoutEvaluation(input: CompletionInput, userId: string) {
    return this.repository.transaction(async (repository) => {
      const service = new AcademicGradingService(repository);
      await service.assertTeacherCompletionScope(input, userId);
      if ((await repository.countSubjectNotes(input.classId, input.subjectId, input.gradingPeriodId)) > 0) {
        throw new AcademicGradingError(
          'Cette matière a déjà des évaluations ou des bonus / malus : calculez puis validez ses moyennes',
          409, 'SUBJECT_HAS_EVALUATIONS');
      }
      const completion = await repository.declareSubjectWithoutEvaluation(input);
      await repository.appendAudit({
        actorUserId: userId, classId: input.classId, subjectId: input.subjectId, gradingPeriodId: input.gradingPeriodId,
        claimId: await repository.activeCorrectionClaimId(input.classId, input.subjectId, input.gradingPeriodId),
        operation: 'subject_declared_empty', oldValue: null, newValue: 'no_evaluation',
      });
      return completion;
    });
  }

  /** Détail d'une réclamation confiée au professeur : motif, élève, et les notes qu'il peut vérifier. */
  async getTeacherClaimDetail(claimId: string, userId: string): Promise<TeacherClaimDetail> {
    const claim = await this.repository.findTeacherClaim(await this.teacherIdForUser(userId), claimId);
    if (!claim) throw new AcademicGradingError('Réclamation introuvable', 404, 'CLAIM_NOT_FOUND');
    const scope = { classId: claim.classId, subjectId: claim.subjectId, gradingPeriodId: claim.gradingPeriodId, studentId: claim.studentId };
    const [evaluations, adjustments] = await Promise.all([
      this.repository.listClaimEvaluations(scope), this.repository.listClaimAdjustments(scope),
    ]);
    return { claim, evaluations, adjustments };
  }

  /**
   * Réponse du professeur à une réclamation : sa réponse est enregistrée, puis les moyennes de la
   * matière sont revalidées dans la même transaction (la réclamation passe alors à « corrigée »).
   * Si la revalidation échoue (note manquante, bonus en attente…), rien n'est enregistré.
   */
  async respondToClaim(claimId: string, input: ClaimResponseInput, userId: string) {
    return this.repository.transaction(async (repository) => {
      const claim = await repository.findClaimForResponse(claimId);
      if (!claim) throw new AcademicGradingError('Réclamation introuvable', 404, 'CLAIM_NOT_FOUND');
      if (claim.status !== 'approved') {
        throw new AcademicGradingError('Cette réclamation n’attend plus de réponse', 409, 'CLAIM_NOT_AWAITING_TEACHER');
      }
      const teacherId = await new AcademicGradingService(repository).teacherIdForUser(userId);
      if (!(await repository.hasTeacherSubjectAssignment(teacherId, claim.subjectId, claim.classId))) {
        throw new AcademicGradingError('Cette matière ne vous est pas attribuée dans cette classe', 403, 'CLAIM_SCOPE_FORBIDDEN');
      }
      await repository.recordClaimResponse({ claimId, userId, outcome: input.outcome, comment: input.comment || null });
      await new AcademicGradingService(repository).updateCompletionInTransaction({
        classId: claim.classId, subjectId: claim.subjectId, gradingPeriodId: claim.gradingPeriodId, status: 'completed',
      }, userId);
      return { id: claimId, status: 'corrected' as const, outcome: input.outcome };
    });
  }

  async updateCompletion(input: CompletionInput, userId: string) {
    return this.repository.transaction((repository) =>
      new AcademicGradingService(repository).updateCompletionInTransaction(input, userId));
  }

  /** Verrouille la classe et la période, vérifie le périmètre et l'affectation du professeur ; renvoie son identifiant. */
  private async assertTeacherCompletionScope(input: CompletionInput, userId: string): Promise<string> {
    await this.repository.lockClassPeriod(input.classId, input.gradingPeriodId);
    const teacherId = await this.teacherIdForUser(userId);
    const subject = await this.repository.findSubject(input.subjectId);
    const period = await this.repository.findGradingPeriod(input.gradingPeriodId);
    const schoolClass = await this.repository.getClassScope(input.classId);
    if (!subject || !period || !schoolClass || subject.levelId !== schoolClass.levelId || period.schoolYearId !== schoolClass.schoolYearId) {
      throw new AcademicGradingError('Classe, matière ou période incohérente', 400, 'COMPLETION_SCOPE_MISMATCH');
    }
    if (schoolClass.schoolYearStatus === 'closed') {
      throw new AcademicGradingError('L’année scolaire est clôturée', 409, 'SCHOOL_YEAR_CLOSED');
    }
    if (schoolClass.schoolYearStatus !== 'active') {
      throw new AcademicGradingError('L’année scolaire doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
    }
    if (schoolClass.isActive === false) {
      throw new AcademicGradingError('La classe est inactive', 409, 'CLASS_INACTIVE');
    }
    const classClosed = isClassClosedInPeriod(period, input.classId);
    if (classClosed) {
      throw new AcademicGradingError(
        'Cette période est finalisée : ses bulletins ont déjà été générés',
        409,
        'GRADING_PERIOD_COMPLETED'
      );
    }
    const assigned = await this.repository.hasTeacherSubjectAssignment(teacherId, input.subjectId, input.classId);
    if (!assigned) {
      throw new AcademicGradingError('Cette matière ne vous est pas attribuée dans cette classe', 403, 'COMPLETION_SCOPE_FORBIDDEN');
    }
    return teacherId;
  }

  private async updateCompletionInTransaction(input: CompletionInput, userId: string) {
    const teacherId = await this.assertTeacherCompletionScope(input, userId);
    const current = await this.repository.getSubjectCompletion(
      input.classId,
      input.subjectId,
      input.gradingPeriodId
    );
    if (!current && input.status !== 'in_progress') {
      throw new AcademicGradingError(
        'Calculez d’abord les moyennes avant de les valider définitivement',
        409,
        'AVERAGE_CALCULATION_NOT_STARTED'
      );
    }
    if (current?.status === 'completed') {
      throw new AcademicGradingError(
        'Les moyennes de cette matière sont déjà validées',
        409,
        'SUBJECT_AVERAGES_VALIDATED'
      );
    }
    const evaluationCount = await this.repository.countScheduledEvaluations(
      teacherId, input.classId, input.subjectId, input.gradingPeriodId
    );
    const missingGrades = await this.repository.countMissingScheduledGrades(
      teacherId, input.classId, input.subjectId, input.gradingPeriodId
    );
    if (evaluationCount === 0) {
      throw new AcademicGradingError(
        'Créez au moins une évaluation avant de calculer ou de clôturer les moyennes',
        409,
        'EVALUATIONS_REQUIRED'
      );
    }
    if (missingGrades > 0) {
      throw new AcademicGradingError(
        `${missingGrades} note(s) d’évaluation restent à saisir avant le calcul ou la validation`,
        409,
        'GRADES_INCOMPLETE'
      );
    }
    const pendingStudents = await this.repository.listPendingAdjustmentStudents(
      input.classId, input.subjectId, input.gradingPeriodId
    );
    if (pendingStudents.length > 0) {
      throw new AcademicGradingError(
        `Bonus / malus en attente d’un devoir pour : ${pendingStudents.join(', ')}. Rattachez-les à un devoir ou annulez-les avant le calcul ou la validation.`,
        409,
        'ADJUSTMENTS_PENDING'
      );
    }
    // « Calculer » et « Valider » recalculent réellement chaque élève de la matière : les moyennes
    // enregistrées suivent toujours les notes et les bonus / malus actuels.
    for (const studentId of await this.repository.listSubjectPeriodStudentIds(input.classId, input.subjectId, input.gradingPeriodId)) {
      await this.recalculateStudentPeriod(studentId, input.gradingPeriodId, input.subjectId);
    }
    const claimId = await this.repository.activeCorrectionClaimId(input.classId, input.subjectId, input.gradingPeriodId);
    const result = await this.repository.upsertCompletion(input);
    await this.repository.appendAudit({
      actorUserId: userId, classId: input.classId, subjectId: input.subjectId,
      gradingPeriodId: input.gradingPeriodId, claimId,
      operation: input.status === 'completed' ? 'averages_validated' : 'averages_recalculated',
      oldValue: current?.status ?? null, newValue: input.status,
    });
    if (claimId && input.status === 'completed') await this.repository.markClaimCorrected(claimId, userId);
    return result;
  }

  async getCompletion(classId: string, gradingPeriodId: string) {
    const [schoolClass, period] = await Promise.all([
      this.repository.getClassScope(classId),
      this.repository.findGradingPeriod(gradingPeriodId),
    ]);
    if (!schoolClass) throw new AcademicGradingError('Classe introuvable', 404, 'CLASS_NOT_FOUND');
    if (!period) throw new AcademicGradingError('Période introuvable', 404, 'GRADING_PERIOD_NOT_FOUND');
    if (schoolClass.schoolYearId !== period.schoolYearId) {
      throw new AcademicGradingError('La classe et la période ne sont pas de la même année scolaire', 400, 'COMPLETION_SCOPE_MISMATCH');
    }
    const subjects = await this.repository.getCompletion(classId, gradingPeriodId);
    const scheduleAssignments = schoolClass.levelId
      ? await this.repository.listScheduleAssignmentsForLevel(schoolClass.levelId)
      : [];
    return {
      classId,
      gradingPeriodId,
      subjects: subjects.map((subject) => {
        if (subject.teacher) return subject;
        const scheduled = scheduleAssignments.find(
          (candidate) =>
            candidate.classId === classId &&
            normalizeSubjectKey(candidate.subjectName) === normalizeSubjectKey(subject.subjectName)
        );
        return scheduled
          ? { ...subject, teacher: { id: scheduled.teacherId, name: scheduled.teacherName, matricule: scheduled.teacherMatricule } }
          : subject;
      }),
    };
  }
}

/** Résumé du devoir visé par un bonus / malus, renvoyé à l'interface. */
const describeTarget = (evaluation: { id: string; label: string; evaluationDate: string | null }) => ({
  id: evaluation.id,
  label: evaluation.label,
  evaluationDate: evaluation.evaluationDate,
});

export const buildAcademicGradingService = (
  db: ConstructorParameters<typeof AcademicGradingRepository>[0]
): AcademicGradingService => new AcademicGradingService(new AcademicGradingRepository(db));
