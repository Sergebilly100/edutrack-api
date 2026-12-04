import { formatFcfa } from '../../shared/pdf/format.js';

/**
 * Détection des doublons de paiement. Un même versement peut être saisi deux fois :
 * à la confirmation d'inscription, puis par la saisie rapide ou un import Excel.
 *
 * Deux niveaux :
 * - `blocked`  : doublon certain (référence déjà utilisée), toujours refusé ;
 * - `probable` : paiement ressemblant, accepté seulement après confirmation explicite.
 */

/** Écart de dates (en jours) sous lequel un même montant pour le même élève est signalé. */
export const PAYMENT_DUPLICATE_WINDOW_DAYS = 7;

export type PaymentDuplicateCandidate = {
  id: string;
  student_id: string;
  school_year_id: string;
  amount: string | number;
  /** Versement total quand le paiement d'inscription réglait aussi les alertes parents. */
  total_amount: string | number | null;
  payment_date: string;
  receipt_number: string;
  source: string;
  provider_reference: string | null;
  school_receipt_reference: string | null;
  /** Même élève, même année, même montant, dates proches. */
  similar: boolean;
};

export type PaymentDuplicateInput = {
  studentId: string;
  schoolYearId: string;
  providerReference?: string;
  schoolReceiptReference?: string;
};

export type PaymentReferenceField = 'providerReference' | 'schoolReceiptReference';

export type PaymentDuplicate = {
  level: 'blocked' | 'probable';
  /** Champ saisi en cause ; absent quand seuls le montant et la date se ressemblent. */
  field?: PaymentReferenceField;
  reference?: string;
  sameStudent: boolean;
  payment: PaymentDuplicateCandidate;
};

export const normalizePaymentReference = (reference: string | null | undefined): string =>
  (reference ?? '').trim().toLowerCase();

export const classifyPaymentDuplicate = (
  input: PaymentDuplicateInput,
  candidates: PaymentDuplicateCandidate[]
): PaymentDuplicate | null => {
  const entered = (['schoolReceiptReference', 'providerReference'] as const)
    .map((field) => ({ field, value: input[field]?.trim() ?? '' }))
    .filter((item) => item.value);

  const matching = (candidate: PaymentDuplicateCandidate) => entered.find((item) => {
    const value = normalizePaymentReference(item.value);
    return value === normalizePaymentReference(candidate.provider_reference)
      || value === normalizePaymentReference(candidate.school_receipt_reference);
  });

  // Certain : référence de transaction déjà utilisée (audit F-T7-17), ou toute référence déjà portée
  // par un paiement du même élève, quelle que soit la case où elle avait été recopiée.
  for (const candidate of candidates) {
    const sameStudent = candidate.student_id === input.studentId;
    const providerReused = normalizePaymentReference(input.providerReference) !== ''
      && normalizePaymentReference(input.providerReference) === normalizePaymentReference(candidate.provider_reference);
    if (providerReused) {
      return { level: 'blocked', field: 'providerReference', reference: input.providerReference!.trim(), sameStudent, payment: candidate };
    }
    const match = sameStudent ? matching(candidate) : undefined;
    if (match) return { level: 'blocked', field: match.field, reference: match.value, sameStudent, payment: candidate };
  }

  // Probable : un reçu partagé avec un autre élève (fratrie réglée en une fois, par exemple)…
  for (const candidate of candidates) {
    if (candidate.student_id === input.studentId || candidate.school_year_id !== input.schoolYearId) continue;
    const match = matching(candidate);
    if (match) return { level: 'probable', field: match.field, reference: match.value, sameStudent: false, payment: candidate };
  }
  // … ou le même montant pour le même élève à quelques jours d'écart.
  const similar = candidates.find((candidate) => candidate.similar);
  return similar ? { level: 'probable', sameStudent: true, payment: similar } : null;
};

const SOURCE_LABELS: Record<string, string> = {
  cashier_manual: 'saisi à la caisse',
  in_app_button: 'payé en ligne',
  bulk_import: 'importé depuis Excel',
  migration_import: 'repris à la mise en route',
};

const frenchDate = (value: string): string => value.slice(0, 10).split('-').reverse().join('/');

export const describeExistingPayment = (payment: PaymentDuplicateCandidate): string => {
  const amount = Number(payment.amount);
  const total = payment.total_amount === null ? amount : Number(payment.total_amount);
  const amountLabel = total !== amount
    ? `${formatFcfa(amount)} de scolarité sur un versement de ${formatFcfa(total)}`
    : formatFcfa(amount);
  return `reçu ${payment.receipt_number}, ${amountLabel}, le ${frenchDate(payment.payment_date)}, ${SOURCE_LABELS[payment.source] ?? 'enregistré'}`;
};

export const paymentDuplicateMessage = (duplicate: PaymentDuplicate): string => {
  const existing = describeExistingPayment(duplicate.payment);
  if (duplicate.level === 'blocked') {
    const owner = duplicate.sameStudent ? 'pour cet élève' : 'pour un autre élève';
    return `Ce paiement est déjà dans le système ${owner} : la référence « ${duplicate.reference} » correspond à un paiement confirmé (${existing}). Il n’a pas été enregistré une seconde fois.`;
  }
  if (!duplicate.sameStudent) {
    return `La référence « ${duplicate.reference} » figure déjà sur le paiement d’un autre élève (${existing}). Confirmez seulement si ce reçu règle bien les deux élèves.`;
  }
  return `Un paiement similaire est déjà dans le système pour cet élève (${existing}). Confirmez seulement s’il s’agit d’un second versement.`;
};

export type PaymentDuplicateContext = {
  field: PaymentReferenceField | null;
  existingPayment: { receiptNumber: string; amount: number; paymentDate: string; source: string };
};

export const paymentDuplicateContext = (duplicate: PaymentDuplicate): PaymentDuplicateContext => ({
  field: duplicate.field ?? null,
  existingPayment: {
    receiptNumber: duplicate.payment.receipt_number,
    amount: Number(duplicate.payment.amount),
    paymentDate: duplicate.payment.payment_date.slice(0, 10),
    source: duplicate.payment.source,
  },
});
