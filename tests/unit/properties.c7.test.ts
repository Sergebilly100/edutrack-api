/**
 * Audit T12 (C7) : tests de propriété sur la présence, l'argent et les rangs.
 *
 * Générateur pseudo-aléatoire à graine (mulberry32) : chaque propriété est
 * vérifiée sur RUNS tirages, rejouables à l'identique. En cas d'échec, le
 * message donne la graine et le tirage fautif. Graine modifiable par
 * PROPERTY_SEED pour explorer d'autres tirages.
 */
import { describe, expect, it } from 'vitest';

import { ATTENDANCE_STATUS } from '../../src/shared/constants/index.js';
import { calculateAttendanceStatus, validateRoomScan } from '../../src/shared/utils/attendance.js';
import {
  amountFromCumulativeStep,
  calculateStudentTotalDue,
  isValidCumulativeSchedule,
  resolveIndividualFinancialStatus,
  toCumulativeScheduleSteps,
} from '../../src/modules/finance/finance.calculations.js';
import { calculateRunningBalances } from '../../src/modules/finance/finance.reports.js';
import { computeRankMap } from '../../src/modules/report-cards/report-cards.service.js';

const RUNS = 500;
const SEED = Number(process.env.PROPERTY_SEED ?? 20261114);

const mulberry32 = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type Gen = { int: (min: number, max: number) => number; money: (max: number) => number; pick: <T>(items: readonly T[]) => T };
const property = (name: string, check: (gen: Gen, run: number) => void) => {
  it(name, () => {
    const random = mulberry32(SEED);
    const gen: Gen = {
      int: (min, max) => min + Math.floor(random() * (max - min + 1)),
      money: (max) => Math.round(random() * max * 100) / 100,
      pick: (items) => items[Math.floor(random() * items.length)]!,
    };
    for (let run = 0; run < RUNS; run += 1) {
      try {
        check(gen, run);
      } catch (error) {
        throw new Error(`Propriété « ${name} » fausse (graine ${SEED}, tirage ${run}) : ${(error as Error).message}`);
      }
    }
  });
};

const cents = (value: number) => Math.round(value * 100);
const isTwoDecimals = (value: number) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
const MINUTE = 60_000;
const STATUS_ORDER = { [ATTENDANCE_STATUS.PRESENT]: 0, [ATTENDANCE_STATUS.LATE]: 1, [ATTENDANCE_STATUS.ABSENT]: 2 } as Record<string, number>;

