import { formatTeacherLabel } from '../../shared/pdf/report-card-format.js';
import { emit } from '../../shared/events/event-bus.js';
import { ACTIVE_CLAIM_STATUSES, CLASS_CYCLE_CLAIM_STATUSES, ReportCardsRepository } from './report-cards.repository.js';
import type { ReportCardPdfPayload, ReportCardLinePayload } from '../../shared/pdf/index.js';
import { roundHalfUp } from '../../shared/utils/rounding.js';
import type { ClassReadiness, ReportCardDetail } from './report-cards.types.js';

export class ReportCardsModuleError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'ReportCardsModuleError';
  }
}

// ── Fonctions pures de calcul (snapshot) ────────────────────────────────────

/** Rangs denses sur la moyenne visible à deux décimales du bulletin. */
export const computeRankMap = (entries: Array<{ key: string; value: number }>): Map<string, number> => {
  const sorted = entries
    .map((entry) => ({ ...entry, displayedValue: roundHalfUp(entry.value, 2) }))
    .sort((a, b) => b.displayedValue - a.displayedValue);
  const ranks = new Map<string, number>();
  let currentRank = 1;
  let previousValue: number | null = null;
  for (const entry of sorted) {
    if (previousValue !== null && entry.displayedValue !== previousValue) {
      currentRank += 1;
    }
    ranks.set(entry.key, currentRank);
    previousValue = entry.displayedValue;
  }
  return ranks;
};

export type ClassStats = {
  average: number;
  min: number;
  max: number;
  headcount: number;
};

export const computeClassStats = (averages: number[]): ClassStats | null => {
  if (averages.length === 0) return null;
  const total = averages.reduce((sum, value) => sum + value, 0);
  return {
    average: Math.round((total / averages.length) * 1000) / 1000,
    min: Math.min(...averages),
    max: Math.max(...averages),
    headcount: averages.length,
  };
};

export const computeWeightedGeneralAverage = (
  entries: Array<{ average: number; coefficient: number }>
): number | null => {
  const totalCoefficient = entries.reduce((sum, entry) => sum + entry.coefficient, 0);
  if (totalCoefficient <= 0) return null;
  const weightedTotal = entries.reduce(
    (sum, entry) => sum + entry.average * entry.coefficient,
    0
  );
  return Math.round((weightedTotal / totalCoefficient) * 1000) / 1000;
};

export type ClaimStatus = 'open' | 'pending_exceptional_authorization' | 'approved' | 'refused' | 'cancelled'
  | 'corrected' | 'regenerated' | 'republished';
export type ClaimEventContext = { tenantId?: string; schemaName: string };
export type ClaimCreateInput = {
  classId: string; studentId?: string; subjectId: string; gradingPeriodId: string; userId: string; reason: string;
  canPublish: boolean; canCorrectPublished: boolean; context?: ClaimEventContext;
};
type ClaimAssignment = { claimId: string; teacherUserIds: string[]; subjectName: string; className: string; url: string };

/**
 * Règles d'unicité (0111) : une réclamation active par matière ; une fois les bulletins générés,
 * un seul cycle de correction par classe et période (la régénération porte sur toute la classe).
 */
export const assertNoConflictingClaim = (
  existing: ReadonlyArray<{ subject_id: string; status: string; phase: string | null }>,
  target: { subjectId: string; phase: 'before' | 'generated' | 'published' },
): void => {
  if (existing.some((claim) => claim.subject_id === target.subjectId
    && (ACTIVE_CLAIM_STATUSES as readonly string[]).includes(claim.status))) {
    throw new ReportCardsModuleError('Une réclamation est déjà en cours pour cette matière', 409, 'CLAIM_ALREADY_OPEN');
  }
  // Avant génération, des matières différentes se corrigent en parallèle. Après génération, la
  // régénération touche toute la classe : une seule correction à la fois.
  const classCycleBusy = target.phase !== 'before' && existing.some((claim) => claim.phase !== 'before'
    && (CLASS_CYCLE_CLAIM_STATUSES as readonly string[]).includes(claim.status));
  if (classCycleBusy) {
    throw new ReportCardsModuleError('Une correction des bulletins est déjà en cours pour cette classe et cette période', 409, 'CLAIM_ALREADY_OPEN');
  }
};

export const claimTeacherUrl = (claim: { id: string; class_id: string; grading_period_id: string }): string =>
  `/academic/notes?classId=${claim.class_id}&gradingPeriodId=${claim.grading_period_id}&claimId=${claim.id}`;

