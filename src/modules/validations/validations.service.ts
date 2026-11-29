import { ValidationsRepository } from './validations.repository.js';
import { emit } from '../../shared/events/event-bus.js';
import { normalizeTeacherContract } from '../../shared/attendance/hours-impact.js';
import type { BulkValidateAction, BulkValidateItem, BulkValidateResult, EndScanAction, MissingEndScanTeacher, PendingValidationCount, PendingValidationGroups, TeacherNotificationItem, ValidationHistoryPage } from './validations.types.js';

export class ValidationModuleError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'ValidationModuleError';
  }
}

type ServiceContext = {
  schemaName: string;
  tenantId?: string;
  userId: string;
  role: string;
};

/**
 * Audit F-T7-16 / Q-T7c-3 : les heures créditées par le directeur ne peuvent
 * pas dépasser la durée du créneau (une faute de frappe de 10 h sur un cours
 * d'une heure passait).
 */
const assertValidatedHoursWithinSlot = (validatedHours: number | undefined, slotHours: number): void => {
  if (validatedHours === undefined) return;
  if (validatedHours > slotHours + 0.01) {
    throw new ValidationModuleError(
      `Les heures validées (${validatedHours} h) dépassent la durée du cours (${Math.round(slotHours * 100) / 100} h)`,
      400,
      'VALIDATED_HOURS_EXCEED_SLOT'
    );
  }
};

/** Une décision (approbation ou rejet) de la direction est définitive : elle ne se réécrit plus (audit F2-U4-01, Q2-U4-1). */
const DECIDED_STATUSES: ReadonlySet<string> = new Set(['approved', 'rejected']);

export class ValidationsService {
  constructor(private readonly repository: ValidationsRepository) {}

  /**
   * Verrouille la présence et refuse toute nouvelle décision si elle en a déjà une : une approbation rejouée hors ligne,
   * un écran périmé ou un second directeur reçoivent 409 au lieu de réécrire la première décision (et de laisser une
   * séance « approuvée » mais comptée 0 h). La correction passe par `cancelDecision`.
   */
  private async lockUndecided(attendanceId: string, tx: Parameters<ValidationsRepository['lockAttendanceForDecision']>[1], notFoundCode: string): Promise<void> {
    const locked = await this.repository.lockAttendanceForDecision(attendanceId, tx);
    if (!locked) {
      throw new ValidationModuleError('Validation introuvable.', 404, notFoundCode);
    }
    if (DECIDED_STATUSES.has(locked.validation_status)) {
      throw new ValidationModuleError(
        locked.validation_status === 'approved'
          ? 'Cette séance a déjà été approuvée. Pour la corriger, annulez d\'abord la décision.'
          : 'Cette séance a déjà été rejetée. Pour la corriger, annulez d\'abord la décision.',
        409,
        'ATTENDANCE_ALREADY_DECIDED'
      );
    }
  }

  listPending(): Promise<PendingValidationGroups> {
    return this.repository.listPending();
  }

  countPending(): Promise<PendingValidationCount> {
    return this.repository.countPending();
  }

