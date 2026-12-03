import { beforeEach, describe, expect, it, vi } from 'vitest';

import { BillingModuleError, BillingService } from '../../src/modules/billing/billing.service.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

const makeMetricRow = (overrides: Record<string, unknown> = {}) => ({
  teacher_id: 'teacher-1',
  teacher_name: 'M. Koné',
  teacher_type: 'vacataire' as const,
  hourly_rate: 5000,
  monthly_salary: null,
  hours_planned: '20',
  hours_done: '10',
  total_fcfa: '50000',
  salary_record_id: 'record-1',
  salary_status: 'pending' as const,
  paid_at: null,
  paid_by: null,
  paid_by_name: null,
  hours_done_since_paid: '0',
  paid_hours: '0',
  paid_amount: '0',
  paid_hours_before_paid_at: '0',
  paid_amount_before_paid_at: '0',
  paid_hours_after_paid_at: '0',
  paid_amount_after_paid_at: '0',
  notes: null,
  ...overrides,
});

const makePermanentMetricRow = (overrides: Record<string, unknown> = {}) =>
  makeMetricRow({
    teacher_type: 'permanent' as const,
    hourly_rate: null,
    monthly_salary: 350000,
    total_fcfa: '350000',
    ...overrides,
  });

const makeSalaryRecord = (overrides: Record<string, unknown> = {}) => ({
  id: 'record-1',
  teacher_id: 'teacher-1',
  teacher_type: 'vacataire' as const,
  period_month: '2026-04-01',
  hours_planned: '20',
  hours_done: '10',
  hourly_rate: 5000,
  total_fcfa: 50000,
  status: 'pending' as const,
  paid_at: null,
  paid_by: null,
  notes: null,
  created_at: '2026-04-15T10:00:00.000Z',
  ...overrides,
});

const makePaymentSummary = (overrides: Record<string, unknown> = {}) => ({
  paid_hours: '0',
  paid_amount: '0',
  payments_count: '0',
  last_paid_at: null,
  ...overrides,
});

const makeSalaryPayment = (overrides: Record<string, unknown> = {}) => ({
  id: 'payment-1',
  salary_record_id: 'record-1',
  hours_paid: '5',
  amount_fcfa: 25000,
  paid_at: '2026-04-15T10:00:00.000Z',
  paid_by: 'director-1',
  paid_by_name: null,
  paid_by_role: null,
  notes: null,
  ...overrides,
});

const makeDailyRow = (overrides: Record<string, unknown> = {}) => ({
  date: '2026-04-15',
  schedule_id: 'sched-1',
  class_name: '6e A',
  subject: 'Maths',
  day_of_week: 3,
  slot_label: '08:00-10:00',
  start_time: '08:00:00',
  end_time: '10:00:00',
  attendance_status: null,
  checked_in_at: null,
  room_scan_end_at: null,
  late_minutes: null,
  room_mismatch: null,
  has_rollcall: null,
  hours_planned: '2',
  hours_done: '0',
  ...overrides,
});

const isoDaysFromNow = (days: number): string =>
  new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

const makeTeacherEntity = (overrides: Record<string, unknown> = {}) => ({
  teacher_id: 'teacher-1',
  teacher_name: 'M. Koné',
  teacher_type: 'permanent' as const,
  hourly_rate: null,
  monthly_salary: 300000,
  ...overrides,
});

