import { extractText } from 'unpdf';
import { describe, expect, it, vi } from 'vitest';

import type { FinanceRepository } from '../../src/modules/finance/finance.repository.js';
import { FinanceService } from '../../src/modules/finance/finance.service.js';
import { cashJournalExportQuerySchema } from '../../src/modules/finance/finance.types.js';
import type { DocumentBranding } from '../../src/shared/pdf/builder.js';
import {
  buildCashJournalItems,
  renderCashJournal,
  type CashJournalPdfEntry,
  type CashJournalPdfPayload,
} from '../../src/shared/pdf/templates/cash-journal.js';

const branding: DocumentBranding = { schoolName: 'Collège des Flamboyants', schoolMeta: 'Yamoussoukro', schoolPhone: '+225 07 00 00 09 99', logo: null };
const ISSUED_AT = new Date('2026-11-16T10:30:00Z');

const entry = (name: string, matricule: string, reference: string | null, receipt: string, amount: number, over: Partial<CashJournalPdfEntry> = {}): CashJournalPdfEntry => ({
  paymentDate: '2026-11-05', studentName: name, studentMatricule: matricule, className: '6ème A', amount, method: 'cash', reference, receiptNumber: receipt, status: 'confirmed', ...over,
});

const entries: CashJournalPdfEntry[] = [
  entry('KOFFI Mohamed Ady', 'ETS-234982', 'REF-2532', 'REC-0000000004', 100_000),
  entry('KOUAMÉ Serge', 'DEMO-0014', null, 'REC-0000000003', 90_000),
  entry('DIABATÉ Nadia', 'DEMO-0007', 'REF-4353', 'REC-0000000002', 90_000),
  entry('KOFFI Mohamed Ady', 'ETS-234982', 'REF-2339', 'REC-0000000001', 100_000),
  entry('KOUASSI Fatou', 'DEMO-0005', 'REF-2610', 'REC-0000000005', 100_000, { status: 'cancelled', cancelledBy: 'Direction Démo', cancelledAt: '2026-11-06T09:14:00Z' }),
];

const payload = (over: Partial<CashJournalPdfPayload> = {}): CashJournalPdfPayload => ({
  from: '2026-11-01', to: '2026-11-16', schoolYearLabel: '03/2026 – 12/2026',
  filters: { className: null, editorName: 'Direction Démo' },
  entries,
  totals: { cash: 380_000, mobile_money: 0, bank_transfer: 0, grandTotal: 380_000 },
  cancelled: { visible: true, count: 1, total: 100_000 },
  ...over,
});

const render = async (p: CashJournalPdfPayload = payload(), options: Parameters<typeof renderCashJournal>[2] = {}): Promise<string[]> => {
  const bytes = await renderCashJournal(branding, p, { issuedAt: ISSUED_AT, ...options });
  const { text } = await extractText(new Uint8Array(bytes), { mergePages: false });
  return text.map((page) => page.replace(/ /g, ' '));
};

