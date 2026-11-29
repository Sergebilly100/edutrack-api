import { ClassDecisionsRepository } from './class-decisions.repository.js';
import type {
  BulkClassDecisionsInput,
  BulkClassDecisionsPreview,
  ClassDecisionItem,
  ClassDecisionValue,
  LevelOption,
  ValidateClassDecisionInput,
} from './class-decisions.types.js';

export class ClassDecisionsModuleError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'ClassDecisionsModuleError';
  }
}

export const isEndOfYearReviewVisible = (reviewStartDate: string, today: string): boolean =>
  today >= reviewStartDate;

const currentIsoDate = (): string => new Date().toISOString().slice(0, 10);

export class ClassDecisionsService {
  constructor(private readonly repository: ClassDecisionsRepository) {}

  async getReviewStatus(today = currentIsoDate()) {
    const activeSchoolYear = await this.repository.getActiveSchoolYear();
    return {
      visible: activeSchoolYear
        ? isEndOfYearReviewVisible(activeSchoolYear.endOfYearReviewStartDate, today)
        : false,
      activeSchoolYear,
    };
  }

  private async requireOpenReview(today = currentIsoDate()) {
    const status = await this.getReviewStatus(today);
    if (!status.activeSchoolYear) {
      throw new ClassDecisionsModuleError(
        'Aucune année scolaire active n’est configurée.',
        409,
        'ACTIVE_SCHOOL_YEAR_REQUIRED'
      );
    }
    if (!status.visible) {
      throw new ClassDecisionsModuleError(
        'La revue de fin d’année n’a pas commencé.',
        403,
        'END_OF_YEAR_REVIEW_NOT_OPEN'
      );
    }
    return status.activeSchoolYear;
  }

  async listDecisions(filters: { levelId?: string; classId?: string } = {}, today?: string) {
    const schoolYear = await this.requireOpenReview(today);
    const [decisions, levels, classes] = await Promise.all([
      this.repository.listForSchoolYear(schoolYear.id, filters),
      this.repository.listLevels(),
      this.repository.listClasses(schoolYear.id),
    ]);
    return { schoolYear, decisions, levels, classes };
  }

  async validateDecision(
    studentId: string,
    input: ValidateClassDecisionInput,
    validatedByUserId: string,
    today?: string
  ) {
    const schoolYear = await this.requireOpenReview(today);
    if (input.nextLevelId && !(await this.repository.levelExists(input.nextLevelId))) {
      throw new ClassDecisionsModuleError('Niveau introuvable.', 400, 'NEXT_LEVEL_NOT_FOUND');
    }
    // Pas de décision sans moyenne générale annuelle : c'est elle qui fonde le passage.
    const annualAverage = await this.repository.findAnnualAverage(studentId, schoolYear.id);
    if (annualAverage === undefined) {
      throw new ClassDecisionsModuleError('Élève introuvable dans l’année scolaire active.', 404, 'STUDENT_NOT_FOUND');
    }
    if (annualAverage === null) {
      throw new ClassDecisionsModuleError(
        'La moyenne générale annuelle de cet élève n’est pas encore disponible : aucune décision possible.',
        409,
        'ANNUAL_AVERAGE_REQUIRED'
      );
    }
    // Audit F-T7-31 : la décision d'un élève déjà réinscrit est figée.
    if ((await this.repository.listLaterYearEnrolledStudentIds(schoolYear.id, [studentId])).size > 0) {
      throw new ClassDecisionsModuleError(
        'Cet élève est déjà inscrit pour l’année suivante : sa décision ne peut plus être modifiée.',
        409,
        'DECISION_LOCKED_BY_ENROLLMENT'
      );
    }
    const decision = await this.repository.validateDecision({
      studentId,
      schoolYearId: schoolYear.id,
      finalDecision: input.finalDecision,
      nextLevelId: input.nextLevelId,
      validatedByUserId,
    });
    if (!decision) {
      throw new ClassDecisionsModuleError(
        'Élève introuvable dans l’année scolaire active.',
        404,
        'STUDENT_NOT_FOUND'
      );
    }
    return decision;
  }

