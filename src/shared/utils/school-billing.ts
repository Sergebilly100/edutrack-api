/**
 * Facturation des écoles par IvoirEdu (nov. 2026) : règle unique du montant dû pour un mois et
 * de l'imputation des paiements, utilisée par la fiche école (onglet Facturation) ET par la
 * console (Revenus écoles, tableau de bord). Il n'y a plus de second calcul côté client ou en SQL.
 *
 * - Montant dû pour un mois = équivalent mensuel du plan en vigueur ce mois-là, c.-à-d. la
 *   dernière version de l'historique (`public.school_plan_history`) dont la prise d'effet est
 *   antérieure ou égale au dernier jour du mois. Avant la première version (création de
 *   l'école) : rien de dû.
 * - Imputation : chaque paiement réussi rattaché à une période (mois de début → mois de fin)
 *   couvre ces mois dans l'ordre, chacun jusqu'à son montant dû ; les paiements sont pris par
 *   date. Un mois couvert en partie reste « non soldé » (décision du 23/11/2026).
 * - Année plateforme (console) : du 1er septembre au 31 août, identique pour toutes les écoles.
 */

import type { SchoolBillingCycle, SchoolSmsMode } from './school-plan.js';

/** Mois au format `AAAA-MM`. */
export type MonthKey = string;

export type PlanVersion = {
  /** Date de prise d'effet `AAAA-MM-JJ`. */
  effectiveFrom: string;
  amountFcfa: number;
  billingCycle: SchoolBillingCycle;
  monthlyEquivalentFcfa: number;
  maxTeachers: number;
  maxStaff: number;
  smsMode: SchoolSmsMode;
  commissionPct: number;
};

export type BillingPayment = {
  id: string;
  /** Date du paiement `AAAA-MM-JJ`. */
  paidAt: string;
  amountFcfa: number;
  periodFrom: string | null;
  periodTo: string | null;
};

export type BillingMonthStatus = 'paid' | 'partial' | 'unpaid' | 'future' | 'no-due';

export type BillingMonth = {
  month: MonthKey;
  dueFcfa: number;
  coveredFcfa: number;
  remainingFcfa: number;
  status: BillingMonthStatus;
  isCurrent: boolean;
  isFuture: boolean;
};

export type BillingCalendar = {
  months: BillingMonth[];
  totals: {
    /** Somme due sur tous les mois du calendrier. */
    yearDueFcfa: number;
    /** Somme due sur les mois échus (jusqu'au mois de référence inclus). */
    expectedToDateFcfa: number;
    /** Somme imputée sur les mois du calendrier. */
    coveredFcfa: number;
    /** Reste dû sur les mois échus. */
    remainingToDateFcfa: number;
    /** Nombre de mois échus non soldés. */
    overdueMonths: number;
  };
};

const MONTH_KEY = /^(\d{4})-(\d{2})$/;

export const monthKeyOf = (date: string): MonthKey => date.slice(0, 7);