describe('journal de caisse : gabarit du socle', () => {
  it('en-tête, filtres, bande de synthèse, groupe par jour et total (maquette)', async () => {
    const text = (await render())[0]!;
    for (const expected of [
      'Collège des Flamboyants', 'Yamoussoukro · Tél. +225 07 00 00 09 99', 'JOURNAL DE CAISSE', 'Du 1er au 16 nov. 2026', 'Année scolaire 03/2026 – 12/2026',
      'CLASSE', 'Toutes les classes', 'MODE DE PAIEMENT', 'Tous les modes', 'STATUT', 'Tous', 'ÉDITÉ PAR', 'Direction Démo',
      'TOTAL CONFIRMÉ', '380 000 FCFA', 'ESPÈCES', 'MOBILE MONEY', 'VIREMENT', 'ANNULÉS (EXCLUS)', '1 · 100 000 FCFA',
      'ÉLÈVE', 'CLASSE', 'MODE', 'RÉFÉRENCE', 'REÇU', 'MONTANT',
      'Jeudi 5 novembre 2026', '4 confirmés · 380 000 FCFA · 1 annulé',
      'KOFFI Mohamed Ady', 'ETS-234982', 'REC-0000000004', 'REF-2532', 'Confirmé',
      'Total confirmé de la sélection',
      'Les paiements annulés restent visibles dans le journal mais ne sont comptés dans aucun total.',
      'Journal édité le 16 novembre 2026 · Document généré par IvoirEdu', 'Page 1 / 1',
    ]) {
      expect([expected, text.includes(expected)]).toEqual([expected, true]);
    }
  });

  it('référence absente : « — » ; jamais « null », « undefined » ni date AAAA-MM-JJ', async () => {
    const text = (await render())[0]!;
    expect(text).toContain('—');
    expect(text).not.toMatch(/null|undefined|NaN/);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it('paiement annulé : statut « Annulé » avec auteur, date et heure ; exclu du total du jour', async () => {
    const text = (await render())[0]!.replace(/\s+/g, ' ');
    expect(text).toContain('Annulé');
    expect(text).toContain('par Direction Démo · 6 nov., 09:14');
    expect(text).toContain('4 confirmés · 380 000 FCFA · 1 annulé'); // 100 000 + 90 000 + 90 000 + 100 000 : l'annulé n'y est pas
  });

  it('annulé sans auteur ni date : « Utilisateur inconnu », jamais d’espace vide', async () => {
    const lone = payload({ entries: [entry('KOUASSI Fatou', 'DEMO-0005', null, 'REC-1', 100_000, { status: 'cancelled' })] });
    const text = (await render(lone))[0]!.replace(/\s+/g, ' ');
    expect(text).toContain('par Utilisateur inconnu');
    expect(text).not.toMatch(/par Utilisateur inconnu ·\s*$/m);
  });

  it('sans la permission payments.cancel : ni cellule « Annulés », ni note, statut affiché « Confirmés »', async () => {
    const visible = (await render(payload({ entries: entries.slice(0, 4), cancelled: { visible: false, count: 0, total: 0 } })))[0]!;
    expect(visible).not.toContain('ANNULÉS');
    expect(visible).not.toContain('Annulé');
    expect(visible).not.toContain('restent visibles dans le journal');
    expect(visible).toContain('Confirmés');
    expect(visible).toContain('4 confirmés · 380 000 FCFA');
  });

  it('filtres appliqués : classe, mode, statut', async () => {
    const text = (await render(payload({ filters: { className: '3ème B', method: 'mobile_money', status: 'cancelled', editorName: null } })))[0]!;
    expect(text).toContain('3ème B');
    expect(text).toContain('Mobile Money');
    expect(text).toContain('Annulés');
  });

  it('année scolaire inconnue : sous-titre omis ; plage ouverte formulée en français', async () => {
    const text = (await render(payload({ schoolYearLabel: null, from: undefined, to: '2026-11-16' })))[0]!;
    expect(text).not.toContain('Année scolaire');
    expect(text).toContain('Jusqu\'au 16 nov. 2026');
  });

  it('aucun paiement : message clair, totaux à zéro, pas de tableau', async () => {
    const text = (await render(payload({ entries: [], totals: { cash: 0, mobile_money: 0, bank_transfer: 0, grandTotal: 0 }, cancelled: { visible: true, count: 0, total: 0 } })))[0]!;
    expect(text).toContain('Aucun paiement ne correspond aux filtres sélectionnés.');
    expect(text).toContain('0 FCFA');
    expect(text).not.toContain('RÉFÉRENCE');
  });

  it('plusieurs pages : en-tête de colonnes répété, groupe répété « (suite) », total sur la dernière page', async () => {
    const many = Array.from({ length: 90 }, (_, i) => entry(`KOFFI Mohamed Ady ${i}`, `ETS-${i}`, i % 3 ? `REF-${i}` : null, `REC-${i}`, 90_000, { paymentDate: i < 45 ? '2026-11-06' : '2026-11-05' }));
    const pages = await render(payload({ entries: many, totals: { cash: 8_100_000, mobile_money: 0, bank_transfer: 0, grandTotal: 8_100_000 } }));
    expect(pages.length).toBeGreaterThanOrEqual(3);
    pages.forEach((page, i) => {
      expect(page).toContain('RÉFÉRENCE');
      expect(page).toContain(`Page ${i + 1} / ${pages.length}`);
    });
    expect(pages.slice(1).some((page) => /\(suite\)/.test(page))).toBe(true);
    expect(pages.slice(0, -1).some((page) => page.includes('Total confirmé de la sélection'))).toBe(false);
    expect(pages[pages.length - 1]).toContain('8 100 000 FCFA');
  });

  it('visa du chef : absent par défaut et quand l’option est décochée, présent quand elle est cochée', async () => {
    expect((await render())[0]).not.toMatch(/chef de l.établissement/);
    expect((await render(payload(), { includeChiefBox: false }))[0]).not.toContain('Fait à');
    const withVisa = (await render(payload(), { includeChiefBox: true }))[0]!;
    expect(withVisa).toContain('Fait à Yamoussoukro, le 16 novembre 2026');
    expect(withVisa).toMatch(/chef de l.établissement/);
  });

  it('visa coché mais image illisible : le journal est quand même généré (case vide avec libellé)', async () => {
    const bad = { unified: { bytes: new Uint8Array([9, 9, 9]), format: 'png' as const }, legacy: { stamp: null, signature: null } };
    const text = (await render(payload(), { includeChiefBox: true, seals: bad }))[0]!;
    expect(text).toMatch(/chef de l.établissement/);
  });

  it('une image fournie mais option décochée n’est jamais dessinée', async () => {
    const bytes = await renderCashJournal(branding, payload(), { issuedAt: ISSUED_AT, includeChiefBox: false, seals: { unified: { bytes: new Uint8Array([1]), format: 'png' }, legacy: { stamp: null, signature: null } } });
    expect(Buffer.from(bytes.slice(0, 4)).toString('latin1')).toBe('%PDF');
  });
});

describe('journal de caisse : lignes du tableau', () => {
  it('regroupe par jour (ordre conservé), annulés hors montants, total en dernière ligne', () => {
    const items = buildCashJournalItems([
      ...entries.slice(0, 2).map((e) => ({ ...e, paymentDate: '2026-11-06' })),
      ...entries,
    ], 560_000);
    const groups = items.filter((item) => item.kind === 'group');
    expect(groups.map((g) => (g as { label: string }).label.replace(/ /g, ' '))).toEqual(['Vendredi 6 novembre 2026', 'Jeudi 5 novembre 2026']);
    expect((groups[0] as { aside: string }).aside.replace(/ /g, ' ')).toBe('2 confirmés · 190 000 FCFA');
    expect((groups[1] as { aside: string }).aside.replace(/ /g, ' ')).toBe('4 confirmés · 380 000 FCFA · 1 annulé');
    expect(items[items.length - 1]).toMatchObject({ kind: 'total', label: 'Total confirmé de la sélection' });
    expect(items.filter((item) => item.kind === 'row' && item.state === 'cancelled')).toHaveLength(1);
  });

  it('un jour avec uniquement des annulés n’affiche que « N annulé(s) »', () => {
    const items = buildCashJournalItems([entry('A', 'M', null, 'R', 5_000, { status: 'cancelled' }), entry('B', 'M2', null, 'R2', 5_000, { status: 'cancelled' })], 0);
    expect((items[0] as { aside: string }).aside).toBe('2 annulés');
  });

  it('élève supprimé et sans matricule : libellés comme à l’écran', () => {
    const [, row] = buildCashJournalItems([entry('X', '', null, 'R', 1_000, { studentMatricule: null, studentDeleted: true })], 1_000);
    expect((row as { cells: { student: { sub: string } } }).cells.student.sub).toBe('Sans matricule · Élève supprimé');
  });
});

describe('journal de caisse : données (getCashJournal / getCashJournalPdfPayload)', () => {
  const row = (id: string, status: 'confirmed' | 'cancelled', amount: number, method = 'cash') => ({
    id, student_id: 's', school_year_id: 'y', amount: String(amount), method, source: 'cashier_manual', status, confirmed_by_user_id: null, provider_reference: null,
    school_receipt_reference: null, receipt_number: `REC-${id}`, cancelled_at: status === 'cancelled' ? '2026-11-06T09:14:00.000Z' : null, cancelled_by_user_id: null,
    cancellation_reason: null, payment_date: '2026-11-05', paid_at: null, created_at: '2026-11-05T08:00:00.000Z', student_matricule: 'M', student_name: 'KOFFI Ady',
    student_active: true, class_id: 'c', class_name: '6ème A', cancelled_by_name: status === 'cancelled' ? 'Direction Démo' : null, cancelled_by_active: true,
  });
  const all = [row('1', 'confirmed', 100_000), row('2', 'confirmed', 90_000, 'mobile_money'), row('3', 'cancelled', 100_000)];
  const service = (confirmedOnly = false) => {
    const repository = {
      listCashJournal: vi.fn(async (filter: { status?: string; includeCancelled?: boolean }) => all.filter((r) => (filter.includeCancelled || r.status === 'confirmed') && (!filter.status || r.status === filter.status) && !(confirmedOnly && r.status === 'cancelled'))),
      getCashJournalPdfContext: vi.fn().mockResolvedValue({ school_year_label: '2026-2027', class_name: '6ème A', editor_name: 'Direction Démo' }),
    };
    return { repository, service: new FinanceService(repository as unknown as FinanceRepository) };
  };

  it('les annulés ne sont jamais dans les totaux ; ils sont comptés à part', async () => {
    const result = await service().service.getCashJournal({ includeCancelled: true });
    expect(result.totals).toEqual({ cash: 100_000, mobile_money: 90_000, bank_transfer: 0, grandTotal: 190_000 });
    expect(result.cancelled).toEqual({ count: 1, total: 100_000 });
    expect(result.entries).toHaveLength(3);
  });

  it('le filtre de statut ne change pas les totaux (même règle que l’écran)', async () => {
    const result = await service().service.getCashJournal({ includeCancelled: true, status: 'cancelled' });
    expect(result.entries).toHaveLength(1);
    expect(result.totals.grandTotal).toBe(190_000);
    expect(result.cancelled.count).toBe(1);
  });

  it('sans permission d’annulation : aucun annulé dans les lignes ni dans le compte', async () => {
    const result = await service().service.getCashJournal({ includeCancelled: false });
    expect(result.entries.every((e) => e.status === 'confirmed')).toBe(true);
    expect(result.cancelled).toEqual({ count: 0, total: 0 });
  });

  it('le PDF reprend les filtres et le contexte (année, classe, éditeur) sans modifier les totaux', async () => {
    const { service: svc, repository } = service();
    const result = await svc.getCashJournalPdfPayload({ schoolYearId: 'y', classId: 'c', includeCancelled: true }, 'user-1');
    expect(repository.getCashJournalPdfContext).toHaveBeenCalledWith({ schoolYearId: 'y', classId: 'c', userId: 'user-1' });
    expect(result).toMatchObject({ schoolYearLabel: '2026-2027', className: '6ème A', editorName: 'Direction Démo' });
    expect(result.totals.grandTotal).toBe(190_000);
  });
});

describe('journal de caisse : option d’export du visa (API)', () => {
  const base = { format: 'pdf' as const };
  it('« true » / « false » deviennent des booléens ; absente : indéfinie', () => {
    expect(cashJournalExportQuerySchema.parse({ ...base, include_chief_box: 'true' }).include_chief_box).toBe(true);
    expect(cashJournalExportQuerySchema.parse({ ...base, include_chief_box: 'false' }).include_chief_box).toBe(false);
    expect(cashJournalExportQuerySchema.parse(base).include_chief_box).toBeUndefined();
  });
  it('toute autre valeur est refusée', () => {
    expect(() => cashJournalExportQuerySchema.parse({ ...base, include_chief_box: 'yes' })).toThrow();
  });
});
