import { describe, expect, it, vi } from 'vitest';
import { FinanceService } from '../../src/modules/finance/finance.service.js';
import type { FinanceRepository } from '../../src/modules/finance/finance.repository.js';

describe('missing tuition context', () => {
  it('uses the server scope, including enrollment class, without calculating an amount', async () => {
    const context = { schoolYearId: 'year', schoolYearLabel: '2026-2027', levelId: 'level', levelName: 'Sixième' };
    const repository = {
      getAmountDueContext: vi.fn().mockResolvedValue(null),
      hasConfirmedEnrollment: vi.fn().mockResolvedValue(true),
      listMandatorySubscriptionPlans: vi.fn().mockResolvedValue([]),
      getTuitionPlanRequiredContext: vi.fn().mockResolvedValue(context),
    };
    const service = new FinanceService(repository as unknown as FinanceRepository);
    await expect(service.getAmountDue('student', 'year')).rejects.toMatchObject({ statusCode: 409, code: 'TUITION_PLAN_REQUIRED', context });
    expect(repository.getTuitionPlanRequiredContext).toHaveBeenCalledWith('student', 'year', false, false);
  });

  it('rejects a student without a confirmed enrollment before exposing tuition data', async () => {
    const repository = {
      getAmountDueContext: vi.fn().mockResolvedValue(null),
      listMandatorySubscriptionPlans: vi.fn().mockResolvedValue([]),
      hasConfirmedEnrollment: vi.fn().mockResolvedValue(false),
      getTuitionPlanRequiredContext: vi.fn(),
    };
    const service = new FinanceService(repository as unknown as FinanceRepository);
    await expect(service.getAmountDue('student', 'year')).rejects.toMatchObject({
      statusCode: 409, code: 'CONFIRMED_ENROLLMENT_REQUIRED',
    });
    expect(repository.getTuitionPlanRequiredContext).not.toHaveBeenCalled();
  });

  it('previews a pending enrollment only for its confirmation flow', async () => {
    const repository = {
      getAmountDueContext: vi.fn().mockResolvedValue({
        student_id: 'student', student_name: 'Awa', student_matricule: null,
        class_id: 'class', class_name: '6e', school_year_id: 'year', plan_id: 'plan',
        plan_total_amount: '100000', currency: 'FCFA', override_total_amount: null, discount_amount: null,
      }),
      listMandatorySubscriptionPlans: vi.fn().mockResolvedValue([]),
      getConfirmedPaid: vi.fn().mockResolvedValue(25000),
    };
    const service = new FinanceService(repository as unknown as FinanceRepository);
    await expect(service.getEnrollmentPaymentPreview('student', 'year')).resolves.toMatchObject({
      totalDue: 100000, confirmedPaid: 25000, remainingDue: 75000,
    });
    expect(repository.getAmountDueContext).toHaveBeenCalledWith('student', 'year', true, false);
  });

  it('calculates a former student’s balance from the confirmed historical enrollment', async () => {
    const repository = {
      hasConfirmedEnrollment: vi.fn().mockResolvedValue(true),
      getAmountDueContext: vi.fn().mockResolvedValue({
        student_id: 'student', student_name: 'Awa', student_matricule: null,
        class_id: 'old-class', class_name: '6e', school_year_id: 'old-year', plan_id: 'old-plan',
        plan_total_amount: '100000', currency: 'FCFA', override_total_amount: null, discount_amount: null,
      }),
      listMandatorySubscriptionPlans: vi.fn().mockResolvedValue([]),
      getConfirmedPaid: vi.fn().mockResolvedValue(65000),
      getExpectedAtDate: vi.fn().mockResolvedValue(100000),
    };
    const service = new FinanceService(repository as unknown as FinanceRepository);
    await expect(service.getHistoricalFinancialStatus('student', 'old-year')).resolves.toMatchObject({
      totalDue: 100000, confirmedPaid: 65000, remainingDue: 35000,
    });
    expect(repository.getAmountDueContext).toHaveBeenCalledWith('student', 'old-year', false, true);
    expect(repository.getExpectedAtDate).toHaveBeenCalledWith('student', 'old-year', expect.any(String), true);
  });

  // Audit F-T12-13 : la caisse doit pouvoir lire et solder la dette d'une année clôturée qui bloque une
  // réinscription ; une année brouillon reste fermée.
  it.each([
    ['closed', true],
    ['draft', false],
    ['active', false],
  ])('lit la situation d’une année %s en historique = %s', async (status, historical) => {
    const repository = {
      getSchoolYearStatus: vi.fn().mockResolvedValue(status),
      hasConfirmedEnrollment: vi.fn().mockResolvedValue(true),
      getAmountDueContext: vi.fn().mockResolvedValue({
        student_id: 'student', student_name: 'Awa', student_matricule: null,
        class_id: 'class', class_name: '6e', school_year_id: 'year', plan_id: 'plan',
        plan_total_amount: '50000', currency: 'FCFA', override_total_amount: null, discount_amount: null,
      }),
      listMandatorySubscriptionPlans: vi.fn().mockResolvedValue([]),
      getConfirmedPaid: vi.fn().mockResolvedValue(0),
      getExpectedAtDate: vi.fn().mockResolvedValue(50000),
    };
    const service = new FinanceService(repository as unknown as FinanceRepository);
    await expect(service.getFinancialStatusForYear('student', 'year')).resolves.toMatchObject({ remainingDue: 50000 });
    expect(repository.getAmountDueContext).toHaveBeenCalledWith('student', 'year', false, historical);
  });
})