/** Réouvre la matière (ou invalide les bulletins de la classe) et prévient le(s) professeur(s), dans la transaction. */
const approveClaimInTransaction = async (
  repository: ReportCardsRepository,
  input: { claim: { id: string; class_id: string; subject_id: string; grading_period_id: string; status: string };
    phase: 'before' | 'generated' | 'published'; userId: string; reason: string },
): Promise<ClaimAssignment> => {
  const { claim, phase } = input;
  await repository.setClaimDecision(claim.id, { status: 'approved', phase, userId: input.userId, reason: input.reason, oldStatus: claim.status });
  const scope = { classId: claim.class_id, subjectId: claim.subject_id,
    gradingPeriodId: claim.grading_period_id, claimId: claim.id, userId: input.userId, reason: input.reason };
  if (phase === 'before') await repository.reopenSubject(scope);
  else await repository.invalidateClassCards(scope);
  const [detail] = await repository.listClaims({ id: claim.id });
  const teacherUserIds = await repository.listClaimTeacherUserIds(claim.class_id, claim.subject_id);
  const url = claimTeacherUrl(claim);
  const target = detail?.student_name ? ` pour ${detail.student_name}` : '';
  const message = `La direction vous demande de vérifier les notes de ${detail?.subject_name ?? 'votre matière'} en ${detail?.class_name ?? 'classe'} (${detail?.period_label ?? 'période'})${target}. Corrigez la note si besoin, puis revalidez les moyennes.`;
  await repository.insertClaimTeacherNotifications({ claimId: claim.id, teacherUserIds, message, url });
  return { claimId: claim.id, teacherUserIds, subjectName: detail?.subject_name ?? '', className: detail?.class_name ?? '', url };
};

/** Push après validation de la transaction ; un échec n'annule jamais la décision. */
const emitClaimAssigned = (context: ClaimEventContext | undefined, assignment: ClaimAssignment): void => {
  if (!context || assignment.teacherUserIds.length === 0) return;
  emit('report_card.claim_assigned', {
    tenantId: context.tenantId ?? '', schemaName: context.schemaName, ...assignment,
  });
};

export class ReportCardsService {
  constructor(private readonly repository: ReportCardsRepository) {}

  async listReportCardClasses(schoolYearId: string) {
    if (!(await this.repository.schoolYearExists(schoolYearId))) {
      throw new ReportCardsModuleError('Année scolaire introuvable', 404, 'SCHOOL_YEAR_NOT_FOUND');
    }
    return this.repository.listReportCardClasses(schoolYearId);
  }

  async assertClassPeriodScope(classId: string, gradingPeriodId: string): Promise<void> {
    const [klass, period] = await Promise.all([
      this.repository.findClassContext(classId),
      this.repository.findGradingPeriod(gradingPeriodId),
    ]);
    if (!klass) throw new ReportCardsModuleError('Classe introuvable', 404, 'CLASS_NOT_FOUND');
    if (!period) throw new ReportCardsModuleError('Période introuvable', 404, 'GRADING_PERIOD_NOT_FOUND');
    if (klass.schoolYearId !== period.schoolYearId) {
      throw new ReportCardsModuleError('La classe et la période doivent appartenir à la même année scolaire', 400, 'CLASS_PERIOD_YEAR_MISMATCH');
    }
  }

