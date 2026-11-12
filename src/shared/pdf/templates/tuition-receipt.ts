import { PdfBuilder, type DocumentBranding } from '../builder.js';
import { formatPaymentMoment, formatReceiptNumber } from '../../utils/receipt-format.js';
import { formatFcfa } from '../format.js';

export type TuitionReceiptPayload = {
  receiptNumber: string;
  studentName: string;
  className: string;
  schoolYearLabel: string;
  amount: number;
  currency: string;
  method: 'mobile_money' | 'cash' | 'bank_transfer';
  /** Date du paiement (AAAA-MM-JJ) et heure réelle si connue : la date du reçu est celle du paiement, pas celle de la création. */
  paymentDate: string;
  paidAt: string | null;
  createdAt: string;
  schoolReceiptReference: string | null;
  remainingDue: number;
  subscriptionLines: Array<{ label: string; amount: number }>;
};

const METHOD_LABELS: Record<TuitionReceiptPayload['method'], string> = {
  mobile_money: 'Mobile Money',
  cash: 'Espèces',
  bank_transfer: 'Virement bancaire',
};

export const renderTuitionReceipt = async (
  branding: DocumentBranding,
  payload: TuitionReceiptPayload
): Promise<Uint8Array> => {
  const builder = await PdfBuilder.create(branding, {
    title: 'Reçu de paiement',
    subtitle: `N° ${formatReceiptNumber(payload.receiptNumber)}`,
  });

  builder.definitionList([
    { label: 'Élève', value: payload.studentName },
    { label: 'Classe', value: payload.className },
    { label: 'Année scolaire', value: payload.schoolYearLabel },
    { label: 'Date', value: formatPaymentMoment({ paymentDate: payload.paymentDate, paidAt: payload.paidAt }).text },
    { label: 'Mode', value: METHOD_LABELS[payload.method] },
    { label: 'Référence école', value: payload.schoolReceiptReference ?? '-' },
  ]);
  builder.space(12);
  builder.totalBanner('Montant reçu', formatFcfa(payload.amount));

  if (payload.subscriptionLines.length > 0) {
    await builder.table({
      title: 'Détail des frais annexes inclus',
      columns: [
        { header: 'Libellé', width: 350 },
        { header: 'Montant', width: 161, align: 'right' },
      ],
      rows: payload.subscriptionLines.map((line) => [
        { text: line.label, font: builder.f.medium },
        { text: formatFcfa(line.amount), font: builder.f.semibold },
      ]),
    });
    builder.space(8);
  }

  builder.kpiRow([
    { label: 'Reste dû cumulé', value: formatFcfa(payload.remainingDue) },
    { label: 'Devise', value: payload.currency },
  ]);
  builder.space(12);
  builder.paragraph(
    'Ce reçu numérique atteste l’enregistrement du paiement dans IvoirEdu. Il ne nécessite ni signature ni cachet.'
  );
  return builder.save();
};

