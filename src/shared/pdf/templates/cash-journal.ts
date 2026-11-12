import { PdfBuilder, type DocumentBranding } from '../builder.js';
import { formatFcfa } from '../format.js';

export type CashJournalPdfPayload = {
  from?: string;
  to?: string;
  entries: Array<{
    paymentDate: string;
    studentName: string;
    className: string;
    amount: number;
    method: 'cash' | 'mobile_money' | 'bank_transfer';
    reference: string;
    status: string;
    cancelledBy?: string | null;
    cancelledAt?: string | null;
    cancellationReason?: string | null;
  }>;
  totals: { cash: number; mobile_money: number; bank_transfer: number; grandTotal: number };
};

const methodLabel = (method: CashJournalPdfPayload['entries'][number]['method']): string => ({
  cash: 'Espèces', mobile_money: 'Mobile Money', bank_transfer: 'Virement',
})[method];

export const renderCashJournal = async (
  branding: DocumentBranding,
  payload: CashJournalPdfPayload
): Promise<Uint8Array> => {
  const coverage = payload.from || payload.to
    ? `Période du ${payload.from ?? 'début'} au ${payload.to ?? 'jour'}`
    : 'Toutes les dates';
  const builder = await PdfBuilder.create(branding, { title: 'Journal de caisse', subtitle: coverage });
  builder.kpiRow([
    { label: 'Espèces', value: formatFcfa(payload.totals.cash) },
    { label: 'Mobile Money', value: formatFcfa(payload.totals.mobile_money) },
    { label: 'Virements', value: formatFcfa(payload.totals.bank_transfer) },
    { label: 'Total encaissé', value: formatFcfa(payload.totals.grandTotal), accent: builder.t.color.success },
  ]);
  builder.space(10);
  if (payload.entries.length === 0) {
    builder.paragraph('Aucun paiement ne correspond aux filtres sélectionnés.');
  } else {
    await builder.table({
      title: 'Transactions',
      columns: [
        { header: 'Date', width: 62 },
        { header: 'Élève', width: 112 },
        { header: 'Classe', width: 64 },
        { header: 'Montant', width: 82, align: 'right' },
        { header: 'Mode', width: 78 },
        { header: 'Référence', width: 77 },
        { header: 'Statut', width: 66 },
      ],
      rows: payload.entries.map((entry) => [
        { text: entry.paymentDate },
        { text: entry.studentName },
        { text: entry.className },
        { text: entry.status === 'cancelled' ? `${formatFcfa(entry.amount)} (annulé)` : formatFcfa(entry.amount), color: entry.status === 'cancelled' ? builder.t.color.danger : undefined },
        { text: methodLabel(entry.method) },
        { text: entry.reference },
        { text: entry.status === 'cancelled' ? 'Annulé' : 'Confirmé', color: entry.status === 'cancelled' ? builder.t.color.danger : undefined },
      ]),
    });
    const cancelled = payload.entries.filter((entry) => entry.status === 'cancelled');
    if (cancelled.length > 0) {
      builder.space(8);
      builder.paragraph(`Paiements annulés (exclus du total) : ${cancelled.length}`);
      for (const entry of cancelled) {
        const when = entry.cancelledAt ? entry.cancelledAt.slice(0, 16).replace('T', ' ') : 'date inconnue';
        const reason = entry.cancellationReason ? ` — Motif : ${entry.cancellationReason}` : '';
        builder.paragraph(`${entry.studentName} · ${formatFcfa(entry.amount)} · annulé par ${entry.cancelledBy ?? 'inconnu'} le ${when}${reason}`);
      }
    }
  }
  builder.totalBanner('Total confirmé', formatFcfa(payload.totals.grandTotal));
  return builder.save();
};