  async approve(
    input: { attendanceId: string; validatedHours?: number },
    context: ServiceContext
  ): Promise<{ success: true }> {
    // L'approbation, le recalcul du salaire et l'audit financier sont dans la
    // MÊME transaction : une approbation qui ne serait pas accompagnée de son
    // recalcul de salaire (ou de son audit) laisserait un état incohérent sur
    // une donnée qui touche la paie. Les effets de bord non-DB (notification
    // in-app, event SMS/email) restent après le commit.
    const before = await this.repository.transaction(async (tx) => {
      await this.lockUndecided(input.attendanceId, tx, 'VALIDATION_NOT_FOUND');
      const ctx = await this.repository.findValidationContext(input.attendanceId, tx);
      if (!ctx) {
        throw new ValidationModuleError('Validation introuvable.', 404, 'VALIDATION_NOT_FOUND');
      }
      const fullHours = Number(ctx.schedule_duration_minutes) / 60;
      assertValidatedHoursWithinSlot(input.validatedHours, fullHours);
      const validatedHours = input.validatedHours ?? fullHours;
      await this.repository.approve(
        { attendanceId: input.attendanceId, validatedHours, validatedBy: context.userId },
        tx
      );
      // actualiser le cache de salaire de l'enseignant pour la date concernée
      await this.repository.recomputeForAttendanceDate(ctx.teacher_id, ctx.date, tx);
      // Auditer l'action d'approbation
      await this.repository.auditValidation(
        {
          schemaName: context.schemaName,
          actorId: context.userId,
          actorRole: context.role,
          action: 'attendance_validation_approved',
          before: ctx,
          after: {
            attendanceId: input.attendanceId,
            validationStatus: 'approved',
            validatedHours,
          },
        },
        tx
      );
      return { ctx, validatedHours };
    });
    // Envoyer la notification d'approbation à l'enseignant
    await this.repository.insertApprovedTeacherNotification({
      context: before.ctx,
      validatedHours: before.validatedHours,
      validatedBy: context.userId,
    });
    emit('teacher.attendance_approved', {
      tenantId: context.tenantId ?? '',
      schemaName: context.schemaName,
      teacherId: before.ctx.teacher_id,
      teacherUserId: before.ctx.teacher_user_id,
      teacherName: before.ctx.teacher_name,
      teacherPhone: before.ctx.teacher_phone,
      teacherEmail: before.ctx.teacher_email,
      attendanceId: before.ctx.attendance_id,
      courseName: before.ctx.course_name,
      date: before.ctx.date,
      validatedHours: before.validatedHours,
      plannedHours: Number(before.ctx.schedule_duration_minutes) / 60,
      teacherType: normalizeTeacherContract(before.ctx.teacher_type),
      validatedBy: context.userId,
    });

    return { success: true };
  }
  // ajout de la possibilité de rejeter une validation d'assiduité, avec envoi d'une notification à l'enseignant et audit de l'action
  async reject(
    input: { attendanceId: string; reason: string },
    context: ServiceContext
  ): Promise<{ success: true }> {
    // Rejet + recalcul salaire + audit dans la même transaction (cf. approve).
    const before = await this.repository.transaction(async (tx) => {
      await this.lockUndecided(input.attendanceId, tx, 'VALIDATION_NOT_FOUND');
      const ctx = await this.repository.findValidationContext(input.attendanceId, tx);
      if (!ctx) {
        throw new ValidationModuleError('Validation introuvable.', 404, 'VALIDATION_NOT_FOUND');
      }
      await this.repository.reject(
        { attendanceId: input.attendanceId, reason: input.reason, validatedBy: context.userId },
        tx
      );
      await this.repository.recomputeForAttendanceDate(ctx.teacher_id, ctx.date, tx);
      // Auditer l'action de rejet
      await this.repository.auditValidation(
        {
          schemaName: context.schemaName,
          actorId: context.userId,
          actorRole: context.role,
          action: 'attendance_validation_rejected',
          before: ctx,
          after: {
            attendanceId: input.attendanceId,
            validationStatus: 'rejected',
            validatedHours: 0,
            reason: input.reason,
          },
        },
        tx
      );
      return ctx;
    });

    await this.repository.insertRejectedTeacherNotification({
      context: before,
      reason: input.reason,
      validatedBy: context.userId,
    });
    emit('teacher.attendance_rejected', {
      tenantId: context.tenantId ?? '',
      schemaName: context.schemaName,
      teacherId: before.teacher_id,
      teacherUserId: before.teacher_user_id,
      teacherName: before.teacher_name,
      teacherPhone: before.teacher_phone,
      teacherEmail: before.teacher_email,
      attendanceId: before.attendance_id,
      courseName: before.course_name,
      date: before.date,
      reason: input.reason,
      teacherType: normalizeTeacherContract(before.teacher_type),
      validatedBy: context.userId,
    });

    return { success: true };
  }

