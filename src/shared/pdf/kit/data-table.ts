import type { PDFFont, RGB } from 'pdf-lib';

import type { KitDocument } from './document.js';
import { display } from './formats.js';
import { CONTENT_BOTTOM_TOP, CONTENT_W, KIT_PALETTE as C, MARGIN } from './tokens.js';

export type TableColumn = {
  key: string;
  header: string;
  align?: 'left' | 'right';
  /** Part de l'espace restant (colonnes qui peuvent s'élargir et passer à la ligne). Défaut 1. */
  weight?: number;
  /** Jamais de retour à la ligne : la colonne garde au moins la largeur de son contenu (montants, références). */
  nowrap?: boolean;
  /** Colonne de montants : le montant est barré sur une ligne annulée. */
  kind?: 'amount';
  /** Nombre de lignes maximum avant « … » (colonnes qui passent à la ligne). Défaut 2. */
  maxLines?: number;
  /** Largeur minimale d'une colonne qui passe à la ligne. Défaut 56 pt. */
  minWidth?: number;
};

export type TableCellContent =
  | string
  | {
      text: string;
      /** Seconde ligne discrète sous la valeur (matricule, « par X · date »). */
      sub?: string;
      bold?: boolean;
      /** Reste en encre même sur une ligne annulée (statut « Annulé »). */
      keepInk?: boolean;
    };

export type TableItem =
  | { kind: 'row'; cells: Record<string, TableCellContent>; state?: 'normal' | 'cancelled' }
  | { kind: 'group'; label: string; aside?: string }
  | { kind: 'total'; label: string; cells: Record<string, TableCellContent> };

export type DataTableProps = {
  columns: TableColumn[];
  items: TableItem[];
  /** Taille du texte (pt) : 10 par défaut ; 9 pour les tableaux denses (journal de caisse). */
  bodySize?: number;
};

const HEADER_H = 22;
const GROUP_H = 24;
const TOTAL_H = 26;
const MIN_ROW_H = 24;
const PAD = 6;
const SUB_LINES = 2;
const YIELD_EVERY = 25;

const textOf = (cell: TableCellContent | undefined): string => display(typeof cell === 'string' ? cell : cell?.text);
const subOf = (cell: TableCellContent | undefined): string | null => (typeof cell === 'object' && cell.sub ? cell.sub : null);
const boldOf = (cell: TableCellContent | undefined): boolean => typeof cell === 'object' && cell.bold === true;

type WidthInput = {
  /** Jamais de retour à la ligne (le texte long est tronqué avec « … »). */
  nowrap: boolean;
  /** Jamais réduite sous son contenu : montants (un montant tronqué serait faux). */
  fixed?: boolean;
  weight: number;
  natural: number;
  min: number;
};

/**
 * Largeurs des colonnes (points). La somme vaut TOUJOURS la largeur utile : le tableau ne dépasse jamais les marges.
 * Chaque colonne reçoit d'abord son contenu ; l'espace restant va aux colonnes qui peuvent s'élargir.
 * En cas de manque de place on réduit, dans l'ordre : les colonnes qui passent à la ligne, puis les colonnes sans
 * retour à la ligne (texte tronqué par « … »), jamais les montants ; si cela ne suffit toujours pas,
 * tout est ramené proportionnellement à la largeur utile.
 */
export const computeColumnWidths = (columns: WidthInput[], total: number): number[] => {
  const widths = columns.map((c) => Math.max(c.natural, c.min));
  const sum = widths.reduce((a, b) => a + b, 0);
  if (sum <= total) {
    const weights = columns.map((c) => (c.nowrap ? 0 : c.weight));
    const weightSum = weights.reduce((a, b) => a + b, 0);
    const extra = total - sum;
    return widths.map((w, i) => w + (weightSum > 0 ? (extra * weights[i]!) / weightSum : extra / columns.length));
  }

  let over = sum - total;
  const shrinkPhase = (eligible: (c: WidthInput) => boolean): void => {
    if (over <= 0) return;
    const room = columns.map((c, i) => (eligible(c) ? Math.max(0, widths[i]! - c.min) : 0));
    const roomSum = room.reduce((a, b) => a + b, 0);
    if (roomSum === 0) return;
    const taken = Math.min(over, roomSum);
    room.forEach((r, i) => {
      widths[i]! -= (taken * r) / roomSum;
    });
    over -= taken;
  };
  shrinkPhase((c) => !c.nowrap && !c.fixed);
  shrinkPhase((c) => c.nowrap && !c.fixed);
  if (over > 0.001) {
    const factor = total / widths.reduce((a, b) => a + b, 0);
    return widths.map((w) => w * factor);
  }
  return widths;
};

type Style = { font: PDFFont; color: RGB };

