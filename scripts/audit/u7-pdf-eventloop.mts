/**
 * Audit n°2 U7 (#16) : rejoue T6 sur les gabarits PDF financiers actuels.
 * Mesure le plus long blocage de la boucle d'événements pendant le rendu, et le temps total.
 * Usage : npx tsx scripts/audit/u7-pdf-eventloop.mts
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

import { renderCashJournal, type CashJournalPdfEntry } from '../../src/shared/pdf/templates/cash-journal.js';
import { renderTuitionReceipt } from '../../src/shared/pdf/templates/tuition-receipt.js';
import { renderStudentAbsencesReport } from '../../src/shared/pdf/templates/student-absences.js';
import { renderRevenueReport } from '../../src/shared/pdf/templates/revenue.js';

const branding = { schoolName: 'Collège des Flamboyants', schoolMeta: 'Yamoussoukro', schoolPhone: '+225 07 00 00 09 99', logo: null };

const measure = async (label: string, run: () => Promise<Uint8Array>): Promise<void> => {
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  let maxGap = 0;
  let last = performance.now();
  const timer = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - last - 5); last = now; }, 5);
  histogram.enable();
  const t0 = performance.now();
  const bytes = await run();
  const total = performance.now() - t0;
  histogram.disable();
  clearInterval(timer);
  console.log(JSON.stringify({ label, totalMs: Math.round(total), maxBlockMs: Math.round(maxGap), loopMaxMs: Math.round(histogram.max / 1e6), kb: Math.round(bytes.length / 1024) }));
};

const entries = (n: number): CashJournalPdfEntry[] => Array.from({ length: n }, (_, i) => ({
  paymentDate: `2026-11-${String(1 + (i % 28)).padStart(2, '0')}`, studentName: `KOUAMÉ Élève ${i}`, studentMatricule: `M-${i}`, className: '6ème A',
  amount: 25_000 + (i % 7) * 5_000, method: (['cash', 'mobile_money', 'bank_transfer'] as const)[i % 3]!, reference: i % 3 ? `REF-${i}` : null,
  receiptNumber: `REC-${String(i).padStart(10, '0')}`, status: i % 25 === 0 ? 'cancelled' : 'confirmed', cancelledBy: 'Direction', cancelledAt: '2026-11-06T09:14:00Z', cancellationReason: 'Erreur de saisie',
}));

for (const n of [500, 3000, 10000]) {
  const list = entries(n);
  const confirmed = list.filter((e) => e.status !== 'cancelled');
  const total = confirmed.reduce((s, e) => s + e.amount, 0);
  await measure(`journal de caisse ${n} lignes`, () => renderCashJournal(branding, {
    from: '2026-11-01', to: '2026-11-30', schoolYearLabel: '2026/2027', filters: { className: null, editorName: 'Direction' }, entries: list,
    totals: { cash: total, mobile_money: 0, bank_transfer: 0, grandTotal: total }, cancelled: { visible: true, count: n - confirmed.length, total: 0 },
  }));
}
await measure('100 reçus à la suite', async () => {
  let last = new Uint8Array();
  for (let i = 0; i < 100; i += 1) {
    last = await renderTuitionReceipt(branding, {
      receiptNumber: `REC-${i}`, studentName: 'KOUAMÉ Serge', studentMatricule: 'M-1', className: '6ème A', schoolYearLabel: '2026/2027', amount: 40_000 + i, currency: 'FCFA',
      method: 'cash', paymentDate: '2026-11-05', paidAt: null, createdAt: '2026-11-05T08:00:00Z', schoolReceiptReference: null, remainingDue: 60_000, totalDue: 100_000,
      cumulativePaidAfterPayment: 40_000, remainingAfterPayment: 60_000, subscriptionLines: [],
    });
  }
  return last;
});
await measure('absences élèves 3000 lignes', () => renderStudentAbsencesReport(branding, {
  studentLabel: 'Élève', from: '2026-01-01', to: '2026-11-30',
  rows: Array.from({ length: 3000 }, (_, i) => ({ studentName: `KOUAMÉ ${i}`, className: '6ème A', absenceCount: i % 9, absenceRate: (i % 40) / 10, parentPhone: '2250700000001', parentPhone2: null, studentMatricule: `M-${i}`, smsSummary: 'all_sent' })),
}));
await measure('bilan reversements 36 mois', () => renderRevenueReport(branding, {
  periodFrom: '2024-01', periodTo: '2026-12', rows: Array.from({ length: 36 }, (_, i) => ({ month: `2024-${String((i % 12) + 1).padStart(2, '0')}`, subscriptionsNewThisMonth: 3, subscriptionsActiveCount: 40, totalCollectedFcfa: 400_000, commissionDueFcfa: 60_000, commissionPaidFcfa: 30_000, commissionRemainingFcfa: 30_000, paymentStatus: 'partial' })),
}, {}));