const repository = {
  listTeacherMonthlyMetrics: vi.fn(),
  countActiveTeachersByType: vi.fn(),
  getLastComputedDate: vi.fn(),
  findTeacherById: vi.fn(),
  listTeacherDailyBreakdown: vi.fn(),
  getSalaryRecordById: vi.fn(),
  listPaymentsForRecord: vi.fn(),
  getSalaryPaymentsSummary: vi.fn(),
  upsertSalaryRecord: vi.fn(),
  upsertSalaryRecordFrames: vi.fn(),
  recomputeMonth: vi.fn(),
  updateSalaryStatus: vi.fn(),
  updateSalaryRecordAfterPayment: vi.fn(),
  createSalaryPayment: vi.fn(),
  createVacatairePartialPaymentAtomic: vi.fn(),
  auditSalaryAction: vi.fn(),
  listTeacherPaymentHistory: vi.fn(),
  listTeacherSalaryRecordsInRange: vi.fn(),
  listPastUnpaidSalaryAlerts: vi.fn(),
  countPaidRecords: vi.fn(),
  findJobRecordExists: vi.fn(),
  // Audit F-T2-03 : le paiement s'exécute dans une transaction verrouillée.
  transaction: vi.fn(async (callback: (repo: unknown) => Promise<unknown>) => callback(repository)),
  lockSalaryRecord: vi.fn(async () => true),
};

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('BillingService', () => {
  let service: BillingService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new BillingService(repository as never);
  });

  // ── getMonthBounds ────────────────────────────────────────────────────────

  describe('getMonthBounds', () => {
    it('calcule correctement les bornes de janvier', () => {
      const { monthStart, monthEnd } = service.getMonthBounds('2026-01');
      expect(monthStart).toBe('2026-01-01');
      expect(monthEnd).toBe('2026-01-31');
    });

    it('calcule correctement les bornes de février en année bissextile', () => {
      const { monthStart, monthEnd } = service.getMonthBounds('2024-02');
      expect(monthStart).toBe('2024-02-01');
      expect(monthEnd).toBe('2024-02-29');
    });

    it("calcule correctement les bornes d'avril", () => {
      const { monthStart, monthEnd } = service.getMonthBounds('2026-04');
      expect(monthStart).toBe('2026-04-01');
      expect(monthEnd).toBe('2026-04-30');
    });

    it('rejette un format de mois invalide', () => {
      expect(() => service.getMonthBounds('2026-13')).toThrow(BillingModuleError);
      expect(() => service.getMonthBounds('abcd-01')).toThrow(BillingModuleError);
      expect(() => service.getMonthBounds('2026-00')).toThrow(BillingModuleError);
    });

    it('rejette une année hors plage (2000-2100)', () => {
      expect(() => service.getMonthBounds('1999-01')).toThrow(BillingModuleError);
      expect(() => service.getMonthBounds('2101-01')).toThrow(BillingModuleError);
    });
  });

  // ── getSalarySummary ──────────────────────────────────────────────────────

  describe('getSalarySummary', () => {
    it('retourne les items triés par totalFcfa décroissant', async () => {
      repository.listTeacherMonthlyMetrics.mockResolvedValue([
        makeMetricRow({ teacher_id: 'a', total_fcfa: '10000', hours_done: '2' }),
        makeMetricRow({ teacher_id: 'b', total_fcfa: '50000', hours_done: '10' }),
        makeMetricRow({ teacher_id: 'c', total_fcfa: '25000', hours_done: '5' }),
      ]);
      repository.getLastComputedDate.mockResolvedValue(null);

      const result = await service.getSalarySummary('2026-04');

      expect(result.items.map((i) => i.totalFcfa)).toEqual([50000, 25000, 10000]);
    });

    it('calcule correctement le statut paid pour un vacataire entièrement payé', async () => {
      repository.listTeacherMonthlyMetrics.mockResolvedValue([
        makeMetricRow({
          salary_status: 'paid',
          paid_hours: '10',
          paid_amount: '50000',
          hours_done: '10',
          total_fcfa: '50000',
        }),
      ]);
      repository.getLastComputedDate.mockResolvedValue('2026-04-01T10:00:00Z');

      const result = await service.getSalarySummary('2026-04');

      expect(result.items[0]?.status).toBe('paid');
      expect(result.items[0]?.amountAlreadyPaid).toBe(50000);
    });

    it('expose lastComputedAt depuis le repository', async () => {
      repository.listTeacherMonthlyMetrics.mockResolvedValue([]);
      repository.getLastComputedDate.mockResolvedValue('2026-04-30T14:00:00.000Z');

      const result = await service.getSalarySummary('2026-04');

      expect(result.lastComputedAt).toBe('2026-04-30T14:00:00.000Z');
    });

    it('retourne nothing_to_pay pour un vacataire sans heures', async () => {
      repository.listTeacherMonthlyMetrics.mockResolvedValue([
        makeMetricRow({ hours_done: '0', total_fcfa: '0', salary_status: 'pending', paid_hours: '0' }),
      ]);
      repository.getLastComputedDate.mockResolvedValue(null);

      const result = await service.getSalarySummary('2026-04');

      expect(result.items[0]?.status).toBe('nothing_to_pay');
    });

    it('exclut un permanent sans activité ni fiche (mois où il n\'est pas en service)', async () => {
      repository.listTeacherMonthlyMetrics.mockResolvedValue([
        makePermanentMetricRow({
          hours_planned: '0',
          hours_done: '0',
          salary_record_id: null,
          paid_at: null,
        }),
      ]);
      repository.getLastComputedDate.mockResolvedValue(null);

      const result = await service.getSalarySummary('2026-04');

      expect(result.items).toHaveLength(0);
    });

    it('conserve un prof sans activité mais avec une fiche déjà matérialisée', async () => {
      repository.listTeacherMonthlyMetrics.mockResolvedValue([
        makePermanentMetricRow({
          hours_planned: '0',
          hours_done: '0',
          salary_record_id: 'record-1',
        }),
      ]);
      repository.getLastComputedDate.mockResolvedValue(null);

      const result = await service.getSalarySummary('2026-04');

      expect(result.items).toHaveLength(1);
    });
  });

  // ── getTeacherSalaryDetails : remainingPlannedHours ───────────────────────

  describe('getTeacherSalaryDetails - heures restantes prévues', () => {
    const setupDetails = (teacherType: 'permanent' | 'vacataire', daily: unknown[]) => {
      repository.findTeacherById.mockResolvedValue(
        makeTeacherEntity(
          teacherType === 'vacataire'
            ? { teacher_type: 'vacataire', hourly_rate: 5000, monthly_salary: null }
            : {}
        )
      );
      repository.listTeacherMonthlyMetrics.mockResolvedValue([
        teacherType === 'vacataire'
          ? makeMetricRow({ hours_planned: '4', hours_done: '0.5', salary_record_id: null })
          : makePermanentMetricRow({ hours_planned: '4', hours_done: '0.5', salary_record_id: null }),
      ]);
      repository.listTeacherDailyBreakdown.mockResolvedValue(daily);
      repository.getSalaryRecordById.mockResolvedValue(null);
      repository.listPaymentsForRecord.mockResolvedValue([]);
      repository.getSalaryPaymentsSummary.mockResolvedValue({
        paid_hours: 0,
        paid_amount: 0,
        payments_count: 0,
        last_paid_at: null,
      });
    };

    // Audit F-T12-04 (test de mutation) : montants du détail de paie non vérifiés jusqu'ici.
    describe('montants du détail (bornes)', () => {
      const pastAbsent = () => makeDailyRow({ date: isoDaysFromNow(-7), attendance_status: 'absent', hours_planned: '2', hours_done: '0' })
      const pastDone = () => makeDailyRow({ date: isoDaysFromNow(-6), attendance_status: 'present', hours_planned: '2', hours_done: '2', validation_status: 'not_required' })
      const future = () => makeDailyRow({ date: isoDaysFromNow(7), attendance_status: null, hours_planned: '1.5', hours_done: '0' })

      it('vacataire : absences, gain acquis et gain potentiel au taux horaire (arrondis au franc)', async () => {
        setupDetails('vacataire', [pastAbsent(), pastDone(), future()])
        const { summary } = await service.getTeacherSalaryDetails('teacher-1', '2026-04')
        expect(summary.absenceAmount).toBe(10000)
        expect(summary.currentEarnedAmount).toBe(10000)
        expect(summary.remainingPotentialAmount).toBe(7500)
      })

      it('permanent : ni montant d\'absence ni gain potentiel (salaire forfaitaire)', async () => {
        setupDetails('permanent', [pastAbsent(), pastDone(), future()])
        const { summary } = await service.getTeacherSalaryDetails('teacher-1', '2026-04')
        expect(summary.absenceAmount).toBe(0)
        expect(summary.remainingPotentialAmount).toBe(0)
      })

      it('vacataire sans taux : montants inconnus (null), jamais 0', async () => {
        setupDetails('vacataire', [pastAbsent(), pastDone()])
        repository.findTeacherById.mockResolvedValue(makeTeacherEntity({ teacher_type: 'vacataire', hourly_rate: null, monthly_salary: null }))
        const { summary } = await service.getTeacherSalaryDetails('teacher-1', '2026-04')
        expect(summary.absenceAmount).toBeNull()
        expect(summary.currentEarnedAmount).toBeNull()
      })

      it('montants arrondis au franc le plus proche (pas tronqués)', async () => {
        const absent = makeDailyRow({ date: isoDaysFromNow(-7), attendance_status: 'absent', hours_planned: '1.5', hours_done: '0' })
        const later = makeDailyRow({ date: isoDaysFromNow(7), attendance_status: null, hours_planned: '1.5', hours_done: '0' })
        setupDetails('vacataire', [absent, later])
        repository.findTeacherById.mockResolvedValue(makeTeacherEntity({ teacher_type: 'vacataire', hourly_rate: 3333, monthly_salary: null }))
        const { summary } = await service.getTeacherSalaryDetails('teacher-1', '2026-04')
        expect(summary.absenceAmount).toBe(5000) // 1,5 h × 3 333 = 4 999,5
        expect(summary.remainingPotentialAmount).toBe(5000)
      })

      it('vacataire avec des heures mais un taux à 0 : rien à payer', async () => {
        setupDetails('vacataire', [pastDone()])
        repository.findTeacherById.mockResolvedValue(makeTeacherEntity({ teacher_type: 'vacataire', hourly_rate: 0, monthly_salary: null }))
        repository.listTeacherMonthlyMetrics.mockResolvedValue([makeMetricRow({ hours_planned: '2', hours_done: '2', salary_record_id: 'rec-1' })])
        expect((await service.getTeacherSalaryDetails('teacher-1', '2026-04')).summary.status).toBe('nothing_to_pay')
      })

      it('paiement partiel : vrai si moins d\'heures payées que faites, faux à égalité', async () => {
        setupDetails('vacataire', [pastDone()])
        repository.listTeacherMonthlyMetrics.mockResolvedValue([makeMetricRow({ hours_planned: '2', hours_done: '2', salary_record_id: 'rec-1' })])
        repository.getSalaryPaymentsSummary.mockResolvedValue({ paid_hours: 1, paid_amount: 5000, payments_count: 1, last_paid_at: null })
        expect((await service.getTeacherSalaryDetails('teacher-1', '2026-04')).summary.isPartiallyPaid).toBe(true)
        repository.getSalaryPaymentsSummary.mockResolvedValue({ paid_hours: 2, paid_amount: 10000, payments_count: 1, last_paid_at: null })
        expect((await service.getTeacherSalaryDetails('teacher-1', '2026-04')).summary.isPartiallyPaid).toBe(false)
      })
    })

    it('permanent : un cours passé à durée réduite ne laisse aucune heure restante', async () => {
      // Cours passé de 2h fait en 30 min (validé) + cours futur de 2h non marqué.
      // Restant attendu = 2h (le futur uniquement), PAS 3.5h.
      setupDetails('permanent', [
        makeDailyRow({
          date: isoDaysFromNow(-7),
          attendance_status: 'present',
          hours_planned: '2',
          hours_done: '0.5',
        }),
        makeDailyRow({
          schedule_id: 'sched-2',
          date: isoDaysFromNow(7),
          attendance_status: null,
          hours_planned: '2',
          hours_done: '0',
        }),
      ]);

      const result = await service.getTeacherSalaryDetails('teacher-1', '2026-04');

      expect(result.summary.remainingPlannedHours).toBe(2);
    });

    it('vacataire : même règle, le cours passé consommé ne réduit pas le restant prévu', async () => {
      setupDetails('vacataire', [
        makeDailyRow({
          date: isoDaysFromNow(-7),
          attendance_status: 'present',
          hours_planned: '2',
          hours_done: '0.5',
        }),
        makeDailyRow({
          schedule_id: 'sched-2',
          date: isoDaysFromNow(7),
          attendance_status: null,
          hours_planned: '2',
          hours_done: '0',
        }),
      ]);

      const result = await service.getTeacherSalaryDetails('teacher-1', '2026-04');

      expect(result.summary.remainingPlannedHours).toBe(2);
    });

    it('aucune séance future = 0 heure restante prévue', async () => {
      setupDetails('permanent', [
        makeDailyRow({
          date: isoDaysFromNow(-7),
          attendance_status: 'present',
          hours_planned: '2',
          hours_done: '0.5',
        }),
      ]);

      const result = await service.getTeacherSalaryDetails('teacher-1', '2026-04');

      expect(result.summary.remainingPlannedHours).toBe(0);
    });
  });

  // ── computeSalaryRecords ──────────────────────────────────────────────────

  // Audit F-T10-03 : le calcul du mois crée le cadre des fiches puis délègue heures, montants
  // et statuts à la règle commune (recomputeSalaryRecords, couverte par salaries.audit-t7c).
  describe('computeSalaryRecords', () => {
    const run = async (rows: unknown[]) => {
      repository.listTeacherMonthlyMetrics.mockResolvedValue(rows);
      repository.upsertSalaryRecordFrames.mockResolvedValue(rows.length);
      repository.recomputeMonth.mockResolvedValue(undefined);
      await service.computeSalaryRecords('2026-04');
      return repository.upsertSalaryRecordFrames.mock.calls[0]?.[0];
    };

    it('ne crée pas de fiche pour un vacataire sans heures et sans planification', async () => {
      expect(await run([makeMetricRow({ hours_planned: '0', hours_done: '0' })])).toEqual([]);
    });

    it('ignore un permanent sans heures planifiées (pas en service ce mois)', async () => {
      expect(await run([makePermanentMetricRow({ hours_planned: '0', hours_done: '0' })])).toEqual([]);
    });

    it('ignore un vacataire sans taux horaire', async () => {
      expect(await run([makeMetricRow({ hourly_rate: null })])).toEqual([]);
    });

    it('crée le cadre d\'une fiche permanent dès que des heures sont planifiées', async () => {
      const frames = await run([makePermanentMetricRow({ hours_planned: '6', hours_done: '0' })]);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({ periodMonth: '2026-04-01', hoursPlanned: 6 });
    });

    it('délègue heures, montants et statuts au recalcul commun du mois', async () => {
      await run([makeMetricRow()]);
      expect(repository.recomputeMonth).toHaveBeenCalledWith('2026-04-01', '2026-04-30');
      expect(repository.upsertSalaryRecordFrames.mock.invocationCallOrder[0])
        .toBeLessThan(repository.recomputeMonth.mock.invocationCallOrder[0]!);
    });

    it('garde le taux de la fiche d\'un vacataire déjà payé (F-T7-15)', async () => {
      const frames = await run([makeMetricRow({
        salary_status: 'paid', hourly_rate: 6000, stored_hourly_rate: 5000,
        paid_hours: '8', paid_amount: '40000', hours_done: '10',
      })]);
      expect(frames[0]).toMatchObject({ hourlyRate: 5000 });
    });

    it('prend le taux actuel tant que rien n\'est payé', async () => {
      const frames = await run([makeMetricRow({ hourly_rate: 6000, stored_hourly_rate: 5000, salary_status: 'pending' })]);
      expect(frames[0]).toMatchObject({ hourlyRate: 6000 });
    });
  });

  // ── updateSalaryRecordStatus - permanent ─────────────────────────────────

  describe('updateSalaryRecordStatus - permanent', () => {
    const actor = { userId: 'director-1', role: 'director' as const };

    it('autorise un staff détenteur de la permission à marquer payé (plus de restriction de rôle)', async () => {
      // Décision P2.2 : le droit de payer est porté par la permission
      // salary.mark_paid (guard du controller), pas par le rôle director. Le
      // service ne doit donc plus rejeter un staff sur la seule base du rôle.
      repository.getSalaryRecordById.mockResolvedValue(
        makeSalaryRecord({ teacher_type: 'permanent', total_fcfa: 350000 })
      );
      repository.getSalaryPaymentsSummary.mockResolvedValue(makePaymentSummary());
      repository.createSalaryPayment.mockResolvedValue({ id: 'pay-1' });
      repository.updateSalaryRecordAfterPayment.mockResolvedValue(
        makeSalaryRecord({ teacher_type: 'permanent', status: 'paid', total_fcfa: 350000 })
      );

      const result = await service.updateSalaryRecordStatus({
        recordId: 'record-1',
        status: 'paid',
        actor: { userId: 'staff-1', role: 'staff', schemaName: 'school_test' },
      });

      expect(result.record.status).toBe('paid');
    });

    it("rejette si le record n'existe pas", async () => {
      repository.getSalaryRecordById.mockResolvedValue(null);

      await expect(
        service.updateSalaryRecordStatus({ recordId: 'missing', status: 'paid', actor })
      ).rejects.toMatchObject({ code: 'SALARY_RECORD_NOT_FOUND', statusCode: 404 });
    });

    it('rejette un double paiement mensuel permanent (409)', async () => {
      repository.getSalaryRecordById.mockResolvedValue(
        makeSalaryRecord({ teacher_type: 'permanent', total_fcfa: 350000, paid_at: '2026-04-15T10:00:00Z' })
      );
      repository.getSalaryPaymentsSummary.mockResolvedValue(makePaymentSummary({ paid_amount: '350000' }));

      await expect(
        service.updateSalaryRecordStatus({ recordId: 'record-1', status: 'paid', actor })
      ).rejects.toMatchObject({ code: 'SALARY_ALREADY_PAID_FOR_MONTH', statusCode: 409 });
    });

    it('marque un permanent comme payé avec succès', async () => {
      repository.getSalaryRecordById.mockResolvedValue(
        makeSalaryRecord({ teacher_type: 'permanent', total_fcfa: 350000 })
      );
      repository.getSalaryPaymentsSummary.mockResolvedValue(makePaymentSummary());
      repository.createSalaryPayment.mockResolvedValue({ id: 'pay-1' });
      repository.updateSalaryRecordAfterPayment.mockResolvedValue(
        makeSalaryRecord({ teacher_type: 'permanent', status: 'paid', total_fcfa: 350000 })
      );

      const result = await service.updateSalaryRecordStatus({
        recordId: 'record-1',
        status: 'paid',
        actor,
      });

      expect(result.record.status).toBe('paid');
      expect(repository.createSalaryPayment).toHaveBeenCalledWith(
        expect.objectContaining({ amountFcfa: 350000, hoursPaid: null })
      );
    });
  });

  // ── Audit F-T2-03 : verrou avant lecture du cumul payé ───────────────────

  describe('updateSalaryRecordStatus - verrou de paiement (F-T2-03)', () => {
    const actor = { userId: 'director-1', role: 'director' as const, schemaName: 'school_test' };

    it('verrouille la fiche dans une transaction AVANT de lire le cumul déjà payé', async () => {
      repository.getSalaryRecordById.mockResolvedValue(
        makeSalaryRecord({ teacher_type: 'permanent', total_fcfa: 350000 })
      );
      repository.getSalaryPaymentsSummary.mockResolvedValue(makePaymentSummary());
      repository.createSalaryPayment.mockResolvedValue({});
      repository.updateSalaryRecordAfterPayment.mockResolvedValue(
        makeSalaryRecord({ teacher_type: 'permanent', status: 'paid' })
      );

      await service.updateSalaryRecordStatus({ recordId: 'record-1', status: 'paid', actor });

      expect(repository.transaction).toHaveBeenCalledTimes(1);
      const lockOrder = repository.lockSalaryRecord.mock.invocationCallOrder[0]!;
      const summaryOrder = repository.getSalaryPaymentsSummary.mock.invocationCallOrder[0]!;
      expect(lockOrder).toBeLessThan(summaryOrder);
    });

    it('404 si la fiche disparaît avant le verrou', async () => {
      repository.getSalaryRecordById.mockResolvedValue(makeSalaryRecord({ teacher_type: 'permanent' }));
      repository.lockSalaryRecord.mockResolvedValueOnce(false);

      await expect(
        service.updateSalaryRecordStatus({ recordId: 'record-1', status: 'paid', actor })
      ).rejects.toMatchObject({ code: 'SALARY_RECORD_NOT_FOUND', statusCode: 404 });
      expect(repository.createSalaryPayment).not.toHaveBeenCalled();
    });
  });

  // ── updateSalaryRecordStatus - vacataire ──────────────────────────────────

  describe('updateSalaryRecordStatus - vacataire', () => {
    const actor = { userId: 'director-1', role: 'director' as const, schemaName: 'school_test' };

    it('rejette si hoursToPay manquant pour vacataire', async () => {
      repository.getSalaryRecordById.mockResolvedValue(makeSalaryRecord());
      repository.getSalaryPaymentsSummary.mockResolvedValue(makePaymentSummary());

      await expect(
        service.updateSalaryRecordStatus({ recordId: 'record-1', status: 'paid', actor })
      ).rejects.toMatchObject({ code: 'HOURS_TO_PAY_REQUIRED', statusCode: 400 });
    });

    it('rejette si hoursToPay dépasse les heures restantes', async () => {
      repository.getSalaryRecordById.mockResolvedValue(
        makeSalaryRecord({ hours_done: '10', hourly_rate: 5000, total_fcfa: 50000 })
      );
      repository.getSalaryPaymentsSummary.mockResolvedValue(makePaymentSummary({ paid_hours: '8' }));
      repository.createVacatairePartialPaymentAtomic.mockRejectedValue(
        new Error('Paiement impossible : heures restantes insuffisantes ou fiche de salaire introuvable.')
      );

      await expect(
        service.updateSalaryRecordStatus({
          recordId: 'record-1',
          status: 'paid',
          actor,
          hoursToPay: 5,
        })
      ).rejects.toMatchObject({ code: 'HOURS_TO_PAY_EXCEEDS_REMAINING', statusCode: 400 });
    });

    it('enregistre un paiement partiel et status reste pending', async () => {
      const partialRecord = makeSalaryRecord({ status: 'pending', hours_done: '10', hourly_rate: 5000, total_fcfa: 50000 });
      repository.getSalaryRecordById.mockResolvedValue(
        makeSalaryRecord({ hours_done: '10', hourly_rate: 5000, total_fcfa: 50000 })
      );
      repository.getSalaryPaymentsSummary.mockResolvedValue(makePaymentSummary());
      repository.createVacatairePartialPaymentAtomic.mockResolvedValue({
        record: partialRecord,
        payment: makeSalaryPayment({ hours_paid: '5', amount_fcfa: 25000 }),
      });
      repository.auditSalaryAction.mockResolvedValue(undefined);

      const result = await service.updateSalaryRecordStatus({
        recordId: 'record-1',
        status: 'paid',
        actor,
        hoursToPay: 5,
      });

      expect(repository.createVacatairePartialPaymentAtomic).toHaveBeenCalledWith(
        expect.objectContaining({ requestedHours: 5, hourlyRate: 5000 })
      );
      expect(result.record.status).toBe('pending');
    });

    it('enregistre un paiement complet et status passe à paid', async () => {
      const paidRecord = makeSalaryRecord({ status: 'paid', hours_done: '10', hourly_rate: 5000, total_fcfa: 50000 });
      repository.getSalaryRecordById.mockResolvedValue(
        makeSalaryRecord({ hours_done: '10', hourly_rate: 5000, total_fcfa: 50000 })
      );
      repository.getSalaryPaymentsSummary.mockResolvedValue(makePaymentSummary());
      repository.createVacatairePartialPaymentAtomic.mockResolvedValue({
        record: paidRecord,
        payment: makeSalaryPayment({ hours_paid: '10', amount_fcfa: 50000 }),
      });
      repository.auditSalaryAction.mockResolvedValue(undefined);

      const result = await service.updateSalaryRecordStatus({
        recordId: 'record-1',
        status: 'paid',
        actor,
        hoursToPay: 10,
      });

      expect(result.record.status).toBe('paid');
    });

    it('rejette le doublon (toutes les heures déjà payées)', async () => {
      repository.getSalaryRecordById.mockResolvedValue(
        makeSalaryRecord({ hours_done: '10', hourly_rate: 5000, total_fcfa: 50000 })
      );
      repository.getSalaryPaymentsSummary.mockResolvedValue(makePaymentSummary({ paid_hours: '10' }));
      repository.createVacatairePartialPaymentAtomic.mockRejectedValue(
        new Error('Paiement impossible : heures restantes insuffisantes ou fiche de salaire introuvable.')
      );

      await expect(
        service.updateSalaryRecordStatus({
          recordId: 'record-1',
          status: 'paid',
          actor,
          hoursToPay: 1,
        })
      ).rejects.toMatchObject({ code: 'HOURS_TO_PAY_EXCEEDS_REMAINING', statusCode: 400 });
    });
  });

  // ── getPastUnpaidSalaryAlerts ─────────────────────────────────────────────

  describe('getPastUnpaidSalaryAlerts', () => {
    it('agrège correctement les alertes', async () => {
      repository.listPastUnpaidSalaryAlerts.mockResolvedValue([
        { period_month: '2026-02-01', records_count: '3', total_remaining_fcfa: '90000' },
        { period_month: '2026-03-01', records_count: '2', total_remaining_fcfa: '50000' },
      ]);

      const result = await service.getPastUnpaidSalaryAlerts('2026-04');

      expect(result.count).toBe(5);
      expect(result.totalRemainingFcfa).toBe(140000);
      expect(result.months).toHaveLength(2);
      expect(result.months[0]?.month).toBe('2026-02');
    });
  });
});
