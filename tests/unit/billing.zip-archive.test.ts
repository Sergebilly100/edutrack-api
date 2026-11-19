/**
 * Fix-Lot 5 : `archiver` 8 n'a plus d'export par défaut (classe `ZipArchive`). Les deux
 * chemins de `writeZipArchive` (R2 en mémoire, disque local) doivent produire un vrai ZIP.
 */
import { readFile } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const r2 = vi.hoisted(() => ({
  configured: false,
  uploads: [] as Array<{ key: string; bytes: Buffer; type: string }>,
}));

vi.mock('../../src/shared/storage/r2.js', () => ({
  isR2Configured: () => r2.configured,
  uploadBuffer: async (key: string, bytes: Buffer, type: string) => {
    r2.uploads.push({ key, bytes, type });
  },
  buildR2Key: (name: string) => `exports/${name}`,
}));

process.env.BILLING_EXPORT_DIR = '/tmp/ivoiredu-zip-test';

const readZip = (buffer: Buffer): Map<string, string> => {
  const files = new Map<string, string>();
  let offset = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const entries = buffer.readUInt16LE(offset + 10);
  offset = buffer.readUInt32LE(offset + 16);
  for (let index = 0; index < entries; index += 1) {
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const data = buffer.subarray(start, start + compressedSize);
    files.set(name, (method === 8 ? inflateRawSync(data) : data).toString('utf8'));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
};

const entries = [
  { fileName: 'recu-1.pdf', bytes: new TextEncoder().encode('contenu un') },
  { fileName: 'recu-2.pdf', bytes: new TextEncoder().encode('contenu deux') },
];

describe('writeZipArchive (archiver 8)', () => {
  beforeEach(() => {
    r2.configured = false;
    r2.uploads.length = 0;
  });

  it('écrit un ZIP lisible sur disque', async () => {
    const { writeZipArchive } = await import('../../src/modules/billing/billing.queue.js');
    const artifact = await writeZipArchive({ schemaName: 'school_a', fileName: 'lot.zip', entries });
    const files = readZip(await readFile(artifact.filePath));
    expect([...files.keys()].sort()).toEqual(['recu-1.pdf', 'recu-2.pdf']);
    expect(files.get('recu-2.pdf')).toBe('contenu deux');
  });

  it('envoie un ZIP lisible vers R2 (en mémoire)', async () => {
    r2.configured = true;
    const { writeZipArchive } = await import('../../src/modules/billing/billing.queue.js');
    const artifact = await writeZipArchive({ schemaName: 'school_a', fileName: 'lot-r2.zip', entries });
    expect(artifact.r2Key).toMatch(/lot-r2\.zip$/);
    expect(r2.uploads).toHaveLength(1);
    expect(r2.uploads[0]?.type).toBe('application/zip');
    const files = readZip(r2.uploads[0]!.bytes);
    expect(files.get('recu-1.pdf')).toBe('contenu un');
  });
});