export const addMonths = (month: MonthKey, count: number): MonthKey => {
  const match = MONTH_KEY.exec(month);
  if (!match) throw new Error(`Mois invalide : ${month}`);
  const index = Number(match[1]) * 12 + (Number(match[2]) - 1) + count;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`;
};

export const monthRange = (from: MonthKey, to: MonthKey): MonthKey[] => {
  const months: MonthKey[] = [];
  for (let cursor = from; cursor <= to; cursor = addMonths(cursor, 1)) months.push(cursor);
  return months;
};

const lastDayOfMonth = (month: MonthKey): string => {
  const [year, monthNumber] = month.split('-').map(Number);
  const day = new Date(Date.UTC(year!, monthNumber!, 0)).getUTCDate();
  return `${month}-${String(day).padStart(2, '0')}`;
};

/** Version du plan en vigueur pour un mois (dernière prise d'effet ≤ dernier jour du mois). */
export const planInForce = (versions: readonly PlanVersion[], month: MonthKey): PlanVersion | null => {
  const monthEnd = lastDayOfMonth(month);
  let current: PlanVersion | null = null;
  for (const version of versions) {
    if (version.effectiveFrom <= monthEnd && (!current || version.effectiveFrom >= current.effectiveFrom)) {
      current = version;
    }
  }
  return current;
};

/** Montant dû pour un mois : équivalent mensuel du plan en vigueur, 0 avant la création de l'école. */
export const monthlyDueFcfa = (versions: readonly PlanVersion[], month: MonthKey): number =>
  planInForce(versions, month)?.monthlyEquivalentFcfa ?? 0;

/**
 * Calendrier de facturation de `fromMonth` à `toMonth`. `asOfMonth` est le mois de référence :
 * les mois qui le suivent sont « à venir » et ne comptent pas dans le reste dû.
 * L'imputation porte sur toute l'étendue des périodes payées (y compris hors calendrier), pour
 * qu'un paiement à cheval sur deux années soit réparti de la même façon quelle que soit l'année lue.
 */
export const buildBillingCalendar = (input: {
  versions: readonly PlanVersion[];
  payments: readonly BillingPayment[];
  fromMonth: MonthKey;
  toMonth: MonthKey;
  asOfMonth: MonthKey;
}): BillingCalendar => {
  const attached = input.payments
    .filter((payment) => payment.periodFrom && payment.periodTo && payment.amountFcfa > 0)
    .map((payment) => ({ ...payment, from: monthKeyOf(payment.periodFrom!), to: monthKeyOf(payment.periodTo!) }))
    .filter((payment) => payment.from <= payment.to)
    .sort((a, b) => (a.paidAt === b.paidAt ? a.id.localeCompare(b.id) : a.paidAt.localeCompare(b.paidAt)));

  const covered = new Map<MonthKey, number>();
  for (const payment of attached) {
    let amountLeft = payment.amountFcfa;
    for (let cursor = payment.from; cursor <= payment.to && amountLeft > 0; cursor = addMonths(cursor, 1)) {
      const missing = Math.max(0, monthlyDueFcfa(input.versions, cursor) - (covered.get(cursor) ?? 0));
      const allocated = Math.min(missing, amountLeft);
      if (allocated > 0) {
        covered.set(cursor, (covered.get(cursor) ?? 0) + allocated);
        amountLeft -= allocated;
      }
    }
  }

  const months = monthRange(input.fromMonth, input.toMonth).map((month): BillingMonth => {
    const dueFcfa = monthlyDueFcfa(input.versions, month);
    const coveredFcfa = covered.get(month) ?? 0;
    const isFuture = month > input.asOfMonth;
    let status: BillingMonthStatus;
    if (dueFcfa === 0) status = 'no-due';
    else if (isFuture) status = 'future';
    else if (coveredFcfa >= dueFcfa) status = 'paid';
    else if (coveredFcfa > 0) status = 'partial';
    else status = 'unpaid';
    return {
      month,
      dueFcfa,
      coveredFcfa,
      remainingFcfa: Math.max(0, dueFcfa - coveredFcfa),
      status,
      isCurrent: month === input.asOfMonth,
      isFuture,
    };
  });

  const elapsed = months.filter((month) => !month.isFuture);
  const overdue = elapsed.filter((month) => month.status === 'unpaid' || month.status === 'partial');
  return {
    months,
    totals: {
      yearDueFcfa: months.reduce((sum, month) => sum + month.dueFcfa, 0),
      expectedToDateFcfa: elapsed.reduce((sum, month) => sum + month.dueFcfa, 0),
      coveredFcfa: months.reduce((sum, month) => sum + month.coveredFcfa, 0),
      remainingToDateFcfa: overdue.reduce((sum, month) => sum + month.remainingFcfa, 0),
      overdueMonths: overdue.length,
    },
  };
};

// ── Année plateforme : 1er septembre → 31 août ────────────────────────────────────────────

export type PlatformSchoolYear = {
  key: string;
  startYear: number;
  label: string;
  startDate: string;
  endDate: string;
  fromMonth: MonthKey;
  toMonth: MonthKey;
};

const PLATFORM_YEAR_KEY = /^(\d{4})-(\d{4})$/;

export const platformSchoolYear = (startYear: number): PlatformSchoolYear => ({
  key: `${startYear}-${startYear + 1}`,
  startYear,
  label: `${startYear}-${startYear + 1}`,
  startDate: `${startYear}-09-01`,
  endDate: `${startYear + 1}-08-31`,
  fromMonth: `${startYear}-09`,
  toMonth: `${startYear + 1}-08`,
});

/** Année de début de l'année plateforme qui contient une date `AAAA-MM-JJ`. */
export const platformYearStartOf = (date: string): number => {
  const year = Number(date.slice(0, 4));
  return Number(date.slice(5, 7)) >= 9 ? year : year - 1;
};

/** `2025-2026` → 2025 ; null si la clé n'est pas deux années consécutives. */
export const parsePlatformYearKey = (key: string): number | null => {
  const match = PLATFORM_YEAR_KEY.exec(key);
  if (!match) return null;
  const startYear = Number(match[1]);
  return Number(match[2]) === startYear + 1 ? startYear : null;
};

/** Années plateforme de `firstDate` à `today` incluses, la plus récente d'abord. */
export const listPlatformYears = (firstDate: string, today: string): PlatformSchoolYear[] => {
  const first = Math.min(platformYearStartOf(firstDate), platformYearStartOf(today));
  const years: PlatformSchoolYear[] = [];
  for (let year = platformYearStartOf(today); year >= first; year -= 1) years.push(platformSchoolYear(year));
  return years;
};

/**
 * Fenêtre de comparaison d'une année plateforme : l'année en cours s'arrête à aujourd'hui (et son
 * N-1 au même jour un an plus tôt) ; une année passée est prise entière.
 */
export const platformYearWindow = (
  year: PlatformSchoolYear,
  today: string,
  yearsBack = 0
): { fromMonth: MonthKey; toMonth: MonthKey; startDate: string; endDate: string } => {
  const target = platformSchoolYear(year.startYear - yearsBack);
  const isCurrent = platformYearStartOf(today) === year.startYear;
  if (!isCurrent) {
    return { fromMonth: target.fromMonth, toMonth: target.toMonth, startDate: target.startDate, endDate: target.endDate };
  }
  const shiftedToday = `${Number(today.slice(0, 4)) - yearsBack}${today.slice(4)}`;
  // 29 février décalé d'un an : le 28 du même mois.
  const endDate = shiftedToday.endsWith('-02-29') && yearsBack % 4 !== 0 ? shiftedToday.replace(/-29$/, '-28') : shiftedToday;
  return { fromMonth: target.fromMonth, toMonth: monthKeyOf(endDate), startDate: target.startDate, endDate };
};
