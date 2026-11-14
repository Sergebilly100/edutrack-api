/** Fix-Lot 4 (F-T1-06) : contrôle des octets des documents téléversés. */
import { describe, expect, it } from 'vitest';

import {
  detectMimeFromMagicBytes,
  normalizeUploadMime,
  verifyDocumentUpload,
} from '../../src/shared/files/document-upload.js';

const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(8)]);
const PDF = Buffer.from('%PDF-1.7\n');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xdb]);

describe('detectMimeFromMagicBytes', () => {
  it('reconnaît PDF, PNG, JPEG et WEBP', () => {
    expect(detectMimeFromMagicBytes(PDF)).toBe('application/pdf');
    expect(detectMimeFromMagicBytes(PNG)).toBe('image/png');
    expect(detectMimeFromMagicBytes(JPEG)).toBe('image/jpeg');
    expect(detectMimeFromMagicBytes(WEBP)).toBe('image/webp');
  });

  it('refuse HTML, exécutable, ZIP, GIF, RIFF non WEBP et tampons trop courts', () => {
    expect(detectMimeFromMagicBytes(Buffer.from('<html></html>'))).toBeNull();
    expect(detectMimeFromMagicBytes(Buffer.from('MZ\x90\x00'))).toBeNull();
    expect(detectMimeFromMagicBytes(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBeNull();
    expect(detectMimeFromMagicBytes(Buffer.from('GIF89a'))).toBeNull();
    expect(detectMimeFromMagicBytes(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')]))).toBeNull();
    expect(detectMimeFromMagicBytes(Buffer.from('%PD'))).toBeNull();
  });
});

describe('verifyDocumentUpload', () => {
  it('accepte un contenu valide dont le type annoncé correspond, avec extension du type réel', () => {
    expect(verifyDocumentUpload(PDF, 'application/pdf')).toEqual({ ok: true, mime: 'application/pdf', extension: 'pdf' });
    expect(verifyDocumentUpload(JPEG, 'image/jpg')).toEqual({ ok: true, mime: 'image/jpeg', extension: 'jpg' });
    expect(verifyDocumentUpload(WEBP, 'IMAGE/WEBP')).toEqual({ ok: true, mime: 'image/webp', extension: 'webp' });
  });

  it('accepte application/octet-stream si le contenu est un type autorisé', () => {
    expect(verifyDocumentUpload(PNG, 'application/octet-stream')).toEqual({ ok: true, mime: 'image/png', extension: 'png' });
  });

  it('refuse un contenu non autorisé quel que soit le type annoncé', () => {
    expect(verifyDocumentUpload(Buffer.from('<html>'), 'application/pdf')).toEqual({ ok: false, reason: 'invalid_type' });
    expect(verifyDocumentUpload(Buffer.from('<html>'), 'application/octet-stream')).toEqual({ ok: false, reason: 'invalid_type' });
  });

  it('refuse un type annoncé différent du contenu réel', () => {
    expect(verifyDocumentUpload(PDF, 'image/png')).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('refuse un fichier vide', () => {
    expect(verifyDocumentUpload(Buffer.alloc(0), 'application/pdf')).toEqual({ ok: false, reason: 'empty' });
  });
});

describe('normalizeUploadMime', () => {
  it('normalise les alias JPEG et la casse', () => {
    expect(normalizeUploadMime(' Image/JPG ')).toBe('image/jpeg');
    expect(normalizeUploadMime('image/pjpeg')).toBe('image/jpeg');
    expect(normalizeUploadMime('Application/PDF')).toBe('application/pdf');
  });
});
