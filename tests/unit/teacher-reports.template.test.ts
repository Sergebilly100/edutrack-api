import { PDFDocument } from 'pdf-lib';
import { extractText } from 'unpdf';
import { describe, expect, it } from 'vitest';

import type { DocumentBranding } from '../../src/shared/pdf/builder.js';
import { documentPolicies, resolveChiefBox } from '../../src/shared/pdf/kit/policies.js';
import { formatShortDateTime } from '../../src/shared/pdf/kit/formats.js';
import { renderPaymentHistory, type PaymentHistoryItem } from '../../src/shared/pdf/templates/payment-history.js';
import { renderTeacherAttendanceReport, type TeacherAttendanceRow } from '../../src/shared/pdf/templates/teacher-attendance.js';
import { renderTeacherHoursReport, type TeacherHoursRow } from '../../src/shared/pdf/templates/teacher-hours.js';

const branding: DocumentBranding = { schoolName: 'Collège des Flamboyants', schoolMeta: 'Yamoussoukro', schoolPhone: '+225 07 00 00 09 99', logo: null };
const ISSUED_AT = new Date('2026-11-16T10:30:00Z');
const opts = { issuedAt: ISSUED_AT };

const pages = async (bytes: Uint8Array): Promise<string[]> => {
  const { text } = await extractText(new Uint8Array(bytes), { mergePages: false });
  return text.map((page) => page.replace(/ /g, ' '));
};

const expectCommon = (text: string): void => {
  expect(text).not.toMatch(/null|undefined|NaN/);
  expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  // Aucune colonne tronquée avec « … » sur ces jeux de données.
  expect(text).not.toContain('…');
  // Politique `none` : jamais de case cachet / signature, ni bloc vide de l'ancien gabarit.
  expect(text).not.toMatch(/Cachet|Signature|Fait à|chef de l.établissement/);
};

describe('politique `none` des rapports', () => {
  it('historique, heures, présence : jamais de case du chef, même si l’option est demandée', () => {
    for (const type of ['salary-payment-history', 'teacher-hours', 'teacher-attendance', 'student-absences'] as const) {
      expect(documentPolicies[type].chiefBox).toBe('none');
      expect(resolveChiefBox(type, true)).toEqual({ show: false, loadImage: false });
    }
  });
});

