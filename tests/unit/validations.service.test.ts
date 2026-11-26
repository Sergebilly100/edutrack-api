import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ValidationModuleError, ValidationsService } from '../../src/modules/validations/validations.service.js';

// ── Repository mock ───────────────────────────────────────────────────────────

const makeContextRow = (overrides: Record<string, unknown> = {}) => ({
  attendance_id: 'att-uuid-1',
  teacher_id: 'teacher-uuid-1',
  teacher_user_id: 'user-uuid-1',
  teacher_name: 'M. Koné',
  teacher_phone: null,
  teacher_email: 'kone@school.ci',
  course_name: 'Mathématiques',
  class_name: '3ème A',
  date: '2026-05-01',
  checked_in_at: '2026-05-01T08:00:00',
  checked_out_at: null,
  geo_status: null,
  checkin_distance: null,
  actual_minutes: 40,
  schedule_duration_minutes: '60',
  validation_reason: null,
  hourly_rate: 5000,
  kind: 'short_hours' as const,
  slot_label: '8h-9h',
  room_name: 'Salle A1',
  period_month: '2026-05-01',
  ...overrides,
});

const makeEndScanRecord = (overrides: Record<string, unknown> = {}) => ({
  attendance_id: 'att-uuid-1',
  teacher_id: 'teacher-uuid-1',
  teacher_user_id: 'user-uuid-1',
  teacher_name: 'M. Koné',
  teacher_phone: null,
  teacher_email: 'kone@school.ci',
  course_name: 'Mathématiques',
  date: '2026-05-01',
  end_scan_action: null,
  end_scan_action_cancelled_at: null,
  validation_status: 'pending',
  ...overrides,
});

const repository = {
  transaction: vi.fn(),
  findValidationContext: vi.fn(),
  lockAttendanceForDecision: vi.fn(),
  revertDecisionToQueue: vi.fn(),
  hasSalaryPaymentForMonth: vi.fn(),
  insertDecisionCancelledNotification: vi.fn(),
  approve: vi.fn(),
  reject: vi.fn(),
  insertRejectedTeacherNotification: vi.fn(),
  insertApprovedTeacherNotification: vi.fn(),
  recomputeForAttendanceDate: vi.fn(),
  auditValidation: vi.fn(),
  listPending: vi.fn(),
  countPending: vi.fn(),
  listMissingEndScans: vi.fn(),
  bulkApplyEndScanWarning: vi.fn(),
  invalidateSession: vi.fn(),
  findAttendanceForEndScanAction: vi.fn(),
  applyEndScanAction: vi.fn(),
  setSanctionedAttendanceRejected: vi.fn(),
  revertSanctionedAttendance: vi.fn(),
  cancelEndScanSanction: vi.fn(),
  insertEndScanActionNotification: vi.fn(),
  insertSanctionCancelledNotification: vi.fn(),
  listTeacherNotifications: vi.fn(),
  findTeacherNotification: vi.fn(),
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
};

