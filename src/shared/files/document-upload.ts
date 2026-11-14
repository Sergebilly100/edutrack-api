/**
 * Contrôle des fichiers de documents téléversés (PDF, PNG, JPEG, WEBP).
 *
 * Audit F-T1-06 : le type réel est déduit des OCTETS du fichier, jamais du nom ni du
 * `Content-Type` annoncé par le client. Source unique pour les modules `documents` et
 * `enrollments` (pas d'import croisé entre modules).
 */

export const ALLOWED_DOCUMENT_MIME: ReadonlySet<string> = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

/** Extension de stockage dérivée du type réel. */
export const DOCUMENT_EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export const GENERIC_BINARY_MIME = 'application/octet-stream';

export const normalizeUploadMime = (value: string): string => {
  const mime = value.trim().toLowerCase();
  // Les appareils Android et certains navigateurs utilisent encore ces alias
  // pour un JPEG. Le contenu reste ensuite contrôlé par sa signature binaire.
  if (mime === 'image/jpg' || mime === 'image/pjpeg') {
    return 'image/jpeg';
  }
  return mime;
};

export const detectMimeFromMagicBytes = (buffer: Buffer): string | null => {
  if (buffer.length < 4) return null;
  // PDF: %PDF
  if (buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46) {
    return 'application/pdf';
  }
  // PNG: 89 50 4E 47
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  // WEBP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
};

export type DocumentUploadVerdict =
  | { ok: true; mime: string; extension: string }
  | { ok: false; reason: 'empty' | 'invalid_type' | 'mismatch' };

/**
 * Le contenu doit être l'un des types autorisés. Le type annoncé doit soit lui correspondre,
 * soit être le type générique `application/octet-stream` (certains navigateurs l'envoient pour
 * un PDF ou une image valide) : les octets restent la source de vérité.
 */
export const verifyDocumentUpload = (buffer: Buffer, declaredMime: string): DocumentUploadVerdict => {
  if (buffer.length === 0) return { ok: false, reason: 'empty' };
  const detected = detectMimeFromMagicBytes(buffer);
  if (!detected || !ALLOWED_DOCUMENT_MIME.has(detected)) return { ok: false, reason: 'invalid_type' };
  const declared = normalizeUploadMime(declaredMime);
  if (declared !== detected && declared !== GENERIC_BINARY_MIME) return { ok: false, reason: 'mismatch' };
  return { ok: true, mime: detected, extension: DOCUMENT_EXTENSION_BY_MIME[detected]! };
};
