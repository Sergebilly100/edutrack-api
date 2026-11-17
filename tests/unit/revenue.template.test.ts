import { extractText } from 'unpdf';
import { describe, expect, it, vi } from 'vitest';

import { SubscriptionsService } from '../../src/modules/subscriptions/subscriptions.service.js';
import type { SubscriptionsRepository } from '../../src/modules/subscriptions/subscriptions.repository.js';
import type { DocumentBranding } from '../../src/shared/pdf/builder.js';
import { renderRevenueReport, type RevenuePayload, type RevenueRow } from '../../src/shared/pdf/templates/revenue.js';

const branding: DocumentBranding = { schoolName: 'Collège des Flamboyants', schoolMeta: 'Yamoussoukro', schoolPhone: '+225 07 00 00 09 99', logo: null };
const ISSUED_AT = new Date('2026-11-16T10:30:00Z');

const row = (month: string, news: number, active: number, collected: number, due: number, paid: number, remaining: number): RevenueRow => ({
  month, subscriptionsNewThisMonth: news, subscriptionsActiveCount: active, totalCollectedFcfa: collected,
  commissionDueFcfa: due, commissionPaidFcfa: paid, commissionRemainingFcfa: remaining, paymentStatus: 'pending',
});

const payload = (over: Partial<RevenuePayload> = {}): RevenuePayload => ({
  periodFrom: '2026-09', periodTo: '2026-11', schoolYearLabel: '03/2026 – 12/2026',
  rows: [row('2026-09', 36, 48, 84_000, 12_600, 0, 12_600), row('2026-10', 0, 36, 0, 0, 0, 0), row('2026-11', 0, 24, 0, 0, 0, 0)],
  ...over,
});

const render = async (p: RevenuePayload = payload(), options: Parameters<typeof renderRevenueReport>[2] = {}): Promise<string[]> => {
  const bytes = await renderRevenueReport(branding, p, { issuedAt: ISSUED_AT, ...options });
  const { text } = await extractText(new Uint8Array(bytes), { mergePages: false });
  return text.map((page) => page.replace(/ /g, ' '));
};

