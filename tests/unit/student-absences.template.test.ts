import { PDFDocument } from 'pdf-lib';
import { extractText } from 'unpdf';
import { describe, expect, it } from 'vitest';

import type { DocumentBranding } from '../../src/shared/pdf/builder.js';
import { renderStudentAbsencesReport, type StudentAbsenceRow, type StudentAbsencesPayload } from '../../src/shared/pdf/templates/student-absences.js';

const branding: DocumentBranding = { schoolName: 'Collège des Flamboyants', schoolMeta: 'Yamoussoukro', schoolPhone: '+225 07 00 00 09 99', logo: null };
const ISSUED_AT = new Date('2026-11-16T10:30:00Z');

const row = (name: string, absences: number, rate: number | null, sms = 'all_sent', over: Partial<StudentAbsenceRow> = {}): StudentAbsenceRow => ({
  studentName: name, className: '6ème A', absenceCount: absences, absenceRate: rate, parentPhone: '2250700000001', parentPhone2: null, studentMatricule: '26-0001', smsSummary: sms, ...over,
});

const payload = (rows: StudentAbsenceRow[], over: Partial<StudentAbsencesPayload> = {}): StudentAbsencesPayload => ({
  studentLabel: 'Élève', levelName: null, from: '2026-11-01', to: '2026-11-16', rows, ...over,
});

const render = async (p: StudentAbsencesPayload): Promise<{ bytes: Uint8Array; pages: string[] }> => {
  const bytes = await renderStudentAbsencesReport(branding, p, { issuedAt: ISSUED_AT });
  const { text } = await extractText(new Uint8Array(bytes), { mergePages: false });
  return { bytes, pages: text.map((page) => page.replace(/ /g, ' ')) };
};

describe('bilan des absences des élèves : gabarit du socle', () => {
  it('en-tête, bande de synthèse (total des absences en avant) et détail par élève', async () => {
    const { pages } = await render(payload([
      row('KOFFI Mohamed Ady', 5, 12.5), row('KOUAMÉ Serge', 3, 7.5, 'partial', { parentPhone2: '2250700000002' }), row('DIABATÉ Nadia', 2, null, 'none', { parentPhone: null }),
    ], { levelName: '6ème' }));
    const page = pages[0]!;
    for (const expected of [
      'Collège des Flamboyants', 'Yamoussoukro · Tél. +225 07 00 00 09 99', 'BILAN DES ABSENCES', 'Du 1er au 16 nov. 2026', 'Élèves · Niveau 6ème',
      'ÉLÈVES CONCERNÉS', '3', 'TOTAL ABSENCES', '10', 'TAUX MOYEN', '6,7 %', 'NON NOTIFIÉS', '1',
      'Détail par élève', 'ÉLÈVE', 'ABSENCES', 'TAUX', 'CONTACT PARENT', 'ÉTAT SMS',
      'KOFFI Mohamed Ady', '26-0001 - 6ème A', '12,5 %', '+2250700000001', 'Notifié', 'Partiel', 'Non notifié',
      'Bilan édité le 16 novembre 2026 · Document généré par IvoirEdu', 'Page 1 / 1',
    ]) {
      expect([expected, page.includes(expected)]).toEqual([expected, true]);
    }
    // Un seul contact parent est imprimé : le second numéro et son en-tête ne figurent plus dans le tableau.
    expect(page).not.toContain('+2250700000002');
    expect(page).not.toContain('TÉLÉPHONE');
    expect(page).not.toMatch(/null|undefined|NaN/);
    expect(page).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(page).not.toContain('…');
  });

  it('taux et contact parent absents : « — » (jamais « 0,0 % » inventé ni « - »)', async () => {
    const page = (await render(payload([row('DIABATÉ Nadia', 2, null, 'none', { parentPhone: null })]))).pages[0]!;
    expect(page.match(/—/g)!.length).toBeGreaterThanOrEqual(2); // taux et contact parent
  });

  it('libellé d’entité personnalisé (multi-tenant) et sans niveau', async () => {
    const page = (await render(payload([row('KOFFI Ady', 1, 2)], { studentLabel: 'Apprenant' }))).pages[0]!;
    expect(page).toContain('Apprenants');
    expect(page).toContain('APPRENANTS CONCERNÉS');
    expect(page).toContain('Détail par apprenant');
    expect(page).not.toContain('Niveau');
  });

  it('aucune absence : message clair, pas de tableau', async () => {
    const page = (await render(payload([]))).pages[0]!;
    expect(page).toContain('Aucune absence enregistrée sur cette période.');
    expect(page).toContain('0,0 %');
    expect(page).not.toContain('Détail par');
  });

  it('politique `none` : ni cachet, ni signature, ni case du chef', async () => {
    const page = (await render(payload([row('KOFFI Ady', 1, 2)]))).pages[0]!;
    expect(page).not.toMatch(/Cachet|Signature|Fait à|chef de l.établissement/);
  });

  it('150 élèves : en-tête répété sur chaque page, numérotation « n / N », aucune troncature', async () => {
    const many = Array.from({ length: 150 }, (_, i) => row(`ÉLÈVE${i} Prénom`, i % 9, (i % 9) * 2.5, ['all_sent', 'partial', 'none'][i % 3]));
    const { bytes, pages } = await render(payload(many));
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(pages.length);
    expect(pages.length).toBeGreaterThan(2);
    pages.forEach((page, i) => {
      expect(page).toContain('ÉTAT SMS');
      expect(page).toContain(`Page ${i + 1} / ${pages.length}`);
      expect(page).not.toContain('…');
    });
  });

  it('élève au nom très long : le nom passe à la ligne, le document reste valide', async () => {
    const { pages } = await render(payload([row('DIABATÉ-KOUASSI Nadia Aïcha Marie-Françoise Épiphanie de la Providence Divine Sainte-Croix', 4, 10)]));
    expect(pages[0]).toContain('DIABATÉ-KOUASSI');
    expect(pages[0]).toContain('+2250700000001');
  });
});
