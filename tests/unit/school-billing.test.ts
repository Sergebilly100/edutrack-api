import { describe, expect, it } from 'vitest';

import {
  consoleSchoolYearQuerySchema,
  schoolBillingYearQuerySchema,
  smsGlobalStatsQuerySchema,
} from '../../src/modules/admin/admin.types.js';
import { resolveConsoleYear, summarizeBillingWindow } from '../../src/modules/admin/admin.billing-history.js';
import {
  addMonths,
  buildBillingCalendar,
  listPlatformYears,
  monthlyDueFcfa,
  parsePlatformYearKey,
  planInForce,
  platformSchoolYear,
  platformYearStartOf,
  platformYearWindow,
  type BillingPayment,
  type PlanVersion,
} from '../../src/shared/utils/school-billing.js';

const version = (effectiveFrom: string, monthlyEquivalentFcfa: number, overrides: Partial<PlanVersion> = {}): PlanVersion => ({
  effectiveFrom,
  amountFcfa: monthlyEquivalentFcfa,
  billingCycle: 'monthly',
  monthlyEquivalentFcfa,
  maxTeachers: 10,
  maxStaff: 2,
  smsMode: 'free',
  commissionPct: 0,
  ...overrides,
});

const payment = (id: string, paidAt: string, amountFcfa: number, periodFrom: string | null, periodTo: string | null): BillingPayment => ({
  id, paidAt, amountFcfa, periodFrom, periodTo,
});

describe('facturation : montant dû pour un mois (plan en vigueur)', () => {
  const history = [version('2025-10-15', 50_000), version('2026-02-10', 80_000)];

  it("rien n'est dû avant le mois de création de l'école", () => {
    expect(monthlyDueFcfa(history, '2025-09')).toBe(0);
    expect(planInForce(history, '2025-09')).toBeNull();
  });

  it("le mois de création est dû (plan en vigueur au dernier jour du mois)", () => {
    expect(monthlyDueFcfa(history, '2025-10')).toBe(50_000);
    expect(monthlyDueFcfa(history, '2026-01')).toBe(50_000);
  });

  it("un changement de plan en cours d'année s'applique dès son mois de prise d'effet", () => {
    expect(monthlyDueFcfa(history, '2026-02')).toBe(80_000);
    expect(monthlyDueFcfa(history, '2026-08')).toBe(80_000);
  });

  it('un changement de périodicité change l’équivalent mensuel dû', () => {
    const cycles = [
      version('2025-09-01', 30_000, { amountFcfa: 30_000, billingCycle: 'monthly' }),
      version('2026-01-01', 25_000, { amountFcfa: 300_000, billingCycle: 'annual' }),
    ];
    expect(monthlyDueFcfa(cycles, '2025-12')).toBe(30_000);
    expect(monthlyDueFcfa(cycles, '2026-01')).toBe(25_000);
  });

  it('deux versions le même jour : la dernière enregistrée vaut', () => {
    const sameDay = [version('2026-03-05', 40_000), version('2026-03-05', 45_000)];
    expect(monthlyDueFcfa(sameDay, '2026-03')).toBe(45_000);
  });
});

describe('facturation : calendrier et imputation des paiements', () => {
  const history = [version('2025-09-01', 10_000)];

  it('impute les paiements mois par mois, dans l’ordre ; un mois couvert en partie reste non soldé', () => {
    const calendar = buildBillingCalendar({
      versions: history,
      payments: [payment('p1', '2025-09-10', 25_000, '2025-09-01', '2025-11-30')],
      fromMonth: '2025-09',
      toMonth: '2025-12',
      asOfMonth: '2025-12',
    });
    expect(calendar.months.map((month) => [month.month, month.coveredFcfa, month.status])).toEqual([
      ['2025-09', 10_000, 'paid'],
      ['2025-10', 10_000, 'paid'],
      ['2025-11', 5_000, 'partial'],
      ['2025-12', 0, 'unpaid'],
    ]);
    expect(calendar.totals).toEqual({
      yearDueFcfa: 40_000, expectedToDateFcfa: 40_000, coveredFcfa: 25_000, remainingToDateFcfa: 15_000, overdueMonths: 2,
    });
  });

  it('les mois à venir ne comptent pas dans le reste dû ; un paiement sans période couvre le mois où il est fait (F2-U5-02)', () => {
    const calendar = buildBillingCalendar({
      versions: history,
      payments: [payment('p1', '2025-09-10', 10_000, null, null)],
      fromMonth: '2025-09',
      toMonth: '2025-11',
      asOfMonth: '2025-10',
    });
    expect(calendar.months.map((month) => month.status)).toEqual(['paid', 'unpaid', 'future']);
    expect(calendar.months[1]!.isCurrent).toBe(true);
    expect(calendar.totals.remainingToDateFcfa).toBe(10_000);
    expect(calendar.totals.yearDueFcfa).toBe(30_000);
  });

  it('un paiement à cheval sur deux années est réparti de la même façon quelle que soit l’année lue', () => {
    const payments = [payment('p1', '2026-07-20', 30_000, '2026-07-01', '2026-09-30')];
    const previous = buildBillingCalendar({ versions: history, payments, fromMonth: '2025-09', toMonth: '2026-08', asOfMonth: '2026-10' });
    const next = buildBillingCalendar({ versions: history, payments, fromMonth: '2026-09', toMonth: '2027-08', asOfMonth: '2026-10' });
    expect(previous.months.filter((month) => month.coveredFcfa > 0).map((month) => month.month)).toEqual(['2026-07', '2026-08']);
    expect(next.months[0]).toMatchObject({ month: '2026-09', coveredFcfa: 10_000, status: 'paid' });
  });

  it('un mois sans montant dû est « no-due » et n’absorbe aucun paiement', () => {
    const calendar = buildBillingCalendar({
      versions: [version('2025-10-01', 10_000)],
      payments: [payment('p1', '2025-09-05', 10_000, '2025-09-01', '2025-10-31')],
      fromMonth: '2025-09',
      toMonth: '2025-10',
      asOfMonth: '2025-10',
    });
    expect(calendar.months.map((month) => [month.status, month.coveredFcfa])).toEqual([['no-due', 0], ['paid', 10_000]]);
  });

  it('bilan console d’une fenêtre : reste dû, mois non soldés, encaissé par date de paiement', () => {
    const summary = summarizeBillingWindow(
      history,
      [payment('p1', '2025-08-25', 10_000, '2025-09-01', '2025-09-30'), payment('p2', '2025-10-02', 5_000, '2025-10-01', '2025-10-31')],
      { fromMonth: '2025-09', toMonth: '2025-10', startDate: '2025-09-01', endDate: '2025-10-31' }
    );
    expect(summary).toEqual({ dueFcfa: 20_000, overdueFcfa: 5_000, overdueMonths: 1, collectedFcfa: 5_000 });
  });
});

