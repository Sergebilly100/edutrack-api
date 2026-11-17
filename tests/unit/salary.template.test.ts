import { extractText } from 'unpdf';
import { describe, expect, it } from 'vitest';

import {
  salaryBulkExportBodySchema,
  salaryExportQuerySchema,
  salarySingleExportBodySchema,
} from '../../src/modules/billing/billing.types.js';
import type { DocumentBranding } from '../../src/shared/pdf/builder.js';
import { documentPolicies } from '../../src/shared/pdf/kit/policies.js';
import {
  renderSchoolSalaryBilan,
  renderTeacherMultiPeriodBilan,
  renderTeacherSalaryBilan,
  type SalaryRenderOptions,
  type SchoolSalarySummary,
  type TeacherSalaryDetails,
} from '../../src/shared/pdf/templates/salary.js';

const branding: DocumentBranding = { schoolName: 'Collège des Flamboyants', schoolMeta: 'Yamoussoukro', schoolPhone: '+225 07 00 00 09 99', logo: null };
const ISSUED_AT = new Date('2026-11-16T10:30:00Z');
const UUID = '11111111-1111-4111-8111-111111111111';

const text = async (bytes: Uint8Array): Promise<string[]> => {
  const { text: pages } = await extractText(new Uint8Array(bytes), { mergePages: false });
  return pages.map((page) => page.replace(/ /g, ' '));
};

const details = (month: string, rows = 3, over: Partial<TeacherSalaryDetails['summary']> = {}, paid = false): TeacherSalaryDetails => ({
  month,
  teacher: { id: 't1', name: 'KONÉ Aya Marie', type: 'vacataire', hourlyRate: 3500, monthlySalary: null },
  summary: { hoursPlanned: 12, hoursDone: 10, totalFcfa: 35_000, status: paid ? 'paid' : 'pending', amountAlreadyPaid: paid ? 35_000 : 5_000, amountRemainingToPayNow: paid ? 0 : 30_000, ...over },
  payment: paid ? { paidAt: '2026-06-02T09:00:00.000Z', paidByName: 'Direction Démo', notes: 'Virement reçu' } : { paidAt: null, paidByName: null, notes: null },
  rows: Array.from({ length: rows }, (_, i) => ({
    date: `${month}-${String((i % 28) + 1).padStart(2, '0')}`, slotLabel: '08h00 – 09h00', subject: 'Mathématiques', className: '3ème A',
    attendanceStatus: ['present', 'late', 'absent'][i % 3]!, lateMinutes: i % 3 === 1 ? 10 : null, hoursDone: i % 3 === 2 ? 0 : 1,
  })),
});

const school = (): SchoolSalarySummary => ({
  month: '2026-05',
  items: [
    { teacherName: 'KONÉ Aya Marie', teacherType: 'vacataire', hoursPlanned: 12, hoursDone: 10, totalFcfa: 35_000, amountAlreadyPaid: 35_000, status: 'paid' },
    { teacherName: 'TRAORÉ Issa', teacherType: 'permanent', hoursPlanned: 20, hoursDone: 18, totalFcfa: 150_000, amountAlreadyPaid: 0, status: 'pending' },
    { teacherName: 'DIABATÉ Nadia', teacherType: 'vacataire', hoursPlanned: 8, hoursDone: 0, totalFcfa: null, amountAlreadyPaid: 0, status: 'disputed' },
  ],
});

const opts = (over: SalaryRenderOptions = {}): SalaryRenderOptions => ({ issuedAt: ISSUED_AT, ...over });

