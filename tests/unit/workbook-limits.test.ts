import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import ExcelJS from 'exceljs';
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
