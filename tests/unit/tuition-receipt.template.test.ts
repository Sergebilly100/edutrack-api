import { PDFDocument } from 'pdf-lib';
import { extractText } from 'unpdf';
import { describe, expect, it, vi } from 'vitest';

import type { FinanceRepository } from '../../src/modules/finance/finance.repository.js';
import { FinanceService } from '../../src/modules/finance/finance.service.js';
import type { DocumentBranding } from '../../src/shared/pdf/builder.js';
import { renderTuitionReceipt, type TuitionReceiptPayload } from '../../src/shared/pdf/templates/tuition-receipt.js';

const branding: DocumentBranding = { schoolName: 'Collège des Flamboyants', schoolMeta: 'Yamoussoukro', schoolPhone: '+225 07 00 00 09 99', logo: null };
const ISSUED_AT = new Date('2026-11-16T10:30:00Z');

const payload = (over: Partial<TuitionReceiptPayload> = {}): TuitionReceiptPayload => ({
  receiptNumber: 'REC-0000000004',
  studentName: 'KOFFI Mohamed Ady',
  studentMatricule: 'ETS-234982',
  className: '6ème A',
  schoolYearLabel: '03/2026 – 12/2026',
  amount: 100_000,
  currency: 'FCFA',
  method: 'cash',
  paymentDate: '2026-11-05',
  paidAt: null,
  createdAt: '2026-11-05T09:00:00.000Z',
  schoolReceiptReference: 'REF-2532',
  remainingDue: 100_000,
  totalDue: 300_000,
  cumulativePaidAfterPayment: 200_000,
  remainingAfterPayment: 100_000,
  subscriptionLines: [],
  ...over,
});

const render = async (over: Partial<TuitionReceiptPayload> = {}, b: DocumentBranding = branding): Promise<{ bytes: Uint8Array; pages: string[] }> => {
  const bytes = await renderTuitionReceipt(b, payload(over), { issuedAt: ISSUED_AT });
  const { text } = await extractText(new Uint8Array(bytes), { mergePages: false });
  return { bytes, pages: text.map((page) => page.replace(/ /g, ' ')) };
};

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

