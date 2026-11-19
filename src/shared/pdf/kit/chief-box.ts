import type { PDFImage } from 'pdf-lib';

import type { KitDocument } from './document.js';
import { embedImageSafe } from './images.js';
import { resolveChiefBox } from './policies.js';
import type { BulletinSeals } from '../school-seal.js';
import { CONTENT_W, KIT_PALETTE as C, MARGIN, PAGE } from './tokens.js';

export const CHIEF_LABEL = "Le chef de l'établissement";
const SEAL_BOX_H = 100;
const SEAL_BOX_W = Math.round(CONTENT_W * 0.46);
const DATE_LINE_H = 14;
/** Hauteur à réserver : ligne « Fait à… », libellé et zone d'image. */
export const CHIEF_BOX_HEIGHT = DATE_LINE_H + 14 + SEAL_BOX_H;

export type ChiefBoxProps = {
  /** Option d'export « Ajouter le visa du chef de l'établissement » (ignorée si la politique l'impose ou l'interdit). */
  requested?: boolean | null;
  /** Image cachet-signature lue par `loadChiefSealsForDocument` ; null → case vide avec libellé. */
  seals: BulletinSeals | null;
  city?: string | null;
};

/**
 * Case « Le chef de l'établissement » : ligne « Fait à {ville}, le {date} », libellé, puis image cachet-signature
 * (repli : anciennes images séparées ; sinon case vide, cachet et signature manuels).
 * Selon le registre des politiques, ne dessine RIEN pour un document `none` ou `optional-*` non demandé :
 * le document se termine alors après ses totaux, sans case vide.
 */
export const drawChiefBox = async (doc: KitDocument, props: ChiefBoxProps): Promise<boolean> => {
  if (!resolveChiefBox(doc.type, props.requested).show) return false;

  doc.ensureSpace(CHIEF_BOX_HEIGHT + 24);
  const top = doc.y + 24;
  const right = PAGE.width - MARGIN;
  const city = props.city?.trim();
  doc.text(city ? `Fait à ${city}, le ${doc.issueDate}` : `Fait le ${doc.issueDate}`, MARGIN, top + 11, {
    font: doc.fonts.regular, size: 9.5, color: C.muted, align: 'right', width: CONTENT_W,
  });
  const boxTop = top + DATE_LINE_H + 14; // 14 = espace entre la ligne « Fait à… » et le libellé
  const boxX = right - SEAL_BOX_W; // 46% de la largeur du contenu, aligné à droite
  doc.text(CHIEF_LABEL, boxX, boxTop + 10, { font: doc.fonts.semibold, size: 9, color: C.muted, align: 'right', width: SEAL_BOX_W }); // 10 = espace entre le libellé et la zone d'image

  const areaX = boxX + 10;
  const areaTop = boxTop + 20;
  const areaW = SEAL_BOX_W - 20;
  const areaH = SEAL_BOX_H - 24;
  
  // Dessine l'image dans la zone, centrée et redimensionnée pour tenir dans la largeur max (hauteur max = areaH).
  const drawFit = (image: PDFImage, x: number, maxW: number): void => {
    const scaled = image.scaleToFit(maxW, areaH);
    doc.page.drawImage(image, {
      x: x + (maxW - scaled.width) / 2,
      y: PAGE.height - areaTop - areaH + (areaH - scaled.height) / 2,
      width: scaled.width,
      height: scaled.height,
    });
  };

  const unified = await embedImageSafe(doc.pdf, props.seals?.unified, 'seal', doc.logger);
  if (unified) {
    drawFit(unified, areaX, areaW);
  } else {
    const stamp = await embedImageSafe(doc.pdf, props.seals?.legacy.stamp, 'stamp', doc.logger);
    const signature = await embedImageSafe(doc.pdf, props.seals?.legacy.signature, 'signature', doc.logger);
    const present = [stamp, signature].filter((image): image is PDFImage => image !== null);
    present.forEach((image, i) => drawFit(image, areaX + i * (areaW / present.length), areaW / present.length - (present.length > 1 ? 6 : 0)));
  }
  doc.y = boxTop + SEAL_BOX_H;
  return true;
};