  async bulkValidate(
    input: { action: BulkValidateAction; items: BulkValidateItem[]; reason?: string },
    context: ServiceContext
  ): Promise<BulkValidateResult> {
    const result: BulkValidateResult = { success: 0, failed: 0, errors: [] };

    for (const item of input.items) {
      try {
        if (input.action === 'approve') {
          await this.approve({ attendanceId: item.attendanceId, validatedHours: item.validatedHours }, context);
        } else {
          await this.reject({ attendanceId: item.attendanceId, reason: input.reason ?? 'Rejet groupé' }, context);
        }
        result.success += 1;
      } catch (error) {
        result.failed += 1;
        result.errors.push({
          attendanceId: item.attendanceId,
          error: error instanceof Error ? error.message : 'Erreur inconnue',
        });
      }
    }

    return result;
  }

  listValidationHistory(params: {
    kind?: 'short_hours' | 'gps_suspicious';
    month?: string;
    status?: 'approved' | 'rejected';
    approvalType?: 'planned' | 'actual';
    search?: string;
    page: number;
    limit: number;
  }): Promise<ValidationHistoryPage> {
    return this.repository.listValidationHistory(params);
  }

  // ── Missing end-scan feature ──────────────────────────────────────────────

  async listMissingEndScans(month?: string): Promise<MissingEndScanTeacher[]> {
    return this.repository.listMissingEndScans(month);
  }

  /**
   * Tolère en masse toutes les sessions sans scan de fin éligibles pour les
   * enseignants donnés sur le mois donné. Applique réellement end_scan_action='warned'
   * à chaque session (équivalent au bouton "Tolérer avec avertissement" par-session),
   * puis envoie UN seul SMS/email récapitulatif par enseignant via l'event existant.
   * Les sessions déjà tolérées/sanctionnées ne sont pas écrasées.
   */
  async bulkWarnMissingEndScans(
    teacherIds: string[],
    month: string | undefined,
    context: ServiceContext
  ): Promise<{ teacherCount: number; warnedCount: number }> {
    const reason = "Tolérance globale par l'administration";
    // Audit F2-U4-02 : la tolérance approuve chaque séance avec ses heures prévues ; les fiches de salaire des mois
    // concernés sont recalculées dans la MÊME transaction.
    const affected = await this.repository.transaction(async (tx) => {
      const rows = await this.repository.bulkApplyEndScanWarning(
        { teacherIds, month, reason, actorId: context.userId },
        tx
      );
      const months = new Set<string>();
      for (const teacher of rows) {
        for (const session of teacher.sessions) {
          const key = `${teacher.teacher_id}|${session.date.slice(0, 7)}`;
          if (months.has(key)) continue;
          months.add(key);
          await this.repository.recomputeForAttendanceDate(teacher.teacher_id, session.date, tx);
        }
      }
      return rows;
    });

    if (affected.length === 0) {
      return { teacherCount: 0, warnedCount: 0 };
    }

    let warnedCount = 0;
    for (const teacher of affected) {
      warnedCount += teacher.affected_count;

      // Notification résumée par enseignant (réutilise l'event existant)
      emit('teacher.end_scan_warning', {
        tenantId: context.tenantId ?? '',
        schemaName: context.schemaName,
        teacherId: teacher.teacher_id,
        teacherUserId: teacher.user_id,
        teacherName: teacher.teacher_name,
        teacherPhone: teacher.phone,
        teacherEmail: teacher.email,
        month: month ?? 'tous les mois',
        missingCount: teacher.affected_count,
      });
    }

    return { teacherCount: affected.length, warnedCount };
  }

