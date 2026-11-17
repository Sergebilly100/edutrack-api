import type { DocumentBranding } from '../builder.js';
import {
  KitDocument,
  drawAmountBlock,
  drawContextBox,
  drawCutLine,
  drawDocumentHeader,
  drawSummaryStrip,
  display,
  formatAmount,
  formatLongDate,
} from '../kit/index.js';
import { CONTENT_BOTTOM_TOP } from '../kit/tokens.js';
import { formatPaymentMoment, formatReceiptNumber } from '../../utils/receipt-format.js';
import { amountInWordsFcfa } from '../../utils/amount-in-words.js';

export type TuitionReceiptPayload = {
  receiptNumber: string;
  studentName: string;
  /** Matricule de l'élève (« — » si absent). */
  studentMatricule: string | null;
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
  /** Reste dû à la date du reçu (conservé pour compatibilité ; le reçu affiche le reste APRÈS ce paiement). */
  remainingDue: number;
  /** Total dû, remises déduites (même règle que le détail financier de l'élève). */
  totalDue: number;
  /** Cumul versé après ce paiement et reste à payer après ce paiement (mêmes valeurs que le relevé de compte). */
  cumulativePaidAfterPayment: number | null;
  remainingAfterPayment: number | null;
  subscriptionLines: Array<{ label: string; amount: number }>;
};

const METHOD_LABELS: Record<TuitionReceiptPayload['method'], string> = {
  mobile_money: 'Mobile Money',
  cash: 'Espèces',
  bank_transfer: 'Virement bancaire',
};

const COPIES = ['Exemplaire famille', 'Exemplaire école'] as const;
const MENTION = 'Ce reçu numérique atteste l’enregistrement du paiement dans IvoirEdu. Il ne nécessite ni signature ni cachet.';
/** Au-delà, les lignes annexes sont tronquées : un exemplaire doit tenir dans une demi-page. */
const MAX_NOTES = 3;

type Logger = { warn: (msg: string, meta?: Record<string, unknown>) => void };

const paymentDateLabel = (payload: TuitionReceiptPayload): string => {
  const moment = formatPaymentMoment({ paymentDate: payload.paymentDate, paidAt: payload.paidAt });
  const date = formatLongDate(payload.paymentDate);
  return moment.time && date !== '—' ? `${date} à ${moment.time}` : date;
};

const drawCopy = (doc: KitDocument, payload: TuitionReceiptPayload, copyLabel: string): void => {
  // Numéro affiché tel qu'émis ; sans numéro, le libellé de l'application (jamais « N° » devant un libellé).
  const receiptNumber = payload.receiptNumber?.trim();
  drawDocumentHeader(doc, { title: receiptNumber ? `N° ${formatReceiptNumber(receiptNumber)}` : formatReceiptNumber(null), subtitle: copyLabel });

  drawContextBox(doc, [
    [
      { label: 'Élève', value: payload.studentName, large: true, weight: 0.566 },
      { label: 'Matricule', value: payload.studentMatricule, weight: 0.244 },
      { label: 'Classe', value: payload.className, weight: 0.19 },
    ],
    [
      { label: 'Année scolaire', value: payload.schoolYearLabel, weight: 0.281 },
      { label: 'Date du paiement', value: paymentDateLabel(payload), weight: 0.285 },
      { label: 'Mode', value: METHOD_LABELS[payload.method], weight: 0.244 },
      { label: 'Référence école', value: payload.schoolReceiptReference, weight: 0.19 },
    ],
  ]);

  const words = amountInWordsFcfa(payload.amount);
  drawAmountBlock(doc, {
    label: 'Montant reçu',
    amount: formatAmount(payload.amount),
    wordsCaption: 'Arrêté le présent reçu à la somme de',
    words,
    notes: payload.subscriptionLines.slice(0, MAX_NOTES).map((line) => `Dont ${display(line.label)} : ${formatAmount(line.amount)}`),
  });

  drawSummaryStrip(doc, [
    { label: 'Total dû', value: formatAmount(payload.totalDue) },
    { label: 'Cumul versé après ce paiement', value: formatAmount(payload.cumulativePaidAfterPayment) },
    { label: 'Reste à payer', value: formatAmount(payload.remainingAfterPayment), strong: true },
  ]);
  doc.note(MENTION, { italic: true });
};

/**
 * Reçu de paiement : deux exemplaires (famille et école) sur la même page A4, séparés par une ligne de découpe.
 * Présentation seule : toutes les valeurs viennent du payload (aucun calcul ici). Politique du visa : `none`.
 * Si les deux exemplaires ne tenaient pas sur une page (cas extrême), le second passe sur une page à part.
 */
export const renderTuitionReceipt = async (
  branding: DocumentBranding,
  payload: TuitionReceiptPayload,
  options: { issuedAt?: Date; logger?: Logger } = {}
): Promise<Uint8Array> => {
  const doc = await KitDocument.create({ branding, type: 'tuition-receipt', issuedAt: options.issuedAt, logger: options.logger });

  const start = doc.y;
  drawCopy(doc, payload, COPIES[0]);
  const copyHeight = doc.y - start;

  // Le second exemplaire doit tenir avec la ligne de découpe ; sinon page à part (jamais d'exemplaire coupé).
  if (doc.y + 46 + copyHeight > CONTENT_BOTTOM_TOP) {
    doc.startBlankPage();
  } else {
    drawCutLine(doc);
  }
  drawCopy(doc, payload, COPIES[1]);
  return doc.save();
};