describe('reçu de paiement : gabarit du socle', () => {
  it('deux exemplaires (famille et école) sur UNE page A4, séparés par une ligne de découpe', async () => {
    const { pages } = await render();
    expect(pages).toHaveLength(1);
    const text = pages[0]!;
    expect(count(text, 'N° REC-0000000004')).toBe(2);
    expect(text).toContain('Exemplaire famille');
    expect(text).toContain('Exemplaire école');
    expect(text).toContain('Découper ici');
    expect(text.indexOf('Exemplaire famille')).toBeLessThan(text.indexOf('Découper ici'));
    expect(text.indexOf('Découper ici')).toBeLessThan(text.indexOf('Exemplaire école'));
  });

  it('libellés et valeurs du reçu (maquette)', async () => {
    const text = (await render()).pages[0]!;
    for (const expected of [
      'Collège des Flamboyants', 'Yamoussoukro · Tél. +225 07 00 00 09 99', 'REÇU DE PAIEMENT', 'KOFFI Mohamed Ady',
      'MATRICULE', 'ETS-234982', 'CLASSE', '6ème A', 'ANNÉE SCOLAIRE', '03/2026 – 12/2026', 'DATE DU PAIEMENT', '5 novembre 2026',
      'MODE', 'Espèces', 'RÉFÉRENCE ÉCOLE', 'REF-2532', 'MONTANT REÇU', '100 000 FCFA',
      'Arrêté le présent reçu à la somme de', 'cent mille francs CFA',
      'TOTAL DÛ', '300 000 FCFA', 'CUMUL VERSÉ APRÈS CE PAIEMENT', '200 000 FCFA', 'RESTE À PAYER',
      'Ce reçu numérique atteste l’enregistrement du paiement dans IvoirEdu. Il ne nécessite ni signature ni cachet.',
      'Reçu édité le 16 novembre 2026 · Document généré par IvoirEdu', 'Page 1 / 1',
    ]) {
      expect([expected, text.includes(expected)]).toEqual([expected, true]);
    }
    // La carte « Devise » et l'ancien « Reste dû cumulé » n'existent plus.
    expect(text).not.toContain('DEVISE');
    expect(text).not.toContain('Reste dû cumulé');
  });

  it('aucune valeur technique : ni « null », « undefined », ni date AAAA-MM-JJ, ni heure par défaut', async () => {
    const text = (await render({ studentMatricule: null, schoolReceiptReference: null })).pages[0]!;
    expect(text).not.toMatch(/null|undefined|NaN/);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(text).not.toMatch(/00:00/);
    expect(text).toContain('—');
  });

  it('valeurs absentes : « — » (matricule, référence, cumul, reste)', async () => {
    const text = (await render({ studentMatricule: null, schoolReceiptReference: '  ', cumulativePaidAfterPayment: null, remainingAfterPayment: null })).pages[0]!;
    expect(count(text, '—')).toBeGreaterThanOrEqual(8); // 4 valeurs × 2 exemplaires
  });

  it('numéro absent : jamais « N° » suivi d’un libellé d’erreur', async () => {
    const text = (await render({ receiptNumber: '  ' })).pages[0]!;
    expect(text).toContain('Sans numéro de reçu');
    expect(text).not.toContain('N° Sans');
  });

  it('heure affichée seulement si elle est réellement connue', async () => {
    expect((await render({ paidAt: '2026-11-05T14:32:00.000Z' })).pages[0]).toContain('5 novembre 2026 à 14:32');
    expect((await render({ paidAt: '2026-11-05T00:00:00.000Z' })).pages[0]).not.toContain(' à 00:00');
  });

  it('ville et téléphone absents : la ligne d’en-tête est omise', async () => {
    const text = (await render({}, { ...branding, schoolMeta: null, schoolPhone: null })).pages[0]!;
    expect(text).not.toContain('Tél.');
    expect(text).not.toContain('Yamoussoukro');
  });

  it('modes de paiement', async () => {
    expect((await render({ method: 'mobile_money' })).pages[0]).toContain('Mobile Money');
    expect((await render({ method: 'bank_transfer' })).pages[0]).toContain('Virement bancaire');
  });

  it('frais annexes inclus : une ligne « Dont … » dans le bloc du montant, toujours une seule page', async () => {
    const { pages } = await render({ amount: 103_000, subscriptionLines: [{ label: 'Alertes Parents', amount: 3_000 }] });
    expect(pages).toHaveLength(1);
    expect(count(pages[0]!, 'Dont Alertes Parents : 3 000 FCFA')).toBe(2);
    expect(pages[0]).toContain('cent trois mille francs CFA');
  });

  it('somme en lettres : un million de francs CFA', async () => {
    expect((await render({ amount: 1_000_000 })).pages[0]).toContain('un million de francs CFA');
  });

  it('politique `none` : ni case « chef de l’établissement » ni « Fait à »', async () => {
    const text = (await render()).pages[0]!;
    expect(text).not.toMatch(/chef de l.établissement/);
    expect(text).not.toContain('Fait à');
  });

  it('cas extrêmes (nom très long, école très longue, 3 frais annexes) : PDF valide, au plus 2 pages, exemplaires complets', async () => {
    const { bytes, pages } = await render({
      studentName: 'DIABATÉ-KOUASSI Nadia Aïcha Marie-Françoise Épiphanie de la Providence Divine Sainte-Croix',
      amount: 999_999_999,
      subscriptionLines: [1, 2, 3, 4].map((i) => ({ label: `Frais annexe numéro ${i} avec un libellé très long`, amount: 1_000 * i })),
    }, { ...branding, schoolName: 'Groupe Scolaire International La Réussite d’Abidjan-Cocody Les Deux Plateaux' });
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeLessThanOrEqual(2);
    const all = pages.join('\n');
    expect(count(all, 'Exemplaire famille')).toBe(1);
    expect(count(all, 'Exemplaire école')).toBe(1);
    expect(all).toContain('999 999 999 FCFA');
    expect(all).toContain('neuf cent quatre-vingt-dix-neuf millions');
  });
});

