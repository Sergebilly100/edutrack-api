import type { KitDocument } from './document.js';
import { display } from './formats.js';
import { CELL_PAD, CONTENT_W, KIT_PALETTE as C, LINE_H, MARGIN, TYPE } from './tokens.js';

export type ContextCell = {
  label: string;
  value: string | null | undefined;
  /** Valeur en grand, police à empattement (nom de l'élève, par exemple). */
  large?: boolean;
  /** Largeur relative dans la rangée (défaut 1). */
  weight?: number;
};

const SIDE_PAD = CELL_PAD * 2;
const COLUMN_GAP = 8;

type PlacedRow = { x: number[]; w: number[]; lines: string[][]; sizes: number[]; height: number };

/**
 * Cadre fin avec grille étiquette / valeur ; nombre de rangées variable, valeurs longues sur 2 lignes
 * maximum (puis tronquées avec « … »). Le cadre n'est jamais coupé entre deux pages.
 */
export const drawContextBox = (doc: KitDocument, rows: ContextCell[][]): void => {
  const inner = CONTENT_W - SIDE_PAD * 2;
  const placed: PlacedRow[] = rows.map((cells) => {
    const totalWeight = cells.reduce((sum, cell) => sum + (cell.weight ?? 1), 0);
    const x: number[] = [];
    const w: number[] = [];
    let cursor = MARGIN + SIDE_PAD;
    for (const cell of cells) {
      const width = (inner * (cell.weight ?? 1)) / totalWeight;
      x.push(cursor);
      w.push(width - COLUMN_GAP);
      cursor += width;
    }
    const sizes: number[] = [];
    const lines = cells.map((cell, i) => {
      const value = display(cell.value);
      if (cell.large) {
        let size = 15;
        while (size > 10.5 && doc.widthOf(doc.fonts.serifBold, value, size) > w[i]!) size -= 0.5;
        sizes.push(size);
        return doc.wrap(doc.fonts.serifBold, value, size, w[i]!, 2);
      }
      sizes.push(TYPE.body);
      return doc.wrap(doc.fonts.semibold, value, TYPE.body, w[i]!, 2);
    });
    const deepest = Math.max(...lines.map((l, i) => 17 + (cells[i]!.large ? 19 : 17) + (l.length - 1) * (cells[i]!.large ? sizes[i]! + 1 : LINE_H)));
    return { x, w, lines, sizes, height: deepest + 12 };
  });

  const boxHeight = placed.reduce((sum, row) => sum + row.height, 0);
  doc.ensureSpace(boxHeight + 10);
  const top = doc.y;
  doc.box(MARGIN, top, CONTENT_W, boxHeight, { border: C.muted });

  let rowTop = top;
  placed.forEach((row, rowIndex) => {
    if (rowIndex > 0) doc.hLine(rowTop, 0.6, C.rule, MARGIN + SIDE_PAD, MARGIN + CONTENT_W - SIDE_PAD);
    rows[rowIndex]!.forEach((cell, i) => {
      doc.caption(cell.label, row.x[i]!, rowTop + 17, 'left', row.w[i]!);
      const font = cell.large ? doc.fonts.serifBold : doc.fonts.semibold;
      const step = cell.large ? row.sizes[i]! + 1 : LINE_H;
      row.lines[i]!.forEach((line, n) =>
        doc.text(line, row.x[i]!, rowTop + (cell.large ? 36 : 34) + n * step, { font, size: row.sizes[i]! })
      );
    });
    rowTop += row.height;
  });
  doc.y = top + boxHeight + 10;
};
