import ExcelJS from 'exceljs';
import { invalidateSchoolDerivedStudent } from '../../shared/database/invalidate-school-derived-student.js';
import type { TenantSqlExecutor } from '../../shared/database/sql-executor.js';
import { allocateEnrollmentPayment, calculateEnrollmentMinimum } from '../../shared/utils/parent-alerts.js';
import { formatFcfa } from '../../shared/pdf/format.js';
import { sanitizeCell } from '../../shared/export/xlsx-safe.js';

import {
  calculateStudentTotalDue,
  canCancelPayment,
  isValidCumulativeSchedule,
  resolveEnrollmentTuitionMinimum,
  resolveIndividualFinancialStatus,
  toCumulativeScheduleSteps,
} from './finance.calculations.js';
import {
  FinanceRepository,
  type CashJournalFilterInput,
  type CashJournalRow,
  type FinanceDb,
  type PaymentRow,
  type StudentTuitionScheduleAgreement,
  type TuitionOverride,
  type TuitionPlanRequiredContext,
} from './finance.repository.js';
import { FinancialCacheRepository } from './financial-cache.repository.js';
import { FinancialCacheService } from './financial-cache.service.js';
import { FinancialAlertsRepository } from './financial-alerts.repository.js';

export const FINANCIAL_ALERT_RULE_TYPES = ['preventive', 'late', 'severe_late'] as const;
export type FinancialAlertRuleType = typeof FINANCIAL_ALERT_RULE_TYPES[number];
import { calculateRunningBalances } from './finance.reports.js';
import type {
  MobileMoneyProvider,
  PaymentMethod,
  UpsertTuitionPlanInput,
  ChangeHistoryQuery,
} from './finance.types.js';
import { isUniqueViolation } from '../../shared/utils/db-errors.js';
import {
  PAYMENT_DUPLICATE_WINDOW_DAYS,
  classifyPaymentDuplicate,
  normalizePaymentReference,
  paymentDuplicateContext,
  paymentDuplicateMessage,
  type PaymentDuplicate,
  type PaymentDuplicateContext,
} from './payment-duplicates.js';

/** Élèves qui auraient un trop-perçu avec le tarif demandé (audit F-T7-20). */
export type TuitionPlanOverpaymentContext = {
  students: Array<{ studentId: string; studentName: string; totalPaid: number; totalDue: number }>;
};

export class FinanceModuleError extends Error {
  constructor(message: string, public readonly statusCode: number, public readonly code: string,
    public readonly context?: TuitionPlanRequiredContext | TuitionPlanOverpaymentContext | PaymentDuplicateContext) {
    super(message);
    this.name = 'FinanceModuleError';
  }
}

/** Fenêtre de rétrodatage d'un paiement saisi à la caisse (décision de Serge du 26/11/2026). */
/** Lignes maximales d'un journal de caisse en PDF (F2-U7-01). */
const CASH_JOURNAL_PDF_MAX_ROWS = 5_000;

const PAYMENT_BACKDATE_MAX_DAYS = 30;

const todayIso = (): string => new Date().toISOString().slice(0, 10);
const iso = (value: string | Date | null): string | null => value ? new Date(value).toISOString() : null;
export type FinancialActor = { userId: string; role: string };

const STUDENT_HISTORY_ACTIONS = [
  'tuition.override.created', 'tuition.override.withdrawn',
  'tuition.student_schedule.created', 'tuition.student_schedule.updated', 'tuition.student_schedule.reset',
  'payment.backdated', 'payment.duplicate_confirmed', 'enrollment.confirmed_without_payment',
] as const;

/** Plan de frais tel qu'il est journalisé (montants et échéances, sans identifiants internes). */
export const tuitionPlanAuditPayload = (row: object, origin: 'edit' | 'copy' = 'edit') => {
  const plan = row as Record<string, unknown>;
  return {
  levelId: String(plan.level_id),
  levelName: plan.level_name ?? null,
  schoolYearId: String(plan.school_year_id),
  totalAmount: Number(plan.total_amount),
  registrationAmount: plan.registration_amount === null || plan.registration_amount === undefined ? null : Number(plan.registration_amount),
  currency: plan.currency ?? null,
  scheduleSteps: (Array.isArray(plan.schedule_steps) ? plan.schedule_steps as Array<Record<string, unknown>> : [])
    .map((step) => ({ dueDate: step.dueDate, cumulativeAmountExpected: Number(step.cumulativeAmountExpected) })),
  origin,
  };
};

const providerAuditPayload = (setting: Record<string, unknown>) => ({
  provider: setting.provider,
  merchantNumber: setting.merchant_number,
  isActive: Boolean(setting.is_active),
  hasCredentials: Boolean(setting.has_credentials),
});

const scheduleAuditPayload = (agreement: StudentTuitionScheduleAgreement) => ({
  agreementId: agreement.id,
  studentId: agreement.studentId,
  schoolYearId: agreement.schoolYearId,
  reason: agreement.reason,
  scheduleSteps: agreement.scheduleSteps,
});
/** Minimum de caisse fixé avec un accord : ancien et nouveau montant (null = règle par défaut du plan). */
type EnrollmentMinimumChange = { previous: number | null; current: number | null };
const minimumAuditFields = (change: EnrollmentMinimumChange | null) =>
  change ? { enrollmentMinimumAmount: change.current, previousEnrollmentMinimumAmount: change.previous } : {};
const overrideAuditPayload = (override: TuitionOverride, withdrawalReason?: string) => ({
  overrideId: override.id, studentId: override.studentId, schoolYearId: override.schoolYearId,
  type: override.overrideTotalAmount === null ? 'discount' : 'custom_total',
  overrideTotalAmount: override.overrideTotalAmount, discountAmount: override.discountAmount,
  grantedByUserId: override.grantedByUserId, status: override.status, reason: withdrawalReason ?? override.reason,
});
const mapPayment = (row: PaymentRow) => ({
  id: row.id,
  studentId: row.student_id,
  schoolYearId: row.school_year_id,
  amount: FinanceRepository.toNumber(row.amount),
  method: row.method,
  source: row.source,
  status: row.status,
  confirmedByUserId: row.confirmed_by_user_id,
  providerReference: row.provider_reference,
  schoolReceiptReference: row.school_receipt_reference,
  receiptNumber: row.receipt_number,
  cancelledAt: iso(row.cancelled_at),
  cancelledByUserId: row.cancelled_by_user_id,
  cancellationReason: row.cancellation_reason,
  paymentDate: row.payment_date,
  // Heure réelle du paiement : null quand elle n'est pas connue (imports, rétrodatages, anciens paiements).
  paidAt: iso(row.paid_at),
  createdAt: iso(row.created_at),
});

export const ARCHIVED_USER_LABEL = 'Ancien utilisateur (archivé)';

const mapJournalEntry = (row: CashJournalRow) => ({
  ...mapPayment(row),
  studentMatricule: row.student_matricule,
  studentName: row.student_name,
  // Audit F-T7-27 : un paiement reste au journal même si l'élève a été supprimé.
  studentDeleted: row.student_active === false,
  classId: row.class_id,
  className: row.class_name,
  cancelledBy: row.status === 'cancelled'
    ? (row.cancelled_by_name && row.cancelled_by_active !== false ? row.cancelled_by_name : ARCHIVED_USER_LABEL)
    : null,
});

export class FinanceService {
  constructor(private readonly repository: FinanceRepository) {}

  private async amountDueWith(repository: FinanceRepository, studentId: string, schoolYearId: string, allowPending = false, allowHistorical = false) {
    const context = await repository.getAmountDueContext(studentId, schoolYearId, allowPending, allowHistorical);
    if (!context) {
      if (!allowPending && !(await repository.hasConfirmedEnrollment(studentId, schoolYearId, allowHistorical))) {
        throw new FinanceModuleError('Une inscription confirmée est requise pour cette année scolaire.', 409, 'CONFIRMED_ENROLLMENT_REQUIRED');
      }
      throw new FinanceModuleError(
        'Un barème de scolarité est requis pour le niveau et l’année scolaire de l’élève.',
        409,
        'TUITION_PLAN_REQUIRED',
        await repository.getTuitionPlanRequiredContext(studentId, schoolYearId, allowPending, allowHistorical) ?? undefined
      );
    }
    const totalDue = calculateStudentTotalDue({
      planTotalAmount: FinanceRepository.toNumber(context.plan_total_amount),
      overrideTotalAmount: context.override_total_amount === null
        ? null
        : FinanceRepository.toNumber(context.override_total_amount),
      discountAmount: context.discount_amount === null
        ? null
        : FinanceRepository.toNumber(context.discount_amount),
    });
    return {
      ...context,
      planTotalAmount: FinanceRepository.toNumber(context.plan_total_amount),
      overrideTotalAmount: context.override_total_amount === null
        ? null
        : FinanceRepository.toNumber(context.override_total_amount),
      discountAmount: context.discount_amount === null
        ? null
        : FinanceRepository.toNumber(context.discount_amount),
      subscriptionLines: [],
      tuitionDue: Math.max(0, context.override_total_amount === null
        ? FinanceRepository.toNumber(context.plan_total_amount) - (context.discount_amount === null ? 0 : FinanceRepository.toNumber(context.discount_amount))
        : FinanceRepository.toNumber(context.override_total_amount)),
      totalDue,
    };
  }

  async getAmountDue(studentId: string, schoolYearId: string) {
    return this.amountDueWith(this.repository, studentId, schoolYearId);
  }

  /**
   * Remise et échéancier peuvent être accordés dès l'inscription en attente de caisse (l'élève négocie
   * avant de payer). Le reste du module garde `getAmountDue` : une inscription non confirmée n'entre
   * jamais dans les agrégats financiers.
   */
  async getAmountDueForAgreement(studentId: string, schoolYearId: string) {
    if (await this.repository.hasConfirmedEnrollment(studentId, schoolYearId)) {
      return this.amountDueWith(this.repository, studentId, schoolYearId);
    }
    if (!(await this.repository.hasPendingEnrollment(studentId, schoolYearId))) {
      throw new FinanceModuleError('Une inscription confirmée est requise pour cette année scolaire.', 409, 'CONFIRMED_ENROLLMENT_REQUIRED');
    }
    return this.amountDueWith(this.repository, studentId, schoolYearId, true);
  }