const context = {
  schemaName: 'school_test',
  tenantId: 'tenant-uuid-1',
  userId: 'director-uuid-1',
  role: 'director',
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('ValidationsService', () => {
  let service: ValidationsService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new ValidationsService(repository as never);

    // Par défaut, transaction() exécute directement le callback avec le repo comme tx
    repository.transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(repository));
    // Fix-Lot 2 (F2-U4-01) : par défaut la séance est en attente (aucune décision), sans action de scan de fin.
    repository.lockAttendanceForDecision.mockResolvedValue({ validation_status: 'pending', end_scan_action: null, end_scan_action_cancelled_at: null });
    repository.hasSalaryPaymentForMonth.mockResolvedValue(false);
    repository.revertDecisionToQueue.mockResolvedValue(undefined);
    repository.insertDecisionCancelledNotification.mockResolvedValue(undefined);
    repository.recomputeForAttendanceDate.mockResolvedValue(undefined);
    repository.auditValidation.mockResolvedValue(undefined);
    repository.insertRejectedTeacherNotification.mockResolvedValue(undefined);
    repository.insertEndScanActionNotification.mockResolvedValue(undefined);
    repository.insertSanctionCancelledNotification.mockResolvedValue(undefined);
  });

  // ── approve ───────────────────────────────────────────────────────────────

  describe('approve', () => {
    it('approuve avec les heures planifiées quand validatedHours absent', async () => {
      const ctx = makeContextRow({ schedule_duration_minutes: '60' });
      repository.findValidationContext.mockResolvedValue(ctx);
      repository.approve.mockResolvedValue(undefined);

      const result = await service.approve({ attendanceId: 'att-uuid-1' }, context);

      expect(result).toEqual({ success: true });
      expect(repository.approve).toHaveBeenCalledWith(
        expect.objectContaining({ validatedHours: 1 }),
        repository
      );
    });

    it('approuve avec les heures fournies quand validatedHours présent', async () => {
      const ctx = makeContextRow({ schedule_duration_minutes: '60' });
      repository.findValidationContext.mockResolvedValue(ctx);
      repository.approve.mockResolvedValue(undefined);

      await service.approve({ attendanceId: 'att-uuid-1', validatedHours: 0.75 }, context);

      expect(repository.approve).toHaveBeenCalledWith(
        expect.objectContaining({ validatedHours: 0.75 }),
        repository
      );
    });

    it.each(['approved', 'rejected'])('refuse (409 ATTENDANCE_ALREADY_DECIDED) une séance déjà %s, sans rien écrire (F2-U4-01)', async (status) => {
      repository.lockAttendanceForDecision.mockResolvedValue({ validation_status: status, end_scan_action: null, end_scan_action_cancelled_at: null });

      await expect(service.approve({ attendanceId: 'att-uuid-1' }, context)).rejects.toMatchObject({ code: 'ATTENDANCE_ALREADY_DECIDED', statusCode: 409 });
      await expect(service.reject({ attendanceId: 'att-uuid-1', reason: 'r' }, context)).rejects.toMatchObject({ code: 'ATTENDANCE_ALREADY_DECIDED', statusCode: 409 });
      await expect(service.invalidateSession({ attendanceId: 'att-uuid-1', reason: 'r' }, context)).rejects.toMatchObject({ code: 'ATTENDANCE_ALREADY_DECIDED', statusCode: 409 });
      expect(repository.approve).not.toHaveBeenCalled();
      expect(repository.reject).not.toHaveBeenCalled();
      expect(repository.invalidateSession).not.toHaveBeenCalled();
      expect(repository.recomputeForAttendanceDate).not.toHaveBeenCalled();
    });

    it('verrouille la séance AVANT toute lecture ou écriture (deux directeurs simultanés)', async () => {
      repository.findValidationContext.mockResolvedValue(makeContextRow({ schedule_duration_minutes: '60' }));
      repository.approve.mockResolvedValue(undefined);
      await service.approve({ attendanceId: 'att-uuid-1' }, context);
      const lockOrder = repository.lockAttendanceForDecision.mock.invocationCallOrder[0]!;
      expect(lockOrder).toBeLessThan(repository.findValidationContext.mock.invocationCallOrder[0]!);
      expect(lockOrder).toBeLessThan(repository.approve.mock.invocationCallOrder[0]!);
    });

    it('lève VALIDATION_NOT_FOUND si la présence est introuvable', async () => {
      repository.findValidationContext.mockResolvedValue(null);

      await expect(service.approve({ attendanceId: 'att-uuid-1' }, context)).rejects.toThrow(
        ValidationModuleError
      );
      await expect(service.approve({ attendanceId: 'att-uuid-1' }, context)).rejects.toMatchObject({
        code: 'VALIDATION_NOT_FOUND',
        statusCode: 404,
      });
    });

    it('déclenche un audit après approbation', async () => {
      const ctx = makeContextRow();
      repository.findValidationContext.mockResolvedValue(ctx);
      repository.approve.mockResolvedValue(undefined);

      await service.approve({ attendanceId: 'att-uuid-1' }, context);

      expect(repository.auditValidation).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'attendance_validation_approved' }),
        repository
      );
    });

    it('recalcule le salaire après approbation', async () => {
      const ctx = makeContextRow();
      repository.findValidationContext.mockResolvedValue(ctx);
      repository.approve.mockResolvedValue(undefined);

      await service.approve({ attendanceId: 'att-uuid-1' }, context);

      expect(repository.recomputeForAttendanceDate).toHaveBeenCalledWith(
        ctx.teacher_id,
        ctx.date,
        repository
      );
    });
  });

  // ── reject ────────────────────────────────────────────────────────────────

  describe('reject', () => {
    it('rejette avec le motif fourni', async () => {
      const ctx = makeContextRow();
      repository.findValidationContext.mockResolvedValue(ctx);
      repository.reject.mockResolvedValue(undefined);

      const result = await service.reject({ attendanceId: 'att-uuid-1', reason: 'Absent' }, context);

      expect(result).toEqual({ success: true });
      expect(repository.reject).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'Absent' }),
        repository
      );
    });

    it('lève VALIDATION_NOT_FOUND si la présence est introuvable', async () => {
      repository.findValidationContext.mockResolvedValue(null);

      await expect(
        service.reject({ attendanceId: 'att-uuid-1', reason: 'Absent' }, context)
      ).rejects.toMatchObject({ code: 'VALIDATION_NOT_FOUND', statusCode: 404 });
    });

    it('insère une notification de rejet', async () => {
      const ctx = makeContextRow();
      repository.findValidationContext.mockResolvedValue(ctx);
      repository.reject.mockResolvedValue(undefined);

      await service.reject({ attendanceId: 'att-uuid-1', reason: 'Fraude' }, context);

      expect(repository.insertRejectedTeacherNotification).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'Fraude' })
      );
    });
  });

  // ── applyEndScanAction ────────────────────────────────────────────────────

  describe('applyEndScanAction', () => {
    it('applique un avertissement et envoie une notification', async () => {
      repository.findAttendanceForEndScanAction.mockResolvedValue(makeEndScanRecord());
      repository.findValidationContext.mockResolvedValue(makeContextRow({ schedule_duration_minutes: '60' }));
      repository.applyEndScanAction.mockResolvedValue(undefined);

      const result = await service.applyEndScanAction(
        { attendanceId: 'att-uuid-1', action: 'warned', reason: 'Scan oublié' },
        context
      );

      expect(result).toEqual({ success: true });
      expect(repository.applyEndScanAction).toHaveBeenCalled();
      expect(repository.setSanctionedAttendanceRejected).not.toHaveBeenCalled();
      // Fix-Lot 2 (F2-U4-02, Q2-U4-2) : tolérer sans heures précisées = heures prévues du créneau, séance approuvée.
      expect(repository.approve).toHaveBeenCalledWith(expect.objectContaining({ validatedHours: 1 }), repository);
      expect(repository.recomputeForAttendanceDate).toHaveBeenCalled();
      expect(repository.insertEndScanActionNotification).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'warned' }),
        repository // Fix-Lot 2 : écrit dans la transaction
      );
      // Fix-Lot 2 (F-T2-05) : la présence est verrouillée dans la transaction.
      expect(repository.findAttendanceForEndScanAction).toHaveBeenCalledWith('att-uuid-1', {
        tx: repository,
        lock: true,
      });
    });

    it('applique une sanction et rejette la présence', async () => {
      repository.findAttendanceForEndScanAction.mockResolvedValue(makeEndScanRecord());
      repository.applyEndScanAction.mockResolvedValue(undefined);
      repository.setSanctionedAttendanceRejected.mockResolvedValue(undefined);

      await service.applyEndScanAction(
        { attendanceId: 'att-uuid-1', action: 'sanctioned', reason: 'Absent confirmé' },
        context
      );

      expect(repository.setSanctionedAttendanceRejected).toHaveBeenCalled();
      expect(repository.recomputeForAttendanceDate).toHaveBeenCalled();
    });

    it('lève ATTENDANCE_NOT_FOUND si la présence est introuvable', async () => {
      repository.findAttendanceForEndScanAction.mockResolvedValue(null);

      await expect(
        service.applyEndScanAction({ attendanceId: 'x', action: 'warned', reason: 'r' }, context)
      ).rejects.toMatchObject({ code: 'ATTENDANCE_NOT_FOUND', statusCode: 404 });
    });

    it('lève END_SCAN_ACTION_ALREADY_SET si une action active existe déjà', async () => {
      repository.findAttendanceForEndScanAction.mockResolvedValue(
        makeEndScanRecord({ end_scan_action: 'warned', end_scan_action_cancelled_at: null })
      );

      await expect(
        service.applyEndScanAction({ attendanceId: 'att-uuid-1', action: 'sanctioned', reason: 'r' }, context)
      ).rejects.toMatchObject({ code: 'END_SCAN_ACTION_ALREADY_SET', statusCode: 409 });
    });

    it("permet d'appliquer une action si la précédente est annulée", async () => {
      repository.findAttendanceForEndScanAction.mockResolvedValue(
        makeEndScanRecord({
          end_scan_action: 'warned',
          end_scan_action_cancelled_at: '2026-05-01T10:00:00',
        })
      );
      repository.applyEndScanAction.mockResolvedValue(undefined);

      await expect(
        service.applyEndScanAction({ attendanceId: 'att-uuid-1', action: 'sanctioned', reason: 'r' }, context)
      ).resolves.toEqual({ success: true });
    });

    it('lève SESSION_ALREADY_APPROVED si la session est déjà approuvée', async () => {
      repository.findAttendanceForEndScanAction.mockResolvedValue(
        makeEndScanRecord({ validation_status: 'approved' })
      );

      await expect(
        service.applyEndScanAction({ attendanceId: 'att-uuid-1', action: 'warned', reason: 'r' }, context)
      ).rejects.toMatchObject({ code: 'SESSION_ALREADY_APPROVED', statusCode: 409 });
    });

    it('lève ATTENDANCE_ALREADY_DECIDED si la session est déjà rejetée (F2-U4-01)', async () => {
      repository.findAttendanceForEndScanAction.mockResolvedValue(
        makeEndScanRecord({ validation_status: 'rejected' })
      );

      await expect(
        service.applyEndScanAction({ attendanceId: 'att-uuid-1', action: 'warned', reason: 'r' }, context)
      ).rejects.toMatchObject({ code: 'ATTENDANCE_ALREADY_DECIDED', statusCode: 409 });
      expect(repository.approve).not.toHaveBeenCalled();
    });
  });

  // ── cancelEndScanSanction ─────────────────────────────────────────────────

  describe('cancelEndScanSanction', () => {
    it('annule la sanction et recalcule le salaire', async () => {
      repository.findAttendanceForEndScanAction.mockResolvedValue(
        makeEndScanRecord({ end_scan_action: 'sanctioned', end_scan_action_cancelled_at: null })
      );
      repository.cancelEndScanSanction.mockResolvedValue(undefined);
      repository.revertSanctionedAttendance.mockResolvedValue(undefined);

      const result = await service.cancelEndScanSanction(
        { attendanceId: 'att-uuid-1', reason: 'Erreur de saisie' },
        context
      );

      expect(result).toEqual({ success: true });
      expect(repository.revertSanctionedAttendance).toHaveBeenCalledWith('att-uuid-1', repository);
      expect(repository.recomputeForAttendanceDate).toHaveBeenCalled();
      expect(repository.insertSanctionCancelledNotification).toHaveBeenCalled();
    });

    it("lève NO_ACTIVE_SANCTION si l'action n'est pas une sanction active", async () => {
      repository.findAttendanceForEndScanAction.mockResolvedValue(
        makeEndScanRecord({ end_scan_action: 'warned', end_scan_action_cancelled_at: null })
      );

      await expect(
        service.cancelEndScanSanction({ attendanceId: 'att-uuid-1', reason: 'r' }, context)
      ).rejects.toMatchObject({ code: 'NO_ACTIVE_SANCTION', statusCode: 409 });
    });

    it("lève NO_ACTIVE_SANCTION si la sanction est déjà annulée", async () => {
      repository.findAttendanceForEndScanAction.mockResolvedValue(
        makeEndScanRecord({
          end_scan_action: 'sanctioned',
          end_scan_action_cancelled_at: '2026-05-01T10:00:00',
        })
      );

      await expect(
        service.cancelEndScanSanction({ attendanceId: 'att-uuid-1', reason: 'r' }, context)
      ).rejects.toMatchObject({ code: 'NO_ACTIVE_SANCTION', statusCode: 409 });
    });

    it('lève ATTENDANCE_NOT_FOUND si la présence est introuvable', async () => {
      repository.findAttendanceForEndScanAction.mockResolvedValue(null);

      await expect(
        service.cancelEndScanSanction({ attendanceId: 'att-uuid-1', reason: 'r' }, context)
      ).rejects.toMatchObject({ code: 'ATTENDANCE_NOT_FOUND', statusCode: 404 });
    });
  });

  // ── cancelDecision (F2-U4-01, Q2-U4-1) ────────────────────────────────────

  describe('cancelDecision', () => {
    const input = { attendanceId: 'att-uuid-1', reason: 'Erreur de clic' };

    it.each(['approved', 'rejected'])('annule une décision %s : retour en file, recalcul, audit, notification au professeur', async (status) => {
      repository.lockAttendanceForDecision.mockResolvedValue({ validation_status: status, end_scan_action: null, end_scan_action_cancelled_at: null });
      repository.findValidationContext.mockResolvedValue(makeContextRow());

      await expect(service.cancelDecision(input, context)).resolves.toEqual({ success: true });

      expect(repository.revertDecisionToQueue).toHaveBeenCalledWith('att-uuid-1', repository);
      expect(repository.recomputeForAttendanceDate).toHaveBeenCalled();
      expect(repository.auditValidation).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'attendance_validation_cancelled', after: expect.objectContaining({ previousStatus: status, reason: 'Erreur de clic' }) }),
        repository
      );
      expect(repository.insertDecisionCancelledNotification).toHaveBeenCalledWith(expect.objectContaining({ reason: 'Erreur de clic' }), repository);
    });

    it('refuse (409 NO_DECISION_TO_CANCEL) une séance sans décision', async () => {
      await expect(service.cancelDecision(input, context)).rejects.toMatchObject({ code: 'NO_DECISION_TO_CANCEL', statusCode: 409 });
      expect(repository.revertDecisionToQueue).not.toHaveBeenCalled();
    });

    it('refuse (409 DECISION_FROM_END_SCAN_ACTION) une décision issue d\'une action sur un scan de fin', async () => {
      repository.lockAttendanceForDecision.mockResolvedValue({ validation_status: 'rejected', end_scan_action: 'sanctioned', end_scan_action_cancelled_at: null });
      await expect(service.cancelDecision(input, context)).rejects.toMatchObject({ code: 'DECISION_FROM_END_SCAN_ACTION', statusCode: 409 });
    });

    it('refuse (409 SALARY_ALREADY_PAID) quand le salaire du mois a déjà été versé', async () => {
      repository.lockAttendanceForDecision.mockResolvedValue({ validation_status: 'approved', end_scan_action: null, end_scan_action_cancelled_at: null });
      repository.findValidationContext.mockResolvedValue(makeContextRow());
      repository.hasSalaryPaymentForMonth.mockResolvedValue(true);
      await expect(service.cancelDecision(input, context)).rejects.toMatchObject({ code: 'SALARY_ALREADY_PAID', statusCode: 409 });
      expect(repository.revertDecisionToQueue).not.toHaveBeenCalled();
    });

    it('404 si la séance est introuvable', async () => {
      repository.lockAttendanceForDecision.mockResolvedValue(null);
      await expect(service.cancelDecision(input, context)).rejects.toMatchObject({ code: 'ATTENDANCE_NOT_FOUND', statusCode: 404 });
    });
  });

  // ── bulkWarnMissingEndScans ───────────────────────────────────────────────

  describe('bulkWarnMissingEndScans', () => {
    it('applique warned en masse et retourne les compteurs', async () => {
      repository.bulkApplyEndScanWarning.mockResolvedValue([
        {
          teacher_id: 'teacher-1', user_id: 'user-1', teacher_name: 'M. Koné', phone: null, email: null, affected_count: 3,
          sessions: [
            { attendance_id: 'a1', date: '2026-05-04' }, { attendance_id: 'a2', date: '2026-05-11' }, { attendance_id: 'a3', date: '2026-05-18' },
          ],
        },
        {
          teacher_id: 'teacher-2', user_id: 'user-2', teacher_name: 'Mme Bah', phone: null, email: null, affected_count: 2,
          sessions: [{ attendance_id: 'a4', date: '2026-05-05' }, { attendance_id: 'a5', date: '2026-05-12' }],
        },
      ]);

      const result = await service.bulkWarnMissingEndScans(['teacher-1', 'teacher-2'], '2026-05', context);

      expect(result).toEqual({ teacherCount: 2, warnedCount: 5 });
      expect(repository.bulkApplyEndScanWarning).toHaveBeenCalledWith({
        teacherIds: ['teacher-1', 'teacher-2'],
        month: '2026-05',
        reason: "Tolérance globale par l'administration",
        actorId: context.userId,
      }, repository);
      // Fix-Lot 2 (F2-U4-02) : une seule fiche recalculée par professeur et par mois, dans la même transaction.
      expect(repository.recomputeForAttendanceDate).toHaveBeenCalledTimes(2);
    });

    it('retourne 0/0 quand aucune session éligible', async () => {
      repository.bulkApplyEndScanWarning.mockResolvedValue([]);

      const result = await service.bulkWarnMissingEndScans(['teacher-1'], '2026-05', context);

      expect(result).toEqual({ teacherCount: 0, warnedCount: 0 });
    });
  });

  // ── markTeacherNotificationRead ───────────────────────────────────────────

  describe('markTeacherNotificationRead', () => {
    it('marque la notification comme lue', async () => {
      repository.findTeacherNotification.mockResolvedValue({ id: 'notif-1' });
      repository.markNotificationRead.mockResolvedValue(undefined);

      const result = await service.markTeacherNotificationRead('notif-1', 'user-1');

      expect(result).toEqual({ success: true });
      expect(repository.markNotificationRead).toHaveBeenCalledWith('notif-1');
    });

    it('lève NOTIFICATION_NOT_FOUND si la notification est introuvable', async () => {
      repository.findTeacherNotification.mockResolvedValue(null);

      await expect(
        service.markTeacherNotificationRead('notif-x', 'user-1')
      ).rejects.toMatchObject({ code: 'NOTIFICATION_NOT_FOUND', statusCode: 404 });
    });
  });
});
