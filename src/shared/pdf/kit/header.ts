import type { KitDocument } from './document.js';
import { display } from './formats.js';
import { CELL_PAD, CONTENT_W, KIT_PALETTE as C, MARGIN, PAGE, TYPE } from './tokens.js';

export type DocumentHeaderProps = {
  /** Étiquette du document en petites majuscules (par défaut : celle du registre). */
  label?: string;
  /** Titre en grand : numéro de reçu, période, etc. */
  title: string;
  /** Ligne secondaire : « Exemplaire famille », année scolaire… */
  subtitle?: string | null;
};

const LOGO_SIZE = 56;

/**
 * En-tête de document : à gauche logo, nom officiel et ligne « ville · Tél. numéro » (omise si absente) ;
 * à droite étiquette, titre en grand, ligne secondaire ; double filet noir dessous.
 * Dessiné à la position courante (utilisable deux fois sur la même page, comme pour les deux exemplaires du reçu).
 */
export const drawDocumentHeader = (doc: KitDocument, props: DocumentHeaderProps): void => {
  const { fonts } = doc;
  const top = doc.y;
  const label = props.label ?? doc.policy.headerLabel;
  const title = display(props.title);
  if (!doc.runningTitle) doc.runningTitle = `${label.charAt(0)}${label.slice(1).toLocaleLowerCase('fr-FR')} · ${title}`;

  // Logo, ou cartouche d'initiales si l'école n'en a pas (ou si l'image est illisible).
  if (doc.logo) {
    const scaled = doc.logo.scaleToFit(LOGO_SIZE, LOGO_SIZE);
    doc.page.drawImage(doc.logo, {
      x: MARGIN + (LOGO_SIZE - scaled.width) / 2,
      y: PAGE.height - top - LOGO_SIZE + (LOGO_SIZE - scaled.height) / 2,
      width: scaled.width,
      height: scaled.height,
    });
  } else {
    doc.page.drawCircle({ x: MARGIN + LOGO_SIZE / 2, y: PAGE.height - top - LOGO_SIZE / 2, size: LOGO_SIZE / 2 - 1, borderColor: C.ink, borderWidth: 1.2 });
    doc.text(doc.schoolInitials(), MARGIN, top + LOGO_SIZE / 2 + 6, { font: fonts.serifBold, size: 17, align: 'center', width: LOGO_SIZE });
  }

  // Colonne de droite : largeur du titre (entre 40 % et 58 % du contenu), pour ne jamais tronquer ni chevaucher.
  let titleSize: number = TYPE.title;
  const titleWidthAt = (size: number): number => doc.widthOf(fonts.serifBold, title, size);
  const maxRight = CONTENT_W * 0.58;
  while (titleSize > TYPE.titleMin && titleWidthAt(titleSize) > maxRight) titleSize -= 1;
  const rightW = Math.min(maxRight, Math.max(CONTENT_W * 0.4, titleWidthAt(titleSize)));
  const rightX = PAGE.width - MARGIN - rightW;

  const leftX = MARGIN + LOGO_SIZE + 14;
  const leftW = CONTENT_W - rightW - LOGO_SIZE - 14 - 16;
  const phone = doc.branding.schoolPhone?.trim();
  const schoolLine = [doc.branding.schoolMeta?.trim() || null, phone ? `Tél. ${phone}` : null].filter(Boolean).join(' · ');

  let nameSize: number = TYPE.schoolName;
  let nameLines = doc.wrap(fonts.serifBold, doc.branding.schoolName, nameSize, leftW, 2);
  if (nameLines.length > 1) {
    nameSize = TYPE.schoolNameSmall;
    nameLines = doc.wrap(fonts.serifBold, doc.branding.schoolName, nameSize, leftW, 2);
  }
  let baseline = top + (nameLines.length > 1 ? 16 : 26);
  for (const line of nameLines) {
    doc.text(line, leftX, baseline, { font: fonts.serifBold, size: nameSize });
    baseline += nameSize + 2;
  }
  if (schoolLine) {
    doc.text(doc.truncate(fonts.regular, schoolLine, 9.5, leftW), leftX, baseline + 4, { font: fonts.regular, size: 9.5, color: C.muted });
  }

  doc.text(doc.truncate(fonts.semibold, label, 9, rightW), rightX, top + 10, { font: fonts.semibold, size: 9, color: C.muted, align: 'right', width: rightW });
  doc.text(doc.truncate(fonts.serifBold, title, titleSize, rightW), rightX, top + 10 + titleSize + 2, {
    font: fonts.serifBold, size: titleSize, align: 'right', width: rightW,
  });
  if (props.subtitle) {
    doc.text(doc.truncate(fonts.regular, props.subtitle, 9.5, rightW), rightX, top + 10 + titleSize + 18, {
      font: fonts.regular, size: 9.5, color: C.muted, align: 'right', width: rightW,
    });
  }

  const ruleTop = top + LOGO_SIZE + 16;
  doc.hLine(ruleTop, 2.4, C.black);
  doc.hLine(ruleTop + 4.5, 0.8, C.black);
  doc.y = ruleTop + 4.5 + 12;
};

/** En-tête compact des pages suivantes : nom de l'école, intitulé du document, filet noir. */
export const drawContinuationHeader = (doc: KitDocument): void => {
  const { fonts } = doc;
  const top = doc.y;
  const halfW = CONTENT_W * 0.5 - CELL_PAD;
  doc.text(doc.truncate(fonts.serifBold, doc.branding.schoolName, 12, halfW), MARGIN, top + 12, { font: fonts.serifBold, size: 12 });
  if (doc.runningTitle) {
    doc.text(doc.truncate(fonts.regular, doc.runningTitle, 8.5, halfW), PAGE.width - MARGIN - halfW, top + 12, {
      font: fonts.regular, size: 8.5, color: C.muted, align: 'right', width: halfW,
    });
  }
  doc.hLine(top + 20, 2, C.black);
  doc.y = top + 20 + 14;
};
