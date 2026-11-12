// Audit T8 : génération de N bulletins V2 (rendu PDF réel, sans R2) avec la concurrence du
// worker `pdf-exports` (BILLING_WORKER_CONCURRENCY, 2 par défaut). Le worker tournant dans le
// processus de l'API, on mesure aussi le retard de la boucle d'événements de ce processus.
// Usage : N=800 CONCURRENCY=2 npx tsx scripts/audit/load/pdf-bulk.mts
import sharp from 'sharp';

import type { DocumentBranding } from '../../../src/shared/pdf/builder.js';
import { renderReportCard, type ReportCardPdfPayload } from '../../../src/shared/pdf/templates/report-card.js';

const N = Number(process.env.N ?? 800);
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 2);
const SUBJECTS = Number(process.env.SUBJECTS ?? 12);

const png = async (width: number, height: number) => new Uint8Array(
  await sharp({ create: { width, height, channels: 4, background: { r: 20, g: 40, b: 120, alpha: 0.9 } } }).png().toBuffer()
);
const branding: DocumentBranding = {
  schoolName: 'Collège de charge', schoolMeta: 'Abidjan', signatoryTitle: 'Directeur',
  logo: { bytes: await png(400, 400), format: 'png' },
};
const seals = { unified: { bytes: await png(600, 300), format: 'png' as const }, legacy: { stamp: null, signature: null } };

const payload = (index: number): ReportCardPdfPayload => ({
  studentName: `Élève Charge ${index}`, className: '3ème A', periodLabel: 'Trimestre 1', schoolYearLabel: '2026-2027',
  generalAverage: 12.5, generalRank: (index % 40) + 1, classHeadcount: 40, classAverage: 11.2,
  classMinAverage: 6.1, classMaxAverage: 17.4, yearEndDecisionLabel: null,
  lines: [
    ...Array.from({ length: SUBJECTS }, (_, i) => ({
      label: `Matière ${i + 1}`, average: 8 + ((index + i) % 10) + 0.25, coefficient: 1 + (i % 4), rank: (i % 40) + 1,
      teachers: ['M. Koffi A.'],
    })),
    { label: 'Conduite', average: 16, coefficient: 1, rank: null, isConduct: true },
  ],
  student: { matricule: `LD-${index}`, birthDate: '2011-05-14', birthPlace: 'Bouaké', sex: 'F', nationality: 'CI', isRepeating: false },
  schoolPhone: '+225 07 00 00 09 99', issuedAt: new Date(),
});

// Retard de boucle : écart d'un minuteur de 50 ms.
const lags: number[] = [];
let last = performance.now();
const timer = setInterval(() => { const now = performance.now(); lags.push(now - last - 50); last = now; }, 50);

const durations: number[] = [];
let bytes = 0;
let next = 0;
const t0 = performance.now();
const rss0 = process.memoryUsage().rss;
let rssMax = rss0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < N) {
    const index = next++;
    const s = performance.now();
    const pdf = await renderReportCard(branding, payload(index), seals);
    durations.push(performance.now() - s);
    bytes += pdf.length;
    rssMax = Math.max(rssMax, process.memoryUsage().rss);
  }
}));
clearInterval(timer);
const wall = (performance.now() - t0) / 1000;
const pct = (values: number[], q: number) => Math.round([...values].sort((a, b) => a - b)[Math.floor(q * (values.length - 1))] ?? 0);
console.log(JSON.stringify({
  bulletins: N, concurrency: CONCURRENCY, subjects: SUBJECTS, wallSec: Math.round(wall * 10) / 10,
  perSec: Math.round((N / wall) * 10) / 10, renderMs: { p50: pct(durations, 0.5), p95: pct(durations, 0.95), max: pct(durations, 1) },
  avgKb: Math.round(bytes / N / 1024), eventLoopLagMs: { p50: pct(lags, 0.5), p95: pct(lags, 0.95), p99: pct(lags, 0.99), max: pct(lags, 1) },
  rssMb: { start: Math.round(rss0 / 1048576), max: Math.round(rssMax / 1048576) },
}));
process.exit(0);
