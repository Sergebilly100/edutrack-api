/**
 * Types partagés par tous les gabarits PDF (identité de l'école, logo décodé).
 * L'ancien constructeur `PdfBuilder` (bandeau bleu) a été supprimé : tous les documents passent par le socle `./kit`.
 */

export type LoadedLogo = {
  bytes: Uint8Array;
  format: 'png' | 'jpg';
};

export type DocumentBranding = {
  schoolName: string;
  /** Sous-titre institutionnel : ville, type d'établissement, etc. */
  schoolMeta?: string | null;
  /** Téléphone de l'école (affiché dans l'en-tête du socle commun, omis si absent). */
  schoolPhone?: string | null;
  logo: LoadedLogo | null;
  /** Intitulé du signataire (Directeur / Proviseur / Principal…). */
  signatoryTitle?: string;
};
