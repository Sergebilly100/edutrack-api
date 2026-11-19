import { sql } from 'drizzle-orm';

import { db } from '../database/db.js';

import { toPdfEmbeddable } from '../image/image-processing.js';
import { SafeFetchError, safeFetchBuffer } from '../image/safe-fetch.js';

import type { DocumentBranding, LoadedLogo } from './builder.js';
import { logSwallowed } from '../observability/logger.js';
import { keyFromPrivateRef, readR2Buffer } from '../storage/r2.js';
import { IMAGE_LOAD_TIMEOUT_MS, withFallback } from './kit/fallback.js';

const LOGO_FETCH_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Récupération du branding d'une école (nom, logo, ville, intitulé du
 * signataire) et décodage robuste du logo, partagés par tous les exports PDF.
 *
 * Extrait de billing.queue.ts pour être réutilisable et testable.
 */

const DEFAULT_SCHOOL_NAME = 'École';

type Logger = { warn: (msg: string, meta?: Record<string, unknown>) => void };

type BrandingRow = {
  name: string | null;
  logo_url: string | null;
  city: string | null;
  director_title: string | null;
};

export const fetchSchoolBranding = async (
  schemaName: string,
  logger?: Logger
): Promise<DocumentBranding> => {
  const result = await db.execute<BrandingRow>(sql`
    SELECT name, logo_url, city, director_title
    FROM public.tenants
    WHERE schema_name = ${schemaName}
    LIMIT 1
  `);

  const row = result.rows[0];
  const schoolName = row?.name?.trim() || DEFAULT_SCHOOL_NAME;
  const city = row?.city?.trim() || null;
  const signatoryTitle = row?.director_title?.trim() || 'Directeur';
  // Délai court : un logo lent ou en échec ne bloque jamais le document (repli : cartouche d'initiales).
  const logo = await withFallback(loadLogo(row?.logo_url?.trim() || null, logger), null, IMAGE_LOAD_TIMEOUT_MS * 2, (reason) =>
    logger?.warn('[pdf] Logo unavailable', { schemaName, reason })
  );

  return {
    schoolName,
    schoolMeta: city,
    signatoryTitle,
    logo,
  };
};

const parseDataUri = (value: string): { contentType: string; data: Uint8Array } | null => {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(value.trim());
  if (!match) return null;
  const [, contentType, base64Body] = match;
  try {
    return { contentType, data: Uint8Array.from(Buffer.from(base64Body, 'base64')) };
  } catch (error) {
    logSwallowed('pdf.branding-data-url', error);
    return null;
  }
};

/**
 * Charge un logo depuis une data-URI ou une URL HTTP(S), avec retry (backoff
 * exponentiel). PNG/JPEG sont intégrés tels quels ; WebP et SVG (logos hérités)
 * sont rastérisés côté serveur. Les URL passent par un téléchargement protégé
 * contre le SSRF. Renvoie null en cas d'échec - le builder affiche alors un
 * cartouche avec les initiales de l'école.
 */
export const loadLogo = async (
  logoUrl: string | null,
  logger?: Logger
): Promise<LoadedLogo | null> => {
  if (!logoUrl) return null;

  const dataUri = parseDataUri(logoUrl);
  if (dataUri) {
    const loaded = await toPdfEmbeddable(dataUri.data);
    if (!loaded) {
      logger?.warn('[pdf] Invalid image format in data URI', { logoUrl: logoUrl.slice(0, 48) });
      return null;
    }
    return loaded;
  }

  const privateKey = keyFromPrivateRef(logoUrl);
  if (privateKey) {
    try {
      const loaded = await toPdfEmbeddable(new Uint8Array(await readR2Buffer(privateKey)));
      if (!loaded) logger?.warn('[pdf] Invalid image format from storage', {});
      return loaded;
    } catch (error) {
      logSwallowed('pdf.logo-private-read', error);
      logger?.warn('[pdf] Failed to read private logo', {});
      return null;
    }
  }

  if (!/^https?:\/\//i.test(logoUrl)) {
    logger?.warn('[pdf] Invalid logo URL (not http/https)', { logoUrl });
    return null;
  }

  const maxRetries = 3;
  const baseDelay = 500;
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      // allowHttp : compatibilité avec d'anciens logos enregistrés en http (jamais pour un nouvel import).
      const bytes = await safeFetchBuffer(logoUrl, { maxBytes: LOGO_FETCH_MAX_BYTES, timeoutMs: 8000, allowHttp: true });
      const loaded = await toPdfEmbeddable(new Uint8Array(bytes));
      if (!loaded) {
        logger?.warn('[pdf] Invalid image format from URL', { logoUrl });
        return null;
      }
      return loaded;
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      if (error instanceof SafeFetchError && error.code !== 'FETCH_FAILED') break;
      if (attempt < maxRetries - 1) {
        await new Promise((resolve) => setTimeout(resolve, baseDelay * Math.pow(2, attempt)));
      }
    }
  }

  logger?.warn('[pdf] Failed to load logo after retries', {
    logoUrl,
    attempts: maxRetries,
    error: lastError?.message,
  });
  return null;
};

/**
 * Téléphone de l'école affiché dans l'en-tête (celui du directeur, comme pour le bulletin).
 * À appeler dans le schéma de l'école ; ne lève jamais (téléphone omis en cas d'échec).
 */
export const fetchSchoolPhone = async (
  tenantDb: { execute: (query: ReturnType<typeof sql>) => PromiseLike<unknown> },
  logger?: Logger
): Promise<string | null> => {
  try {
    const result = await tenantDb.execute(sql`
      SELECT phone FROM users WHERE role = 'director' ORDER BY created_at ASC LIMIT 1
    `);
    const rows = (result as { rows?: Array<{ phone: string | null }> }).rows ?? [];
    return rows[0]?.phone?.trim() || null;
  } catch (error) {
    logSwallowed('pdf.school-phone', error);
    logger?.warn('[pdf] School phone unavailable');
    return null;
  }
};