describe('bilan des reversements : gabarit du socle', () => {
  it('en-tête, bande de synthèse, détail mensuel et total (maquette)', async () => {
    const text = (await render())[0]!;
    for (const expected of [
      'Collège des Flamboyants', 'Yamoussoukro · Tél. +225 07 00 00 09 99', 'BILAN DES REVERSEMENTS', 'Sept. – nov. 2026', 'Année scolaire 03/2026 – 12/2026',
      'TOTAL ENCAISSÉ', '84 000 FCFA', 'COMMISSION DUE', '12 600 FCFA', 'VERSÉ', '0 FCFA', 'RESTE À VERSER',
      'Détail mensuel', 'MOIS', 'NOUVEAUX', 'ACTIFS', 'ENCAISSÉ', 'COMM. DUE', 'RESTE',
      'Septembre 2026', 'Octobre 2026', 'Novembre 2026', 'Total',
      "Le nombre d'abonnés actifs n'est pas additionné d'un mois à l'autre.",
      'Bilan édité le 16 novembre 2026 · Document généré par IvoirEdu', 'Page 1 / 1',
    ]) {
      expect([expected, text.includes(expected)]).toEqual([expected, true]);
    }
  });

  it('la carte « Reste total à verser » n’existe plus (le total est dans le tableau et la bande)', async () => {
    const text = (await render())[0]!;
    expect(text).not.toMatch(/Reste total à verser/i);
    expect(text.match(/12 600 FCFA/g)!.length).toBeGreaterThanOrEqual(4); // bande ×2 (due, reste) + ligne septembre ×2 + total ×2
  });

  it('ligne Total : nouveaux additionnés, actifs jamais additionnés (« — »)', async () => {
    const text = (await render())[0]!;
    const totalLine = text.split('\n').find((line) => line.startsWith('Total ') || line.includes('Total 36')) ?? '';
    expect(text).toMatch(/Total\s+36\s+—\s+84 000 FCFA\s+12 600 FCFA\s+0 FCFA\s+12 600 FCFA/);
    expect(totalLine === '' || !/\b108\b/.test(totalLine)).toBe(true); // 48 + 36 + 24 = 108 n'apparaît jamais
    expect(text).not.toContain('108');
  });

  it('trie les mois chronologiquement même si la source est désordonnée', async () => {
    const text = (await render(payload({ rows: [...payload().rows].reverse() })))[0]!;
    expect(text.indexOf('Septembre 2026')).toBeLessThan(text.indexOf('Octobre 2026'));
    expect(text.indexOf('Octobre 2026')).toBeLessThan(text.indexOf('Novembre 2026'));
  });

  it('une seule période : titre « Septembre 2026 » ; années différentes : titre complet', async () => {
    expect((await render(payload({ periodFrom: '2026-09', periodTo: '2026-09' })))[0]).toContain('Septembre 2026');
    expect((await render(payload({ periodFrom: '2025-12', periodTo: '2026-03' })))[0]).toContain('Déc. 2025 – mars 2026');
  });

  it('année scolaire absente : sous-titre omis ; aucune valeur technique', async () => {
    const text = (await render(payload({ schoolYearLabel: null })))[0]!;
    expect(text).not.toContain('Année scolaire');
    expect(text).not.toMatch(/null|undefined|NaN/);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it('aucun reversement : message clair, pas de tableau', async () => {
    const text = (await render(payload({ rows: [] })))[0]!;
    expect(text).toContain('Aucun reversement sur cette période.');
    expect(text).not.toContain('Détail mensuel');
    expect(text).toContain('0 FCFA');
  });

  it('beaucoup de mois : en-tête répété, total sur la dernière page', async () => {
    const rows = Array.from({ length: 36 }, (_, i) => row(`${2023 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`, 1, 10, 10_000, 1_500, 500, 1_000));
    const pages = await render(payload({ periodFrom: '2023-01', periodTo: '2025-12', rows }));
    pages.forEach((page, i) => {
      expect(page).toContain('COMM. DUE');
      expect(page).toContain(`Page ${i + 1} / ${pages.length}`);
    });
    expect(pages[pages.length - 1]).toMatch(/Total\s+36\s+—/);
  });

  it('visa du chef : absent par défaut et quand l’option est décochée, présent quand elle est cochée', async () => {
    expect((await render())[0]).not.toMatch(/chef de l.établissement/);
    expect((await render(payload(), { includeChiefBox: false }))[0]).not.toContain('Fait à');
    const withVisa = (await render(payload(), { includeChiefBox: true }))[0]!;
    expect(withVisa).toContain('Fait à Yamoussoukro, le 16 novembre 2026');
    expect(withVisa).toMatch(/chef de l.établissement/);
  });

  it('visa coché mais image illisible : le bilan est quand même généré', async () => {
    const bad = { unified: { bytes: new Uint8Array([7, 7]), format: 'png' as const }, legacy: { stamp: null, signature: null } };
    expect((await render(payload(), { includeChiefBox: true, seals: bad }))[0]).toMatch(/chef de l.établissement/);
  });

  it('sans option, aucune case vide : le document se termine après le tableau', async () => {
    const text = (await render())[0]!;
    expect(text).not.toContain('Fait à');
  });
});

describe('bilan des reversements : année scolaire de la période', () => {
  const service = (labels: string[]) => {
    const repository = { listSchoolYearLabelsOverlapping: vi.fn().mockResolvedValue(labels) };
    return { repository, service: new SubscriptionsService(repository as unknown as SubscriptionsRepository) };
  };

  it('aucune année : null ; une année : son libellé ; plusieurs : première – dernière', async () => {
    expect(await service([]).service.schoolYearLabelForPeriod('2026-09', '2026-11')).toBeNull();
    expect(await service(['2026-2027']).service.schoolYearLabelForPeriod('2026-09', '2026-11')).toBe('2026-2027');
    expect(await service(['2025-2026', '2026-2027']).service.schoolYearLabelForPeriod('2026-06', '2026-10')).toBe('2025-2026 – 2026-2027');
  });

  it('interroge le dépôt avec la période demandée', async () => {
    const { repository, service: svc } = service(['2026-2027']);
    await svc.schoolYearLabelForPeriod('2026-09', '2026-11');
    expect(repository.listSchoolYearLabelsOverlapping).toHaveBeenCalledWith('2026-09', '2026-11');
  });
});
