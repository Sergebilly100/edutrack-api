import { PDFDocument, type PDFFont, type PDFImage, type PDFPage, type RGB } from 'pdf-lib';

import type { DocumentBranding } from '../builder.js';
import { embedBulletinFonts, type BulletinFonts } from '../fonts.js';

import { formatLongDate } from './formats.js';
import { drawDocumentFooters } from './footer.js';
import { drawContinuationHeader } from './header.js';
import { embedImageSafe } from './images.js';
import { documentPolicies, type DocumentPolicy, type DocumentType } from './policies.js';
import { CONTENT_BOTTOM_TOP, CONTENT_W, KIT_CREATOR, KIT_LANGUAGE, KIT_PALETTE, MARGIN, PAGE } from './tokens.js';

type Logger = { warn: (msg: string, meta?: Record<string, unknown>) => void };

export type KitDocumentOptions = {
  branding: DocumentBranding;
  type: DocumentType;
  /** Date d'édition (par défaut : maintenant), affichée sans heure dans le pied de page. */
  issuedAt?: Date;
  logger?: Logger;
};

export type TextStyle = {
  font: PDFFont;
  size: number;
  color?: RGB;
  align?: 'left' | 'right' | 'center';
  /** Largeur de la zone pour l'alignement à droite / au centre. */
  width?: number;
  strike?: boolean;
};

/** Tolérance (pt) des comparaisons de largeur de texte. */
const FIT_TOLERANCE = 0.5;

const WIDE_SPACES = new RegExp('[\\u2000-\\u200B\\u202F\\u205F]', 'g');
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F]/g;

/**
 * Cœur du socle PDF : un document A4, une page courante, un curseur vertical `y` (distance depuis le haut)
 * et des primitives de dessin. Les composants (en-tête, cadre, bande, tableau, case chef, pied de page)
 * sont des fonctions qui s'appuient sur cette classe : aucune duplication entre les documents.
 */
export class KitDocument {
  readonly pdf: PDFDocument;
  readonly fonts: BulletinFonts;
  readonly branding: DocumentBranding;
  readonly type: DocumentType;
  readonly policy: DocumentPolicy;
  readonly issuedAt: Date;
  readonly logger: Logger | undefined;
  readonly logo: PDFImage | null;
  readonly pages: PDFPage[] = [];
  page: PDFPage;
  /** Prochaine position libre, en points depuis le haut de la page. */
  y = MARGIN;
  /** Intitulé repris dans l'en-tête des pages suivantes (renseigné par le premier en-tête). */
  runningTitle = '';

  private readonly charSets = new WeakMap<PDFFont, Set<number>>();

  private constructor(
    pdf: PDFDocument,
    fonts: BulletinFonts,
    logo: PDFImage | null,
    options: KitDocumentOptions
  ) {
    this.pdf = pdf;
    this.fonts = fonts;
    this.logo = logo;
    this.branding = options.branding;
    this.type = options.type;
    this.policy = documentPolicies[options.type];
    this.issuedAt = options.issuedAt ?? new Date();
    this.logger = options.logger;
    this.page = pdf.addPage([PAGE.width, PAGE.height]);
    this.pages.push(this.page);
  }

  static async create(options: KitDocumentOptions): Promise<KitDocument> {
    const pdf = await PDFDocument.create();
    const fonts = await embedBulletinFonts(pdf);
    // Un logo illisible ne fait jamais échouer le document : l'en-tête retombe sur le cartouche d'initiales.
    const logo = await embedImageSafe(pdf, options.branding.logo, 'logo', options.logger);
    return new KitDocument(pdf, fonts, logo, options);
  }

  get issueDate(): string {
    return formatLongDate(this.issuedAt);
  }

  // ── Mesure et texte ──────────────────────────────────────────────────────

  /** Remplace les espaces fins non gérés et les caractères absents de la police (jamais de glyphe manquant). */
  safe(font: PDFFont, value: string): string {
    let set = this.charSets.get(font);
    if (!set) {
      set = new Set(font.getCharacterSet());
      this.charSets.set(font, set);
    }
    let result = '';
    for (const char of value.replace(WIDE_SPACES, ' ').replace(CONTROL_CHARS, ' ')) {
      result += set.has(char.codePointAt(0)!) ? char : '?';
    }
    return result;
  }

  widthOf(font: PDFFont, value: string, size: number): number {
    return font.widthOfTextAtSize(this.safe(font, value), size);
  }

  truncate(font: PDFFont, value: string, size: number, maxWidth: number): string {
    // Tolérance d'un demi-point : les largeurs de colonnes sont des flottants recalculés (réduction proportionnelle),
    // un texte qui tient « à l'epsilon près » ne doit pas être tronqué.
    const limit = maxWidth + FIT_TOLERANCE;
    if (this.widthOf(font, value, size) <= limit) return value;
    let result = value;
    while (result.length > 1 && this.widthOf(font, `${result}…`, size) > limit) result = result.slice(0, -1);
    return `${result.trimEnd()}…`;
  }

  /** Retour à la ligne par mots ; au-delà de `maxLines`, la dernière ligne est tronquée proprement. */
  wrap(font: PDFFont, value: string, size: number, maxWidth: number, maxLines: number): string[] {
    const words = value.split(/[ \t\r\n]+/).filter(Boolean);
    const lines: string[] = [];
    let current = '';
    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (this.widthOf(font, candidate, size) <= maxWidth + FIT_TOLERANCE) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
    if (lines.length === 0) return [''];
    const kept = lines.slice(0, maxLines);
    if (lines.length > maxLines) {
      kept[maxLines - 1] = this.truncate(font, `${kept[maxLines - 1]} ${lines.slice(maxLines).join(' ')}`, size, maxWidth);
    }
    return kept.map((line) => this.truncate(font, line, size, maxWidth));
  }