  async invalidateSession(
    input: { attendanceId: string; reason: string },
    context: ServiceContext
  ): Promise<{ success: true }> {
    // Audit F2-U4-01 : verrou + garde d'état + recalcul + audit dans UNE transaction (comme approve / reject).
    const before = await this.repository.transaction(async (tx) => {
      await this.lockUndecided(input.attendanceId, tx, 'ATTENDANCE_NOT_FOUND');
      const ctx = await this.repository.findValidationContext(input.attendanceId, tx);
      if (!ctx) {
        throw new ValidationModuleError('Pointage introuvable.', 404, 'ATTENDANCE_NOT_FOUND');
      }
      await this.repository.invalidateSession(
        { attendanceId: input.attendanceId, reason: input.reason, validatedBy: context.userId },
        tx
      );
      await this.repository.recomputeForAttendanceDate(ctx.teacher_id, ctx.date, tx);
      await this.repository.auditValidation(
        {
          schemaName: context.schemaName,
          actorId: context.userId,
          actorRole: context.role,
          action: 'attendance_validation_rejected',
          before: ctx,
          after: {
            attendanceId: input.attendanceId,
            validationStatus: 'rejected',
            validatedHours: 0,
            reason: input.reason,
            source: 'missing_end_scan',
          },
        },
        tx
      );
      return ctx;
    });

    await this.repository.insertRejectedTeacherNotification({
      context: before,
      reason: `Cours non comptabilisé (scan de fin manquant) : ${input.reason}`,
      validatedBy: context.userId,
    });

    return { success: true };
  }

  /**
   * Annule la décision de la direction (approbation ou rejet) : la séance retourne dans sa file, le professeur est
   * prévenu (audit F2-U4-01, décision de Serge Q2-U4-1 : une décision est définitive, sa correction passe par ce
   * geste explicite, avec motif obligatoire, audit et notification).
   *
   * Refusé si le salaire du mois a déjà été versé (les heures payées ne bougent plus) ou si la décision vient d'une
   * action sur un scan de fin manquant (annuler alors la sanction depuis l'onglet des scans de fin).
   */
  async cancelDecision(
    input: { attendanceId: string; reason: string },
    context: ServiceContext
  ): Promise<{ success: true }> {
    await this.repository.transaction(async (tx) => {
      const locked = await this.repository.lockAttendanceForDecision(input.attendanceId, tx);
      if (!locked) {
        throw new ValidationModuleError('Pointage introuvable.', 404, 'ATTENDANCE_NOT_FOUND');
      }
      if (!DECIDED_STATUSES.has(locked.validation_status)) {
        throw new ValidationModuleError('Aucune décision à annuler pour cette séance.', 409, 'NO_DECISION_TO_CANCEL');
      }
      if (locked.end_scan_action !== null && locked.end_scan_action_cancelled_at === null) {
        throw new ValidationModuleError(
          'Cette décision vient d\'une action sur un scan de fin manquant : annulez la sanction depuis l\'onglet des scans de fin.',
          409,
          'DECISION_FROM_END_SCAN_ACTION'
        );
      }
      const ctx = await this.repository.findValidationContext(input.attendanceId, tx);
      if (!ctx) {
        throw new ValidationModuleError('Pointage introuvable.', 404, 'ATTENDANCE_NOT_FOUND');
      }
      if (await this.repository.hasSalaryPaymentForMonth(ctx.teacher_id, ctx.date, tx)) {
        throw new ValidationModuleError(
          'Le salaire de ce mois a déjà été versé : annuler cette décision changerait des heures déjà payées.',
          409,
          'SALARY_ALREADY_PAID'
        );
      }
      await this.repository.revertDecisionToQueue(input.attendanceId, tx);
      await this.repository.recomputeForAttendanceDate(ctx.teacher_id, ctx.date, tx);
      await this.repository.auditValidation(
        {
          schemaName: context.schemaName,
          actorId: context.userId,
          actorRole: context.role,
          action: 'attendance_validation_cancelled',
          before: ctx,
          after: {
            attendanceId: input.attendanceId,
            validationStatus: 'cancelled',
            previousStatus: locked.validation_status,
            reason: input.reason,
          },
        },
        tx
      );
      await this.repository.insertDecisionCancelledNotification(
        {
          attendanceId: input.attendanceId,
          teacherUserId: ctx.teacher_user_id,
          courseName: ctx.course_name,
          date: ctx.date,
          reason: input.reason,
        },
        tx
      );
    });
    return { success: true };
  }

