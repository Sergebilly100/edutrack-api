import { rgb, type RGB } from 'pdf-lib';

/**
 * Jetons du socle commun des PDF IvoirEdu : A4 portrait, noir / gris / blanc uniquement.
 * Aucun bleu, aucune couleur d'accent, aucun dégradé : le document reste lisible en niveaux de gris.
 * Toute valeur visuelle passe par ce fichier (jamais de couleur ou de taille en dur ailleurs).
 */

const fromHex = (value: string): RGB => {
  const clean = value.replace('#', '');
  const channel = (start: number): number => parseInt(clean.slice(start, start + 2), 16) / 255;
  return rgb(channel(0), channel(2), channel(4));
};

/** Gris pur (r = g = b), vérifié par les tests. */
const gray = (level: number): RGB => rgb(level, level, level);

export const KIT_PALETTE = {
  /** Texte et filets principaux (#151515). */
  ink: fromHex('#151515'),
  /** Noir pur des doubles filets et des totaux. */
  black: gray(0),
  /** Texte secondaire. */
  muted: gray(0.36),
  /** Texte discret, pied de page, lignes annulées. */
  faint: gray(0.5),
  /** Filets fins. */
  rule: gray(0.78),
  /** Fond d'en-tête de tableau, bande de synthèse (#F3F3F3). */
  band: fromHex('#F3F3F3'),
  /** Fond de ligne de groupe (#FAFAFA). */
  bandLight: fromHex('#FAFAFA'),
  white: gray(1),
} as const;

export type KitColor = keyof typeof KIT_PALETTE;

export const PAGE = { width: 595.28, height: 841.89 } as const;
export const MARGIN = 40;
export const CONTENT_W = PAGE.width - MARGIN * 2;

/** Positions en coordonnées « depuis le haut de la page ». */
export const FOOTER_RULE_TOP = PAGE.height - 50;
export const CONTENT_BOTTOM_TOP = FOOTER_RULE_TOP - 10;

/** Échelle typographique unique. */
export const TYPE = {
  title: 19,
  titleMin: 14,
  schoolName: 16,
  schoolNameSmall: 13,
  /** Étiquettes en petites majuscules grises. */
  label: 7,
  /** Texte courant des tableaux et cadres. */
  body: 10,
  bodySmall: 9,
  strong: 11,
  stripValue: 11,
  stripValueStrong: 12,
  big: 21,
  /** Chiffre clé d'un bloc de montant (reçu). */
  amount: 26,
  footer: 8,
} as const;

export const LINE_H = 11;
export const CELL_PAD = 8;
export const KIT_LANGUAGE = 'fr-FR';
export const KIT_CREATOR = 'IvoirEdu';