  /** Dessine `value` avec sa ligne de base à `baselineTop` points du haut de la page. */
  text(value: string, x: number, baselineTop: number, style: TextStyle): void {
    const content = this.safe(style.font, value);
    const width = style.font.widthOfTextAtSize(content, style.size);
    let drawX = x;
    if (style.align === 'right') drawX = x + (style.width ?? 0) - width;
    if (style.align === 'center') drawX = x + ((style.width ?? 0) - width) / 2;
    const color = style.color ?? KIT_PALETTE.ink;
    this.page.drawText(content, { x: drawX, y: PAGE.height - baselineTop, size: style.size, font: style.font, color });
    if (style.strike) {
      const y = PAGE.height - baselineTop + style.size * 0.3;
      this.page.drawLine({ start: { x: drawX, y }, end: { x: drawX + width, y }, thickness: 0.7, color });
    }
  }

  /** Étiquette en petites majuscules grises. */
  caption(label: string, x: number, baselineTop: number, align: 'left' | 'right' = 'left', width = 120, size = 7): void {
    const font = this.fonts.semibold;
    const upper = this.truncate(font, label.toLocaleUpperCase('fr-FR'), size, width);
    this.text(upper, x, baselineTop, { font, size, color: KIT_PALETTE.muted, align, width });
  }

  hLine(top: number, thickness: number, color: RGB, x1 = MARGIN, x2 = PAGE.width - MARGIN, dash?: number[]): void {
    this.page.drawLine({
      start: { x: x1, y: PAGE.height - top },
      end: { x: x2, y: PAGE.height - top },
      thickness,
      color,
      ...(dash ? { dashArray: dash } : {}),
    });
  }

  vLine(x: number, top: number, bottom: number, color: RGB): void {
    this.page.drawLine({ start: { x, y: PAGE.height - top }, end: { x, y: PAGE.height - bottom }, thickness: 0.6, color });
  }

  box(x: number, top: number, width: number, height: number, opts: { fill?: RGB; border?: RGB; borderWidth?: number }): void {
    this.page.drawRectangle({
      x,
      y: PAGE.height - top - height,
      width,
      height,
      ...(opts.fill ? { color: opts.fill } : {}),
      ...(opts.border ? { borderColor: opts.border, borderWidth: opts.borderWidth ?? 0.8 } : {}),
    });
  }

  // ── Flux et pagination ───────────────────────────────────────────────────

  space(amount: number): void {
    this.y += amount;
  }

  /** Passe à la page suivante avec l'en-tête de continuation. Définie par le composant en-tête. */
  newPage(): void {
    this.page = this.pdf.addPage([PAGE.width, PAGE.height]);
    this.pages.push(this.page);
    this.y = MARGIN;
    drawContinuationHeader(this);
  }

  /** Nouvelle page vierge, sans en-tête de continuation (le contenu qui suit dessine son propre en-tête). */
  startBlankPage(): void {
    this.page = this.pdf.addPage([PAGE.width, PAGE.height]);
    this.pages.push(this.page);
    this.y = MARGIN;
  }

  /** Ajoute une page si `height` ne tient plus avant le pied de page ; renvoie vrai si une page a été ajoutée. */
  ensureSpace(height: number): boolean {
    if (this.y + height <= CONTENT_BOTTOM_TOP) return false;
    this.newPage();
    return true;
  }

  /** Paragraphe discret (note de bas de tableau, mentions). */
  note(value: string, opts: { italic?: boolean; size?: number } = {}): void {
    const size = opts.size ?? 8.5;
    const font = opts.italic ? this.fonts.italic : this.fonts.regular;
    for (const line of this.wrap(font, value, size, CONTENT_W, 4)) {
      this.ensureSpace(size + 4);
      this.y += size + 1;
      this.text(line, MARGIN, this.y, { font, size, color: KIT_PALETTE.faint });
      this.y += 3;
    }
  }

  sectionTitle(value: string): void {
    this.ensureSpace(32);
    this.y += 12;
    this.text(value, MARGIN, this.y, { font: this.fonts.bold, size: 12 });
    this.y += 10;
  }

  /** Initiales du cartouche de repli quand l'école n'a pas de logo. */
  schoolInitials(): string {
    const words = this.branding.schoolName.replace(/[^\p{L}\s]/gu, '').split(/\s+/).filter(Boolean);
    if (words.length === 0) return 'É';
    if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
    return (words[0]![0]! + words[1]![0]!).toUpperCase();
  }

  /** Finalise : pieds de page, métadonnées (titre, langue, créateur), sérialisation. */
  async save(): Promise<Uint8Array> {
    drawDocumentFooters(this);
    const title = `${this.policy.headerLabel.charAt(0)}${this.policy.headerLabel.slice(1).toLocaleLowerCase('fr-FR')} - ${this.branding.schoolName}`;
    this.pdf.setTitle(title, { showInWindowTitleBar: true });
    this.pdf.setLanguage(KIT_LANGUAGE);
    this.pdf.setCreator(KIT_CREATOR);
    this.pdf.setProducer(KIT_CREATOR);
    return this.pdf.save();
  }
}