describe('historique des paiements : gabarit du socle', () => {
  const item = (month: string, amount: number, status = 'paid', over: Partial<PaymentHistoryItem> = {}): PaymentHistoryItem => ({
    month, amountFcfa: amount, hoursPaid: 10, status, paidAt: '2026-06-02T09:14:00.000Z', paidByName: 'Direction Démo', notes: null, ...over,
  });
  const payload = (items: PaymentHistoryItem[]) => ({ teacher: { name: 'KONÉ Aya Marie', type: 'vacataire' }, periodFrom: '2026-01', periodTo: '2026-04', items });

  it('en-tête, identité, bande de synthèse, détail mensuel et total', async () => {
    const page = (await pages(await renderPaymentHistory(branding, payload([item('2026-02', 35_000), item('2026-01', 28_000), item('2026-03', 30_000, 'pending', { paidAt: null, paidByName: null, hoursPaid: null })]), opts)))[0]!;
    for (const expected of [
      'Collège des Flamboyants', 'Yamoussoukro · Tél. +225 07 00 00 09 99', 'HISTORIQUE DES PAIEMENTS', 'Janv. – avr. 2026',
      'PROFESSEUR', 'KONÉ Aya Marie', 'STATUT', 'Vacataire', 'PÉRIODE COUVERTE', 'PAIEMENTS', '3 enregistrements',
      'TOTAL VERSÉ', '93 000 FCFA', 'HEURES PAYÉES', '20 h', 'MOIS SOLDÉS', '2 / 3',
      'Détail des paiements', 'MOIS', 'MONTANT', 'HEURES', 'STATUT', 'PAYÉ LE', 'PAR',
      'Janvier 2026', 'Février 2026', 'Mars 2026', 'Payé', 'En attente', '2 juin 2026, 09:14', 'Direction Démo',
      'Total versé',
      'Historique édité le 16 novembre 2026 · Document généré par IvoirEdu', 'Page 1 / 1',
    ]) {
      expect([expected, page.includes(expected)]).toEqual([expected, true]);
    }
    expect(page.indexOf('Janvier 2026')).toBeLessThan(page.indexOf('Février 2026'));
    expectCommon(page);
  });

  it('heures, date et payeur absents : « — »', async () => {
    const page = (await pages(await renderPaymentHistory(branding, payload([item('2026-03', 30_000, 'pending', { paidAt: null, paidByName: null, hoursPaid: null })]), opts)))[0]!;
    expect(page.match(/—/g)!.length).toBeGreaterThanOrEqual(3);
    expectCommon(page);
  });

  it('un seul paiement : « 1 enregistrement » ; aucun paiement : message clair, pas de tableau', async () => {
    expect((await pages(await renderPaymentHistory(branding, payload([item('2026-01', 28_000)]), opts)))[0]).toContain('1 enregistrement');
    const empty = (await pages(await renderPaymentHistory(branding, payload([]), opts)))[0]!;
    expect(empty).toContain('Aucun paiement enregistré sur cette période.');
    expect(empty).not.toContain('Détail des paiements');
  });

  it('beaucoup de mois : en-tête répété, total sur la dernière page', async () => {
    const many = Array.from({ length: 36 }, (_, i) => item(`${2023 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`, 30_000));
    const result = await pages(await renderPaymentHistory(branding, { ...payload(many), periodFrom: '2023-01', periodTo: '2025-12' }, opts));
    expect(result.length).toBeGreaterThan(1);
    result.forEach((page) => expect(page).toContain('PAYÉ LE'));
    expect(result[result.length - 1]).toMatch(/Total versé\s+\d/);
  });
});

describe('bilan des heures : gabarit du socle', () => {
  const row = (i: number, status: string | null, over: Partial<TeacherHoursRow> = {}): TeacherHoursRow => ({
    date: `2026-05-${String((i % 28) + 1).padStart(2, '0')}`, subject: 'Mathématiques', className: '3ème A', roomName: 'Salle 12', startTime: '08:00:00', endTime: '10:00:00',
    attendanceStatus: status, lateMinutes: status === 'late' ? 10 : null, rollcallDone: status !== null, studentPresentCount: 28, studentAbsentCount: 2, studentTotalCount: 30, ...over,
  });
  const payload = (rows: TeacherHoursRow[]) => ({ teacher: { name: 'KONÉ Aya Marie' }, periodFrom: '2026-05-01', periodTo: '2026-05-31', rows });

  it('en-tête, synthèse et détail des séances', async () => {
    const page = (await pages(await renderTeacherHoursReport(branding, payload([row(0, 'present'), row(1, 'late'), row(2, 'absent'), row(3, null, { roomName: '' })]), opts)))[0]!;
    for (const expected of [
      'BILAN DES HEURES', 'Du 1er au 31 mai 2026', 'PROFESSEUR', 'KONÉ Aya Marie', 'PÉRIODE',
      'SÉANCES', '4', 'PRÉSENCES', '2 / 4', 'RETARDS', '1', 'TAUX DE PRÉSENCE', '50 %',
      'Détail des séances', 'DATE', 'CRÉNEAU', 'MATIÈRE / CLASSE', 'SALLE', 'PRÉSENCE', 'APPEL ÉLÈVES',
      '1er mai 2026', '08:00 – 10:00', 'Mathématiques · 3ème A', 'Salle 12', 'Présent', 'Retard 10 min', 'Absent', 'Non pointé', '28/30', 'Non fait',
      'Bilan édité le 16 novembre 2026 · Document généré par IvoirEdu',
    ]) {
      expect([expected, page.includes(expected)]).toEqual([expected, true]);
    }
    expectCommon(page);
  });

  it('aucune séance : message clair, taux à 0 %', async () => {
    const page = (await pages(await renderTeacherHoursReport(branding, payload([]), opts)))[0]!;
    expect(page).toContain('Aucune séance enregistrée sur cette période.');
    expect(page).toContain('0 %');
    expect(page).not.toContain('Détail des séances');
  });

  it('120 séances : en-tête répété sur chaque page', async () => {
    const result = await pages(await renderTeacherHoursReport(branding, payload(Array.from({ length: 120 }, (_, i) => row(i, 'present'))), opts));
    expect(result.length).toBeGreaterThan(2);
    result.forEach((page, i) => {
      expect(page).toContain('CRÉNEAU');
      expect(page).toContain(`Page ${i + 1} / ${result.length}`);
    });
  });
});