  /**
   * Applique le minimum personnalisé demandé avec un accord. Absent : rien ne change. Hors inscription en
   * attente : refusé (la confirmation a déjà eu lieu, le minimum ne sert plus). Plafonné au reste de
   * scolarité après l'accord : exiger plus que le dû bloquerait la confirmation.
   */
  private async applyEnrollmentMinimum(
    repository: FinanceRepository,
    input: { studentId: string; schoolYearId: string; enrollmentMinimumAmount?: number | null },
    remainingTuitionAfterAgreement: number
  ): Promise<EnrollmentMinimumChange | null> {
    if (input.enrollmentMinimumAmount === undefined) return null;
    const pending = await repository.hasPendingEnrollment(input.studentId, input.schoolYearId);
    if (!pending && input.enrollmentMinimumAmount === null) return null;
    if (!pending) {
      throw new FinanceModuleError(
        'Le montant minimum à l’inscription ne concerne que les inscriptions en attente de caisse.',
        409,
        'ENROLLMENT_MINIMUM_NOT_APPLICABLE'
      );
    }
    if (input.enrollmentMinimumAmount !== null && input.enrollmentMinimumAmount > remainingTuitionAfterAgreement) {
      throw new FinanceModuleError(
        `Le montant minimum à l’inscription ne peut pas dépasser le reste de scolarité (${remainingTuitionAfterAgreement} FCFA).`,
        400,
        'ENROLLMENT_MINIMUM_EXCEEDS_DUE'
      );
    }
    // Audit F2-U2-04 : l'ancien minimum est relu AVANT l'écriture pour être consigné au journal (avant / après).
    const previous = (await this.amountDueWith(repository, input.studentId, input.schoolYearId, true)).custom_minimum_amount;
    await repository.setEnrollmentCustomMinimum(input.studentId, input.schoolYearId, input.enrollmentMinimumAmount);
    return { previous: previous === null ? null : FinanceRepository.toNumber(previous), current: input.enrollmentMinimumAmount };
  }

  /** Preview for the enrollment confirmation screen; never contributes to aggregate finance. */
  async getEnrollmentPaymentPreview(studentId: string, schoolYearId: string) {
    const due = await this.amountDueWith(this.repository, studentId, schoolYearId, true);
    const confirmedPaid = await this.repository.getConfirmedPaid(studentId, schoolYearId);
    const status = resolveIndividualFinancialStatus({
      totalDue: due.totalDue,
      cumulativeExpectedAtDate: 0,
      confirmedPaid,
    });
    return {
      remainingDue: status.remainingDue,
      firstTuitionInstallment: resolveEnrollmentTuitionMinimum({
        remainingDue: status.remainingDue,
        customMinimumAmount: due.custom_minimum_amount === null ? null : FinanceRepository.toNumber(due.custom_minimum_amount),
        registrationAmount: FinanceRepository.toNumber(due.registration_amount),
      }),
      customMinimumAmount: due.custom_minimum_amount === null ? null : FinanceRepository.toNumber(due.custom_minimum_amount),
      totalDue: due.totalDue,
      confirmedPaid,
      currency: due.currency,
    };
  }

  async getSchoolFinancialSummary(schoolYearId?: string) {
    const cache = new FinancialCacheService(new FinancialCacheRepository(this.repository.db));
    return cache.getSchoolSummary(schoolYearId);
  }

  async listClassFinancialSummaries(schoolYearId?: string) {
    const cache = new FinancialCacheService(new FinancialCacheRepository(this.repository.db));
    return cache.listClassSummaries(schoolYearId);
  }

  async listLevelFinancialSummaries(schoolYearId?: string) {
    const cache = new FinancialCacheService(new FinancialCacheRepository(this.repository.db));
    return cache.listLevelSummaries(schoolYearId);
  }

  async listFinancialCollectionTrend(schoolYearId?: string) {
    const cache = new FinancialCacheService(new FinancialCacheRepository(this.repository.db));
    return cache.listCollectionTrend(schoolYearId);
  }

  async listFinancialPaymentMethods(schoolYearId?: string) {
    const cache = new FinancialCacheService(new FinancialCacheRepository(this.repository.db));
    return cache.listPaymentMethodSummaries(schoolYearId);
  }

  async getFinancialInstallmentSummary(schoolYearId?: string) {
    const cache = new FinancialCacheService(new FinancialCacheRepository(this.repository.db));
    return cache.getInstallmentSummary(schoolYearId);
  }
  async listFinancialAgingStudents(input: { schoolYearId?: string; bucket: '0-30' | '31-60' | '>60'; page: number; limit: number; search?: string; classId?: string }) {
    const cache = new FinancialCacheService(new FinancialCacheRepository(this.repository.db));
    return cache.listAgingStudents(input);
  }
  async listAgreementsRegister(input: { schoolYearId: string; kind: 'overrides' | 'schedules'; search?: string; studentId?: string; classId?: string; levelId?: string; from?: string; to?: string; status: 'active' | 'withdrawn' | 'replaced' | 'reset' | 'all'; payment?: 'late' | 'up_to_date' | 'all'; page: number; limit: number }) {
    const result = await this.repository.listAgreementsRegister(input);
    return { entries: result.entries, pagination: { page: input.page, limit: input.limit, total: result.total, totalPages: Math.ceil(result.total / input.limit) } };
  }
  async getAgreementDetail(kind: 'overrides' | 'schedules', agreementId: string) {
    const detail = await this.repository.getAgreementDetail(kind, agreementId);
    if (!detail) throw new FinanceModuleError('Accord introuvable.', 404, 'AGREEMENT_NOT_FOUND');
    return detail;
  }
  async getAgreementsMetrics(schoolYearId: string) { return this.repository.getAgreementsMetrics(schoolYearId); }
  async getOverridesSummary(schoolYearId: string) { return this.repository.getOverridesSummary(schoolYearId); }

  async listFinancialRecentPayments(schoolYearId?: string) {
    const cache = new FinancialCacheService(new FinancialCacheRepository(this.repository.db));
    return cache.listRecentPayments(schoolYearId);
  }

  async getStudentFinancialCache(studentId: string, schoolYearId?: string) {
    const cache = new FinancialCacheService(new FinancialCacheRepository(this.repository.db));
    return cache.getStudentCachedStatus(studentId, schoolYearId);
  }

  async recalculateFinancialCache(schoolYearId?: string) {
    const cache = new FinancialCacheService(new FinancialCacheRepository(this.repository.db));
    return cache.recalcAll(schoolYearId);
  }

  async listClassStudentStatuses(classId: string, schoolYearId?: string) {
    const cache = new FinancialCacheService(new FinancialCacheRepository(this.repository.db));
    return cache.listClassStudentStatuses(classId, schoolYearId);
  }

  // ── Relances de paiement (Tâche 6b) ───────────────────────────────────────
  listFinancialAlertRules() {
    const repository = new FinancialAlertsRepository(this.repository.db);
    return repository.listRules();
  }

  upsertFinancialAlertRule(
    type: 'preventive' | 'late' | 'severe_late',
    input: { daysOffset: number; channel: 'sms' | 'in_app' | 'both'; isActive: boolean },
    actorUserId: string
  ) {
    if (!FINANCIAL_ALERT_RULE_TYPES.includes(type)) {
      throw new FinanceModuleError('Type de relance inconnu', 400, 'INVALID_ALERT_RULE_TYPE');
    }
    const repository = new FinancialAlertsRepository(this.repository.db);
    return repository.upsertRule({ type, ...input, createdByUserId: actorUserId });
  }

  deleteFinancialAlertRule(id: string) {
    const repository = new FinancialAlertsRepository(this.repository.db);
    return repository.deleteRule(id);
  }

  async listFinancialAlertLogs(input: { page: number; limit: number }) {
    const repository = new FinancialAlertsRepository(this.repository.db);
    const total = await repository.countLogs();
    const totalPages = Math.max(1, Math.ceil(total / input.limit));
    const page = Math.min(input.page, totalPages);
    const logs = await repository.listLogsPage({
      limit: input.limit,
      offset: (page - 1) * input.limit,
    });
    return {
      logs,
      pagination: { page, limit: input.limit, total, totalPages },
    };
  }

  async getFinancialStatus(studentId: string, schoolYearId: string, asOfDate = todayIso()) {
    return this.financialStatusWith(studentId, schoolYearId, asOfDate, false);
  }

  async getHistoricalFinancialStatus(studentId: string, schoolYearId: string, asOfDate = todayIso()) {
    if (!(await this.repository.hasConfirmedEnrollment(studentId, schoolYearId, true))) {
      throw new FinanceModuleError('Une inscription confirmée de l’année concernée est requise.', 409, 'CONFIRMED_ENROLLMENT_REQUIRED');
    }
    return this.financialStatusWith(studentId, schoolYearId, asOfDate, true);
  }

  /**
   * Situation lue par la caisse : une année clôturée reste consultable et encaissable (dette antérieure
   * qui bloque une réinscription, audit F-T12-13) ; une année brouillon reste fermée.
   */
  async getFinancialStatusForYear(studentId: string, schoolYearId: string, asOfDate = todayIso()) {
    return (await this.repository.getSchoolYearStatus(schoolYearId)) === 'closed'
      ? this.getHistoricalFinancialStatus(studentId, schoolYearId, asOfDate)
      : this.getFinancialStatus(studentId, schoolYearId, asOfDate);
  }

