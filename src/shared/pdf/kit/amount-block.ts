import type { KitDocument } from './document.js';
import { display } from './formats.js';
import { CONTENT_W, KIT_PALETTE as C, MARGIN, TYPE } from './tokens.js';

export type AmountBlockProps = {
  /** « Montant reçu ». */
  label: string;
  /** Montant déjà formaté (« 100 000 FCFA »). */
  amount: string;
  /** « Arrêté le présent reçu à la somme de » ; omis avec `words`. */
  wordsCaption?: string;
  /** Somme en lettres ; null/absente → colonne de droite omise. */
  words?: string | null;
  /** Lignes discrètes sous le montant (« Dont Alertes Parents : 3 000 FCFA »). */
  notes?: string[];
};

const PAD = 14;
const MAX_WORD_LINES = 3;

/**
 * Bloc d'un montant mis en avant : cadre noir, étiquette, montant en grand (police à empattement) et, à droite,
 * la somme en lettres. Le montant est réduit (jamais tronqué) s'il dépasse sa colonne.
 */
export const drawAmountBlock = (doc: KitDocument, props: AmountBlockProps): void => {
  const { fonts } = doc;
  const hasWords = Boolean(props.words);
  const leftW = hasWords ? CONTENT_W * 0.5 - PAD : CONTENT_W - PAD * 2;
  const rightX = MARGIN + CONTENT_W * 0.52;
  const rightW = CONTENT_W * 0.48 - PAD;

  const amount = display(props.amount);
  let size: number = TYPE.amount;
  while (size > 16 && doc.widthOf(fonts.serifBold, amount, size) > leftW) size -= 1;

  const wordLines = hasWords ? doc.wrap(fonts.italic, props.words!, 11, rightW, MAX_WORD_LINES) : [];
  const notes = props.notes ?? [];
  const leftHeight = 52 + size * 0.2 + notes.length * 12 + 14;
  const rightHeight = hasWords ? 30 + wordLines.length * 14 + 14 : 0;
  const height = Math.max(70, leftHeight, rightHeight);

  doc.ensureSpace(height + 10);
  const top = doc.y;
  doc.box(MARGIN, top, CONTENT_W, height, { border: C.ink, borderWidth: 1.4 });
  doc.caption(props.label, MARGIN + PAD, top + 19, 'left', leftW, 8);
  doc.text(amount, MARGIN + PAD, top + 19 + size + 8, { font: fonts.serifBold, size });
  notes.forEach((note, i) => {
    doc.text(doc.truncate(fonts.regular, note, 9, leftW), MARGIN + PAD, top + 19 + size + 24 + i * 12, { font: fonts.regular, size: 9, color: C.muted });
  });
  if (hasWords) {
    doc.text(doc.truncate(fonts.regular, props.wordsCaption ?? '', 9, rightW), rightX, top + 22, { font: fonts.regular, size: 9, color: C.muted, align: 'right', width: rightW });
    wordLines.forEach((line, i) => doc.text(line, rightX, top + 40 + i * 14, { font: fonts.italic, size: 11, align: 'right', width: rightW }));
  }
  doc.y = top + height + 8;
};

/** Ligne de découpe en tirets, avec « Découper ici » à droite (deux exemplaires sur la même page). */
export const drawCutLine = (doc: KitDocument, label = 'Découper ici'): void => {
  doc.ensureSpace(34);
  doc.y += 16;
  doc.text(label, MARGIN, doc.y, { font: doc.fonts.regular, size: 8, color: C.faint, align: 'right', width: CONTENT_W });
  doc.y += 6;
  doc.hLine(doc.y, 0.8, C.faint, MARGIN, MARGIN + CONTENT_W, [4, 4]);
  doc.y += 16;
};