describe('bilan des salaires (école) : gabarit du socle', () => {
  it('en-tête, bande de synthèse, tableau par professeur et ligne « Masse salariale du mois »', async () => {
    const page = (await text(await renderSchoolSalaryBilan(branding, school(), opts())))[0]!;
    for (const expected of [
      'Collège des Flamboyants', 'Yamoussoukro · Tél. +225 07 00 00 09 99', 'BILAN DES SALAIRES', 'Mai 2026', '3 professeurs',
      'PROFESSEURS', 'MASSE SALARIALE', '185 000 FCFA', 'DÉJÀ PAYÉ', '35 000 FCFA', 'RESTE À PAYER', '150 000 FCFA',
      'Récapitulatif par professeur', 'PROFESSEUR', 'TYPE', 'H. PRÉVUES', 'H. FAITES', 'TOTAL', 'STATUT',
      'KONÉ Aya Marie', 'Vacataire', 'Permanent', '12 h', 'Payé', 'En attente', 'Litige',
      'Masse salariale du mois',
      'Bilan édité le 16 novembre 2026 · Document généré par IvoirEdu', 'Page 1 / 1',
    ]) {
      expect([expected, page.includes(expected)]).toEqual([expected, true]);
    }
    expect(page).not.toMatch(/null|undefined|NaN/);
  });

  it('montant inconnu : « — » ; aucun bloc cachet vide par défaut', async () => {
    const page = (await text(await renderSchoolSalaryBilan(branding, school(), opts())))[0]!;
    expect(page).toContain('—');
    expect(page).not.toContain('Cachet');
    expect(page).not.toContain('Fait à');
  });

  it('aucun professeur : message clair, pas de tableau', async () => {
    const page = (await text(await renderSchoolSalaryBilan(branding, { month: '2026-05', items: [] }, opts())))[0]!;
    expect(page).toContain('Aucun professeur à rémunérer pour ce mois.');
    expect(page).toContain('0 professeur');
    expect(page).not.toContain('Récapitulatif');
  });

  it('visa du chef : seulement si l’option est cochée', async () => {
    expect((await text(await renderSchoolSalaryBilan(branding, school(), opts({ includeChiefBox: false }))))[0]).not.toContain('Fait à');
    const withVisa = (await text(await renderSchoolSalaryBilan(branding, school(), opts({ includeChiefBox: true }))))[0]!;
    expect(withVisa).toContain('Fait à Yamoussoukro, le 16 novembre 2026');
    expect(withVisa).toMatch(/chef de l.établissement/);
  });

  it('visa coché mais image illisible : le bilan est généré (case vide avec libellé)', async () => {
    const bad = { unified: { bytes: new Uint8Array([5, 5]), format: 'png' as const }, legacy: { stamp: null, signature: null } };
    expect((await text(await renderSchoolSalaryBilan(branding, school(), opts({ includeChiefBox: true, seals: bad }))))[0]).toMatch(/chef de l.établissement/);
  });

  it('beaucoup de professeurs : en-tête répété, total sur la dernière page', async () => {
    const many: SchoolSalarySummary = { month: '2026-05', items: Array.from({ length: 80 }, (_, i) => ({ teacherName: `PROF${i} Prénom`, teacherType: 'vacataire', hoursPlanned: 10, hoursDone: 8, totalFcfa: 28_000, amountAlreadyPaid: 0, status: 'pending' })) };
    const pages = await text(await renderSchoolSalaryBilan(branding, many, opts()));
    expect(pages.length).toBeGreaterThan(1);
    pages.forEach((page) => expect(page).toContain('H. PRÉVUES'));
    expect(pages[pages.length - 1]).toContain('Masse salariale du mois');
    expect(pages[0]).not.toContain('Masse salariale du mois');
  });
});

describe('bilan de salaire (professeur, un mois) : gabarit du socle', () => {
  it('identité, bande de synthèse (reste à payer), séances et total des heures', async () => {
    const page = (await text(await renderTeacherSalaryBilan(branding, details('2026-05'), opts())))[0]!;
    for (const expected of [
      'BILAN DE SALAIRE', 'Mai 2026', 'PROFESSEUR', 'KONÉ Aya Marie', 'STATUT', 'Vacataire', 'RÉMUNÉRATION', '3 500 FCFA / h', 'PÉRIODE',
      'HEURES PRÉVUES', '12 h', 'HEURES FAITES', '10 h', 'MONTANT TOTAL', '35 000 FCFA', 'RESTE À PAYER', '30 000 FCFA',
      'Détail des séances', 'DATE', 'CRÉNEAU', 'MATIÈRE / CLASSE', 'PRÉSENCE', 'HEURES',
      '1er mai 2026', 'Mathématiques · 3ème A', 'Présent', 'Retard 10 min', 'Absent',
      'Total des heures faites',
    ]) {
      expect([expected, page.includes(expected)]).toEqual([expected, true]);
    }
    expect(page).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(page).not.toMatch(/null|undefined|NaN/);
  });

  it('salaire payé : « Statut : Payé » et dernier paiement', async () => {
    const page = (await text(await renderTeacherSalaryBilan(branding, details('2026-05', 3, {}, true), opts())))[0]!.replace(/\s+/g, ' ');
    expect(page).toContain('STATUT Payé');
    expect(page).toContain('Dernier paiement le 2 juin 2026 par Direction Démo. Note : Virement reçu');
    expect(page).not.toContain('RESTE À PAYER');
  });

  it('aucune séance : message clair, pas de tableau', async () => {
    const page = (await text(await renderTeacherSalaryBilan(branding, details('2026-05', 0), opts())))[0]!;
    expect(page).toContain('Aucune séance enregistrée pour cette période.');
    expect(page).not.toContain('Détail des séances');
  });

  it('rémunération non renseignée et montant inconnu : jamais vide', async () => {
    const d = details('2026-05', 1, { totalFcfa: null });
    d.teacher.hourlyRate = null;
    const page = (await text(await renderTeacherSalaryBilan(branding, d, opts())))[0]!;
    expect(page).toContain('Taux non renseigné');
    expect(page).toContain('—');
  });

  it('plus de pastilles ni de bloc « Cachet / Signature » vide ; visa seulement si coché', async () => {
    expect((await text(await renderTeacherSalaryBilan(branding, details('2026-05'), opts())))[0]).not.toMatch(/Cachet|Fait à/);
    expect((await text(await renderTeacherSalaryBilan(branding, details('2026-05'), opts({ includeChiefBox: true }))))[0]).toContain('Fait à Yamoussoukro');
  });

  it('80 séances : en-tête répété, total des heures sur la dernière page', async () => {
    const pages = await text(await renderTeacherSalaryBilan(branding, details('2026-05', 80), opts()));
    expect(pages.length).toBeGreaterThan(1);
    pages.forEach((page) => expect(page).toContain('CRÉNEAU'));
    expect(pages[pages.length - 1]).toContain('Total des heures faites');
  });
});