  async listReEnrollmentBalances(schoolYearId: string): Promise<Map<string, number | null>> {
    const contexts = await this.repository.listReEnrollmentBalanceContexts(schoolYearId);
    return new Map(contexts.map((context) => {
      if (context.plan_total_amount === null) return [context.student_id, null];
      const totalDue = calculateStudentTotalDue({
        planTotalAmount: FinanceRepository.toNumber(context.plan_total_amount),
        overrideTotalAmount: context.override_total_amount === null ? null : FinanceRepository.toNumber(context.override_total_amount),
        discountAmount: context.discount_amount === null ? null : FinanceRepository.toNumber(context.discount_amount),
      });
      const status = resolveIndividualFinancialStatus({
        totalDue,
        cumulativeExpectedAtDate: 0,
        confirmedPaid: FinanceRepository.toNumber(context.confirmed_paid),
      });
      return [context.student_id, status.remainingDue];
    }));
  }

  private async financialStatusWith(studentId: string, schoolYearId: string, asOfDate: string, allowHistorical: boolean) {
    const due = allowHistorical
      ? await this.amountDueWith(this.repository, studentId, schoolYearId, false, true)
      : await this.getAmountDue(studentId, schoolYearId);
    const confirmedPaid = await this.repository.getConfirmedPaid(studentId, schoolYearId);
    const scheduledExpectedAtDate = await this.repository.getExpectedAtDate(
      studentId,
      schoolYearId,
      asOfDate,
      allowHistorical
    );
    const cumulativeExpectedAtDate = Math.max(0, Math.min(due.tuitionDue, scheduledExpectedAtDate));
    const individualStatus = resolveIndividualFinancialStatus({
      totalDue: due.totalDue,
      cumulativeExpectedAtDate,
      confirmedPaid,
    });
    return {
      studentId,
      schoolYearId,
      asOfDate,
      currency: due.currency,
      totalDue: due.totalDue,
      discountAmount: due.discountAmount ?? 0,
      confirmedPaid,
      coveredAmount: individualStatus.coveredAmount,
      remainingDue: individualStatus.remainingDue,
      cumulativeExpectedAtDate,
      standing: individualStatus.standing,
    };
  }

  /**
   * Une référence de paiement (Mobile Money…) ne correspond qu'à un seul paiement confirmé : même règle que l'import
   * (F-T7-17), appliquée aussi à la caisse (audit F2-U2-08). Sans cela, une relance après coupure encaissait deux fois
   * la même transaction. Verrou sur la référence puis contrôle.
   */
  /**
   * Date d'un paiement saisi à la caisse (demande de Serge du 26/11/2026). Règles validées : jamais dans le futur, pas
   * avant le début de l'année scolaire, au plus `PAYMENT_BACKDATE_MAX_DAYS` jours en arrière, même droit que l'encaissement.
   * Retourne `undefined` pour « aujourd'hui » (heure réelle conservée) ; sinon la date rétrodatée, dont l'heure n'est pas connue.
   */
  private async resolvePaymentDate(repository: FinanceRepository, requested: string | undefined, schoolYearId: string): Promise<string | undefined> {
    if (!requested) return undefined;
    const today = await repository.getBusinessToday();
    if (requested === today) return undefined;
    if (requested > today) {
      throw new FinanceModuleError('La date du paiement ne peut pas être dans le futur.', 400, 'PAYMENT_DATE_IN_FUTURE');
    }
    const oldest = new Date(`${today}T12:00:00Z`);
    oldest.setUTCDate(oldest.getUTCDate() - PAYMENT_BACKDATE_MAX_DAYS);
    const oldestIso = oldest.toISOString().slice(0, 10);
    if (requested < oldestIso) {
      throw new FinanceModuleError(
        `Un paiement ne peut pas être daté de plus de ${PAYMENT_BACKDATE_MAX_DAYS} jours en arrière (au plus tôt le ${oldestIso}).`,
        400,
        'PAYMENT_DATE_TOO_OLD'
      );
    }
    const year = await repository.getSchoolYearDateRange(schoolYearId);
    if (year && requested < year.startDate) {
      throw new FinanceModuleError(
        `La date du paiement ne peut pas précéder le début de l'année scolaire (${year.startDate}).`,
        400,
        'PAYMENT_DATE_BEFORE_SCHOOL_YEAR'
      );
    }
    return requested;
  }

