import type { PDFDocument, PDFImage } from 'pdf-lib';

import { logSwallowed } from '../../observability/logger.js';
import type { LoadedLogo } from '../builder.js';
import { loadSchoolSealsForBulletin, type BulletinSeals } from '../school-seal.js';

import { withFallback, IMAGE_LOAD_TIMEOUT_MS } from './fallback.js';
import { resolveChiefBox, type DocumentType } from './policies.js';

/**
 * Images (logo, cachet-signature) : une image absente, illisible ou lente ne fait JAMAIS échouer
 * la génération. Les incidents sont journalisés sans donnée personnelle (type d'image uniquement).
 */

type Logger = { warn: (msg: string, meta?: Record<string, unknown>) => void };

/** Intègre une image PNG/JPEG ; renvoie null (jamais d'exception) si elle est illisible. */
export const embedImageSafe = async (
  pdf: PDFDocument,
  image: LoadedLogo | null | undefined,
  kind: 'logo' | 'seal' | 'stamp' | 'signature',
  logger?: Logger
): Promise<PDFImage | null> => {
  if (!image) return null;
  try {
    return image.format === 'png' ? await pdf.embedPng(image.bytes) : await pdf.embedJpg(image.bytes);
  } catch (error) {
    logSwallowed('pdf.kit-image', error);
    logger?.warn('[pdf] Unable to embed image', { kind });
    return null;
  }
};

/**
 * Lit l'image cachet-signature UNIQUEMENT si la politique du document l'autorise (et que l'option d'export
 * le demande pour les documents optionnels). Sinon aucune lecture n'a lieu et la fonction renvoie null.
 * Ne lève jamais.
 */
export const loadChiefSealsForDocument = async (
  type: DocumentType,
  requested: boolean | null | undefined,
  schemaName: string,
  logger?: Logger,
  loader: (schemaName: string, logger?: Logger) => Promise<BulletinSeals> = loadSchoolSealsForBulletin
): Promise<BulletinSeals | null> => {
  if (!resolveChiefBox(type, requested).loadImage) return null;
  return withFallback(loader(schemaName, logger), null, IMAGE_LOAD_TIMEOUT_MS + 2_000, (reason) =>
    logger?.warn('[pdf] School seals unavailable', { schemaName, reason })
  );
};

export { withFallback, IMAGE_LOAD_TIMEOUT_MS };
