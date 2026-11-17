import type { DocumentBranding } from '../builder.js';
import {
  KitDocument,
  display,
  drawChiefBox,
  drawContextBox,
  drawDataTable,
  drawDocumentHeader,
  drawSummaryStrip,
  formatAmount,
  formatDateRange,
  formatLongDateWithWeekday,
  formatShortDayTime,
  type SummaryCell,
  type TableColumn,
  type TableItem,
} from '../kit/index.js';
import type { BulletinSeals } from '../school-seal.js';

type Method = 'cash' | 'mobile_money' | 'bank_transfer';

export type CashJournalPdfEntry = {
  paymentDate: string;
  studentName: string;
  studentMatricule: string | null;
  /** Élève supprimé depuis : le paiement reste au journal (comme à l'écran). */
  studentDeleted?: boolean;
  className: string;
  amount: number;
  method: Method;
  reference: string | null;
  receiptNumber: string | null;
  status: string;
  cancelledBy?: string | null;
  cancelledAt?: string | null;
  cancellationReason?: string | null;
};

export type CashJournalPdfPayload = {
  from?: string;
  to?: string;
  schoolYearLabel: string | null;
  /** Filtres appliqués au moment de l'export (identiques à l'écran). */
  filters: {
    className: string | null;
    method?: Method;
    status?: 'confirmed' | 'cancelled';
    editorName: string | null;
  };
  entries: CashJournalPdfEntry[];
  totals: { cash: number; mobile_money: number; bank_transfer: number; grandTotal: number };
  /** Annulés de la sélection ; `visible` faux (pas la permission payments.cancel) : ni lignes ni cellule. */
  cancelled: { visible: boolean; count: number; total: number };
};

const METHOD_LABELS: Record<Method, string> = { cash: 'Espèces', mobile_money: 'Mobile Money', bank_transfer: 'Virement' };
const COLUMNS: TableColumn[] = [
  { key: 'student', header: 'Élève', weight: 3 },
  { key: 'class', header: 'Classe', nowrap: true },
  { key: 'method', header: 'Mode', nowrap: true },
  { key: 'reference', header: 'Référence', nowrap: true },
  { key: 'receipt', header: 'Reçu', nowrap: true },
  { key: 'status', header: 'Statut', nowrap: true, minWidth: 110 },
  { key: 'amount', header: 'Montant', align: 'right', kind: 'amount' },
];

const plural = (count: number, singular: string): string => `${count} ${singular}${count > 1 ? 's' : ''}`;

/** Ligne du jour : « 4 confirmés · 380 000 FCFA · 1 annulé ». Les annulés ne comptent jamais dans les montants. */
const dayAside = (confirmedCount: number, confirmedTotal: number, cancelledCount: number): string =>
  [
    confirmedCount > 0 ? `${plural(confirmedCount, 'confirmé')} · ${formatAmount(confirmedTotal)}` : null,
    cancelledCount > 0 ? plural(cancelledCount, 'annulé') : null,
  ].filter(Boolean).join(' · ');

const statusSub = (entry: CashJournalPdfEntry): string => {
  const by = `par ${entry.cancelledBy?.trim() || 'Utilisateur inconnu'}`;
  const when = entry.cancelledAt ? ` · ${formatShortDayTime(entry.cancelledAt)}` : '';
  const reason = entry.cancellationReason?.trim() ? ` · Motif : ${entry.cancellationReason.trim()}` : '';
  return `${by}${when}${reason}`;
};

