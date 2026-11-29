/**
 * Organisation des fichiers dans le bucket R2 (partagé entre toutes les écoles).
 *
 *   <école>/logo/…                          logo de l'école (public)
 *   <école>/cachet-signature/…              cachet et signature du chef d'établissement (privé)
 *   <école>/documents-eleves/<élève>/…      pièces des dossiers élèves (privé)
 *   <école>/exports-facturation/…           bilans et exports PDF/ZIP (privé)
 *   <école>/bulletins/…                     bulletins PDF (privé)
 *   <école>/cahier/<entrée>/…               pièces jointes du cahier de textes (privé, URL signée)
 *
 * `<école>` est le nom du schéma de l'école : stable, lisible, et sert de frontière d'isolation —
 * toute clé reçue est vérifiée contre ce préfixe avant lecture ou suppression.
 * Les clés sont toujours générées par le serveur, jamais reçues du client.
 */
export const STORAGE_FOLDERS = {
  logo: 'logo',
  sealSignature: 'cachet-signature',
  studentDocuments: 'documents-eleves',
  billingExports: 'exports-facturation',
  reportCards: 'bulletins',
  lessonLog: 'cahier',
} as const;

export type StorageFolder = (typeof STORAGE_FOLDERS)[keyof typeof STORAGE_FOLDERS];

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

const assertSegment = (segment: string): string => {
  if (!SAFE_SEGMENT.test(segment) || segment === '.' || segment === '..') {
    throw new Error('Invalid storage key segment');
  }
  return segment;
};

/** Préfixe (avec « / » final) d'un dossier d'une école, éventuellement d'un sous-dossier (ex. un élève). */
export const tenantFolderPrefix = (schemaName: string, folder: StorageFolder, ...subFolders: string[]): string =>
  [assertSegment(schemaName), folder, ...subFolders.map(assertSegment)].join('/') + '/';

export const buildTenantStorageKey = (
  schemaName: string,
  folder: StorageFolder,
  fileName: string,
  ...subFolders: string[]
): string => `${tenantFolderPrefix(schemaName, folder, ...subFolders)}${assertSegment(fileName)}`;
