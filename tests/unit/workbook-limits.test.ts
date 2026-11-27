import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';

import { parseMappingWorkbook } from '../../src/shared/import-mapping/workbook.js';
import {
  assertWorkbookRowCount,
  assertWorkbookUncompressedSize,
  declaredUncompressedSize,
  WorkbookLimitError,
} from '../../src/shared/import-mapping/workbook-limits.js';

// Audit T6 (F-T6-01) : bombes de décompression et fichiers démesurés.

/** Classeur écrit comme par Excel (chaînes partagées). */
const standardWorkbook = async (rows: number): Promise<Buffer> => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Élèves');
  sheet.addRow(['Matricule', 'Prénom*', 'Nom*']);
  for (let row = 1; row <= rows; row += 1) sheet.addRow([`M${row}`, `Prénom ${row}`, `Nom ${row}`]);
  return Buffer.from(await workbook.xlsx.writeBuffer());
};

/** Classeur écrit en flux, valeurs identiques : très compressible (bombe). */
const repetitiveWorkbook = async (rows: number): Promise<Buffer> => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wb-limits-'));
  const file = path.join(dir, 'bomb.xlsx');
  const writer = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: file, useSharedStrings: false });
  const sheet = writer.addWorksheet('Élèves');
  sheet.addRow(['Matricule', 'Prénom*', 'Nom*']).commit();
  for (let row = 1; row <= rows; row += 1) sheet.addRow(['AAAAAAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAA', 'AAAAAAAAAAAAAAAAAAAA']).commit();
  await sheet.commit();
  await writer.commit();
  const buffer = readFileSync(file);
  rmSync(dir, { recursive: true, force: true });
  return buffer;
};

describe('taille décompressée (contrôle avant chargement)', () => {
  it('lit la taille décompressée déclarée dans le ZIP, sans décompresser', async () => {
    const buffer = await standardWorkbook(50);
    const size = declaredUncompressedSize(buffer);
    expect(size).toBeGreaterThan(buffer.length);
  });

  it('refuse une bombe de décompression avant tout chargement', async () => {
    const buffer = await repetitiveWorkbook(20_000);
    expect(buffer.length).toBeLessThan(1024 * 1024);
    expect(() => assertWorkbookUncompressedSize(buffer, 2 * 1024 * 1024))
      .toThrow(expect.objectContaining({ code: 'IMPORT_TOO_LARGE_UNCOMPRESSED', statusCode: 400 }));
  });

  it('accepte un classeur réaliste et ignore ce qui n\'est pas un ZIP', async () => {
    expect(() => assertWorkbookUncompressedSize(Buffer.from('pas un classeur'))).not.toThrow();
    expect(() => assertWorkbookUncompressedSize(Buffer.alloc(0))).not.toThrow();
  });
});

describe('nombre de lignes (après chargement)', () => {
  it('refuse au-delà du plafond', () => {
    expect(() => assertWorkbookRowCount(20_001, 20_000)).toThrow(WorkbookLimitError);
    expect(() => assertWorkbookRowCount(20_000, 20_000)).not.toThrow();
  });

  it('parseMappingWorkbook lit un classeur standard sous les plafonds', async () => {
    const result = await parseMappingWorkbook(await standardWorkbook(3));
    expect(result.rows).toHaveLength(3);
  });
});

/** ZIP dont la taille déclarée de la feuille est falsifiée (F2-U7-03) : 1 000 octets déclarés, `megabytes` Mo réels. */
const forgedWorkbook = async (megabytes: number): Promise<Buffer> => {
  const base = new ExcelJS.Workbook();
  base.addWorksheet('Feuille1').addRow(['Nom', 'Prénom']);
  const zip = await JSZip.loadAsync(Buffer.from(await base.xlsx.writeBuffer()));
  const head = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>');
  const row = Buffer.from('<row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row>');
  const tail = Buffer.from('</sheetData></worksheet>');
  const count = Math.floor((megabytes * 1048576) / row.length);
  const body = Buffer.alloc(head.length + count * row.length + tail.length);
  head.copy(body, 0);
  for (let index = 0; index < count; index += 1) row.copy(body, head.length + index * row.length);
  tail.copy(body, head.length + count * row.length);
  zip.file('xl/worksheets/sheet1.xml', body);
  const forged = Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } }));
  let eocd = forged.length - 22;
  while (eocd >= 0 && forged.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  const entries = forged.readUInt16LE(eocd + 10);
  let offset = forged.readUInt32LE(eocd + 16);
  for (let index = 0; index < entries; index += 1) {
    const nameLength = forged.readUInt16LE(offset + 28);
    if (forged.toString('utf8', offset + 46, offset + 46 + nameLength) === 'xl/worksheets/sheet1.xml') forged.writeUInt32LE(1000, offset + 24);
    offset += 46 + nameLength + forged.readUInt16LE(offset + 30) + forged.readUInt16LE(offset + 32);
  }
  return forged;
};

describe('taille décompressée réelle (F2-U7-03)', () => {
  it('refuse un ZIP dont la taille déclarée est falsifiée, sans produire plus que le budget', async () => {
    const forged = await forgedWorkbook(24);
    expect(forged.length).toBeLessThan(200 * 1024);
    // La taille déclarée passe le contrôle 1 (1 000 octets) : seul le contrôle de la taille réelle l'arrête.
    expect(declaredUncompressedSize(forged)!).toBeLessThan(1024 * 1024);
    const before = process.memoryUsage().rss;
    expect(() => assertWorkbookUncompressedSize(forged, 4 * 1024 * 1024))
      .toThrow(expect.objectContaining({ code: 'IMPORT_TOO_LARGE_UNCOMPRESSED', statusCode: 400 }));
    // Le budget (4 Mo) borne la mémoire : bien en dessous des 24 Mo réels du fichier.
    expect(process.memoryUsage().rss - before).toBeLessThan(20 * 1024 * 1024);
  });

  it('accepte un classeur honnête et un ZIP tronqué (laissé à la lecture normale)', async () => {
    const honest = await standardWorkbook(200);
    expect(() => assertWorkbookUncompressedSize(honest)).not.toThrow();
    expect(() => assertWorkbookUncompressedSize(honest.subarray(0, honest.length - 40))).not.toThrow();
  });

  it('parseMappingWorkbook refuse le ZIP falsifié avant tout chargement', async () => {
    const forged = await forgedWorkbook(24);
    await expect(parseMappingWorkbook(forged)).rejects.toMatchObject({ code: 'IMPORT_TOO_LARGE_UNCOMPRESSED' });
  });
});