  private async assertYearEditable(schoolYearId: string): Promise<void> {
    const status = await this.repository.schoolYearStatus(schoolYearId);
    if (status === 'closed') {
      throw new ReportCardsModuleError('L’année scolaire est clôturée', 409, 'SCHOOL_YEAR_CLOSED');
    }
    if (status !== 'active') {
      throw new ReportCardsModuleError('L’année scolaire doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
    }
  }

  /**
   * Ouvre une réclamation (refonte nov. 2026). Quand l'auteur a le droit de publier (et, après publication,
   * le droit de correction exceptionnelle), la réclamation part directement chez le professeur : la
   * direction ne s'approuve plus elle-même. Sinon elle attend la décision de la direction.
   */
  async createClaim(input: ClaimCreateInput) {
    const result = await this.repository.transaction(async (repository) => {
      await repository.lockClassPeriod(input.classId, input.gradingPeriodId);
      const klass = await repository.findClassContext(input.classId);
      const period = await repository.findGradingPeriod(input.gradingPeriodId);
      if (!klass || !period || klass.schoolYearId !== period.schoolYearId
        || !(await repository.subjectBelongsToClass(input.classId, input.subjectId))) {
        throw new ReportCardsModuleError('Classe, matière ou période incohérente', 400, 'CLAIM_SCOPE_MISMATCH');
      }
      await new ReportCardsService(repository).assertYearEditable(klass.schoolYearId);
      if (!(await repository.isAssignedSubject(input.classId, input.subjectId))) {
        throw new ReportCardsModuleError('Aucun professeur affecté à cette matière', 409, 'CLAIM_TEACHER_MISSING');
      }
      if (input.studentId && !(await repository.listClassStudents(input.classId, input.gradingPeriodId)).some((student) => student.id === input.studentId)) {
        throw new ReportCardsModuleError('Cet élève ne fait pas partie de la classe', 400, 'CLAIM_STUDENT_CLASS_MISMATCH');
      }
      // Le conflit d'abord : une matière déjà rouverte par une réclamation n'est plus « validée ».
      const phase = await repository.getCardsPhase(input.classId, input.gradingPeriodId);
      const existing = await repository.listClaims({ classId: input.classId, gradingPeriodId: input.gradingPeriodId });
      assertNoConflictingClaim(existing, { subjectId: input.subjectId, phase });
      if (!(await repository.isSubjectCompleted(input.classId, input.subjectId, input.gradingPeriodId))) {
        throw new ReportCardsModuleError('Les moyennes de cette matière ne sont pas validées', 409, 'CLAIM_SUBJECT_NOT_COMPLETED');
      }
      const status = phase === 'published' ? 'pending_exceptional_authorization' : 'open';
      const id = await repository.createClaim({
        classId: input.classId, studentId: input.studentId, subjectId: input.subjectId,
        gradingPeriodId: input.gradingPeriodId, userId: input.userId, reason: input.reason, status, phase,
      });
      const canApproveNow = input.canPublish && (phase !== 'published' || input.canCorrectPublished);
      if (!canApproveNow) return { id, status: status as ClaimStatus, phase, assignment: null };
      const assignment = await approveClaimInTransaction(repository, {
        claim: { id, class_id: input.classId, subject_id: input.subjectId, grading_period_id: input.gradingPeriodId, status },
        phase, userId: input.userId, reason: input.reason,
      });
      return { id, status: 'approved' as ClaimStatus, phase, assignment };
    });
    if (result.assignment) emitClaimAssigned(input.context, result.assignment);
    return { id: result.id, status: result.status, phase: result.phase };
  }

  async decideClaim(input: { claimId: string; decision: 'approved' | 'refused'; userId: string; reason: string; canPublish: boolean; canCorrectPublished: boolean; context?: ClaimEventContext }) {
    const result = await this.repository.transaction(async (repository) => {
      const claim = await repository.findClaim(input.claimId, true);
      if (!claim) throw new ReportCardsModuleError('Réclamation introuvable', 404, 'CLAIM_NOT_FOUND');
      await repository.lockClassPeriod(claim.class_id, claim.grading_period_id);
      const klass = await repository.findClassContext(claim.class_id);
      if (!klass) throw new ReportCardsModuleError('Classe introuvable', 404, 'CLASS_NOT_FOUND');
      await new ReportCardsService(repository).assertYearEditable(klass.schoolYearId);
      if (claim.status !== 'open' && claim.status !== 'pending_exceptional_authorization') {
        throw new ReportCardsModuleError('Cette réclamation a déjà été traitée', 409, 'CLAIM_ALREADY_DECIDED');
      }
      if (!input.canPublish) throw new ReportCardsModuleError('Autorisation de publication requise', 403, 'FORBIDDEN');
      const phase = await repository.getCardsPhase(claim.class_id, claim.grading_period_id);
      if (input.decision === 'approved' && phase === 'published' && !input.canCorrectPublished) {
        throw new ReportCardsModuleError('Autorisation de correction après publication requise', 403, 'PUBLISHED_CORRECTION_FORBIDDEN');
      }
      if (input.decision === 'refused') {
        await repository.setClaimDecision(claim.id, { status: 'refused', phase, userId: input.userId, reason: input.reason, oldStatus: claim.status });
        return { id: claim.id, status: 'refused' as const, phase, assignment: null };
      }
      if (phase !== 'before') {
        // Les bulletins ont été générés depuis l'ouverture : un seul cycle de régénération par classe.
        const others = (await repository.listClaims({ classId: claim.class_id, gradingPeriodId: claim.grading_period_id }))
          .filter((item) => item.id !== claim.id);
        assertNoConflictingClaim(others, { subjectId: claim.subject_id, phase });
      }
      const assignment = await approveClaimInTransaction(repository, { claim, phase, userId: input.userId, reason: input.reason });
      return { id: claim.id, status: 'approved' as const, phase, assignment };
    });
    if (result.assignment) emitClaimAssigned(input.context, result.assignment);
    return { id: result.id, status: result.status, phase: result.phase };
  }

  /** Le demandeur (ou un décideur) retire une réclamation qui n'a pas encore rouvert la matière. */
  async cancelClaim(input: { claimId: string; userId: string; canPublish: boolean }) {
    return this.repository.transaction(async (repository) => {
      const claim = await repository.findClaim(input.claimId, true);
      if (!claim) throw new ReportCardsModuleError('Réclamation introuvable', 404, 'CLAIM_NOT_FOUND');
      if (claim.status !== 'open' && claim.status !== 'pending_exceptional_authorization') {
        throw new ReportCardsModuleError('Cette réclamation est déjà chez le professeur ou terminée : elle ne peut plus être annulée', 409, 'CLAIM_NOT_CANCELLABLE');
      }
      if (!input.canPublish && claim.requested_by_user_id !== input.userId) {
        throw new ReportCardsModuleError('Seul l’auteur de la réclamation ou la direction peut l’annuler', 403, 'FORBIDDEN');
      }
      await repository.cancelClaim(claim.id, input.userId, claim.status);
      return { id: claim.id, status: 'cancelled' as const };
    });
  }

  /**
   * La direction déclare une matière « sans évaluation » sur la période, sans attendre le professeur :
   * elle n'a alors ni moyenne ni ligne de bulletin. Uniquement avant la génération des bulletins ;
   * ensuite, toute correction passe par une réclamation.
   */
  async declareSubjectWithoutEvaluation(input: { classId: string; subjectId: string; gradingPeriodId: string; userId: string }) {
    return this.repository.transaction(async (repository) => {
      await repository.lockClassPeriod(input.classId, input.gradingPeriodId);
      const klass = await repository.findClassContext(input.classId);
      const period = await repository.findGradingPeriod(input.gradingPeriodId);
      if (!klass || !period || klass.schoolYearId !== period.schoolYearId
        || !(await repository.subjectBelongsToClass(input.classId, input.subjectId))) {
        throw new ReportCardsModuleError('Classe, matière ou période incohérente', 400, 'COMPLETION_SCOPE_MISMATCH');
      }
      await new ReportCardsService(repository).assertYearEditable(klass.schoolYearId);
      if ((await repository.getCardsPhase(input.classId, input.gradingPeriodId)) !== 'before') {
        throw new ReportCardsModuleError('Les bulletins de cette classe sont déjà générés : ouvrez une réclamation', 409, 'CARDS_ALREADY_GENERATED');
      }
      if (await repository.isSubjectCompleted(input.classId, input.subjectId, input.gradingPeriodId)) {
        throw new ReportCardsModuleError('Les moyennes de cette matière sont déjà validées', 409, 'SUBJECT_AVERAGES_VALIDATED');
      }
      if ((await repository.countSubjectNotes(input.classId, input.subjectId, input.gradingPeriodId)) > 0) {
        throw new ReportCardsModuleError(
          'Cette matière a déjà des évaluations ou des bonus / malus : le professeur doit calculer puis valider ses moyennes',
          409, 'SUBJECT_HAS_EVALUATIONS');
      }
      await repository.declareSubjectWithoutEvaluation(input);
      return { subjectId: input.subjectId, status: 'completed' as const, noEvaluation: true as const };
    });
  }

  /**
   * Relance du professeur : ses moyennes de la matière ne sont pas validées, la classe ne peut pas générer
   * ses bulletins. Anti-doublon : 60 s minimum, 24 h sauf confirmation (force).
   */
  async remindSubjectClosure(input: { classId: string; subjectId: string; gradingPeriodId: string; force: boolean }) {
    return this.repository.transaction(async (repository) => {
      await repository.lockClassPeriod(input.classId, input.gradingPeriodId);
      const klass = await repository.findClassContext(input.classId);
      const period = await repository.findGradingPeriod(input.gradingPeriodId);
      const subjectName = await repository.findSubjectName(input.subjectId);
      if (!klass || !period || !subjectName || klass.schoolYearId !== period.schoolYearId
        || !(await repository.subjectBelongsToClass(input.classId, input.subjectId))) {
        throw new ReportCardsModuleError('Classe, matière ou période incohérente', 400, 'COMPLETION_SCOPE_MISMATCH');
      }
      await new ReportCardsService(repository).assertYearEditable(klass.schoolYearId);
      if ((await repository.getCardsPhase(input.classId, input.gradingPeriodId)) !== 'before') {
        throw new ReportCardsModuleError('Les bulletins de cette classe sont déjà générés : ouvrez une réclamation', 409, 'CARDS_ALREADY_GENERATED');
      }
      if (await repository.isSubjectCompleted(input.classId, input.subjectId, input.gradingPeriodId)) {
        throw new ReportCardsModuleError('Les moyennes de cette matière sont déjà validées', 409, 'SUBJECT_AVERAGES_VALIDATED');
      }
      const teacherUserIds = await repository.listClaimTeacherUserIds(input.classId, input.subjectId);
      if (teacherUserIds.length === 0) {
        throw new ReportCardsModuleError('Aucun professeur actif n’est affecté à cette matière dans la classe', 409, 'NO_ACTIVE_TEACHER');
      }
      const previous = (await repository.listSubjectClosureReminders(input.classId, input.gradingPeriodId))
        .find((reminder) => reminder.subjectId === input.subjectId);
      const elapsedMs = previous ? Date.now() - new Date(previous.lastReminderAt).getTime() : Number.POSITIVE_INFINITY;
      if (elapsedMs < 60_000 || (elapsedMs < 24 * 60 * 60_000 && !input.force)) {
        throw new ReportCardsModuleError('Le professeur a déjà été relancé il y a moins de 24 h', 409, 'REMINDER_TOO_SOON');
      }
      const message = `Bonjour, la direction attend la validation de vos moyennes de ${subjectName} en ${klass.name} (${period.label}) pour générer les bulletins. Pourriez-vous les calculer puis les valider dans l’application dès que possible ? Merci !`;
      const lastReminderAt = await repository.insertSubjectClosureReminders({ ...input, teacherUserIds, message });
      return { subjectId: input.subjectId, lastReminderAt, recipients: teacherUserIds.length };
    });
  }

  async listSubjectClosureReminders(classId: string, gradingPeriodId: string) {
    return this.repository.listSubjectClosureReminders(classId, gradingPeriodId);
  }

  /**
   * Clôture une réclamation dont le professeur a répondu, avant génération des bulletins : la
   * direction prend acte. Après génération, la réclamation se termine à la republication.
   */
  async closeClaim(input: { claimId: string; userId: string; canPublish: boolean }) {
    return this.repository.transaction(async (repository) => {
      if (!input.canPublish) throw new ReportCardsModuleError('Autorisation de publication requise', 403, 'FORBIDDEN');
      const claim = await repository.findClaim(input.claimId, true);
      if (!claim) throw new ReportCardsModuleError('Réclamation introuvable', 404, 'CLAIM_NOT_FOUND');
      if (claim.status !== 'corrected' || claim.phase !== 'before' || claim.closed_at) {
        throw new ReportCardsModuleError('Cette réclamation ne peut pas être clôturée maintenant', 409, 'CLAIM_NOT_CLOSABLE');
      }
      await repository.closeClaim(claim.id, input.userId);
      return { id: claim.id, closed: true as const };
    });
  }

  async listClaims(filters: Parameters<ReportCardsRepository['listClaims']>[0]) {
    if (filters.classId && filters.gradingPeriodId) {
      await this.assertClassPeriodScope(filters.classId, filters.gradingPeriodId);
    }
    return this.repository.listClaims(filters);
  }

  /** Détail d'une réclamation et son historique lisible (uniquement les événements de cette réclamation). */
  async getClaimDetail(claimId: string) {
    const [claim] = await this.repository.listClaims({ id: claimId });
    if (!claim) throw new ReportCardsModuleError('Réclamation introuvable', 404, 'CLAIM_NOT_FOUND');
    return { claim, timeline: await this.repository.listClaimTimeline(claimId) };
  }

  async listClaimStudents(classId: string, gradingPeriodId?: string) {
    if (!(await this.repository.findClassContext(classId))) {
      throw new ReportCardsModuleError('Classe introuvable', 404, 'CLASS_NOT_FOUND');
    }
    return this.repository.listClassStudents(classId, gradingPeriodId);
  }

  async listVersions(classId: string, gradingPeriodId: string) {
    await this.assertClassPeriodScope(classId, gradingPeriodId);
    return this.repository.listVersions(classId, gradingPeriodId);
  }

  async listAcademicAudit(classId: string, gradingPeriodId: string) {
    await this.assertClassPeriodScope(classId, gradingPeriodId);
    return this.repository.listAcademicAudit(classId, gradingPeriodId);
  }

  async isStudentReportInRevision(studentId: string, schoolYearId?: string) {
    return this.repository.isStudentReportInRevision(studentId, schoolYearId);
  }

  async listConductAmbiguities() {
    return { periods: await this.repository.listConductAmbiguities() };
  }

  // periodCompleted remains a compatibility alias for the class-level result.
  /**
   * Bulletins de dernière période : toutes les décisions de fin d'année de la classe doivent être prises
   * (nov. 2026). Les périodes intermédiaires restent libres.
   */
  private async assertYearEndDecisionsTaken(classId: string, schoolYearId: string, gradingPeriodId: string): Promise<void> {
    if (!(await this.repository.isLastPeriodOfYear(schoolYearId, gradingPeriodId))) return;
    const undecided = await this.repository.listStudentsWithoutDecision(classId, gradingPeriodId, schoolYearId);
    if (undecided.length > 0) {
      throw new ReportCardsModuleError(
        `Les décisions de fin d'année pour tous les élèves de cette classe doivent être prises avant les bulletins de la dernière période.`,
        409,
        'YEAR_END_DECISIONS_PENDING'
      );
    }
  }

  async generateForClass(classId: string, gradingPeriodId: string, userId?: string): Promise<{ generatedCount: number; classClosed: boolean; periodCompleted: boolean }> {
    return this.repository.transaction(async (repository) => {
      await repository.lockClassPeriod(classId, gradingPeriodId);
      return new ReportCardsService(repository).generateForClassLocked(classId, gradingPeriodId, userId);
    });
  }

  private async generateForClassLocked(classId: string, gradingPeriodId: string, userId?: string): Promise<{ generatedCount: number; classClosed: boolean; periodCompleted: boolean }> {
    const klass = await this.repository.findClassContext(classId);
    if (!klass) {
      throw new ReportCardsModuleError('Classe introuvable', 404, 'CLASS_NOT_FOUND');
    }

    const period = await this.repository.findGradingPeriod(gradingPeriodId);
    if (!period || period.schoolYearId !== klass.schoolYearId) {
      throw new ReportCardsModuleError('Période introuvable pour cette classe', 404, 'GRADING_PERIOD_NOT_FOUND');
    }
    await this.assertYearEditable(klass.schoolYearId);
    const wasClosed = await this.repository.isClassReviewClosed(gradingPeriodId, classId);
    // Seuls les élèves présents sur la période : un élève arrivé après n'a ni conduite ni bulletin à produire.
    const roster = await this.repository.listClassStudents(classId, gradingPeriodId);
    const existingCards = await Promise.all(roster.map((student) => this.repository.findExistingCard(student.id, gradingPeriodId)));
    if (wasClosed && (existingCards.some(card => card === null) || existingCards.every(card => card?.status === 'published'))) {
      return { generatedCount: 0, classClosed: true, periodCompleted: true };
    }
    const reviewOpen = await this.repository.isBulletinGenerationAvailable(klass.schoolYearId, gradingPeriodId);
    if (!reviewOpen) {
      throw new ReportCardsModuleError(
        'Les bulletins peuvent être générés dès l\'arrêt des notes de cette période',
        409,
        'BULLETIN_REVIEW_NOT_OPEN'
      );
    }

    const incompleteSubjects = await this.repository.listIncompleteSubjects(classId, gradingPeriodId);
    if (incompleteSubjects.length > 0) {
      throw new ReportCardsModuleError(
        `Les moyennes ne sont pas encore validées pour : ${incompleteSubjects.join(', ')}`,
        409,
        'SUBJECT_AVERAGES_PENDING'
      );
    }

    const subjectAverages = await this.repository.listSubjectAverages(classId, gradingPeriodId);
    const levelSubjects = await this.repository.listLevelSubjects(klass.levelId);
    const isLastPeriod = await this.repository.isLastPeriodOfYear(klass.schoolYearId, gradingPeriodId);

    const conducts = new Map(
      await Promise.all(roster.map(async (student) => [
        student.id,
        await this.repository.findConductGrade(student.id, gradingPeriodId),
      ] as const))
    );
    const missingConduct = roster.filter(student => !conducts.get(student.id)).map(student => student.fullName);
    if (missingConduct.length > 0) {
      throw new ReportCardsModuleError(
        `Note finale de conduite manquante pour : ${missingConduct.join(', ')}`,
        409,
        'CONDUCT_GRADES_PENDING'
      );
    }
    // Jamais de bulletin silencieusement incomplet : un élève sans aucune moyenne de matière (seule la conduite
    // donnerait une « moyenne générale ») bloque la génération au lieu d'être ignoré.
    const levelSubjectIds = new Set(levelSubjects.map((subject) => subject.id));
    const missingAverages = roster
      .filter((student) => !subjectAverages.some((row) => row.studentId === student.id && levelSubjectIds.has(row.subjectId)))
      .map((student) => student.fullName);
    if (missingAverages.length > 0) {
      throw new ReportCardsModuleError(
        `Moyennes de matières manquantes pour : ${missingAverages.join(', ')}`,
        409,
        'GENERAL_AVERAGES_PENDING'
      );
    }
    await this.assertYearEndDecisionsTaken(classId, klass.schoolYearId, gradingPeriodId);
    const conductResponsibleName = await this.repository.findConductResponsibleName(classId);
    const generalAverages = roster.flatMap((student) => {
      const entries = subjectAverages
        .filter((row) => row.studentId === student.id)
        .flatMap((row) => {
          const subject = levelSubjects.find((item) => item.id === row.subjectId);
          return subject ? [{ average: row.average, coefficient: subject.coefficient }] : [];
        });
      const conduct = conducts.get(student.id);
      if (conduct) entries.push({ average: conduct.note, coefficient: conduct.coefficient });
      const average = computeWeightedGeneralAverage(entries);
      return average === null ? [] : [{ studentId: student.id, average }];
    });
    const stats = computeClassStats(generalAverages.map((row) => row.average));
    // Les statistiques de classe portent sur les élèves notés ; l'effectif
    // affiché reste celui de la classe entière si plus grand.
    if (!stats) {
      throw new ReportCardsModuleError(
        'Aucune moyenne générale calculée pour cette classe et cette période',
        409,
        'NO_AVERAGES_COMPUTED'
      );
    }

    const generalRanks = computeRankMap(generalAverages.map((row) => ({ key: row.studentId, value: row.average })));

    // Rang par matière au sein de la classe.
    const subjectRanks = new Map<string, Map<string, number>>();
    for (const subject of levelSubjects) {
      const entries = subjectAverages
        .filter((row) => row.subjectId === subject.id)
        .map((row) => ({ key: row.studentId, value: row.average }));
      subjectRanks.set(subject.id, computeRankMap(entries));
    }

    const headcount = Math.max(stats.headcount, roster.length);
    let generatedCount = 0;
    let newlyCreatedCount = 0;
    let skippedPublished = 0;

    for (const student of roster) {
      const existingCard = await this.repository.findExistingCard(student.id, gradingPeriodId);
      if (existingCard?.status === 'published') {
        // Un bulletin publié ne change jamais : on passe à l'élève suivant.
        skippedPublished += 1;
        continue;
      }

      const studentGeneral = generalAverages.find((row) => row.studentId === student.id);
      if (!studentGeneral) continue; // élève sans moyennes : rien à figer

      const lines: Array<{
        subjectId: string | null;
        lineType: 'subject' | 'conduct';
        average: number;
        coefficient: number;
        rank: number | null;
      }> = [];

      for (const subject of levelSubjects) {
        const entry = subjectAverages.find((row) => row.studentId === student.id && row.subjectId === subject.id);
        if (!entry) continue;
        lines.push({
          subjectId: subject.id,
          lineType: 'subject',
          average: entry.average,
          coefficient: subject.coefficient,
          rank: subjectRanks.get(subject.id)?.get(student.id) ?? null,
        });
      }

      const conduct = conducts.get(student.id);
      if (conduct) {
        lines.push({
          subjectId: null,
          lineType: 'conduct',
          average: conduct.note,
          coefficient: conduct.coefficient,
          rank: null,
        });
      }

      let decisionId: string | null = null;
      let annualAverage: number | null = null;
      if (isLastPeriod) {
        const decision = await this.repository.findValidatedDecision(student.id, klass.schoolYearId);
        decisionId = decision?.id ?? null;
        annualAverage = await this.repository.findAnnualAverage(student.id, classId, klass.schoolYearId);
      }

      await this.repository.replaceGeneratedCard({
        studentId: student.id,
        classId,
        gradingPeriodId,
        generalAverage: studentGeneral.average,
        rank: generalRanks.get(student.id) ?? headcount,
        classAverage: stats.average,
        classMinAverage: stats.min,
        classMaxAverage: stats.max,
        classHeadcount: headcount,
        classDecisionId: decisionId,
        annualAverage,
        conductResponsibleName,
        lines,
      });
      await this.repository.upsertGeneralAverage(student.id, gradingPeriodId, studentGeneral.average, generalRanks.get(student.id) ?? headcount);
      if (!existingCard) newlyCreatedCount += 1;
      generatedCount += 1;
    }

    if (generatedCount === 0 && skippedPublished === 0) {
      throw new ReportCardsModuleError(
        'Aucun bulletin généré : aucune moyenne disponible pour cette classe',
        409,
        'NOTHING_TO_GENERATE'
      );
    }

    const classClosed = roster.length > 0
      && existingCards.filter((card) => card !== null).length + newlyCreatedCount >= roster.length;
    if (classClosed) {
      await this.repository.closeClassReview(gradingPeriodId, classId);
      await this.repository.markRegenerated(classId, gradingPeriodId, userId);
    }
    return { generatedCount, classClosed, periodCompleted: classClosed };
  }

  async publish(cardId: string, userId: string): Promise<void> {
    await this.repository.transaction(async (repository) => {
      const existing = await repository.findCardDetail(cardId);
      if (existing) await repository.lockClassPeriod(existing.class_id, existing.grading_period_id);
      if (existing) {
        const klass = await repository.findClassContext(existing.class_id);
        if (klass) {
          await new ReportCardsService(repository).assertYearEditable(klass.schoolYearId);
          await new ReportCardsService(repository).assertYearEndDecisionsTaken(existing.class_id, klass.schoolYearId, existing.grading_period_id);
        }
      }
      if (existing && await repository.getCorrectionPublicationState(existing.class_id, existing.grading_period_id)) {
        throw new ReportCardsModuleError('Publiez toute la classe après une correction', 409, 'CORRECTION_BULK_PUBLICATION_REQUIRED');
      }
      await repository.publishCard(cardId, userId);
      const card = await repository.findCardDetail(cardId);
      if (card) await repository.markRepublished(card.class_id, card.grading_period_id, userId);
    });
  }

  async listClassCards(classId: string, gradingPeriodId: string) {
    await this.assertClassPeriodScope(classId, gradingPeriodId);
    return this.repository.listCardsOfClass(classId, gradingPeriodId);
  }

  async publishBulk(classId: string, gradingPeriodId: string, userId: string): Promise<{ publishedCount: number }> {
    return this.repository.transaction(async (repository) => {
      await repository.lockClassPeriod(classId, gradingPeriodId);
      await new ReportCardsService(repository).assertClassPeriodScope(classId, gradingPeriodId);
      const klass = await repository.findClassContext(classId);
      if (klass) {
        await new ReportCardsService(repository).assertYearEditable(klass.schoolYearId);
        await new ReportCardsService(repository).assertYearEndDecisionsTaken(classId, klass.schoolYearId, gradingPeriodId);
      }
      const correctionState = await repository.getCorrectionPublicationState(classId, gradingPeriodId);
      if (correctionState && correctionState !== 'regenerated') {
        throw new ReportCardsModuleError('Régénérez tous les bulletins avant publication', 409, 'CORRECTION_REGENERATION_REQUIRED');
      }
      const cardIds = await repository.listPublishableCardsOfClass(classId, gradingPeriodId);
      if (correctionState === 'regenerated' && cardIds.length === 0) {
        throw new ReportCardsModuleError('Aucun bulletin corrigé à publier', 409, 'CORRECTION_CARDS_MISSING');
      }
      for (const id of cardIds) {
        await repository.publishCard(id, userId);
      }
      await repository.markRepublished(classId, gradingPeriodId, userId);
      return { publishedCount: cardIds.length };
    });
  }

  async getClassReadiness(gradingPeriodId: string, schoolYearId: string): Promise<ClassReadiness[]> {
    const classes = await this.repository.listClassReadiness(gradingPeriodId, schoolYearId);
    const completions = await this.repository.listCompletionForYear(schoolYearId);

    return classes.map((row) => {
      const subjects = completions
        .filter((entry) => entry.class_id === row.class_id)
        .map((entry) => ({
          subjectId: entry.subject_id,
          subjectName: '',
          completedCount: entry.completed_count,
          expectedCount: row.headcount,
          complete: entry.completed_count >= row.headcount && row.headcount > 0,
        }));

      return {
        classId: row.class_id,
        className: row.class_name,
        headcount: row.headcount,
        studentsWithGeneralAverage: row.with_general,
        studentsWithFinalConduct: row.with_conduct,
        subjects,
        readyToGenerate: row.headcount > 0 && row.with_general >= row.headcount && row.with_conduct >= row.headcount,
      };
    });
  }

  async getReadinessForPeriod(gradingPeriodId: string): Promise<ClassReadiness[]> {
    const period = await this.repository.findGradingPeriod(gradingPeriodId);
    if (!period) {
      throw new ReportCardsModuleError('Période introuvable', 404, 'GRADING_PERIOD_NOT_FOUND');
    }
    return this.getClassReadiness(gradingPeriodId, period.schoolYearId);
  }

  /** Payload du PDF (snapshot figé), consommé par le worker pdf-exports. */
  async getPdfPayload(cardId: string): Promise<ReportCardPdfPayload> {
    const card = await this.getDetail(cardId);

    const [identity, teacherRows, commentRows, schoolPhone] = await Promise.all([
      this.repository.findPdfIdentity(cardId),
      this.repository.listPdfTeachers(card.classId),
      this.repository.listLineComments(cardId),
      this.repository.findSchoolPhone(),
    ]);
    const teachersBySubject = new Map<string, string[]>();
    for (const row of teacherRows) {
      const labels = teachersBySubject.get(row.subject_id) ?? [];
      labels.push(formatTeacherLabel(row.name, row.sex));
      teachersBySubject.set(row.subject_id, labels);
    }
    const commentByLine = new Map(commentRows.map((row) => [row.id, row.teacher_comment]));

    // Moyenne de classe par matière : non figée dans le snapshot, donc non affichée (colonne masquée).
    const lines: ReportCardLinePayload[] = card.lines.map((line) => ({
      label: line.subjectName ?? 'Conduite',
      average: line.average,
      coefficient: line.coefficient,
      rank: line.rank,
      rankTied: line.rankTied,
      isConduct: line.lineType === 'conduct',
      teachers: line.subjectId ? teachersBySubject.get(line.subjectId) ?? [] : [],
      classAverage: null,
      appreciation: commentByLine.get(line.id) ?? null,
    }));

    return {
      studentName: card.studentName,
      className: card.className,
      periodLabel: card.periodLabel,
      schoolYearLabel: card.schoolYearLabel,
      generalAverage: card.generalAverage,
      generalRank: card.rank,
      generalRankTied: card.rankTied,
      classHeadcount: card.classHeadcount,
      classAverage: card.classAverage,
      classMinAverage: card.classMinAverage,
      classMaxAverage: card.classMaxAverage,
      annualAverage: card.annualAverage,
      conductResponsibleName: card.conductResponsibleName,
      yearEndDecisionLabel:
        card.yearEndDecision === null
          ? null
          : card.yearEndDecision.decision === 'promoted'
            ? 'Admis(e)'
            : card.yearEndDecision.decision === 'repeat'
              ? 'Redouble'
              : 'Exclu(e)',
      lines,
      student: identity
        ? {
            matricule: identity.matricule,
            birthDate: identity.birth_date,
            birthPlace: identity.birth_place,
            sex: identity.sex,
            nationality: identity.nationality,
            isRepeating: identity.is_repeating,
          }
        : undefined,
      schoolPhone,
      issuedAt: new Date(),
    };
  }

  async listPublishedForStudent(studentId: string, schoolYearId?: string) {
    return this.repository.listPublishedSummariesForStudent(studentId, schoolYearId);
  }

  async listPublishedSchoolYearsForStudent(studentId: string) {
    return this.repository.listPublishedSchoolYearsForStudent(studentId);
  }

  async getPublishedDetail(studentId: string, cardId: string): Promise<ReportCardDetail> {
    const detail = await this.getDetail(cardId);
    if (detail.status !== 'published' || detail.studentId !== studentId) {
      throw new ReportCardsModuleError(
        'Ce bulletin n\u2019est pas publié ou ne correspond pas à cet élève',
        403,
        'REPORT_CARD_NOT_PUBLISHED'
      );
    }
    return detail;
  }

  async getDetail(cardId: string): Promise<ReportCardDetail> {
    const card = await this.repository.findCardDetail(cardId);
    if (!card) {
      throw new ReportCardsModuleError('Bulletin introuvable', 404, 'REPORT_CARD_NOT_FOUND');
    }

    const lines = await this.repository.listCardLines(cardId);

    return {
      id: card.id,
      studentId: card.student_id,
      studentName: card.student_name,
      classId: card.class_id,
      className: card.class_name,
      gradingPeriodId: card.grading_period_id,
      periodLabel: card.period_label,
      schoolYearLabel: card.school_year_label,
      generalAverage: Number(card.general_average),
      rank: card.rank,
      rankTied: card.rank_tied === true,
      classAverage: Number(card.class_average),
      classMinAverage: Number(card.class_min_average),
      classMaxAverage: Number(card.class_max_average),
      classHeadcount: card.class_headcount,
      annualAverage: card.annual_average === null ? null : Number(card.annual_average),
      conductResponsibleName: card.conduct_responsible_name,
      yearEndDecision:
        card.decision === null ? null : { decision: card.decision as 'promoted' | 'repeat' | 'expelled' },
      status: card.status as 'generated' | 'published',
      generatedAt: card.generated_at,
      publishedAt: card.published_at,
      lines: lines.map((line) => ({
        id: line.id,
        subjectId: line.subject_id,
        subjectName: line.subject_name,
        lineType: line.line_type as 'subject' | 'conduct',
        average: Number(line.subject_average),
        coefficient: Number(line.subject_coefficient),
        rank: line.subject_rank,
        rankTied: line.subject_rank_tied === true,
      })),
    };
  }
}

export const buildReportCardsService = (db: ConstructorParameters<typeof ReportCardsRepository>[0]) =>
  new ReportCardsService(new ReportCardsRepository(db));