describe('bilan de salaire multi-période : gabarit du socle', () => {
  const months = ['2026-03', '2026-04', '2026-05'].map((m) => details(m, 4));

  it('récapitulatif cumulé puis une section par mois, dans l’ordre', async () => {
    const pages = await text(await renderTeacherMultiPeriodBilan(branding, '2026-03', '2026-05', months, opts()));
    const all = pages.join('\n');
    for (const expected of ['BILAN DE SALAIRE', 'Mars – mai 2026', 'KONÉ Aya Marie', '3 mois', 'TOTAL PÉRIODE', '105 000 FCFA', 'DÉJÀ PAYÉ', '15 000 FCFA']) {
      expect([expected, all.includes(expected)]).toEqual([expected, true]);
    }
    expect(all.indexOf('Mars 2026')).toBeLessThan(all.indexOf('Avril 2026'));
    expect(all.indexOf('Avril 2026')).toBeLessThan(all.indexOf('Mai 2026'));
    expect(all).not.toContain('Cachet');
  });

  it('12 mois de 25 séances : titre de mois jamais seul en bas de page, en-tête de tableau toujours présent', async () => {
    const year = Array.from({ length: 12 }, (_, i) => details(`2026-${String(i + 1).padStart(2, '0')}`, 25));
    const pages = await text(await renderTeacherMultiPeriodBilan(branding, '2026-01', '2026-12', year, opts()));
    expect(pages.length).toBeGreaterThan(3);
    for (const page of pages) {
      const lines = page.split('\n');
      // Un titre de mois est toujours suivi, sur la même page, de la bande de synthèse.
      lines.forEach((line, i) => {
        if (/^(Janvier|Février|Mars|Avril|Mai|Juin|Juillet|Août|Septembre|Octobre|Novembre|Décembre) 2026$/.test(line.trim())) {
          expect(lines.slice(i + 1).some((l) => l.includes('HEURES PRÉVUES'))).toBe(true);
        }
      });
    }
  });

  it('visa du chef sur demande uniquement', async () => {
    expect((await text(await renderTeacherMultiPeriodBilan(branding, '2026-03', '2026-05', months, opts())))[0]).not.toContain('Fait à');
    const last = (await text(await renderTeacherMultiPeriodBilan(branding, '2026-03', '2026-05', months, opts({ includeChiefBox: true })))).join('\n');
    expect(last).toContain('Fait à Yamoussoukro');
  });
});

describe('bilans de salaire : politiques et option d’export (API)', () => {
  it('politiques validées : optional-off pour l’école et le professeur', () => {
    expect(documentPolicies['salary-school'].chiefBox).toBe('optional-off');
    expect(documentPolicies['salary-teacher'].chiefBox).toBe('optional-off');
    expect(documentPolicies['salary-payment-history'].chiefBox).toBe('none');
  });

  it('paramètre de requête include_chief_box (export école / professeur en GET)', () => {
    expect(salaryExportQuerySchema.parse({ month: '2026-05', include_chief_box: 'true' }).include_chief_box).toBe(true);
    expect(salaryExportQuerySchema.parse({ month: '2026-05', include_chief_box: 'false' }).include_chief_box).toBe(false);
    expect(salaryExportQuerySchema.parse({ month: '2026-05' }).include_chief_box).toBeUndefined();
    expect(() => salaryExportQuerySchema.parse({ month: '2026-05', include_chief_box: 'oui' })).toThrow();
  });

  it('corps includeChiefBox (export professeur et groupé en POST) : booléen facultatif', () => {
    expect(salarySingleExportBodySchema.parse({ teacherId: UUID, periodMonth: '2026-05', includeChiefBox: true }).includeChiefBox).toBe(true);
    expect(salaryBulkExportBodySchema.parse({ periodFrom: '2026-03', periodTo: '2026-05', includeChiefBox: false }).includeChiefBox).toBe(false);
    expect(salaryBulkExportBodySchema.parse({ periodFrom: '2026-03', periodTo: '2026-05' }).includeChiefBox).toBeUndefined();
    expect(() => salaryBulkExportBodySchema.parse({ periodFrom: '2026-03', periodTo: '2026-05', includeChiefBox: 'true' })).toThrow();
  });
});