  private buildBulkPreview(
    decisions: ClassDecisionItem[],
    levels: LevelOption[],
    input: BulkClassDecisionsInput,
    lockedStudentIds: Set<string> = new Set()
  ): BulkClassDecisionsPreview {
    const levelNames = new Map(levels.map((level) => [level.id, level.name]));
    const items = decisions.map((decision) => {
      if (lockedStudentIds.has(decision.studentId)) {
        return {
          ...decision,
          proposedDecision: null,
          proposedNextLevelId: null,
          proposedNextLevelName: null,
          isEligible: false,
          blockingReason: 'ALREADY_RE_ENROLLED' as const,
        };
      }
      if (decision.annualAverage === null) {
        return {
          ...decision,
          proposedDecision: null,
          proposedNextLevelId: null,
          proposedNextLevelName: null,
          isEligible: false,
          blockingReason: 'ANNUAL_AVERAGE_PENDING' as const,
        };
      }
      const rule = decision.annualAverage >= input.threshold ? input.atOrAbove : input.below;
      return {
        ...decision,
        proposedDecision: rule.finalDecision,
        proposedNextLevelId: rule.nextLevelId,
        proposedNextLevelName: rule.nextLevelId ? levelNames.get(rule.nextLevelId) ?? null : null,
        isEligible: true,
        blockingReason: null,
      };
    });
    const eligibleCount = items.filter((item) => item.isEligible).length;
    const lockedCount = items.filter((item) => item.blockingReason === 'ALREADY_RE_ENROLLED').length;
    return {
      items,
      eligibleCount,
      pendingCount: items.length - eligibleCount - lockedCount,
      lockedCount,
      canApply: eligibleCount > 0 && eligibleCount + lockedCount === items.length,
    };
  }

  private async getBulkPreview(
    schoolYearId: string,
    input: BulkClassDecisionsInput
  ): Promise<BulkClassDecisionsPreview> {
    const [decisions, levels] = await Promise.all([
      this.repository.listForSchoolYear(schoolYearId, {
        levelId: input.levelId,
        classId: input.classId,
      }),
      this.repository.listLevels(),
    ]);
    const locked = await this.repository.listLaterYearEnrolledStudentIds(
      schoolYearId, decisions.map((decision) => decision.studentId)
    );
    return this.buildBulkPreview(decisions, levels, input, locked);
  }

  async previewBulkDecisions(input: BulkClassDecisionsInput, today?: string) {
    const schoolYear = await this.requireOpenReview(today);
    return this.getBulkPreview(schoolYear.id, input);
  }

  async validateBulkDecisions(
    input: BulkClassDecisionsInput,
    validatedByUserId: string,
    today?: string
  ) {
    const schoolYear = await this.requireOpenReview(today);
    const rules = [input.atOrAbove, input.below];
    if (rules.some((rule) => rule.finalDecision === 'promoted' && rule.nextLevelId === null)) {
      throw new ClassDecisionsModuleError(
        'Un niveau suivant est requis pour une décision d’admission',
        400,
        'PROMOTED_NEXT_LEVEL_REQUIRED'
      );
    }
    if (rules.some((rule) => rule.finalDecision === 'expelled' && rule.nextLevelId !== null)) {
      throw new ClassDecisionsModuleError(
        'Une exclusion ne peut pas comporter de niveau suivant',
        400,
        'EXPELLED_NEXT_LEVEL_FORBIDDEN'
      );
    }
    const nextLevelIds = [input.atOrAbove.nextLevelId, input.below.nextLevelId].filter(
      (levelId): levelId is string => levelId !== null
    );
    for (const levelId of nextLevelIds) {
      if (!(await this.repository.levelExists(levelId))) {
        throw new ClassDecisionsModuleError('Niveau introuvable.', 400, 'NEXT_LEVEL_NOT_FOUND');
      }
    }
    const preview = await this.getBulkPreview(schoolYear.id, input);
    if (!preview.canApply) {
      throw new ClassDecisionsModuleError(
        'Toutes les moyennes générales annuelles doivent être disponibles avant la validation groupée',
        409,
        'ANNUAL_AVERAGES_PENDING'
      );
    }
    const applicable = preview.items.filter((item) => item.isEligible);
    if (applicable.some(
      (item) => item.proposedDecision === 'repeat' && item.proposedNextLevelId !== item.currentLevelId
    )) {
      throw new ClassDecisionsModuleError(
        'Une décision de redoublement doit conserver le niveau actuel',
        400,
        'REPEAT_CURRENT_LEVEL_REQUIRED'
      );
    }
    await this.repository.validateBulkDecisions(
      applicable.map((item) => ({
        studentId: item.studentId,
        schoolYearId: schoolYear.id,
        finalDecision: item.proposedDecision as ClassDecisionValue,
        nextLevelId: item.proposedNextLevelId,
        validatedByUserId,
      }))
    );
    return preview;
  }
}

export const buildClassDecisionsService = (
  db: ConstructorParameters<typeof ClassDecisionsRepository>[0]
): ClassDecisionsService => new ClassDecisionsService(new ClassDecisionsRepository(db));