/**
 * Tableau de données : bande d'en-tête grise répétée sur chaque page, filets fins, montants alignés à droite,
 * lignes de groupe (répétées avec « (suite) » après un saut de page), ligne de total avec filet noir,
 * lignes annulées grisées avec montant barré. Une ligne n'est jamais coupée entre deux pages.
 * Asynchrone : rend la main à la boucle d'événements toutes les 25 lignes (le rendu tourne dans l'API).
 */
export const drawDataTable = async (doc: KitDocument, props: DataTableProps): Promise<void> => {
  const { columns, items } = props;
  const { fonts } = doc;
  const BODY = props.bodySize ?? 10;
  const SUB_SIZE = Math.max(7, BODY - 2);
  const LINE_H = BODY + 1;
  const fontFor = (bold: boolean): PDFFont => (bold ? fonts.bold : fonts.regular);

  // Contenu de chaque colonne → largeurs.
  const natural = columns.map((col, colIndex) => {
    let widest = doc.widthOf(fonts.semibold, col.header.toLocaleUpperCase('fr-FR'), 7);
    for (const item of items) {
      if (item.kind === 'group') continue;
      // Le libellé d'une ligne de total s'étend sur les colonnes qui précèdent la première valeur : quand
      // c'est la première colonne seule, elle doit pouvoir l'afficher en entier.
      if (item.kind === 'total' && colIndex === 0) {
        const firstValue = columns.findIndex((c, i) => i > 0 && item.cells[c.key] !== undefined);
        if (firstValue === 1) widest = Math.max(widest, doc.widthOf(fonts.bold, item.label, BODY));
      }
      const cell = item.cells[col.key];
      if (cell === undefined) continue;
      widest = Math.max(widest, doc.widthOf(boldOf(cell) || col.kind === 'amount' ? fonts.bold : fonts.regular, textOf(cell), BODY));
    }
    return widest + PAD * 2;
  });
  const widths = computeColumnWidths(
    columns.map((col, i) => ({ nowrap: col.nowrap === true || col.kind === 'amount', fixed: col.kind === 'amount', weight: col.weight ?? 1, natural: natural[i]!, min: col.minWidth ?? Math.min(col.nowrap || col.kind === 'amount' ? 40 : 90, natural[i]!) })),
    CONTENT_W
  );
  const xs: number[] = [];
  let cursor = MARGIN;
  for (const w of widths) {
    xs.push(cursor);
    cursor += w;
  }

  const cellStyle = (cell: TableCellContent | undefined, col: TableColumn, cancelled: boolean): Style => {
    const keepInk = typeof cell === 'object' && cell.keepInk === true;
    return {
      font: fontFor(boldOf(cell) || col.kind === 'amount'),
      color: cancelled && !keepInk ? C.faint : C.ink,
    };
  };

  /** Lignes de texte par cellule (retour à la ligne puis troncature) ; hauteur de la ligne. */
  const measureRow = (cells: Record<string, TableCellContent>, cancelled: boolean): { lines: string[][]; subs: string[][]; height: number } => {
    const lines = columns.map((col, i) => {
      const style = cellStyle(cells[col.key], col, cancelled);
      const wraps = !(col.nowrap || col.kind === 'amount');
      return doc.wrap(style.font, textOf(cells[col.key]), BODY, widths[i]! - PAD * 2, wraps ? (col.maxLines ?? 2) : 1);
    });
    const subs = columns.map((col, i) => {
      const sub = subOf(cells[col.key]);
      return sub ? doc.wrap(fonts.regular, sub, SUB_SIZE, widths[i]! - PAD * 2, SUB_LINES) : [];
    });
    const tallest = Math.max(...columns.map((_, i) => lines[i]!.length * LINE_H + subs[i]!.length * (SUB_SIZE + 1)));
    return { lines, subs, height: Math.max(MIN_ROW_H, tallest + 13) };
  };

  const drawHeader = (): void => {
    const top = doc.y;
    doc.box(MARGIN, top, CONTENT_W, HEADER_H, { fill: C.band });
    columns.forEach((col, i) => doc.caption(col.header, xs[i]! + PAD, top + 14, col.align ?? 'left', widths[i]! - PAD * 2));
    doc.y = top + HEADER_H;
  };

  const drawGroup = (label: string, aside?: string): void => {
    const top = doc.y;
    doc.box(MARGIN, top, CONTENT_W, GROUP_H, { fill: C.bandLight });
    const asideText = aside ?? '';
    const asideW = asideText ? Math.min(doc.widthOf(fonts.regular, asideText, 9), CONTENT_W * 0.6) : 0;
    doc.text(doc.truncate(fonts.bold, label, BODY + 0.5, CONTENT_W - PAD * 2 - asideW - 12), MARGIN + PAD, top + 16, { font: fonts.bold, size: BODY + 0.5 });
    if (asideText) {
      doc.text(doc.truncate(fonts.regular, asideText, 9, asideW), MARGIN + PAD, top + 16, { font: fonts.regular, size: 9, color: C.muted, align: 'right', width: CONTENT_W - PAD * 2 });
    }
    doc.hLine(top + GROUP_H, 0.5, C.rule);
    doc.y = top + GROUP_H;
  };

  const drawCells = (cells: Record<string, TableCellContent>, top: number, height: number, cancelled: boolean, measured: ReturnType<typeof measureRow>): void => {
    columns.forEach((col, i) => {
      const cell = cells[col.key];
      if (cell === undefined) return;
      const style = cellStyle(cell, col, cancelled);
      const cellLines = measured.lines[i]!;
      const subLines = measured.subs[i]!;
      const blockH = cellLines.length * LINE_H + subLines.length * (SUB_SIZE + 1);
      let baseline = top + (height - blockH) / 2 + LINE_H - 2.5;
      for (const line of cellLines) {
        doc.text(line, xs[i]! + PAD, baseline, {
          font: style.font, size: BODY, color: style.color, align: col.align ?? 'left', width: widths[i]! - PAD * 2,
          strike: cancelled && col.kind === 'amount' && line !== '' && line !== '—',
        });
        baseline += LINE_H;
      }
      for (const line of subLines) {
        doc.text(line, xs[i]! + PAD, baseline - 1, { font: fonts.regular, size: SUB_SIZE, color: C.faint, align: col.align ?? 'left', width: widths[i]! - PAD * 2 });
        baseline += SUB_SIZE + 1;
      }
    });
  };

  // Hauteur du premier élément de contenu, pour ne pas laisser l'en-tête seul en bas de page.
  const firstHeight = (): number => {
    const first = items[0];
    if (!first) return 0;
    if (first.kind === 'group') {
      const next = items[1];
      return GROUP_H + (next && next.kind === 'row' ? measureRow(next.cells, next.state === 'cancelled').height : 0);
    }
    return first.kind === 'total' ? TOTAL_H : measureRow(first.cells, first.state === 'cancelled').height;
  };

  doc.ensureSpace(HEADER_H + firstHeight());
  drawHeader();

  let currentGroup: string | null = null;
  for (const [index, item] of items.entries()) {
    if (index > 0 && index % YIELD_EVERY === 0) await new Promise<void>((resolve) => setImmediate(resolve));

    if (item.kind === 'group') {
      const next = items[index + 1];
      const keep = GROUP_H + (next && next.kind === 'row' ? measureRow(next.cells, next.state === 'cancelled').height : 0);
      if (doc.y + keep > CONTENT_BOTTOM_TOP) {
        doc.newPage();
        drawHeader();
      }
      drawGroup(item.label, item.aside);
      currentGroup = item.label;
      continue;
    }

    if (item.kind === 'total') {
      if (doc.y + TOTAL_H > CONTENT_BOTTOM_TOP) {
        doc.newPage();
        drawHeader();
      }
      const top = doc.y;
      doc.box(MARGIN, top, CONTENT_W, TOTAL_H, { fill: C.band });
      doc.hLine(top, 1.2, C.black);
      doc.hLine(top + TOTAL_H, 1.6, C.black);
      // Le libellé s'étend jusqu'à la première colonne qui porte une valeur de total.
      const firstValue = columns.findIndex((col, i) => i > 0 && item.cells[col.key] !== undefined);
      const labelW = (firstValue === -1 ? CONTENT_W : xs[firstValue]! - MARGIN) - PAD * 2;
      doc.text(doc.truncate(fonts.bold, item.label, BODY, labelW), MARGIN + PAD, top + 17, { font: fonts.bold, size: BODY });
      columns.forEach((col, i) => {
        const cell = item.cells[col.key];
        if (cell === undefined || i === 0) return;
        doc.text(doc.truncate(fonts.bold, textOf(cell), BODY, widths[i]! - PAD * 2), xs[i]! + PAD, top + 17, {
          font: fonts.bold, size: BODY, align: col.align ?? 'left', width: widths[i]! - PAD * 2,
        });
      });
      doc.y = top + TOTAL_H;
      continue;
    }

    const cancelled = item.state === 'cancelled';
    const measured = measureRow(item.cells, cancelled);
    // La dernière ligne reste avec la ligne de total : jamais de total seul sous un en-tête répété.
    const keepWithTotal = items[index + 1]?.kind === 'total' ? TOTAL_H : 0;
    if (doc.y + measured.height + keepWithTotal > CONTENT_BOTTOM_TOP) {
      doc.newPage();
      drawHeader();
      if (currentGroup) drawGroup(`${currentGroup} (suite)`);
    }
    const top = doc.y;
    if (cancelled) doc.box(MARGIN, top, CONTENT_W, measured.height, { fill: C.bandLight });
    drawCells(item.cells, top, measured.height, cancelled, measured);
    doc.hLine(top + measured.height, 0.5, C.rule);
    doc.y = top + measured.height;
  }
  doc.y += 6;
};