  // ── End-scan actions ─────────────────────────────────────────────────────

  async applyEndScanAction(
    input: { attendanceId: string; action: EndScanAction; reason: string; validatedHours?: number },
    context: ServiceContext
  ): Promise<{ success: true }> {
    // Audit F-T2-05 : action, rejet/approbation, recalcul de salaire et
    // notification dans UNE transaction. La présence est verrouillée en
    // première requête : deux actions simultanées se sérialisent et la seconde
    // relit l'état validé (END_SCAN_ACTION_ALREADY_SET). Les emit(...) restent
    // après le commit.
    const record = await this.repository.transaction(async (tx) => {
      const locked = await this.repository.findAttendanceForEndScanAction(input.attendanceId, {
        tx,
        lock: true,
      });
      if (!locked) {
        throw new ValidationModuleError('Pointage introuvable.', 404, 'ATTENDANCE_NOT_FOUND');
      }
      if (locked.validation_status === 'approved') {
        throw new ValidationModuleError(
          'Cette séance est déjà validée.',
          409,
          'SESSION_ALREADY_APPROVED'
        );
      }
      if (locked.validation_status === 'rejected') {
        // Audit F2-U4-01 : une séance rejetée ne se « tolère » pas (ni ne se sanctionne) sans annuler d'abord la décision.
        throw new ValidationModuleError(
          'Cette séance a déjà été rejetée. Pour la corriger, annulez d\'abord la décision.',
          409,
          'ATTENDANCE_ALREADY_DECIDED'
        );
      }
      if (
        locked.end_scan_action !== null &&
        locked.end_scan_action_cancelled_at === null
      ) {
        throw new ValidationModuleError(
          'Une action a déjà été appliquée à cette séance.',
          409,
          'END_SCAN_ACTION_ALREADY_SET'
        );
      }

      // Audit F2-U4-02 (Q2-U4-2) : « tolérer » sans heures précisées = heures PRÉVUES du créneau ; avec des heures
      // précisées, elles sont créditées (jamais au-delà du créneau).
      let warnedHours: number | undefined;
      if (input.action === 'warned') {
        const ctx = await this.repository.findValidationContext(input.attendanceId, tx);
        const slotHours = Number(ctx?.schedule_duration_minutes ?? 0) / 60;
        assertValidatedHoursWithinSlot(input.validatedHours, slotHours);
        warnedHours = input.validatedHours ?? slotHours;
      }

      await this.repository.applyEndScanAction(
        {
          attendanceId: input.attendanceId,
          action: input.action,
          reason: input.reason,
          actorId: context.userId,
        },
        tx
      );

      if (input.action === 'sanctioned') {
        await this.repository.setSanctionedAttendanceRejected(
          {
            attendanceId: input.attendanceId,
            reason: input.reason,
            actorId: context.userId,
          },
          tx
        );
        await this.repository.recomputeForAttendanceDate(locked.teacher_id, locked.date, tx);
      } else if (input.action === 'warned' && warnedHours !== undefined) {
        // Le directeur tolère le scan manquant : on approuve l'attendance avec les heures créditées (heures précisées
        // par lui, sinon heures prévues du créneau) pour que le recalcul de salaire les utilise.
        await this.repository.approve(
          {
            attendanceId: input.attendanceId,
            validatedHours: warnedHours,
            validatedBy: context.userId,
          },
          tx
        );
        await this.repository.recomputeForAttendanceDate(locked.teacher_id, locked.date, tx);
      }

      await this.repository.insertEndScanActionNotification(
        {
          action: input.action,
          teacherUserId: locked.teacher_user_id,
          teacherPhone: locked.teacher_phone,
          teacherEmail: locked.teacher_email,
          teacherName: locked.teacher_name,
          teacherType: locked.teacher_type,
          courseName: locked.course_name,
          date: locked.date,
          reason: input.reason,
        },
        tx
      );

      return locked;
    });

    emit('teacher.end_scan_action', {
      tenantId: context.tenantId ?? '',
      schemaName: context.schemaName,
      teacherId: record.teacher_id,
      teacherUserId: record.teacher_user_id,
      teacherName: record.teacher_name,
      teacherPhone: record.teacher_phone,
      teacherEmail: record.teacher_email,
      attendanceId: record.attendance_id,
      courseName: record.course_name,
      date: record.date,
      action: input.action,
      reason: input.reason,
    });

    return { success: true };
  }