describe('facturation : année plateforme septembre → août', () => {
  it('découpe l’année au 1er septembre', () => {
    expect(platformYearStartOf('2026-08-31')).toBe(2025);
    expect(platformYearStartOf('2026-09-01')).toBe(2026);
    expect(platformSchoolYear(2025)).toEqual({
      key: '2025-2026', startYear: 2025, label: '2025-2026',
      startDate: '2025-09-01', endDate: '2026-08-31', fromMonth: '2025-09', toMonth: '2026-08',
    });
    expect(addMonths('2025-12', 1)).toBe('2026-01');
    expect(addMonths('2026-01', -12)).toBe('2025-01');
  });

  it('lit une clé d’année : deux années consécutives seulement', () => {
    expect(parsePlatformYearKey('2025-2026')).toBe(2025);
    expect(parsePlatformYearKey('2025-2027')).toBeNull();
    expect(parsePlatformYearKey('2025')).toBeNull();
  });

  it('propose les années de la plus ancienne école à l’année en cours', () => {
    expect(listPlatformYears('2024-10-03', '2026-11-23').map((year) => year.key)).toEqual(['2026-2027', '2025-2026', '2024-2025']);
    expect(listPlatformYears('2026-11-01', '2026-11-23').map((year) => year.key)).toEqual(['2026-2027']);
  });

  it('compare l’année en cours à la même date de N-1, une année passée en entier', () => {
    const current = platformSchoolYear(2026);
    expect(platformYearWindow(current, '2026-11-23')).toEqual({
      fromMonth: '2026-09', toMonth: '2026-11', startDate: '2026-09-01', endDate: '2026-11-23',
    });
    expect(platformYearWindow(current, '2026-11-23', 1)).toEqual({
      fromMonth: '2025-09', toMonth: '2025-11', startDate: '2025-09-01', endDate: '2025-11-23',
    });
    expect(platformYearWindow(platformSchoolYear(2024), '2026-11-23', 1)).toEqual({
      fromMonth: '2023-09', toMonth: '2024-08', startDate: '2023-09-01', endDate: '2024-08-31',
    });
    expect(platformYearWindow(platformSchoolYear(2027), '2028-02-29', 1).endDate).toBe('2027-02-28');
  });

  it('refuse une année qui n’a pas commencé ; par défaut, l’année en cours', () => {
    expect(resolveConsoleYear(undefined, '2026-11-23')).toMatchObject({
      isCurrent: true, referenceMonth: '2026-11', year: { key: '2026-2027' }, previous: { key: '2025-2026' },
    });
    expect(resolveConsoleYear('2024-2025', '2026-11-23')).toMatchObject({ isCurrent: false, referenceMonth: '2025-08' });
    expect(() => resolveConsoleYear('2027-2028', '2026-11-23')).toThrow(expect.objectContaining({ code: 'SCHOOL_YEAR_OUT_OF_RANGE', statusCode: 400 }));
  });
});

describe('facturation : validation des paramètres d’année', () => {
  it('console : année plateforme facultative au format 2025-2026', () => {
    expect(consoleSchoolYearQuerySchema.safeParse({}).success).toBe(true);
    expect(consoleSchoolYearQuerySchema.safeParse({ school_year: '2025-2026' }).success).toBe(true);
    expect(consoleSchoolYearQuerySchema.safeParse({ school_year: '2025-2027' }).success).toBe(false);
    expect(consoleSchoolYearQuerySchema.safeParse({ school_year: '2025/2026' }).success).toBe(false);
  });

  it('revenus SMS : le mois doit appartenir à l’année choisie', () => {
    expect(smsGlobalStatsQuerySchema.safeParse({ school_year: '2025-2026', month: '2026-08' }).success).toBe(true);
    expect(smsGlobalStatsQuerySchema.safeParse({ school_year: '2025-2026', month: '2026-09' }).success).toBe(false);
    expect(smsGlobalStatsQuerySchema.safeParse({ month: '2026-09' }).success).toBe(true);
  });

  it('fiche école : identifiant d’année scolaire ou année plateforme', () => {
    expect(schoolBillingYearQuerySchema.safeParse({ year: '6f1c3a2e-6f7d-4c1b-9a51-0f4b8d6f2a10' }).success).toBe(true);
    expect(schoolBillingYearQuerySchema.safeParse({ year: '2025-2026' }).success).toBe(true);
    expect(schoolBillingYearQuerySchema.safeParse({ year: 'année-passée' }).success).toBe(false);
  });
});