describe('bilan de présence des professeurs : gabarit du socle', () => {
  const row = (name: string, rate: number, over: Partial<TeacherAttendanceRow> = {}): TeacherAttendanceRow => ({
    teacherName: name, teacherType: 'vacataire', attendanceRate: rate, presentCount: 18, totalScheduled: 20, hoursDone: 36, hoursScheduled: 40, lateCount: 2, roomMismatchCount: 0, rollcallMissingCount: 0, ...over,
  });
  const payload = (rows: TeacherAttendanceRow[]) => ({ from: '2026-11-01', to: '2026-11-16', rows });

  it('en-tête, bande de synthèse (taux moyen en avant) et détail par professeur', async () => {
    const page = (await pages(await renderTeacherAttendanceReport(branding, payload([
      row('KONÉ Aya Marie', 90), row('TRAORÉ Issa', 40, { teacherType: 'permanent', roomMismatchCount: 1, rollcallMissingCount: 2 }), row('DIABATÉ Nadia', 75.5, { lateCount: 0 }),
    ]), opts)))[0]!;
    for (const expected of [
      'BILAN DE PRÉSENCE DES PROFESSEURS', 'Du 1er au 16 nov. 2026',
      'PROFESSEURS', '3', 'TAUX MOYEN', '68,5 %', 'RETARDS', '4', 'ANOMALIES', '3',
      'Détail par professeur', 'PROFESSEUR', 'TYPE', 'TAUX', 'PRÉSENCES', 'HEURES', 'ANOMALIES',
      'KONÉ Aya Marie', 'Vacataire', 'Permanent', '90 %', '40 %', '18/20', '36 h / 40 h', 'OK',
      'Bilan édité le 16 novembre 2026 · Document généré par IvoirEdu',
    ]) {
      expect([expected, page.includes(expected)]).toEqual([expected, true]);
    }
    expectCommon(page);
  });

  it('aucune donnée : message clair', async () => {
    const page = (await pages(await renderTeacherAttendanceReport(branding, payload([]), opts)))[0]!;
    expect(page).toContain('Aucune donnée de présence sur cette période.');
    expect(page).toContain('0,0 %');
  });

  it('beaucoup de professeurs : PDF valide, en-tête répété', async () => {
    const bytes = await renderTeacherAttendanceReport(branding, payload(Array.from({ length: 90 }, (_, i) => row(`PROF${i} Prénom`, 80))), opts);
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(1);
    (await pages(bytes)).forEach((page) => expect(page).toContain('PRÉSENCES'));
  });
});

describe('format date + heure du socle', () => {
  it('« 2 juin 2026, 09:14 » dans le fuseau de l’école ; absent ou invalide : « — »', () => {
    expect(formatShortDateTime('2026-06-02T09:14:00.000Z').replace(/ /g, ' ')).toBe('2 juin 2026, 09:14');
    expect(formatShortDateTime(null)).toBe('—');
    expect(formatShortDateTime('pas une date')).toBe('—');
  });
});
