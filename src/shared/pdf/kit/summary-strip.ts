import type { KitDocument } from './document.js';
import { display } from './formats.js';
import { CONTENT_W, KIT_PALETTE as C, MARGIN, TYPE } from './tokens.js';

export type SummaryCell = {
  label: string;
  value: string | null | undefined;
  /** Une seule cellule peut être mise en avant (valeur en gras, plus grande). */
  strong?: boolean;
};

const STRIP_H = 40;
const CELL_SIDE = 12;

/** Largeur de chaque cellule : proportionnelle à son contenu, somme exacte = largeur utile. */
export const stripCellWidths = (needs: number[], total: number): number[] => {
  const sum = needs.reduce((a, b) => a + b, 0);
  return needs.map((need) => (need * total) / sum);
};

/**
 * Bande de synthèse compacte (3 à 5 cellules, étiquette 7 pt, valeur 11-12 pt), une seule cellule en gras.
 * Une valeur trop large est réduite puis tronquée plutôt que de déborder sur la cellule voisine.
 */
export const drawSummaryStrip = (doc: KitDocument, cells: SummaryCell[]): void => {
  if (cells.length < 3 || cells.length > 5) throw new Error('SummaryStrip : 3 à 5 cellules attendues');
  if (cells.filter((cell) => cell.strong).length > 1) throw new Error('SummaryStrip : une seule cellule mise en avant');

  const valueOf = (cell: SummaryCell) => ({
    text: display(cell.value),
    font: cell.strong ? doc.fonts.bold : doc.fonts.regular,
    size: cell.strong ? TYPE.stripValueStrong : TYPE.stripValue,
  });
  const needs = cells.map((cell) => {
    const v = valueOf(cell);
    const labelW = doc.widthOf(doc.fonts.semibold, cell.label.toLocaleUpperCase('fr-FR'), TYPE.label);
    return Math.max(labelW, doc.widthOf(v.font, v.text, v.size)) + CELL_SIDE * 2;
  });
  const widths = stripCellWidths(needs, CONTENT_W);

  doc.ensureSpace(STRIP_H + 10);
  const top = doc.y;
  doc.box(MARGIN, top, CONTENT_W, STRIP_H, { fill: C.band, border: C.rule });
  let x = MARGIN;
  cells.forEach((cell, i) => {
    const w = widths[i]!;
    if (i > 0) doc.vLine(x, top + 8, top + STRIP_H - 8, C.rule);
    doc.caption(cell.label, x + CELL_SIDE, top + 15, 'left', w - CELL_SIDE * 2);
    const v = valueOf(cell);
    let size = v.size;
    while (size > 8 && doc.widthOf(v.font, v.text, size) > w - CELL_SIDE * 2) size -= 0.5;
    doc.text(doc.truncate(v.font, v.text, size, w - CELL_SIDE * 2), x + CELL_SIDE, top + 31, { font: v.font, size });
    x += w;
  });
  doc.y = top + STRIP_H + 12;
};