/** Lignes du tableau, regroupées par jour de paiement (ordre conservé, comme à l'écran). */
export const buildCashJournalItems = (entries: CashJournalPdfEntry[], grandTotal: number): TableItem[] => {
  const items: TableItem[] = [];
  let index = 0;
  while (index < entries.length) {
    const date = entries[index]!.paymentDate;
    let end = index;
    while (end < entries.length && entries[end]!.paymentDate === date) end += 1;
    const day = entries.slice(index, end);
    const confirmed = day.filter((entry) => entry.status !== 'cancelled');
    items.push({
      kind: 'group',
      label: formatLongDateWithWeekday(date),
      aside: dayAside(confirmed.length, confirmed.reduce((sum, entry) => sum + entry.amount, 0), day.length - confirmed.length),
    });
    for (const entry of day) {
      const cancelled = entry.status === 'cancelled';
      const matricule = `${entry.studentMatricule?.trim() || 'Sans matricule'}${entry.studentDeleted ? ' · Élève supprimé' : ''}`;
      items.push({
        kind: 'row',
        state: cancelled ? 'cancelled' : 'normal',
        cells: {
          student: { text: entry.studentName, sub: matricule, bold: !cancelled },
          class: entry.className,
          method: METHOD_LABELS[entry.method],
          reference: display(entry.reference),
          receipt: display(entry.receiptNumber),
          status: cancelled
            ? { text: 'Annulé', sub: statusSub(entry), bold: true, keepInk: true }
            : 'Confirmé',
          amount: { text: formatAmount(entry.amount), bold: true },
        },
      });
    }
    index += day.length;
  }
  items.push({ kind: 'total', label: 'Total confirmé de la sélection', cells: { amount: formatAmount(grandTotal) } });
  return items;
};

const statusLabel = (payload: CashJournalPdfPayload): string => {
  if (payload.filters.status === 'cancelled') return 'Annulés';
  if (payload.filters.status === 'confirmed') return 'Confirmés';
  // Sans la permission payments.cancel, les annulés ne sont jamais dans le journal.
  return payload.cancelled.visible ? 'Tous' : 'Confirmés';
};

type Logger = { warn: (msg: string, meta?: Record<string, unknown>) => void };

/**
 * Journal de caisse : en-tête (période, année scolaire), filtres appliqués, bande de synthèse, tableau groupé par
 * jour avec total. Présentation seule : totaux et lignes viennent de `getCashJournal` (même source que l'écran).
 * Politique du visa `optional-off` : la case n'apparaît que si l'option d'export est cochée.
 */
export const renderCashJournal = async (
  branding: DocumentBranding,
  payload: CashJournalPdfPayload,
  options: { seals?: BulletinSeals | null; includeChiefBox?: boolean | null; issuedAt?: Date; logger?: Logger } = {}
): Promise<Uint8Array> => {
  const doc = await KitDocument.create({ branding, type: 'cash-journal', issuedAt: options.issuedAt, logger: options.logger });

  drawDocumentHeader(doc, {
    title: formatDateRange(payload.from, payload.to),
    subtitle: payload.schoolYearLabel ? `Année scolaire ${payload.schoolYearLabel}` : null,
  });

  drawContextBox(doc, [[
    { label: 'Classe', value: payload.filters.className ?? 'Toutes les classes', weight: 0.281 },
    { label: 'Mode de paiement', value: payload.filters.method ? METHOD_LABELS[payload.filters.method] : 'Tous les modes', weight: 0.285 },
    { label: 'Statut', value: statusLabel(payload), weight: 0.204 },
    { label: 'Édité par', value: payload.filters.editorName, weight: 0.23 },
  ]]);

  const strip: SummaryCell[] = [
    { label: 'Total confirmé', value: formatAmount(payload.totals.grandTotal), strong: true },
    { label: 'Espèces', value: formatAmount(payload.totals.cash) },
    { label: 'Mobile Money', value: formatAmount(payload.totals.mobile_money) },
    { label: 'Virement', value: formatAmount(payload.totals.bank_transfer) },
  ];
  if (payload.cancelled.visible) {
    strip.push({
      label: 'Annulés (exclus)',
      value: payload.cancelled.count > 0 ? `${payload.cancelled.count} · ${formatAmount(payload.cancelled.total)}` : '0',
    });
  }
  drawSummaryStrip(doc, strip);

  if (payload.entries.length === 0) {
    doc.note('Aucun paiement ne correspond aux filtres sélectionnés.', { size: 10 });
  } else {
    await drawDataTable(doc, { columns: COLUMNS, items: buildCashJournalItems(payload.entries, payload.totals.grandTotal), bodySize: 9 });
    if (payload.cancelled.visible) {
      doc.note('Les paiements annulés restent visibles dans le journal mais ne sont comptés dans aucun total.');
    }
  }

  await drawChiefBox(doc, { requested: options.includeChiefBox, seals: options.seals ?? null, city: branding.schoolMeta });
  return doc.save();
};
