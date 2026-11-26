/**
 * Audit n°2 U7 (#18) : le plafond « taille décompressée » lit les tailles DÉCLARÉES dans le répertoire central du ZIP.
 * Un classeur dont la taille déclarée est falsifiée contourne-t-il le plafond ? Mesure : durée et pic mémoire (RSS).
 *   npx tsx scripts/audit/u7-zip-lie.mts build <dir> <rows>     génère honest.xlsx et forged.xlsx
 *   npx tsx scripts/audit/u7-zip-lie.mts probe <fichier>         parseMappingWorkbook, affiche résultat/durée/RSS max
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [mode, arg, rowsArg] = process.argv.slice(2);

if (mode === 'build') {
  const { default: JSZip } = await import('jszip');
  const ExcelJS = (await import('exceljs')).default;
  const base = new ExcelJS.Workbook();
  const sheet = base.addWorksheet('Feuille1');
  sheet.addRow(['Nom', 'Prénom']);
  sheet.addRow(['A', 'B']);
  const baseBuffer = Buffer.from(await base.xlsx.writeBuffer());
  const rows = Number(rowsArg ?? 1_500_000);
  const zip = await JSZip.loadAsync(baseBuffer);
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>';
  const parts: string[] = [head];
  for (let i = 1; i <= rows; i += 1) parts.push(`<row r="${i}"><c r="A${i}" t="inlineStr"><is><t>x</t></is></c><c r="B${i}" t="inlineStr"><is><t>y</t></is></c></row>`);
  parts.push('</sheetData></worksheet>');
  const xml = parts.join('');
  zip.file('xl/worksheets/sheet1.xml', xml);
  const honest = Buffer.from(await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } }));
  mkdirSync(arg!, { recursive: true });
  writeFileSync(join(arg!, 'honest.xlsx'), honest);
  // Falsification : taille décompressée déclarée du répertoire central ramenée à 1 000 octets pour sheet1.xml.
  const forged = Buffer.from(honest);
  let eocd = forged.length - 22;
  while (eocd >= 0 && forged.readUInt32LE(eocd) !== 0x06054b50) eocd -= 1;
  const entries = forged.readUInt16LE(eocd + 10);
  let offset = forged.readUInt32LE(eocd + 16);
  for (let index = 0; index < entries; index += 1) {
    const nameLength = forged.readUInt16LE(offset + 28);
    const name = forged.toString('utf8', offset + 46, offset + 46 + nameLength);
    if (name === 'xl/worksheets/sheet1.xml') forged.writeUInt32LE(1000, offset + 24);
    offset += 46 + nameLength + forged.readUInt16LE(offset + 30) + forged.readUInt16LE(offset + 32);
  }
  writeFileSync(join(arg!, 'forged.xlsx'), forged);
  console.log(JSON.stringify({ rows, xmlMB: Math.round(xml.length / 1048576), honestKB: Math.round(honest.length / 1024) }));
} else if (mode === 'probe') {
  const { parseMappingWorkbook } = await import('../../src/shared/import-mapping/workbook.js');
  const buffer = readFileSync(arg!);
  let peak = 0;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 20);
  const t0 = Date.now();
  let outcome = 'ok';
  try { const parsed = await parseMappingWorkbook(buffer); outcome = `ok rows=${parsed.rows.length}`; }
  catch (error) { outcome = `${(error as { code?: string }).code ?? 'erreur'}: ${(error as Error).message.slice(0, 80)}`; }
  peak = Math.max(peak, process.memoryUsage().rss);
  clearInterval(timer);
  console.log(JSON.stringify({ file: arg, outcome, ms: Date.now() - t0, peakRssMB: Math.round(peak / 1048576) }));
}