describe('C7 - présence du professeur', () => {
  const slot = (gen: Gen) => {
    const start = new Date(Date.UTC(2026, 10, gen.int(1, 28), gen.int(6, 17), gen.pick([0, 15, 30, 45])));
    const duration = gen.pick([30, 45, 55, 60, 90, 120]);
    return { start, end: new Date(start.getTime() + duration * MINUTE), duration };
  };

  property('pas de pointage ou pointage après la fin du cours : absent, sans minutes de retard', (gen) => {
    const { start, end } = slot(gen);
    const after = new Date(end.getTime() + gen.int(1, 600) * 1000);
    for (const checkedIn of [null, after]) {
      expect(calculateAttendanceStatus(checkedIn, start, end, gen.int(0, 30))).toEqual({ status: ATTENDANCE_STATUS.ABSENT, lateMinutes: null });
    }
  });

  property('présent si et seulement si le retard (minutes entières) ne dépasse pas la tolérance', (gen) => {
    const { start, end, duration } = slot(gen);
    const tolerance = gen.int(0, 30);
    // Bornes tirées en priorité : tolérance exacte, minute suivante, fin exacte du cours.
    const offsetSeconds = gen.pick([gen.int(-30 * 60, duration * 60), tolerance * 60, tolerance * 60 + 59, (tolerance + 1) * 60, duration * 60]);
    const checkedIn = new Date(start.getTime() + offsetSeconds * 1000);
    const result = calculateAttendanceStatus(checkedIn, start, end, tolerance);
    const lateMinutes = Math.floor(offsetSeconds / 60);
    if (lateMinutes <= tolerance) {
      expect(result).toEqual({ status: ATTENDANCE_STATUS.PRESENT, lateMinutes: Math.max(0, lateMinutes) });
    } else {
      expect(result).toEqual({ status: ATTENDANCE_STATUS.LATE, lateMinutes });
      expect(result.lateMinutes!).toBeGreaterThan(tolerance);
    }
  });

  property('arriver plus tard n’améliore jamais le statut ni les minutes de retard', (gen) => {
    const { start, end, duration } = slot(gen);
    const tolerance = gen.int(0, 30);
    const first = gen.int(-20 * 60, (duration + 5) * 60);
    const second = first + gen.int(0, 40 * 60);
    const a = calculateAttendanceStatus(new Date(start.getTime() + first * 1000), start, end, tolerance);
    const b = calculateAttendanceStatus(new Date(start.getTime() + second * 1000), start, end, tolerance);
    expect(STATUS_ORDER[b.status]).toBeGreaterThanOrEqual(STATUS_ORDER[a.status]!);
    if (a.lateMinutes !== null && b.lateMinutes !== null) expect(b.lateMinutes).toBeGreaterThanOrEqual(a.lateMinutes);
  });

  property('scan QR valide si et seulement si bonne salle et entre 10 min avant le début et la fin', (gen) => {
    const date = `2026-11-${String(gen.int(1, 28)).padStart(2, '0')}`;
    const startHour = gen.int(6, 16);
    const slotStartTime = `${String(startHour).padStart(2, '0')}:00:00`;
    const slotEndTime = `${String(startHour + 1).padStart(2, '0')}:00:00`;
    const start = new Date(`${date}T${slotStartTime}.000Z`).getTime();
    const offsetSeconds = gen.int(-40 * 60, 100 * 60);
    const sameRoom = gen.int(0, 3) > 0;
    const result = validateRoomScan({
      scannedRoomToken: sameRoom ? 'room-1' : 'room-2', expectedRoomToken: 'room-1',
      scheduleDate: date, slotStartTime, slotEndTime, scanTime: new Date(start + offsetSeconds * 1000),
    });
    const inWindow = offsetSeconds >= -10 * 60 && offsetSeconds <= 60 * 60;
    expect(result.valid).toBe(inWindow && sameRoom);
    if (!inWindow) expect(result.alertType).toBe('teacher_qr_scan_out_of_time');
  });
});

