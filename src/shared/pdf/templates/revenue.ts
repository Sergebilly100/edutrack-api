import type { DocumentBranding } from '../builder.js';
import {
  KitDocument,
  drawChiefBox,
  drawDataTable,
  drawDocumentHeader,
  drawSummaryStrip,
  formatAmount,
  formatMonthLong,
  formatMonthSpan,
  type TableColumn,
  type TableItem,
} from '../kit/index.js';
import type { BulletinSeals } from '../school-seal.js';

/**
 * Ligne mensuelle du bilan des reversements (forme structurelle issue de
 * `subscriptionsService.getRevenueHistory`, pas d'import croisé de module).
 */
export type RevenueRow = {
  month: string;
  subscriptionsNewThisMonth: number;
  subscriptionsActiveCount: number;
  totalCollectedFcfa: number;
  commissionDueFcfa: number;
  commissionPaidFcfa: number;
  commissionRemainingFcfa: number;
  paymentStatus: string;
};

export type RevenuePayload = {
  periodFrom: string;
  periodTo: string;
  /** Année scolaire de la période (« 03/2026 – 12/2026 ») ; null → sous-titre omis. */
  schoolYearLabel?: string | null;
  rows: RevenueRow[];
};

const COLUMNS: TableColumn[] = [
  { key: 'month', header: 'Mois', weight: 2 },
  { key: 'newSubs', header: 'Nouveaux', align: 'right', nowrap: true },
  { key: 'active', header: 'Actifs', align: 'right', nowrap: true },
  { key: 'collected', header: 'Encaissé', align: 'right', kind: 'amount' },
  { key: 'due', header: 'Comm. due', align: 'right', kind: 'amount' },
  { key: 'paid', header: 'Versé', align: 'right', kind: 'amount' },
  { key: 'remaining', header: 'Reste', align: 'right', kind: 'amount' },
];

type Logger = { warn: (msg: string, meta?: Record<string, unknown>) => void };

/**
 * Bilan des reversements d'abonnements sur une période : bande de synthèse (encaissé, commission due / versée,
 * reste à verser en avant) + détail mensuel avec ligne Total. Le nombre d'abonnés actifs n'est jamais additionné
 * d'un mois à l'autre (« — » au total). Politique du visa `optional-off` : la case n'apparaît que si l'option
 * d'export est cochée. Présentation seule : les montants viennent de l'historique des reversements.
 */
export const renderRevenueReport = async (
  branding: DocumentBranding,
  payload: RevenuePayload,
  options: { seals?: BulletinSeals | null; includeChiefBox?: boolean | null; issuedAt?: Date; logger?: Logger } = {}
): Promise<Uint8Array> => {
  const doc = await KitDocument.create({ branding, type: 'revenue-report', issuedAt: options.issuedAt, logger: options.logger });

  // Tri chronologique ascendant pour une lecture naturelle.
  const rows = [...payload.rows].sort((a, b) => a.month.localeCompare(b.month));

  const totalNew = rows.reduce((s, r) => s + r.subscriptionsNewThisMonth, 0);
  const totalCollected = rows.reduce((s, r) => s + r.totalCollectedFcfa, 0);
  const totalDue = rows.reduce((s, r) => s + r.commissionDueFcfa, 0);
  const totalPaid = rows.reduce((s, r) => s + r.commissionPaidFcfa, 0);
  const totalRemaining = rows.reduce((s, r) => s + r.commissionRemainingFcfa, 0);

  drawDocumentHeader(doc, {
    title: formatMonthSpan(payload.periodFrom, payload.periodTo),
    subtitle: payload.schoolYearLabel ? `Année scolaire ${payload.schoolYearLabel}` : null,
  });

  drawSummaryStrip(doc, [
    { label: 'Total encaissé', value: formatAmount(totalCollected) },
    { label: 'Commission due', value: formatAmount(totalDue) },
    { label: 'Versé', value: formatAmount(totalPaid) },
    { label: 'Reste à verser', value: formatAmount(totalRemaining), strong: true },
  ]);

  if (rows.length === 0) {
    doc.note('Aucun reversement sur cette période.', { size: 10 });
  } else {
    doc.sectionTitle('Détail mensuel');
    const items: TableItem[] = [
      ...rows.map((row): TableItem => ({
        kind: 'row',
        cells: {
          month: { text: formatMonthLong(row.month), bold: true },
          newSubs: String(row.subscriptionsNewThisMonth),
          active: String(row.subscriptionsActiveCount),
          collected: formatAmount(row.totalCollectedFcfa),
          due: formatAmount(row.commissionDueFcfa),
          paid: formatAmount(row.commissionPaidFcfa),
          remaining: { text: formatAmount(row.commissionRemainingFcfa), bold: true },
        },
      })),
      {
        kind: 'total',
        label: 'Total',
        cells: {
          newSubs: String(totalNew),
          active: '—',
          collected: formatAmount(totalCollected),
          due: formatAmount(totalDue),
          paid: formatAmount(totalPaid),
          remaining: formatAmount(totalRemaining),
        },
      },
    ];
    await drawDataTable(doc, { columns: COLUMNS, items });
    doc.note("Le nombre d'abonnés actifs n'est pas additionné d'un mois à l'autre.");
  }

  await drawChiefBox(doc, { requested: options.includeChiefBox, seals: options.seals ?? null, city: branding.schoolMeta });
  return doc.save();
};