describe('reçu de paiement : données (getReceiptPayload)', () => {
  const baseRow = {
    id: 'pay-2', student_id: 'stu', school_year_id: 'year', amount: '100000', method: 'cash', source: 'cashier_manual', status: 'confirmed',
    confirmed_by_user_id: null, provider_reference: null, school_receipt_reference: 'REF-2532', receipt_number: 'REC-0000000004',
    cancelled_at: null, cancelled_by_user_id: null, cancellation_reason: null, payment_date: '2026-11-05', paid_at: null, created_at: '2026-11-05T09:00:00.000Z',
  };
  const chronological = [
    { ...baseRow, id: 'pay-1', amount: '100000', payment_date: '2026-11-02', receipt_number: 'REC-0000000001' },
    { ...baseRow, id: 'pay-x', amount: '50000', status: 'cancelled', payment_date: '2026-11-03', receipt_number: 'REC-0000000002' },
    { ...baseRow },
    { ...baseRow, id: 'pay-3', amount: '40000', payment_date: '2026-11-09', receipt_number: 'REC-0000000005' },
  ];
  const service = (discount: string | null) => {
    const repository = {
      getReceiptContext: vi.fn().mockResolvedValue({
        ...baseRow, student_name: 'KOFFI Mohamed Ady', student_matricule: 'ETS-234982', class_name: '6ème A', school_year_label: '2026-2027', currency: 'FCFA',
        enrollment_total_amount: null, enrollment_parent_alerts_amount: null, show_parent_alerts_on_receipt: null, created_at: '2026-11-05T09:00:00.000Z',
      }),
      hasConfirmedEnrollment: vi.fn().mockResolvedValue(true),
      // Fix-Lot 3 (F2-U2-01) : le reçu passe par l'aiguillage année active / clôturée.
      getSchoolYearStatus: vi.fn().mockResolvedValue('active'),
      getAmountDueContext: vi.fn().mockResolvedValue({
        student_id: 'stu', student_name: 'KOFFI Mohamed Ady', student_matricule: 'ETS-234982', class_id: 'c', class_name: '6ème A', school_year_id: 'year', plan_id: 'p',
        plan_total_amount: '350000', registration_amount: '0', currency: 'FCFA', override_total_amount: null, discount_amount: discount,
      }),
      listMandatorySubscriptionPlans: vi.fn().mockResolvedValue([]),
      getConfirmedPaid: vi.fn().mockResolvedValue(240_000),
      getExpectedAtDate: vi.fn().mockResolvedValue(0),
      listPaymentsChronological: vi.fn().mockResolvedValue(chronological),
    };
    return { repository, service: new FinanceService(repository as unknown as FinanceRepository) };
  };

  it('cumul et reste APRÈS ce paiement (paiements annulés et postérieurs exclus), total dû avec remise', async () => {
    const { service: svc } = service('50000');
    const result = await svc.getReceiptPayload('pay-2');
    expect(result.totalDue).toBe(300_000); // 350 000 − remise 50 000
    expect(result.cumulativePaidAfterPayment).toBe(200_000); // 100 000 + 100 000 ; l'annulé et le paiement du 9 nov. ne comptent pas
    expect(result.remainingAfterPayment).toBe(100_000);
    expect(result.studentMatricule).toBe('ETS-234982');
    // Valeurs historiques inchangées : reste dû à ce jour, tous paiements confirmés.
    expect(result.remainingDue).toBe(60_000);
    expect(result.amount).toBe(100_000);
  });

  it('sans remise, le total dû est celui du plan', async () => {
    const result = await service(null).service.getReceiptPayload('pay-2');
    expect(result.totalDue).toBe(350_000);
    expect(result.remainingAfterPayment).toBe(150_000);
  });

  it('paiement introuvable dans les mouvements : cumul et reste null (affichés « — »)', async () => {
    const { repository, service: svc } = service(null);
    repository.listPaymentsChronological.mockResolvedValue([chronological[0]]);
    const result = await svc.getReceiptPayload('pay-2');
    expect(result.cumulativePaidAfterPayment).toBeNull();
    expect(result.remainingAfterPayment).toBeNull();
  });
});