  async cancelEndScanSanction(
    input: { attendanceId: string; reason: string },
    context?: ServiceContext
  ): Promise<{ success: true }> {
    // Audit F-T2-05 : annulation, retour en attente, recalcul de salaire et
    // notification dans UNE transaction, présence verrouillée en première requête.
    const record = await this.repository.transaction(async (tx) => {
      const locked = await this.repository.findAttendanceForEndScanAction(input.attendanceId, {
        tx,
        lock: true,
      });
      if (!locked) {
        throw new ValidationModuleError('Pointage introuvable.', 404, 'ATTENDANCE_NOT_FOUND');
      }
      if (locked.end_scan_action !== 'sanctioned' || locked.end_scan_action_cancelled_at !== null) {
        throw new ValidationModuleError(
          'Aucune sanction active à annuler pour cette séance.',
          409,
          'NO_ACTIVE_SANCTION'
        );
      }

      await this.repository.cancelEndScanSanction(
        { attendanceId: input.attendanceId, reason: input.reason },
        tx
      );
      await this.repository.revertSanctionedAttendance(input.attendanceId, tx);
      await this.repository.recomputeForAttendanceDate(locked.teacher_id, locked.date, tx);

      await this.repository.insertSanctionCancelledNotification(
        {
          teacherUserId: locked.teacher_user_id,
          teacherPhone: locked.teacher_phone,
          teacherEmail: locked.teacher_email,
          teacherName: locked.teacher_name,
          courseName: locked.course_name,
          date: locked.date,
          cancelReason: input.reason,
        },
        tx
      );

      return locked;
    });

    emit('teacher.sanction_cancelled', {
      tenantId: context?.tenantId ?? '',
      schemaName: context?.schemaName ?? '',
      teacherId: record.teacher_id,
      teacherUserId: record.teacher_user_id,
      teacherName: record.teacher_name,
      teacherPhone: record.teacher_phone,
      teacherEmail: record.teacher_email,
      attendanceId: record.attendance_id,
      courseName: record.course_name,
      date: record.date,
      cancelReason: input.reason,
    });

    return { success: true };
  }

  // ── Teacher in-app notifications ─────────────────────────────────────────

  listTeacherNotifications(userId: string): Promise<TeacherNotificationItem[]> {
    return this.repository.listTeacherNotifications(userId);
  }

  async markTeacherNotificationRead(
    notificationId: string,
    userId: string
  ): Promise<{ success: true }> {
    const found = await this.repository.findTeacherNotification(notificationId, userId);
    if (!found) {
      throw new ValidationModuleError('Notification introuvable.', 404, 'NOTIFICATION_NOT_FOUND');
    }
    await this.repository.markNotificationRead(notificationId);
    return { success: true };
  }

  async markAllTeacherNotificationsRead(userId: string): Promise<{ success: true }> {
    await this.repository.markAllNotificationsRead(userId);
    return { success: true };
  }
}

export const buildValidationsService = (
  db: ConstructorParameters<typeof ValidationsRepository>[0]
): ValidationsService => new ValidationsService(new ValidationsRepository(db));
