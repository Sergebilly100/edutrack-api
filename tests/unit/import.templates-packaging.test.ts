import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const importTypes = ['students', 'teachers', 'schedule'] as const;

describe('import templates packaging', () => {
  it('keeps all import templates available in the Docker runtime image', () => {
    for (const type of importTypes) {
      expect(existsSync(path.join(process.cwd(), 'templates', `${type}.xlsx`))).toBe(true);
    }

    const dockerignore = readFileSync(path.join(process.cwd(), '.dockerignore'), 'utf8');
    expect(dockerignore.split(/\r?\n/).map((line) => line.trim())).not.toContain('templates/');

    const dockerfile = readFileSync(path.join(process.cwd(), 'Dockerfile'), 'utf8');
    // Image exécutée sous l'utilisateur node (sécurité, 03/12/2026) : la copie lui attribue les fichiers.
    expect(dockerfile).toMatch(/COPY (--chown=node:node )?--from=build \/app\/templates \.\/templates/);
  });
});

it('C10 ships a profile/contract template without subjects or classes and explains later assignments', async () => {
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path.join(process.cwd(), 'templates', 'teachers.xlsx'));
  const headers = workbook.worksheets[0].getRow(1).values as string[];
  expect(headers).toContain('Téléphone'); expect(headers).toContain('Email');
  expect(headers.some((header) => /Matière|Classe/.test(header))).toBe(false);
  expect(workbook.getWorksheet('INSTRUCTIONS')?.getRow(3).getCell(1).text).toContain('Après les inscriptions');
});

it('ships a schedule template made to be filled in: exact headers, empty EDT sheet, examples in INSTRUCTIONS', async () => {
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path.join(process.cwd(), 'templates', 'schedule.xlsx'));

  // Le parseur ne lit que la première feuille : elle doit rester « EDT ».
  expect(workbook.worksheets[0].name).toBe('EDT');
  const edt = workbook.getWorksheet('EDT')!;
  const headers = (edt.getRow(1).values as string[]).slice(1);
  expect(headers).toEqual(['Nom professeur*', 'Classe*', 'Matière*', 'Jour*', 'Créneau*', 'Salle', 'Bâtiment salle', 'Capacité salle']);
  // Aucune ligne d'exemple dans la feuille importée : un exemple oublié serait importé comme un vrai cours.
  expect(edt.actualRowCount).toBe(1);

  const instructions = workbook.getWorksheet('INSTRUCTIONS');
  expect(instructions).toBeDefined();
  const text: string[] = [];
  instructions!.eachRow((row) => row.eachCell((cell) => { text.push(String(cell.value ?? '')); }));
  expect(text.join('\n')).toContain('07:15 - 08:05');
  expect(text.join('\n')).toContain('Lundi');
});
