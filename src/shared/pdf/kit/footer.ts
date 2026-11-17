import type { KitDocument } from './document.js';
import { CONTENT_W, FOOTER_RULE_TOP, KIT_PALETTE as C, MARGIN, TYPE } from './tokens.js';

/**
 * Pied de page sur une seule ligne : « {Document} édité le {date} · Document généré par IvoirEdu » à gauche,
 * « Page n / N » à droite. Une seule date, jamais d'heure ; le texte de gauche cède la place au numéro de page
 * (aucune troncature dans les cas normaux, « … » seulement si le libellé était démesuré).
 */
export const footerLeftText = (doc: KitDocument): string =>
  `${doc.policy.footerLabel} édité le ${doc.issueDate} · Document généré par IvoirEdu`;

export const drawDocumentFooters = (doc: KitDocument): void => {
  const total = doc.pages.length;
  const original = doc.page;
  doc.pages.forEach((page, index) => {
    doc.page = page;
    doc.hLine(FOOTER_RULE_TOP, 0.5, C.rule);
    const pageLabel = `Page ${index + 1} / ${total}`;
    const pageW = doc.widthOf(doc.fonts.regular, pageLabel, TYPE.footer);
    const left = doc.truncate(doc.fonts.regular, footerLeftText(doc), TYPE.footer, CONTENT_W - pageW - 16);
    const baseline = FOOTER_RULE_TOP + 16;
    doc.text(left, MARGIN, baseline, { font: doc.fonts.regular, size: TYPE.footer, color: C.faint });
    doc.text(pageLabel, MARGIN, baseline, { font: doc.fonts.regular, size: TYPE.footer, color: C.faint, align: 'right', width: CONTENT_W });
  });
  doc.page = original;
};
