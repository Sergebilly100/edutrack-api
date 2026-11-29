import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { deleteFromR2, isR2Configured, presignDownload, uploadBuffer } from '../../shared/storage/r2.js';
import { buildTenantStorageKey, STORAGE_FOLDERS } from '../../shared/storage/storage-keys.js';
import { LessonLogError } from './lesson-log.types.js';

/**
 * Pièces jointes du cahier de textes : Cloudflare R2 privé (production), jamais d'URL publique.
 * Téléchargement par URL signée de 5 minutes, délivrée APRÈS le contrôle des droits.
 * Sans R2 (développement, tests) : disque local + URL signée par l'API (HMAC, même durée). En
 * production, l'absence de R2 refuse l'envoi (503) plutôt que d'écrire sur un disque éphémère.
 */

export const SIGNED_URL_TTL_SECONDS = 300;

const LOCAL_ROOT = process.env.LESSON_LOG_LOCAL_STORAGE_ROOT ?? '/tmp/ivoiredu-cahier';
const LOCAL_SECRET = process.env.LESSON_LOG_FILE_SIGNING_SECRET ?? randomBytes(32).toString('hex');

/** Nom affichable et sûr : sans accents ni caractères spéciaux, 80 caractères au plus. */
export const sanitizeFileName = (raw: string, extension: string): string => {
  const base = raw.replace(/\.[^.]*$/, '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80);
  return `${base || 'fichier'}.${extension}`;
};

export const buildAttachmentKey = (schemaName: string, entryId: string, cleanName: string): string =>
  buildTenantStorageKey(schemaName, STORAGE_FOLDERS.lessonLog, `${randomUUID()}-${cleanName}`, entryId);

const assertStorageAvailable = (): void => {
  if (!isR2Configured() && process.env.NODE_ENV === 'production') {
    throw new LessonLogError('Le stockage des fichiers est indisponible. Réessayez plus tard.', 503, 'STORAGE_UNAVAILABLE');
  }
};

const localPath = (key: string): string => {
  const resolved = path.resolve(LOCAL_ROOT, key);
  if (!resolved.startsWith(path.resolve(LOCAL_ROOT) + path.sep)) throw new Error('Invalid storage key');
  return resolved;
};

export const storeAttachment = async (key: string, body: Buffer, contentType: string): Promise<void> => {
  assertStorageAvailable();
  if (isR2Configured()) {
    await uploadBuffer(key, body, contentType);
    return;
  }
  const target = localPath(key);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, body);
};

export const removeStoredAttachment = async (key: string): Promise<void> => {
  if (isR2Configured()) await deleteFromR2(key);
};

const localSignature = (schemaName: string, attachmentId: string, expiresAt: number): string =>
  createHmac('sha256', LOCAL_SECRET).update(`${schemaName}:${attachmentId}:${expiresAt}`).digest('hex');

export const signedDownloadUrl = async (input: {
  schemaName: string; attachmentId: string; storageKey: string; fileName: string; mimeType: string;
}): Promise<{ url: string; expiresInSeconds: number }> => {
  if (isR2Configured()) {
    const url = await presignDownload(input.storageKey, SIGNED_URL_TTL_SECONDS, { filename: input.fileName, contentType: input.mimeType });
    return { url, expiresInSeconds: SIGNED_URL_TTL_SECONDS };
  }
  const expiresAt = Math.floor(Date.now() / 1000) + SIGNED_URL_TTL_SECONDS;
  const sig = localSignature(input.schemaName, input.attachmentId, expiresAt);
  return {
    url: `/api/v1/cahier-textes/files/${input.schemaName}/${input.attachmentId}?exp=${expiresAt}&sig=${sig}`,
    expiresInSeconds: SIGNED_URL_TTL_SECONDS,
  };
};

export const verifyLocalSignature = (schemaName: string, attachmentId: string, expiresAt: number, sig: string): boolean => {
  if (expiresAt < Math.floor(Date.now() / 1000)) return false;
  const expected = Buffer.from(localSignature(schemaName, attachmentId, expiresAt), 'hex');
  const received = Buffer.from(sig, 'hex');
  return expected.length === received.length && timingSafeEqual(expected, received);
};

export const readLocalAttachment = async (key: string): Promise<Buffer> => readFile(localPath(key));

export const isLocalStorage = (): boolean => !isR2Configured();