  /**
   * Contrôle des doublons avant tout encaissement (caisse, saisie rapide, inscription). Un doublon certain est
   * refusé ici ; un doublon probable est rendu à l'appelant, qui exige une confirmation après ses contrôles de montant.
   */
  private async findPaymentDuplicate(repository: FinanceRepository, input: {
    studentId: string;
    schoolYearId: string;
    amounts: number[];
    paymentDate?: string;
    providerReference?: string;
    schoolReceiptReference?: string;
  }): Promise<PaymentDuplicate | null> {
    const references = [...new Map(
      [input.providerReference, input.schoolReceiptReference]
        .filter((value): value is string => Boolean(value?.trim()))
        .map((value) => [normalizePaymentReference(value), value.trim()])
    ).entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, value]) => value);
    // Deux élèves peuvent recevoir la même référence au même instant : le verrou élève-année ne suffit pas.
    for (const reference of references) await repository.lockPaymentReference(reference);
    const duplicate = classifyPaymentDuplicate(input, await repository.findPaymentDuplicateCandidates({
      ...input, references, windowDays: PAYMENT_DUPLICATE_WINDOW_DAYS,
    }));
    if (duplicate?.level === 'blocked') {
      throw new FinanceModuleError(
        paymentDuplicateMessage(duplicate), 409, 'PAYMENT_REFERENCE_ALREADY_USED', paymentDuplicateContext(duplicate)
      );
    }
    return duplicate;
  }

  private assertDuplicateConfirmed(duplicate: PaymentDuplicate | null, confirmed: boolean | undefined): void {
    if (!duplicate || confirmed) return;
    throw new FinanceModuleError(
      paymentDuplicateMessage(duplicate), 409, 'PAYMENT_POSSIBLE_DUPLICATE', paymentDuplicateContext(duplicate)
    );
  }

  /** Trace QUI a maintenu un paiement malgré un paiement ressemblant, et lequel. */
  private async recordDuplicateConfirmation(repository: FinanceRepository, duplicate: PaymentDuplicate, input: {
    actorUserId: string; actorRole?: string; paymentId: string; studentId: string; schoolYearId: string;
    amount: number; receiptNumber: string;
  }): Promise<void> {
    await repository.recordFinancialAudit({
      actorUserId: input.actorUserId,
      actorRole: input.actorRole ?? 'unknown',
      action: 'payment.duplicate_confirmed',
      before: null,
      after: {
        paymentId: input.paymentId, studentId: input.studentId, schoolYearId: input.schoolYearId,
        amount: input.amount, receiptNumber: input.receiptNumber,
        existingPaymentId: duplicate.payment.id, existingReceiptNumber: duplicate.payment.receipt_number,
      },
    });
  }

  async recordManualPayment(input: {
    studentId: string;
    schoolYearId: string;
    amount: number;
    method: PaymentMethod;
    actorUserId: string;
    actorRole?: string;
    providerReference?: string;
    schoolReceiptReference?: string;
    paymentDate?: string;
    confirmDuplicate?: boolean;
  }) {
    return this.repository.db.transaction(async (tx) => {
      const repository = new FinanceRepository(tx as FinanceDb);
      const service = new FinanceService(repository);
      // Sérialise les encaissements d'un même élève pour une même année : deux
      // saisies simultanées (double clic, deux postes) ne peuvent pas lire le
      // même reste dû. Le verrou est libéré à la fin de la transaction.
      await repository.lockStudentYearPayments(input.studentId, input.schoolYearId);
      const backdatedTo = await service.resolvePaymentDate(repository, input.paymentDate, input.schoolYearId);
      const amount = Math.round(input.amount * 100) / 100;
      const duplicate = await service.findPaymentDuplicate(repository, { ...input, amounts: [amount], paymentDate: backdatedTo });
      // Un montant devenu impossible est souvent justement dû au paiement déjà saisi : on le désigne.
      const existingHint = duplicate ? ` ${paymentDuplicateMessage(duplicate)}` : '';
      // Un encaissement doit correspondre à ce qui est attendu : jamais au-delà
      // du reste dû (audit F-T2-04).
      const { remainingDue } = await service.getFinancialStatusForYear(input.studentId, input.schoolYearId);
      if (remainingDue <= 0) {
        throw new FinanceModuleError(
          `Aucun montant n’est attendu : la scolarité de cet élève est déjà soldée.${existingHint}`,
          409,
          'PAYMENT_NOTHING_DUE'
        );
      }
      if (amount > remainingDue) {
        throw new FinanceModuleError(
          `Le montant dépasse le reste à payer (${formatFcfa(remainingDue)}).${existingHint}`,
          400,
          'PAYMENT_EXCEEDS_REMAINING_DUE'
        );
      }
      service.assertDuplicateConfirmed(duplicate, input.confirmDuplicate);
      const payment = await repository.insertPayment({
        ...input,
        paymentDate: backdatedTo,
        source: 'cashier_manual',
        confirmedByUserId: input.actorUserId,
        receiptNumber: await repository.nextReceiptNumber(),
      });
      if (backdatedTo) {
        // Un paiement rétrodaté modifie le journal d'un jour déjà clos : on consigne QUI l'a saisi, QUAND et pour quelle date.
        await repository.recordFinancialAudit({
          actorUserId: input.actorUserId,
          actorRole: input.actorRole ?? 'unknown',
          action: 'payment.backdated',
          before: null,
          after: {
            paymentId: payment.id, studentId: input.studentId, schoolYearId: input.schoolYearId,
            amount, method: input.method, receiptNumber: payment.receipt_number,
            paymentDate: backdatedTo, recordedAt: new Date().toISOString(),
          },
        });
      }
      if (duplicate) {
        await service.recordDuplicateConfirmation(repository, duplicate, {
          actorUserId: input.actorUserId, actorRole: input.actorRole, paymentId: payment.id,
          studentId: input.studentId, schoolYearId: input.schoolYearId, amount, receiptNumber: payment.receipt_number,
        });
      }
      const financialStatus = await service.getFinancialStatusForYear(input.studentId, input.schoolYearId);
      if (financialStatus.remainingDue === 0) {
        await repository.unblockReEnrollmentsAfterSettlement(input.studentId, input.schoolYearId);
      }
      await new FinancialCacheService(
        new FinancialCacheRepository(tx as FinanceDb)
      ).recalcStudent(input.studentId, input.schoolYearId);
      return { payment: mapPayment(payment), financialStatus };
    });
  }

  /**
   * Montant dû d'un élève pour une année, active OU clôturée (dette antérieure encaissable, F-T12-13). Aiguillage
   * unique des lectures qui passaient par `getAmountDue` (actif seulement) : liste des paiements, relevé, reçu,
   * annulation. Avant, elles répondaient 409 `TUITION_PLAN_REQUIRED` pour une année clôturée alors que
   * l'encaissement, lui, réussissait (audit F2-U2-01).
   */
  private async getAmountDueForYear(studentId: string, schoolYearId: string) {
    return (await this.repository.getSchoolYearStatus(schoolYearId)) === 'closed'
      ? this.amountDueWith(this.repository, studentId, schoolYearId, false, true)
      : this.getAmountDue(studentId, schoolYearId);
  }

  async listPayments(studentId: string, schoolYearId: string) {
    await this.getAmountDueForYear(studentId, schoolYearId);
    return (await this.repository.listPayments(studentId, schoolYearId)).map(mapPayment);
  }

  async getStudentAccountStatement(studentId: string, schoolYearId: string) {
    const due = await this.getAmountDueForYear(studentId, schoolYearId);
    const payments = (await this.repository.listPaymentsChronological(studentId, schoolYearId)).map(mapPayment);
    return {
      student: {
        id: due.student_id,
        name: due.student_name,
        matricule: due.student_matricule,
        classId: due.class_id,
        className: due.class_name,
      },
      schoolYearId,
      currency: due.currency,
      totalDue: due.totalDue,
      movements: calculateRunningBalances(due.totalDue, payments.map((payment) => ({
        ...payment,
        paymentDate: payment.paymentDate,
      }))),
    };
  }

  async getCashJournal(filter: CashJournalFilterInput) {
    const entries = (await this.repository.listCashJournal(filter)).map(mapJournalEntry);
    // Totals never depend on the status filter and never include cancelled payments.
    const basis = filter.status
      ? (await this.repository.listCashJournal({ ...filter, status: undefined })).map(mapJournalEntry)
      : entries;
    const totals = {
      cash: 0,
      mobile_money: 0,
      bank_transfer: 0,
      grandTotal: 0,
    };
    // Paiements annulés de la sélection (visibles seulement avec la permission payments.cancel) : jamais dans les totaux.
    const cancelled = { count: 0, total: 0 };
    for (const entry of basis) {
      if (entry.status !== 'confirmed') {
        if (entry.status === 'cancelled') {
          cancelled.count += 1;
          cancelled.total += entry.amount;
        }
        continue;
      }
      totals[entry.method] += entry.amount;
      totals.grandTotal += entry.amount;
    }
    return { entries, totals, count: entries.length, cancelled };
  }

  /** Données du PDF du journal : même source que l'écran (getCashJournal) + libellés des filtres et éditeur. */
  async getCashJournalPdfPayload(filter: CashJournalFilterInput, actorUserId?: string) {
    const journal = await this.getCashJournal(filter);
    const context = await this.repository.getCashJournalPdfContext({
      schoolYearId: filter.schoolYearId, classId: filter.classId, userId: actorUserId,
    });
    return {
      ...journal,
      schoolYearLabel: context.school_year_label,
      className: context.class_name,
      editorName: context.editor_name,
    };
  }

  /**
   * F2-U7-01 : le rendu PDF coûte ≈ 7 ms par ligne et bloque la boucle d'événements du worker (4,3 s à 10 000 lignes).
   * Au-delà du plafond, la direction réduit la période (ou prend l'export Excel).
   */
  async assertCashJournalPdfSize(filter: CashJournalFilterInput): Promise<void> {
    const summary = await this.repository.getCashJournalSummary(filter);
    const total = FinanceRepository.toNumber(summary.total);
    if (total > CASH_JOURNAL_PDF_MAX_ROWS) {
      throw new FinanceModuleError(
        `Ce journal contient ${total} lignes : le PDF est limité à ${CASH_JOURNAL_PDF_MAX_ROWS}. Réduisez la période ou exportez en Excel.`,
        422,
        'CASH_JOURNAL_TOO_LARGE'
      );
    }
  }

  async getPaginatedCashJournal(filter: CashJournalFilterInput & { page: number; limit: number }) {
    const summary = await this.repository.getCashJournalSummary(filter);
    const confirmedCount = FinanceRepository.toNumber(summary.confirmed_count);
    const cancelledCount = FinanceRepository.toNumber(summary.cancelled_count);
    const total = filter.status === 'confirmed'
      ? confirmedCount
      : filter.status === 'cancelled' ? cancelledCount : confirmedCount + cancelledCount;
    const totalPages = Math.max(1, Math.ceil(total / filter.limit));
    const page = Math.min(filter.page, totalPages);
    const rows = await this.repository.listCashJournalPage({
      ...filter,
      limit: filter.limit,
      offset: (page - 1) * filter.limit,
    });

    return {
      entries: rows.map(mapJournalEntry),
      totals: {
        cash: FinanceRepository.toNumber(summary.cash_total),
        mobile_money: FinanceRepository.toNumber(summary.mobile_money_total),
        bank_transfer: FinanceRepository.toNumber(summary.bank_transfer_total),
        grandTotal: FinanceRepository.toNumber(summary.grand_total),
      },
      counts: { confirmed: confirmedCount, cancelled: cancelledCount },
      count: total,
      pagination: { page, limit: filter.limit, total, totalPages },
    };
  }

  async getPaginatedPaymentHistory(filter: {
    schoolYearId: string;
    from?: string;
    to?: string;
    levelId?: string;
    classId?: string;
    status?: 'up_to_date' | 'late';
    search?: string;
    page: number;
    limit: number;
  }) {
    const total = await this.repository.countPaymentHistory(filter);
    const totalPages = Math.max(1, Math.ceil(total / filter.limit));
    const page = Math.min(filter.page, totalPages);
    const rows = await this.repository.listPaymentHistoryPage({
      ...filter,
      limit: filter.limit,
      offset: (page - 1) * filter.limit,
    });
    return {
      entries: rows.map((row) => ({
        ...mapPayment(row),
        studentMatricule: row.student_matricule,
        studentName: row.student_name,
        classId: row.class_id,
        className: row.class_name,
        levelId: row.level_id,
        levelName: row.level_name,
        financialStatus: row.financial_status,
      })),
      pagination: { page, limit: filter.limit, total, totalPages },
    };
  }

  async exportCashJournalExcel(filter: CashJournalFilterInput): Promise<Buffer> {
    const journal = await this.getCashJournal(filter);
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'IvoirEdu';
    const sheet = workbook.addWorksheet('Journal de caisse', { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = [
      { header: 'Date', key: 'date', width: 14 },
      { header: 'Matricule', key: 'matricule', width: 18 },
      { header: 'Élève', key: 'student', width: 30 },
      { header: 'Classe', key: 'className', width: 20 },
      { header: 'Montant (FCFA)', key: 'amount', width: 18 },
      { header: 'Mode', key: 'method', width: 18 },
      { header: 'Référence', key: 'reference', width: 24 },
      { header: 'Statut', key: 'status', width: 14 },
      { header: 'Annulé par', key: 'cancelledBy', width: 28 },
      { header: 'Annulé le', key: 'cancelledAt', width: 20 },
      { header: 'Motif', key: 'reason', width: 32 },
    ];
    // Audit F-T6-04 : textes libres (référence, motif, noms) neutralisés contre
    // l'injection de formules, comme les exports élèves/profs (xlsx-safe).
    for (const entry of journal.entries) {
      sheet.addRow({
        date: sanitizeCell(entry.paymentDate),
        matricule: sanitizeCell(entry.studentMatricule),
        student: sanitizeCell(entry.studentDeleted ? `${entry.studentName} (élève supprimé)` : entry.studentName),
        className: sanitizeCell(entry.className),
        amount: entry.amount,
        method: sanitizeCell(entry.method),
        reference: sanitizeCell(entry.providerReference ?? entry.schoolReceiptReference),
        status: entry.status === 'cancelled' ? 'Annulé' : 'Confirmé',
        cancelledBy: sanitizeCell(entry.cancelledBy),
        cancelledAt: sanitizeCell(entry.cancelledAt),
        reason: sanitizeCell(entry.cancellationReason),
      });
    }
    const totalRow = sheet.addRow({ student: 'Total confirmé (annulés exclus)', amount: journal.totals.grandTotal });
    totalRow.font = { bold: true };
    sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1D4ED8' } };
    sheet.getColumn('amount').numFmt = '#,##0';
    sheet.autoFilter = { from: 'A1', to: 'K1' };
    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.from(buffer);
  }

  async assertPaymentBelongsToStudent(paymentId: string, studentId: string) {
    const payment = await this.repository.findPayment(paymentId);
    if (!payment) throw new FinanceModuleError('Paiement introuvable.', 404, 'PAYMENT_NOT_FOUND');
    if (payment.student_id !== studentId) {
      throw new FinanceModuleError('Ce paiement n’appartient pas à cet élève.', 403, 'PAYMENT_ACCESS_DENIED');
    }
    return mapPayment(payment);
  }

  async recordEnrollmentPayment(input: {
    enrollmentId: string;
    actorUserId: string;
    amount: number;
    method: PaymentMethod;
    providerReference?: string;
    schoolReceiptReference: string;
    confirmDuplicate?: boolean;
    actorRole?: string;
    parentAlerts?: {
      amountFcfa: number;
      showOnSchoolReceipt: boolean;
      createSubscription: (
        executor: TenantSqlExecutor,
        method: PaymentMethod
      ) => Promise<{
        subscriptionId: string;
        subscriptionPaymentId: string;
        parentId: string;
        parentPhone: string | null;
        startsAt: string;
        endsAt: string;
        amountFcfa: number;
        durationMonths: number;
      }>;
    };
  }) {
    return this.repository.db.transaction(async (tx) => {
      const repository = new FinanceRepository(tx as FinanceDb);
      const enrollment = await repository.lockEnrollment(input.enrollmentId);
      if (!enrollment) {
        throw new FinanceModuleError('Inscription introuvable.', 404, 'ENROLLMENT_NOT_FOUND');
      }
      if (!['pending_cashier', 'pending_dossier'].includes(enrollment.status)) {
        throw new FinanceModuleError(
          'Le paiement ne peut pas être confirmé pour cette inscription.',
          409,
          'PAYMENT_CONFIRMATION_BLOCKED'
        );
      }
      // Audit F-T7-21 : même verrou que la caisse et l'import, sinon un
      // encaissement simultané pour le même élève lirait le même reste dû.
      await repository.lockStudentYearPayments(enrollment.student_id, enrollment.school_year_id);
      const enteredAmount = Math.round(input.amount * 100) / 100;
      const duplicate = await this.findPaymentDuplicate(repository, {
        studentId: enrollment.student_id,
        schoolYearId: enrollment.school_year_id,
        // Le même versement a pu être saisi avec ou sans la part des alertes parents.
        amounts: [enteredAmount, enteredAmount - (input.parentAlerts?.amountFcfa ?? 0)].filter((value) => value > 0),
        providerReference: input.providerReference,
        schoolReceiptReference: input.schoolReceiptReference,
      });
      const due = await this.amountDueWith(repository, enrollment.student_id, enrollment.school_year_id, true);
      const alreadyPaid = await repository.getConfirmedPaid(enrollment.student_id, enrollment.school_year_id);
      const remainingDue = Math.max(0, Math.round((due.totalDue - alreadyPaid) * 100) / 100);
      const alertsAmount = input.parentAlerts?.amountFcfa ?? 0;
      if (remainingDue <= 0 && alertsAmount <= 0) {
        throw new FinanceModuleError(
          'Aucun montant restant ne peut être encaissé pour cette inscription.',
          409,
          'ENROLLMENT_NOTHING_TO_PAY'
        );
      }
      const amount = Math.round(input.amount * 100) / 100;
      // Minimum de scolarité : celui fixé avec la remise / l'échéancier, sinon la première échéance du plan.
      // Contrôlé pour toutes les écoles, avec ou sans abonnement Alertes Parents imposé.
      const minimumTuitionAmount = resolveEnrollmentTuitionMinimum({
        remainingDue,
        customMinimumAmount: due.custom_minimum_amount === null ? null : FinanceRepository.toNumber(due.custom_minimum_amount),
        registrationAmount: FinanceRepository.toNumber(due.registration_amount),
      });
      const minimumCombinedAmount = calculateEnrollmentMinimum(minimumTuitionAmount, alertsAmount);
      if (amount < minimumCombinedAmount) {
        throw new FinanceModuleError(
          `The minimum amount required to confirm enrollment is ${minimumCombinedAmount} FCFA`,
          400,
          'ENROLLMENT_PAYMENT_BELOW_MINIMUM'
        );
      }
      if (amount > remainingDue + alertsAmount) {
        throw new FinanceModuleError(
          'Le montant dépasse le reste à payer (scolarité et alertes parents).',
          400,
          'ENROLLMENT_PAYMENT_EXCEEDS_REMAINING_DUE'
        );
      }
      this.assertDuplicateConfirmed(duplicate, input.confirmDuplicate);
      if (alertsAmount > 0 && !input.parentAlerts) {
        throw new FinanceModuleError('Les informations de paiement des alertes parents sont manquantes.', 409, 'PARENT_ALERTS_PAYMENT_REQUIRED');
      }
      const allocationAmounts = allocateEnrollmentPayment({
        amount,
        remainingTuition: remainingDue,
        parentAlertsAmountFcfa: alertsAmount,
      });
      const tuitionAmount = allocationAmounts.tuitionAmount;
      const payment = tuitionAmount > 0
        ? await repository.insertPayment({
            studentId: enrollment.student_id,
            schoolYearId: enrollment.school_year_id,
            amount: tuitionAmount,
            method: input.method,
            source: 'cashier_manual',
            confirmedByUserId: input.actorUserId,
            providerReference: input.providerReference,
            schoolReceiptReference: input.schoolReceiptReference,
            receiptNumber: await repository.nextReceiptNumber(),
          })
        : null;
      const subscription = input.parentAlerts
        ? await input.parentAlerts.createSubscription(tx, input.method)
        : null;
      if (subscription && input.parentAlerts) {
        await repository.insertEnrollmentPaymentAllocation({
          paymentId: payment?.id ?? null,
          subscriptionPaymentId: subscription.subscriptionPaymentId,
          studentId: enrollment.student_id,
          schoolYearId: enrollment.school_year_id,
          totalAmount: allocationAmounts.totalAmount,
          tuitionAmount,
          parentAlertsAmount: allocationAmounts.parentAlertsAmount,
          showParentAlertsOnReceipt: input.parentAlerts.showOnSchoolReceipt,
          actorUserId: input.actorUserId,
        });
      }
      if (duplicate && payment) {
        await this.recordDuplicateConfirmation(repository, duplicate, {
          actorUserId: input.actorUserId, actorRole: input.actorRole, paymentId: payment.id,
          studentId: enrollment.student_id, schoolYearId: enrollment.school_year_id,
          amount: tuitionAmount, receiptNumber: payment.receipt_number,
        });
      }
      await repository.confirmEnrollment(input.enrollmentId, input.actorUserId);
      await invalidateSchoolDerivedStudent(tx as FinanceDb, enrollment.student_id, enrollment.school_year_id);
      await new FinancialCacheService(
        new FinancialCacheRepository(tx as FinanceDb)
      ).recalcStudent(enrollment.student_id, enrollment.school_year_id);
      return {
        payment: payment ? mapPayment(payment) : null,
        allocation: subscription ? {
          totalAmount: allocationAmounts.totalAmount,
          tuitionAmount,
          parentAlertsAmount: allocationAmounts.parentAlertsAmount,
          showParentAlertsOnSchoolReceipt: input.parentAlerts?.showOnSchoolReceipt ?? false,
        } : null,
        subscription,
      };
    });
  }

  /**
   * F2-U2-03 (Q2-U2-1, décision du 27/11/2026) : un élève dont le reste dû est NUL (bourse à 100 %, montant personnalisé 0,
   * ou scolarité déjà soldée) se confirme sans encaissement : aucun paiement ni reçu n'est créé. Le motif de la remise est déjà
   * obligatoire et journalisé à l'accord ; la confirmation elle-même est consignée (`enrollment.confirmed_without_payment`).
   * Refusé s'il reste un montant à encaisser (409 `ENROLLMENT_HAS_REMAINING_DUE`).
   */
  async confirmEnrollmentWithoutPayment(input: { enrollmentId: string; actorUserId: string; actorRole: string }) {
    return this.repository.db.transaction(async (tx) => {
      const repository = new FinanceRepository(tx as FinanceDb);
      const enrollment = await repository.lockEnrollment(input.enrollmentId);
      if (!enrollment) throw new FinanceModuleError('Inscription introuvable.', 404, 'ENROLLMENT_NOT_FOUND');
      if (!['pending_cashier', 'pending_dossier'].includes(enrollment.status)) {
        throw new FinanceModuleError('Le paiement ne peut pas être confirmé pour cette inscription.', 409, 'PAYMENT_CONFIRMATION_BLOCKED');
      }
      await repository.lockStudentYearPayments(enrollment.student_id, enrollment.school_year_id);
      const due = await this.amountDueWith(repository, enrollment.student_id, enrollment.school_year_id, true);
      const alreadyPaid = await repository.getConfirmedPaid(enrollment.student_id, enrollment.school_year_id);
      const remainingDue = Math.max(0, Math.round((due.totalDue - alreadyPaid) * 100) / 100);
      if (remainingDue > 0) {
        throw new FinanceModuleError(
          `Il reste ${remainingDue} FCFA à encaisser : utilisez l'encaissement.`,
          409,
          'ENROLLMENT_HAS_REMAINING_DUE'
        );
      }
      await repository.confirmEnrollment(input.enrollmentId, input.actorUserId);
      await repository.recordFinancialAudit({
        actorUserId: input.actorUserId,
        actorRole: input.actorRole,
        action: 'enrollment.confirmed_without_payment',
        before: null,
        after: {
          enrollmentId: input.enrollmentId,
          studentId: enrollment.student_id,
          schoolYearId: enrollment.school_year_id,
          totalDue: due.totalDue,
          confirmedPaid: alreadyPaid,
        },
      });
      await invalidateSchoolDerivedStudent(tx as FinanceDb, enrollment.student_id, enrollment.school_year_id);
      await new FinancialCacheService(new FinancialCacheRepository(tx as FinanceDb))
        .recalcStudent(enrollment.student_id, enrollment.school_year_id);
      return { confirmed: true as const, totalDue: due.totalDue, confirmedPaid: alreadyPaid };
    });
  }

  async cancelPayment(id: string, actorUserId: string, reason: string) {
    return this.repository.db.transaction(async (tx) => {
      const repository = new FinanceRepository(tx as FinanceDb);
      const current = await repository.findPayment(id);
      if (!current) throw new FinanceModuleError('Paiement introuvable.', 404, 'PAYMENT_NOT_FOUND');
      if (!canCancelPayment(current.status)) {
        throw new FinanceModuleError('Ce paiement est déjà annulé.', 409, 'PAYMENT_ALREADY_CANCELLED');
      }
      const payment = await repository.cancelPayment(id, actorUserId, reason);
      if (!payment) throw new FinanceModuleError('Ce paiement a été modifié entre-temps : actualisez la page.', 409, 'PAYMENT_CANCELLATION_CONFLICT');
      const financialStatus = await new FinanceService(repository).getFinancialStatusForYear(
        payment.student_id,
        payment.school_year_id
      );
      if (financialStatus.remainingDue > 0) {
        await repository.blockPendingReEnrollmentsAfterUnsettlement(
          payment.student_id,
          payment.school_year_id
        );
      }
      await new FinancialCacheService(
        new FinancialCacheRepository(tx as FinanceDb)
      ).recalcStudent(payment.student_id, payment.school_year_id);
      // Q-T7d-3 : seule la part scolarité est annulée ; l'abonnement aux alertes
      // parents réglé avec ce versement reste actif et l'écran le signale.
      const parentAlertsAmount = await repository.findParentAlertsAmountForPayment(id);
      return {
        payment: mapPayment(payment),
        financialStatus,
        parentAlertsSubscriptionKept: parentAlertsAmount !== null ? { amount: parentAlertsAmount } : null,
      };
    });
  }

  async grantTuitionOverride(input: {
    studentId: string;
    schoolYearId: string;
    overrideTotalAmount?: number;
    discountAmount?: number;
    enrollmentMinimumAmount?: number | null;
    reason: string;
    grantedByUserId: string;
    actorRole: string;
  }) {
    try {
      return await this.repository.db.transaction(async (tx) => {
        const repository = new FinanceRepository(tx as FinanceDb);
        // Audit F2-U2-02 : même verrou élève-année que la caisse, pris EN PREMIER (même ordre : pas d'interblocage) ; sans lui,
        // un encaissement lu avant l'accord le dépassait (trop-perçu silencieux).
        await repository.lockStudentYearPayments(input.studentId, input.schoolYearId);
        const context = await new FinanceService(repository).getAmountDueForAgreement(input.studentId, input.schoolYearId);
        if (input.discountAmount !== undefined && input.discountAmount > context.planTotalAmount) {
          throw new FinanceModuleError(
            'La remise ne peut pas dépasser le montant de la scolarité.', 400, 'DISCOUNT_EXCEEDS_TUITION'
          );
        }
        const adjustedTuitionAmount = input.overrideTotalAmount ?? Math.max(
          0, context.planTotalAmount - (input.discountAmount ?? 0)
        );
        // Audit F-T7-19 : même garde que le remplacement et le retrait.
        const confirmedPaid = await repository.getConfirmedPaid(input.studentId, input.schoolYearId);
        if (confirmedPaid > adjustedTuitionAmount) {
          throw new FinanceModuleError(
            'Cet ajustement créerait un trop-perçu. Traitez d’abord le remboursement, l’avoir ou la réaffectation comptable.',
            409,
            'TUITION_OVERRIDE_OVERPAYMENT'
          );
        }
        const currentSchedule = await repository.getStudentTuitionScheduleAgreement(input.studentId, input.schoolYearId);
        if (currentSchedule && !isValidCumulativeSchedule(currentSchedule.scheduleSteps, adjustedTuitionAmount)) {
          throw new FinanceModuleError(
            'Le total de l’échéancier négocié ne correspondrait plus aux frais après cet ajustement.',
            409,
            'STUDENT_SCHEDULE_TOTAL_MISMATCH'
          );
        }
        const minimumChange = await this.applyEnrollmentMinimum(repository, input, Math.max(0, adjustedTuitionAmount - confirmedPaid));
        const override = await repository.createTuitionOverride(input);
        const overrideId = (override as { id: string }).id;
        // `createTuitionOverride` renvoie la ligne brute (student_id…) : le journal lit l'ajustement
        // converti, sinon élève, année et montants étaient perdus (constaté le 16/11).
        const createdOverride = await repository.getActiveTuitionOverride(input.studentId, input.schoolYearId);
        if (!createdOverride) throw new Error('Tuition override not found after creation');
        await repository.recordTuitionOverrideAudit({ actorUserId: input.grantedByUserId, actorRole: input.actorRole, action: 'tuition.override.created', before: null, after: { ...overrideAuditPayload(createdOverride), ...minimumAuditFields(minimumChange) } });
        const amountLabel = input.overrideTotalAmount !== undefined
          ? `montant personnalisé ${input.overrideTotalAmount} FCFA`
          : `remise ${input.discountAmount} FCFA`;
        await repository.notifyDirectorOfOverride({
          overrideId,
          studentName: context.student_name,
          reason: input.reason,
          amountLabel,
        });
        await new FinancialCacheService(new FinancialCacheRepository(tx as FinanceDb))
          .recalcStudent(input.studentId, input.schoolYearId);
        return { override };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new FinanceModuleError(
          'Un ajustement individuel actif existe déjà pour cet élève et cette année. Retirez-le avant d’en accorder un nouveau.',
          409,
          'TUITION_OVERRIDE_ALREADY_EXISTS'
        );
      }
      throw error;
    }
  }

  /** Replaces an active adjustment without erasing its financial and audit history. */
  async replaceTuitionOverride(input: {
    studentId: string;
    schoolYearId: string;
    overrideTotalAmount?: number;
    discountAmount?: number;
    enrollmentMinimumAmount?: number | null;
    reason: string;
    grantedByUserId: string;
    actorRole: string;
  }) {
    return this.repository.db.transaction(async (tx) => {
      const repository = new FinanceRepository(tx as FinanceDb);
      // Audit F2-U2-02 : même verrou élève-année que la caisse, pris EN PREMIER (même ordre : pas d'interblocage) ; sans lui,
      // un encaissement lu avant l'accord le dépassait (trop-perçu silencieux).
      await repository.lockStudentYearPayments(input.studentId, input.schoolYearId);
      const service = new FinanceService(repository);
      const current = await repository.getActiveTuitionOverride(input.studentId, input.schoolYearId);
      if (!current) {
        throw new FinanceModuleError('Aucun ajustement actif à modifier pour cet élève.', 404, 'TUITION_OVERRIDE_NOT_FOUND');
      }
      const context = await service.getAmountDueForAgreement(input.studentId, input.schoolYearId);
      if (input.discountAmount !== undefined && input.discountAmount > context.planTotalAmount) {
        throw new FinanceModuleError('La remise ne peut pas dépasser le montant du plan de scolarité.', 400, 'DISCOUNT_EXCEEDS_TUITION');
      }
      const adjustedTuitionAmount = input.overrideTotalAmount ?? Math.max(0, context.planTotalAmount - (input.discountAmount ?? 0));
      const confirmedPaid = await repository.getConfirmedPaid(input.studentId, input.schoolYearId);
      if (confirmedPaid > adjustedTuitionAmount) {
        throw new FinanceModuleError('Cette modification créerait un trop-perçu. Traitez d’abord le remboursement, l’avoir ou la réaffectation comptable.', 409, 'TUITION_OVERRIDE_REPLACEMENT_OVERPAYMENT');
      }
      const schedule = await repository.getStudentTuitionScheduleAgreement(input.studentId, input.schoolYearId);
      if (schedule && !isValidCumulativeSchedule(schedule.scheduleSteps, adjustedTuitionAmount)) {
        throw new FinanceModuleError('Modifiez ou réinitialisez d’abord l’échéancier négocié : son total ne correspondrait plus à cet ajustement.', 409, 'STUDENT_SCHEDULE_TOTAL_MISMATCH');
      }
      const minimumChange = await this.applyEnrollmentMinimum(repository, input, Math.max(0, adjustedTuitionAmount - confirmedPaid));
      const closureReason = `Remplacé : ${input.reason}`;
      const withdrawn = await repository.withdrawTuitionOverride(current.id, input.grantedByUserId, closureReason);
      if (!withdrawn) throw new FinanceModuleError('Cet ajustement a été modifié entre-temps. Actualisez le registre.', 409, 'TUITION_OVERRIDE_CONCURRENT_UPDATE');
      const override = await repository.createTuitionOverride(input);
      const createdOverride = await repository.getActiveTuitionOverride(input.studentId, input.schoolYearId);
      if (!createdOverride) throw new Error('Tuition override not found after creation');
      await repository.recordTuitionOverrideAudit({
        actorUserId: input.grantedByUserId, actorRole: input.actorRole,
        action: 'tuition.override.withdrawn', before: overrideAuditPayload(current), after: overrideAuditPayload(withdrawn, closureReason),
      });
      await repository.recordTuitionOverrideAudit({
        actorUserId: input.grantedByUserId, actorRole: input.actorRole,
        action: 'tuition.override.created', before: overrideAuditPayload(current), after: { ...overrideAuditPayload(createdOverride), ...minimumAuditFields(minimumChange) },
      });
      await new FinancialCacheService(new FinancialCacheRepository(tx as FinanceDb)).recalcStudent(input.studentId, input.schoolYearId);
      return { override };
    });
  }

  async previewTuitionOverrideWithdrawal(studentId: string, schoolYearId: string) {
    const activeOverride = await this.repository.getActiveTuitionOverride(studentId, schoolYearId);
    if (!activeOverride) throw new FinanceModuleError('Aucun ajustement actif à retirer pour cet élève.', 404, 'TUITION_OVERRIDE_NOT_FOUND');
    const current = await this.getAmountDueForAgreement(studentId, schoolYearId);
    const restoredTuitionAmount = current.planTotalAmount;
    const restoredTotalAmount = calculateStudentTotalDue({ planTotalAmount: restoredTuitionAmount });
    const confirmedPaid = await this.repository.getConfirmedPaid(studentId, schoolYearId);
    const agreement = await this.repository.getStudentTuitionScheduleAgreement(studentId, schoolYearId);
    const scheduleCompatible = !agreement || isValidCumulativeSchedule(agreement.scheduleSteps, restoredTuitionAmount);
    const expected = await this.repository.getExpectedAtDate(studentId, schoolYearId, todayIso());
    const currentStatus = resolveIndividualFinancialStatus({ totalDue: current.totalDue, cumulativeExpectedAtDate: Math.min(current.tuitionDue, expected), confirmedPaid });
    const restoredStatus = resolveIndividualFinancialStatus({ totalDue: restoredTotalAmount, cumulativeExpectedAtDate: Math.min(restoredTuitionAmount, expected), confirmedPaid });
    return { adjustment: overrideAuditPayload(activeOverride), currency: current.currency, currentTotalAmount: current.totalDue, restoredTotalAmount, currentTuitionAmount: current.tuitionDue, restoredTuitionAmount, confirmedPaid, remainingBefore: currentStatus.remainingDue, remainingAfter: restoredStatus.remainingDue, standingBefore: currentStatus.standing, standingAfter: restoredStatus.standing, potentialOverpayment: confirmedPaid > restoredTotalAmount, schedule: agreement ? { present: true, compatible: scheduleCompatible, steps: agreement.scheduleSteps } : { present: false, compatible: true, steps: [] } };
  }

  async withdrawTuitionOverride(input: { studentId: string; schoolYearId: string; reason: string; actorUserId: string; actorRole: string; scheduleResolution: 'keep' | 'reset' | 'replace'; installments?: Array<{ dueDate: string; amount: number }> }) {
    return this.repository.db.transaction(async (tx) => {
      const repository = new FinanceRepository(tx as FinanceDb); const service = new FinanceService(repository);
      // Audit F2-U2-02 : même verrou élève-année que la caisse, pris EN PREMIER (même ordre : pas d'interblocage) ; sans lui,
      // un encaissement lu avant l'accord le dépassait (trop-perçu silencieux).
      await repository.lockStudentYearPayments(input.studentId, input.schoolYearId);
      const preview = await service.previewTuitionOverrideWithdrawal(input.studentId, input.schoolYearId);
      if (preview.potentialOverpayment) throw new FinanceModuleError('Le retrait créerait un trop-perçu. Traitez d’abord le remboursement, l’avoir ou la réaffectation comptable.', 409, 'TUITION_OVERRIDE_WITHDRAWAL_OVERPAYMENT');
      if (preview.schedule.present && !preview.schedule.compatible && input.scheduleResolution === 'keep') throw new FinanceModuleError('L’échéancier négocié doit être remplacé ou abandonné avant le retrait.', 409, 'STUDENT_SCHEDULE_TOTAL_MISMATCH');
      if (preview.schedule.present && !preview.schedule.compatible && input.scheduleResolution === 'replace') {
        if (!input.installments) throw new FinanceModuleError('Un nouvel échéancier complet est requis.', 400, 'REPLACEMENT_SCHEDULE_REQUIRED');
        await service.replaceStudentTuitionSchedule({ studentId: input.studentId, schoolYearId: input.schoolYearId, reason: input.reason, actorUserId: input.actorUserId, actorRole: input.actorRole, installments: input.installments, targetTuitionAmount: preview.restoredTuitionAmount });
      } else if (preview.schedule.present && !preview.schedule.compatible && input.scheduleResolution === 'reset') {
        await service.deleteStudentTuitionSchedule({ studentId: input.studentId, schoolYearId: input.schoolYearId, reason: input.reason, actorUserId: input.actorUserId, actorRole: input.actorRole });
      }
      const withdrawn = await repository.withdrawTuitionOverride(preview.adjustment.overrideId as string, input.actorUserId, input.reason);
      if (!withdrawn) throw new FinanceModuleError('Cet ajustement a déjà été retiré.', 409, 'TUITION_OVERRIDE_ALREADY_WITHDRAWN');
      await repository.recordTuitionOverrideAudit({ actorUserId: input.actorUserId, actorRole: input.actorRole, action: 'tuition.override.withdrawn', before: preview.adjustment, after: overrideAuditPayload(withdrawn, input.reason) });
      await new FinancialCacheService(new FinancialCacheRepository(tx as FinanceDb)).recalcStudent(input.studentId, input.schoolYearId);
      return { withdrawn: true, preview: await service.previewTuitionOverrideWithdrawal(input.studentId, input.schoolYearId).catch(() => ({ restoredTotalAmount: preview.restoredTotalAmount, remainingAfter: preview.remainingAfter, standingAfter: preview.standingAfter })) };
    });
  }

  async getStudentTuitionSchedule(studentId: string, schoolYearId: string, includeReason = true) {
    const due = await this.getAmountDueForAgreement(studentId, schoolYearId);
    const agreement = await this.repository.getStudentTuitionScheduleAgreement(studentId, schoolYearId);
    const confirmedPaid = await this.repository.getConfirmedPaid(studentId, schoolYearId);
    const remainingToPlan = Math.max(0, Math.round((due.tuitionDue - confirmedPaid) * 100) / 100);
    return {
      agreement: agreement && (includeReason ? agreement : (() => {
        const { reason, ...metadata } = agreement;
        void reason;
        return metadata;
      })()),
      totalTuitionAmount: due.tuitionDue,
      confirmedPaid,
      remainingToPlan,
      currency: due.currency,
    };
  }

  async replaceStudentTuitionSchedule(input: {
    studentId: string;
    schoolYearId: string;
    reason: string;
    actorUserId: string;
    actorRole: string;
    installments: Array<{ dueDate: string; amount: number }>;
    enrollmentMinimumAmount?: number | null;
    /** Used only by the atomic C46 withdrawal flow, before the override is archived. */
    targetTuitionAmount?: number;
  }) {
    try {
      return await this.repository.db.transaction(async (tx) => {
      const repository = new FinanceRepository(tx as FinanceDb);
      // Audit F2-U2-02 : même verrou élève-année que la caisse, pris EN PREMIER (même ordre : pas d'interblocage) ; sans lui,
      // un encaissement lu avant l'accord le dépassait (trop-perçu silencieux).
      await repository.lockStudentYearPayments(input.studentId, input.schoolYearId);
      const due = await new FinanceService(repository).getAmountDueForAgreement(input.studentId, input.schoolYearId);
      const schoolYear = await repository.getSchoolYearDateRange(input.schoolYearId);
      if (!schoolYear) throw new FinanceModuleError('Année scolaire introuvable.', 404, 'SCHOOL_YEAR_NOT_FOUND');
      const tuitionAmount = input.targetTuitionAmount ?? due.tuitionDue;
      const confirmedPaid = await repository.getConfirmedPaid(input.studentId, input.schoolYearId);
      const remainingToPlan = Math.max(0, Math.round((tuitionAmount - confirmedPaid) * 100) / 100);
      if (remainingToPlan <= 0) {
        throw new FinanceModuleError(
          'Aucun reste à planifier : les paiements confirmés couvrent déjà les frais de scolarité.',
          409,
          'STUDENT_SCHEDULE_NOTHING_REMAINING'
        );
      }
      const requestedScheduleSteps = toCumulativeScheduleSteps(input.installments);
      const datesAreInSchoolYear = requestedScheduleSteps.every((step) =>
        step.dueDate >= schoolYear.startDate && step.dueDate <= schoolYear.endDate
      );
      if (!datesAreInSchoolYear) {
        throw new FinanceModuleError(
          'Chaque date d’échéance doit être comprise dans l’année scolaire choisie.',
          400,
          'STUDENT_SCHEDULE_DATE_OUTSIDE_SCHOOL_YEAR'
        );
      }
      if (!isValidCumulativeSchedule(requestedScheduleSteps, remainingToPlan)) {
        throw new FinanceModuleError(
          `Les échéances doivent être ordonnées, strictement positives et couvrir exactement le reste à planifier (${remainingToPlan} FCFA).`,
          400,
          'INVALID_STUDENT_NEGOTIATED_SCHEDULE'
        );
      }
      const scheduleSteps = requestedScheduleSteps.map((step) => ({
        dueDate: step.dueDate,
        cumulativeAmountExpected: Math.round((confirmedPaid + step.cumulativeAmountExpected) * 100) / 100,
      }));
      if (!isValidCumulativeSchedule(scheduleSteps, tuitionAmount)) {
        throw new FinanceModuleError(
          'L’échéancier ne peut pas réintégrer un montant déjà encaissé.',
          400,
          'INVALID_STUDENT_NEGOTIATED_SCHEDULE'
        );
      }
      const previous = await repository.getStudentTuitionScheduleAgreement(input.studentId, input.schoolYearId);
      const minimumChange = await this.applyEnrollmentMinimum(repository, input, remainingToPlan);
      const agreement = await repository.replaceStudentTuitionSchedule({
        ...input,
        scheduleSteps,
      });
      await repository.recordStudentTuitionScheduleAudit({
        actorUserId: input.actorUserId,
        actorRole: input.actorRole,
        action: previous ? 'tuition.student_schedule.updated' : 'tuition.student_schedule.created',
        before: previous ? scheduleAuditPayload(previous) : null,
        after: { ...scheduleAuditPayload(agreement), ...minimumAuditFields(minimumChange) },
      });
      await new FinancialCacheService(new FinancialCacheRepository(tx as FinanceDb))
        .recalcStudent(input.studentId, input.schoolYearId);
        return { agreement, totalTuitionAmount: tuitionAmount, confirmedPaid, remainingToPlan, currency: due.currency };
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new FinanceModuleError(
          'Cet échéancier a été modifié par un autre utilisateur. Actualisez le registre avant de réessayer.',
          409,
          'STUDENT_SCHEDULE_CONCURRENT_UPDATE'
        );
      }
      throw error;
    }
  }

  async deleteStudentTuitionSchedule(input: {
    studentId: string; schoolYearId: string; reason: string; actorUserId: string; actorRole: string;
  }) {
    return this.repository.db.transaction(async (tx) => {
      const repository = new FinanceRepository(tx as FinanceDb);
      // Audit F2-U2-02 : même verrou élève-année que la caisse, pris EN PREMIER (même ordre : pas d'interblocage) ; sans lui,
      // un encaissement lu avant l'accord le dépassait (trop-perçu silencieux).
      await repository.lockStudentYearPayments(input.studentId, input.schoolYearId);
      await new FinanceService(repository).getAmountDueForAgreement(input.studentId, input.schoolYearId);
      const deletedAgreement = await repository.deleteStudentTuitionSchedule(input.studentId, input.schoolYearId, input.actorUserId, input.reason);
      if (deletedAgreement) {
        await repository.recordStudentTuitionScheduleAudit({
          actorUserId: input.actorUserId,
          actorRole: input.actorRole,
          action: 'tuition.student_schedule.reset',
          before: scheduleAuditPayload(deletedAgreement),
          after: {
            agreementId: deletedAgreement.id,
            studentId: input.studentId,
            schoolYearId: input.schoolYearId,
            reason: input.reason,
            scheduleSteps: [],
          },
        });
      }
      await new FinancialCacheService(new FinancialCacheRepository(tx as FinanceDb))
        .recalcStudent(input.studentId, input.schoolYearId);
      return { deleted: Boolean(deletedAgreement) };
    });
  }

  async upsertTuitionPlan(levelId: string, input: UpsertTuitionPlanInput, actor?: FinancialActor) {
    let previousDate = '';
    let previousAmount = -1;
    for (const step of input.scheduleSteps) {
      if (step.dueDate <= previousDate || step.cumulativeAmountExpected < previousAmount) {
        throw new FinanceModuleError(
          'Les échéances doivent avoir des dates et des montants cumulés croissants.',
          400,
          'INVALID_CUMULATIVE_SCHEDULE'
        );
      }
      if (step.cumulativeAmountExpected > input.totalAmount) {
        throw new FinanceModuleError(
          'Un montant cumulé attendu ne peut pas dépasser le total de la scolarité.',
          400,
          'SCHEDULE_EXCEEDS_TUITION'
        );
      }
      previousDate = step.dueDate;
      previousAmount = step.cumulativeAmountExpected;
    }
    try {
      return await this.repository.db.transaction(async (tx) => {
        const repository = new FinanceRepository(tx as FinanceDb);
        // Audit F-T7-20 / Q-T7d-1 : un tarif inférieur à ce qu'un élève a déjà
        // payé créerait un trop-perçu silencieux. Refus, avec la liste des élèves.
        const overpaid = await repository.listOverpaidStudentsForPlanTotal({
          levelId, schoolYearId: input.schoolYearId, newTotalAmount: input.totalAmount,
        });
        if (overpaid.length > 0) {
          throw new FinanceModuleError(
            `Ce tarif créerait un trop-perçu pour ${overpaid.length} élève(s) ayant déjà payé davantage. `
              + 'Traitez d’abord le remboursement ou appliquez une remise individuelle.',
            409,
            'TUITION_PLAN_OVERPAYMENT',
            {
              students: overpaid.map((student) => ({
                studentId: student.student_id,
                studentName: student.student_name,
                totalPaid: student.total_paid,
                totalDue: student.total_due,
              })),
            }
          );
        }
        const [previousPlan] = actor ? await repository.listTuitionPlans(input.schoolYearId, levelId) : [];
        const tuitionPlan = await repository.upsertTuitionPlan(levelId, input);
        if (actor) {
          const [savedPlan] = await repository.listTuitionPlans(input.schoolYearId, levelId);
          await repository.recordFinancialAudit({
            actorUserId: actor.userId,
            actorRole: actor.role,
            action: 'tuition.plan.updated',
            before: previousPlan ? tuitionPlanAuditPayload(previousPlan) : null,
            after: tuitionPlanAuditPayload(savedPlan ?? { ...input, level_id: levelId, school_year_id: input.schoolYearId, total_amount: input.totalAmount }),
          });
        }
        // Le détail financier calcule la situation en temps réel, tandis que
        // les listes et indicateurs s'appuient sur ce cache. Le recalcul est
        // dans la même transaction que le plan pour éviter tout état divergent.
        await new FinancialCacheService(new FinancialCacheRepository(tx as FinanceDb))
          .recalcAll(input.schoolYearId);
        return tuitionPlan;
      });
    } catch (error) {
      if ((error as { code?: string }).code === 'SCHOOL_YEAR_NOT_OPEN') {
        throw new FinanceModuleError('L’année scolaire doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
      }
      if ((error as { code?: string }).code === '23503') {
        throw new FinanceModuleError('Niveau ou année scolaire introuvable.', 404, 'TUITION_SCOPE_NOT_FOUND');
      }
      throw error;
    }
  }

  /** Historique d'un élément financier, du plus récent au plus ancien (50 au plus). */
  async getChangeHistory(query: ChangeHistoryQuery) {
    const scope: { actions: readonly string[]; match: Record<string, string> } = query.subject === 'tuition_plan'
      ? { actions: ['tuition.plan.updated'], match: { levelId: query.level_id, schoolYearId: query.school_year_id } }
      : query.subject === 'payment_provider'
        ? { actions: ['payment_provider.updated'], match: { provider: query.provider } }
        : query.subject === 'parent_alerts'
          ? { actions: ['parent_alerts.settings.updated'], match: {} }
          : {
              actions: STUDENT_HISTORY_ACTIONS,
              match: { studentId: query.student_id, ...(query.school_year_id ? { schoolYearId: query.school_year_id } : {}) },
            };
    const events = await this.repository.listFinancialAuditEvents({ ...scope, limit: 50 });
    return events.map((event) => ({
      id: event.id,
      action: event.action,
      actorName: event.actor_name,
      actorRole: event.actor_role,
      createdAt: new Date(event.created_at).toISOString(),
      before: event.payload_before,
      after: event.payload_after,
    }));
  }

  listTuitionPlans(schoolYearId: string, levelId?: string) {
    return this.repository.listTuitionPlans(schoolYearId, levelId);
  }
  listProviderSettings() { return this.repository.listProviderSettings(); }
  async getProviderAvailability() {
    const providers = await this.repository.getProviderAvailability();
    return {
      inAppPaymentActive: false,
      disabledReason: 'temporarily_disabled' as const,
      providers,
    };
  }
  async getParentPaymentOptions() {
    return {
      inAppPaymentActive: false,
      disabledReason: 'temporarily_disabled' as const,
      manualPaymentChannels: await this.repository.listManualPaymentChannels(),
    };
  }
  /** Le numéro affiché aux parents est journalisé (jamais les identifiants d'API). */
  async upsertProviderSetting(input: {
    provider: MobileMoneyProvider;
    merchantNumber: string;
    apiCredentials: Record<string, unknown>;
    isActive: boolean;
  }, actor?: FinancialActor) {
    if (!actor) return this.repository.upsertProviderSetting({ ...input, isActive: false });
    return this.repository.db.transaction(async (tx) => {
      const repository = new FinanceRepository(tx as FinanceDb);
      const previous = (await repository.listProviderSettings() as Array<Record<string, unknown>>)
        .find((setting) => setting.provider === input.provider);
      const saved = await repository.upsertProviderSetting({ ...input, isActive: false }) as Record<string, unknown>;
      await repository.recordFinancialAudit({
        actorUserId: actor.userId,
        actorRole: actor.role,
        action: 'payment_provider.updated',
        before: previous ? providerAuditPayload(previous) : null,
        after: providerAuditPayload(saved),
      });
      return saved;
    });
  }
  async getReceiptPayload(paymentId: string) {
    const payment = await this.repository.getReceiptContext(paymentId);
    if (!payment) throw new FinanceModuleError('Paiement introuvable.', 404, 'PAYMENT_NOT_FOUND');
    // F2-U7-02 (Q2-U3 : refus) : un paiement annulé n'a pas de reçu. Même garde pour la route et le worker PDF.
    if (payment.status === 'cancelled') {
      throw new FinanceModuleError('Ce paiement a été annulé : aucun reçu ne peut être édité.', 409, 'PAYMENT_CANCELLED');
    }
    const status = await this.getFinancialStatusForYear(payment.student_id, payment.school_year_id);
    // Situation APRÈS ce paiement : mêmes mouvements chronologiques et même règle que le relevé de compte
    // (calculateRunningBalances) ; le total dû tient compte des remises comme le détail financier de l'élève.
    const movements = calculateRunningBalances(
      status.totalDue,
      (await this.repository.listPaymentsChronological(payment.student_id, payment.school_year_id)).map(mapPayment)
    );
    const movement = movements.find((item) => item.id === payment.id);
    return {
      receiptNumber: payment.receipt_number,
      studentName: payment.student_name,
      studentMatricule: payment.student_matricule,
      totalDue: status.totalDue,
      cumulativePaidAfterPayment: movement?.runningPaid ?? null,
      remainingAfterPayment: movement?.balanceAfter ?? null,
      className: payment.class_name,
      schoolYearLabel: payment.school_year_label,
      amount: FinanceRepository.toNumber(
        payment.enrollment_total_amount ?? payment.amount
      ),
      currency: payment.currency,
      method: payment.method,
      createdAt: iso(payment.created_at)!,
      paymentDate: payment.payment_date,
      paidAt: iso(payment.paid_at),
      schoolReceiptReference: payment.school_receipt_reference,
      remainingDue: status.remainingDue,
      subscriptionLines: payment.show_parent_alerts_on_receipt
        && FinanceRepository.toNumber(payment.enrollment_parent_alerts_amount) > 0
        ? [{
            label: 'Alertes Parents',
            amount: FinanceRepository.toNumber(payment.enrollment_parent_alerts_amount),
          }]
        : [],
    };
  }
}

export const buildFinanceService = (db: FinanceDb): FinanceService =>
  new FinanceService(new FinanceRepository(db));