describe('C7 - montants de scolarité', () => {
  property('montant dû : jamais négatif, au centime, tarif personnalisé prioritaire, remise jamais au-delà du tarif', (gen) => {
    const planTotalAmount = gen.money(500_000);
    const discountAmount = gen.pick([null, gen.money(600_000)]);
    const overrideTotalAmount = gen.pick([null, null, gen.money(500_000)]);
    const due = calculateStudentTotalDue({ planTotalAmount, discountAmount, overrideTotalAmount });
    expect(due).toBeGreaterThanOrEqual(0);
    expect(isTwoDecimals(due)).toBe(true);
    if (overrideTotalAmount !== null) expect(cents(due)).toBe(cents(overrideTotalAmount));
    else expect(cents(due)).toBe(Math.max(0, cents(planTotalAmount) - cents(discountAmount ?? 0)));
    if (overrideTotalAmount === null) expect(due).toBeLessThanOrEqual(planTotalAmount);
  });

  property('reste à payer = dû − payé, borné à zéro ; « à jour » si et seulement si payé ≥ attendu à date', (gen) => {
    const totalDue = gen.money(500_000);
    const cumulativeExpectedAtDate = gen.money(totalDue);
    const confirmedPaid = gen.pick([gen.money(600_000), cumulativeExpectedAtDate, totalDue]);
    const status = resolveIndividualFinancialStatus({ totalDue, cumulativeExpectedAtDate, confirmedPaid });
    expect(cents(status.remainingDue)).toBe(Math.max(0, cents(totalDue) - cents(confirmedPaid)));
    expect(status.standing).toBe(cents(confirmedPaid) >= cents(cumulativeExpectedAtDate) ? 'up_to_date' : 'late');
    expect(status.cacheStatus).toBe(status.standing);
  });

  property('payer davantage ne dégrade jamais la situation', (gen) => {
    const totalDue = gen.money(500_000);
    const cumulativeExpectedAtDate = gen.money(totalDue);
    const paid = gen.money(totalDue);
    const more = paid + gen.money(100_000);
    const before = resolveIndividualFinancialStatus({ totalDue, cumulativeExpectedAtDate, confirmedPaid: paid });
    const after = resolveIndividualFinancialStatus({ totalDue, cumulativeExpectedAtDate, confirmedPaid: more });
    expect(after.remainingDue).toBeLessThanOrEqual(before.remainingDue);
    if (before.standing === 'up_to_date') expect(after.standing).toBe('up_to_date');
  });

  property('échéancier : cumul ↔ versements sans perte d’un centime, et valide pour son total exact', (gen) => {
    const count = gen.int(1, 10);
    const installments = Array.from({ length: count }, (_, index) => ({
      dueDate: `2026-${String(index + 1).padStart(2, '0')}-${String(gen.int(1, 28)).padStart(2, '0')}`,
      amount: Math.max(0.01, gen.money(150_000)),
    }));
    const steps = toCumulativeScheduleSteps(installments);
    const total = steps.at(-1)!.cumulativeAmountExpected;
    expect(cents(total)).toBe(installments.reduce((sum, item) => sum + cents(item.amount), 0));
    steps.forEach((step, index) => {
      expect(cents(amountFromCumulativeStep(step, steps[index - 1]))).toBe(cents(installments[index]!.amount));
      expect(isTwoDecimals(step.cumulativeAmountExpected)).toBe(true);
    });
    expect(isValidCumulativeSchedule(steps, total)).toBe(true);
    expect(isValidCumulativeSchedule(steps, Math.round((total + 1) * 100) / 100)).toBe(false);
  });

  property('échéancier refusé dès qu’une date ou un cumul ne progresse pas', (gen) => {
    const steps = toCumulativeScheduleSteps(Array.from({ length: gen.int(2, 6) }, (_, index) => ({
      dueDate: `2026-${String(index + 1).padStart(2, '0')}-10`, amount: gen.int(1, 50_000),
    })));
    const total = steps.at(-1)!.cumulativeAmountExpected;
    const index = gen.int(1, steps.length - 1);
    const broken = steps.map((step) => ({ ...step }));
    if (gen.int(0, 1) === 0) broken[index]!.dueDate = broken[index - 1]!.dueDate;
    else broken[index]!.cumulativeAmountExpected = broken[index - 1]!.cumulativeAmountExpected;
    expect(isValidCumulativeSchedule(broken, total)).toBe(false);
  });

  property('relevé de compte : un paiement annulé ne change rien, le solde ne remonte jamais et reste ≥ 0', (gen) => {
    const totalDue = gen.money(400_000);
    const movements = Array.from({ length: gen.int(0, 12) }, (_, index) => ({
      id: `p${index}`, amount: Math.max(0.01, gen.money(80_000)),
      status: gen.pick(['confirmed', 'confirmed', 'cancelled'] as const), paymentDate: `2026-11-${String(index + 1).padStart(2, '0')}`,
    }));
    const rows = calculateRunningBalances(totalDue, movements);
    let previousBalance = cents(totalDue);
    let confirmed = 0;
    rows.forEach((row, index) => {
      if (movements[index]!.status === 'confirmed') confirmed += cents(movements[index]!.amount);
      expect(cents(row.runningPaid)).toBe(confirmed);
      expect(row.balanceAfter).toBeGreaterThanOrEqual(0);
      expect(cents(row.balanceAfter)).toBeLessThanOrEqual(previousBalance);
      if (movements[index]!.status === 'cancelled') expect(cents(row.balanceAfter)).toBe(previousBalance);
      previousBalance = cents(row.balanceAfter);
    });
  });
});

describe('C7 - rangs (règle de Serge : rangs denses 1, 1, 2)', () => {
  property('rangs consécutifs depuis 1, égalité au centime = même rang, meilleure moyenne = meilleur rang', (gen) => {
    const entries = Array.from({ length: gen.int(1, 40) }, (_, index) => ({
      key: `e${index}`, value: gen.pick([gen.int(0, 2000) / 100, gen.money(20)]),
    }));
    const ranks = computeRankMap(entries);
    expect(ranks.size).toBe(entries.length);
    const distinct = [...new Set(entries.map((entry) => cents(entry.value)))].sort((a, b) => b - a);
    for (const entry of entries) {
      expect(ranks.get(entry.key)).toBe(distinct.indexOf(cents(entry.value)) + 1);
    }
    expect(Math.max(...ranks.values())).toBe(distinct.length);
  });
});
