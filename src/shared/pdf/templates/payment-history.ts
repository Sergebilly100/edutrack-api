import type { DocumentBranding } from '../builder.js';
import { formatHours, formatSalaryStatus, teacherTypeLabel } from '../format.js';
import {
  KitDocument,
  display,
  drawContextBox,
  drawDataTable,
  drawDocumentHeader,
  drawSummaryStrip,
  formatAmount,
  formatMonthLong,
  formatMonthSpan,
  formatShortDateTime,
  type TableColumn,
} from '../kit/index.js';

export type PaymentHistoryItem = {
  month: string;
  amountFcfa: number;
  hoursPaid: number | null;
  status: string;
  paidAt: string | null;
  paidByName: string | null;
  notes: string | null;
};

export type PaymentHistoryPayload = {
  teacher: {
    name: string;
    type: 'vacataire' | 'permanent' | string;
  };
  /** Bornes de couverture, ex « 2026-01 » → « 2026-04 ». */
  periodFrom: string;
  periodTo: string;
  items: PaymentHistoryItem[];
};

const COLUMNS: TableColumn[] = [
  { key: 'month', header: 'Mois', nowrap: true },
  { key: 'amount', header: 'Montant', align: 'right', kind: 'amount' },
  { key: 'hours', header: 'Heures', align: 'right', nowrap: true },
  { key: 'status', header: 'Statut', nowrap: true },
  { key: 'paidAt', header: 'Payé le', weight: 1 },
  { key: 'paidBy', header: 'Par', weight: 2 },
];

type Logger = { warn: (msg: string, meta?: Record<string, unknown>) => void };

/**
 * Historique des paiements d'un professeur sur une période donnée : identité, bande de synthèse
 * (total versé en avant), détail mois par mois avec ligne de total. Politique du visa `none` :
 * jamais de case cachet / signature.
 */
export const renderPaymentHistory = async (
  branding: DocumentBranding,
  payload: PaymentHistoryPayload,
  options: { issuedAt?: Date; logger?: Logger } = {}
): Promise<Uint8Array> => {
  const doc = await KitDocument.create({ branding, type: 'salary-payment-history', issuedAt: options.issuedAt, logger: options.logger });
  const coverage = formatMonthSpan(payload.periodFrom, payload.periodTo);

  // Tri chronologique ascendant pour une lecture naturelle.
  const items = [...payload.items].sort((a, b) => a.month.localeCompare(b.month));
  const totalPaid = items.reduce((s, i) => s + (i.amountFcfa ?? 0), 0);
  const totalHours = items.reduce((s, i) => s + (i.hoursPaid ?? 0), 0);
  const paidCount = items.filter((i) => i.status === 'paid').length;

  drawDocumentHeader(doc, { title: coverage, subtitle: null });
  drawContextBox(doc, [
    [
      { label: 'Professeur', value: payload.teacher.name, large: true, weight: 2 },
      { label: 'Statut', value: teacherTypeLabel(payload.teacher.type), weight: 1 },
    ],
    [
      { label: 'Période couverte', value: coverage, weight: 2 },
      { label: 'Paiements', value: `${items.length} enregistrement${items.length > 1 ? 's' : ''}`, weight: 1 },
    ],
  ]);
  drawSummaryStrip(doc, [
    { label: 'Total versé', value: formatAmount(totalPaid), strong: true },
    { label: 'Heures payées', value: formatHours(totalHours) },
    { label: 'Mois soldés', value: `${paidCount} / ${items.length}` },
  ]);

  if (items.length === 0) {
    doc.note('Aucun paiement enregistré sur cette période.', { size: 10 });
  } else {
    doc.sectionTitle('Détail des paiements');
    await drawDataTable(doc, {
      columns: COLUMNS,
      bodySize: 9,
      items: [
        ...items.map((item) => ({
          kind: 'row' as const,
          cells: {
            month: { text: formatMonthLong(item.month), bold: true },
            amount: { text: formatAmount(item.amountFcfa), bold: true },
            hours: item.hoursPaid !== null ? formatHours(item.hoursPaid) : '—',
            status: { text: formatSalaryStatus(item.status), bold: item.status === 'disputed' },
            paidAt: item.paidAt ? formatShortDateTime(item.paidAt) : '—',
            paidBy: display(item.paidByName),
          },
        })),
        { kind: 'total' as const, label: 'Total versé', cells: { amount: formatAmount(totalPaid), hours: formatHours(totalHours) } },
      ],
    });
  }
  return doc.save();
};
