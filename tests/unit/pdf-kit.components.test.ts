import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import sharp from 'sharp';
import { PDFDocument, PDFName, PDFPage, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import { extractText } from 'unpdf';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DocumentBranding } from '../../src/shared/pdf/builder.js';
import {
  CONTENT_W,
  KIT_PALETTE,
  KitDocument,
  MARGIN,
  PAGE,
  computeColumnWidths,
  drawChiefBox,
  drawContextBox,
  drawDataTable,
  drawDocumentHeader,
  drawSummaryStrip,
  stripCellWidths,
  type TableColumn,
  type TableItem,
} from '../../src/shared/pdf/kit/index.js';
import { FOOTER_RULE_TOP } from '../../src/shared/pdf/kit/tokens.js';

const ISSUED_AT = new Date('2026-11-16T10:30:00Z');

const branding = (over: Partial<DocumentBranding> = {}): DocumentBranding => ({
  schoolName: 'Collège des Flamboyants',
  schoolMeta: 'Yamoussoukro',
  schoolPhone: '+225 07 00 00 09 99',
  logo: null,
  ...over,
});

const pagesText = async (bytes: Uint8Array): Promise<string[]> => {
  const { text } = await extractText(new Uint8Array(bytes), { mergePages: false });
  return text.map((page) => page.replace(/ /g, ' '));
};

const columns: TableColumn[] = [
  { key: 'student', header: 'Élève', weight: 3 },
  { key: 'class', header: 'Classe', nowrap: true },
  { key: 'reference', header: 'Référence', nowrap: true },
  { key: 'status', header: 'Statut', nowrap: true },
  { key: 'amount', header: 'Montant', align: 'right', kind: 'amount' },
];

const rows = (count: number, day = 'Jeudi 5 novembre 2026'): TableItem[] => [
  { kind: 'group', label: day, aside: `${count} confirmés · 380 000 FCFA` },
  ...Array.from({ length: count }, (_, i): TableItem => ({
    kind: 'row',
    cells: {
      student: { text: `KOFFI Mohamed Ady ${i}`, sub: `ETS-${i}`, bold: true },
      class: '6ème A',
      reference: i % 2 ? '—' : `REF-${2000 + i}`,
      status: 'Confirmé',
      amount: '100 000 FCFA',
    },
  })),
];

describe('kit : en-tête', () => {
  it('avec ville et téléphone : nom, ligne ville · Tél., étiquette, titre et sous-titre', async () => {
    const doc = await KitDocument.create({ branding: branding(), type: 'tuition-receipt', issuedAt: ISSUED_AT });
    drawDocumentHeader(doc, { title: 'N° REC-0000000004', subtitle: 'Exemplaire famille' });
    const [page] = await pagesText(await doc.save());
    expect(page).toContain('Collège des Flamboyants');
    expect(page).toContain('Yamoussoukro · Tél. +225 07 00 00 09 99');
    expect(page).toContain('REÇU DE PAIEMENT');
    expect(page).toContain('N° REC-0000000004');
    expect(page).toContain('Exemplaire famille');
  });

  it('sans ville ni téléphone : la ligne est omise, rien de « null » ni « undefined »', async () => {
    const doc = await KitDocument.create({ branding: branding({ schoolMeta: null, schoolPhone: null }), type: 'cash-journal', issuedAt: ISSUED_AT });
    drawDocumentHeader(doc, { title: 'Du 1er au 16 nov. 2026' });
    const [page] = await pagesText(await doc.save());
    expect(page).not.toContain('Tél.');
    expect(page).not.toMatch(/null|undefined/);
  });

  it('avec un vrai logo : l’image est dessinée ; sans logo : cartouche d’initiales', async () => {
    const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#808080' } }).png().toBuffer();
    const withLogo = await KitDocument.create({ branding: branding({ logo: { bytes: new Uint8Array(png), format: 'png' } }), type: 'cash-journal' });
    expect(withLogo.logo).not.toBeNull();
    const without = await KitDocument.create({ branding: branding(), type: 'cash-journal' });
    expect(without.logo).toBeNull();
    drawDocumentHeader(without, { title: 'Test' });
    expect((await pagesText(await without.save()))[0]).toContain('CD');
  });

  it('un nom d’école très long passe à la ligne sans chevaucher le titre', async () => {
    const draws = spyDrawText();
    const doc = await KitDocument.create({ branding: branding({ schoolName: 'Groupe Scolaire International La Réussite d’Abidjan-Cocody Les Deux Plateaux' }), type: 'revenue-report' });
    drawDocumentHeader(doc, { title: 'Sept. – nov. 2026', subtitle: 'Année scolaire 03/2026 – 12/2026' });
    await doc.save();
    expectInsideMargins(draws);
  });
});

describe('kit : formats dans le document généré', () => {
  it('aucun « null », « undefined » ni date AAAA-MM-JJ dans le texte extrait', async () => {
    const doc = await KitDocument.create({ branding: branding(), type: 'cash-journal', issuedAt: ISSUED_AT });
    drawDocumentHeader(doc, { title: 'Du 1er au 16 nov. 2026', subtitle: 'Année scolaire 03/2026 – 12/2026' });
    drawContextBox(doc, [[{ label: 'Classe', value: null }, { label: 'Mode', value: undefined }, { label: 'Statut', value: 'Tous' }]]);
    await drawDataTable(doc, { columns, items: [{ kind: 'row', cells: { student: 'X' } }] });
    const text = (await pagesText(await doc.save())).join('\n');
    expect(text).not.toMatch(/null|undefined/);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(text).toContain('—');
  });
});

describe('kit : pied de page', () => {
  it('une seule ligne : libellé, date sans heure, génération, numéro de page', async () => {
    const doc = await KitDocument.create({ branding: branding(), type: 'cash-journal', issuedAt: ISSUED_AT });
    drawDocumentHeader(doc, { title: 'T' });
    const [page] = await pagesText(await doc.save());
    expect(page).toContain('Journal édité le 16 novembre 2026 · Document généré par IvoirEdu');
    expect(page).toContain('Page 1 / 1');
    expect(page.match(/16 novembre 2026/g)).toHaveLength(1);
    expect(page).not.toMatch(/\d{1,2}[:h]\d{2}/);
    expect(page).not.toContain('…');
  });

  it('numérote chaque page « n / N »', async () => {
    const doc = await KitDocument.create({ branding: branding(), type: 'cash-journal', issuedAt: ISSUED_AT });
    drawDocumentHeader(doc, { title: 'T' });
    await drawDataTable(doc, { columns, items: rows(80) });
    const pages = await pagesText(await doc.save());
    expect(pages.length).toBeGreaterThan(1);
    pages.forEach((page, i) => expect(page).toContain(`Page ${i + 1} / ${pages.length}`));
  });
});

describe('kit : bande de synthèse', () => {
  it('3 à 5 cellules, une seule mise en avant', async () => {
    const doc = await KitDocument.create({ branding: branding(), type: 'cash-journal' });
    expect(() => drawSummaryStrip(doc, [{ label: 'A', value: '1' }, { label: 'B', value: '2' }])).toThrow(/3 à 5/);
    expect(() => drawSummaryStrip(doc, Array.from({ length: 6 }, (_, i) => ({ label: `L${i}`, value: '1' })))).toThrow(/3 à 5/);
    expect(() => drawSummaryStrip(doc, [{ label: 'A', value: '1', strong: true }, { label: 'B', value: '2', strong: true }, { label: 'C', value: '3' }])).toThrow(/une seule/);
  });

  it('valeurs larges : tout reste dans les marges et lisible', async () => {
    const draws = spyDrawText();
    const doc = await KitDocument.create({ branding: branding(), type: 'cash-journal', issuedAt: ISSUED_AT });
    drawSummaryStrip(doc, [
      { label: 'Total confirmé', value: '123 456 789 FCFA', strong: true },
      { label: 'Espèces', value: '123 456 789 FCFA' },
      { label: 'Mobile Money', value: '0 FCFA' },
      { label: 'Virement', value: '0 FCFA' },
      { label: 'Annulés (exclus)', value: '1 · 100 000 FCFA' },
    ]);
    const text = (await pagesText(await doc.save()))[0]!;
    expect(text).toContain('TOTAL CONFIRMÉ');
    expect(text).toContain('123 456 789 FCFA');
    expectInsideMargins(draws);
    const widths = stripCellWidths([100, 200, 100], CONTENT_W);
    expect(widths.reduce((a, b) => a + b, 0)).toBeCloseTo(CONTENT_W, 5);
  });
});

describe('kit : cadre de contexte', () => {
  it('rangées variables, valeur longue sur deux lignes sans dépasser', async () => {
    const draws = spyDrawText();
    const doc = await KitDocument.create({ branding: branding(), type: 'tuition-receipt', issuedAt: ISSUED_AT });
    drawContextBox(doc, [
      [{ label: 'Élève', value: 'KOFFI Mohamed Ady Jean-Baptiste Marie-Christine de la Croix', large: true, weight: 2 }, { label: 'Matricule', value: 'ETS-234982' }, { label: 'Classe', value: '6ème A' }],
      [{ label: 'Année scolaire', value: '03/2026 – 12/2026' }, { label: 'Date du paiement', value: '5 novembre 2026' }],
      [{ label: 'Référence école', value: 'REF-2532' }],
    ]);
    const text = (await pagesText(await doc.save()))[0]!;
    expect(text).toContain('ÉLÈVE');
    expect(text).toContain('MATRICULE');
    expect(text).toContain('RÉFÉRENCE ÉCOLE');
    expectInsideMargins(draws);
  });
});

describe('kit : tableau', () => {
  it('largeurs : la somme vaut toujours la largeur utile et les colonnes sans retour à la ligne gardent leur contenu', () => {
    const fits = computeColumnWidths([
      { nowrap: false, weight: 3, natural: 100, min: 56 },
      { nowrap: true, weight: 1, natural: 70, min: 56 },
      { nowrap: true, weight: 1, natural: 90, min: 56 },
    ], CONTENT_W);
    expect(fits.reduce((a, b) => a + b, 0)).toBeCloseTo(CONTENT_W, 5);
    expect(fits[1]).toBeCloseTo(70, 5);
    expect(fits[2]).toBeCloseTo(90, 5);

    const overflow = computeColumnWidths([
      { nowrap: false, weight: 3, natural: 600, min: 56 },
      { nowrap: true, weight: 1, natural: 120, min: 56 },
      { nowrap: true, fixed: true, weight: 1, natural: 140, min: 56 },
    ], CONTENT_W);
    expect(overflow.reduce((a, b) => a + b, 0)).toBeCloseTo(CONTENT_W, 5);
    expect(overflow[1]).toBeCloseTo(120, 5);
    expect(overflow[2]).toBeCloseTo(140, 5);
    expect(overflow[0]).toBeCloseTo(CONTENT_W - 260, 5);

    // Les colonnes qui passent à la ligne cèdent d'abord ; puis celles sans retour à la ligne (références) ; jamais les montants.
    const wrapFirst = computeColumnWidths([
      { nowrap: false, weight: 3, natural: 200, min: 56 },
      { nowrap: true, weight: 1, natural: 330, min: 56 },
      { nowrap: true, fixed: true, weight: 1, natural: 120, min: 56 },
    ], CONTENT_W);
    expect(wrapFirst[1]).toBeCloseTo(330, 5);
    expect(wrapFirst[2]).toBeCloseTo(120, 5);
    expect(wrapFirst[0]).toBeCloseTo(CONTENT_W - 450, 5);

    const refsToo = computeColumnWidths([
      { nowrap: false, weight: 3, natural: 100, min: 56 },
      { nowrap: true, weight: 1, natural: 400, min: 56 },
      { nowrap: true, fixed: true, weight: 1, natural: 120, min: 56 },
    ], CONTENT_W);
    expect(refsToo.reduce((a, b) => a + b, 0)).toBeCloseTo(CONTENT_W, 5);
    expect(refsToo[0]).toBeCloseTo(56, 5);
    expect(refsToo[2]).toBeCloseTo(120, 5);
    expect(refsToo[1]).toBeCloseTo(CONTENT_W - 56 - 120, 5);

    const impossible = computeColumnWidths(Array.from({ length: 6 }, () => ({ nowrap: true, weight: 1, natural: 150, min: 56 })), CONTENT_W);
    expect(impossible.reduce((a, b) => a + b, 0)).toBeCloseTo(CONTENT_W, 5);
    expect(Math.min(...impossible)).toBeGreaterThan(0);
  });

  it('texte long : passe à la ligne, tronqué avec « … » au-delà, jamais hors des marges', async () => {
    const draws = spyDrawText();
    const doc = await KitDocument.create({ branding: branding(), type: 'cash-journal', issuedAt: ISSUED_AT });
    drawDocumentHeader(doc, { title: 'T' });
    await drawDataTable(doc, {
      columns,
      items: [
        { kind: 'row', cells: { student: { text: 'DIABATÉ-KOUASSI Nadia Aïcha Marie-Françoise Épiphanie de la Providence Divine Sainte-Croix', sub: 'DEMO-0007' }, class: '3ème A', reference: 'REF-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789', status: 'Confirmé', amount: '1 234 567 890 FCFA' } },
        { kind: 'total', label: 'Total confirmé de la sélection', cells: { amount: '1 234 567 890 FCFA' } },
      ],
    });
    const text = (await pagesText(await doc.save()))[0]!;
    expect(text).toContain('Total confirmé de la sélection');
    expect(text).toContain('1 234 567 890 FCFA');
    expectInsideMargins(draws);
  });

  it('pagination : en-tête de colonnes répété, groupe répété « (suite) », total sur la dernière page, aucune ligne coupée', async () => {
    const draws = spyDrawText();
    const doc = await KitDocument.create({ branding: branding(), type: 'cash-journal', issuedAt: ISSUED_AT });
    drawDocumentHeader(doc, { title: 'Du 1er au 16 nov. 2026' });
    await drawDataTable(doc, { columns, items: [...rows(40), ...rows(10, 'Vendredi 6 novembre 2026'), { kind: 'total', label: 'Total confirmé de la sélection', cells: { amount: '5 000 000 FCFA' } }] });
    const pages = await pagesText(await doc.save());

    expect(pages.length).toBeGreaterThanOrEqual(2);
    pages.forEach((page) => expect(page).toContain('ÉLÈVE'));
    expect(pages.slice(1).some((page) => page.includes('(suite)'))).toBe(true);
    expect(pages[pages.length - 1]).toContain('Total confirmé de la sélection');
    expect(pages.slice(0, -1).some((page) => page.includes('Total confirmé de la sélection'))).toBe(false);
    // Pages suivantes : en-tête de continuation (école + intitulé du document).
    expect(pages[1]).toContain('Collège des Flamboyants');
    expect(pages[1]).toContain('Journal de caisse · Du 1er au 16 nov. 2026');

    expectInsideMargins(draws);
    expectNothingInFooterZone(draws);
  });

  it('le total n’est jamais seul sur une page : la dernière ligne l’accompagne', async () => {
    for (let count = 30; count <= 50; count += 1) {
      const doc = await KitDocument.create({ branding: branding(), type: 'cash-journal', issuedAt: ISSUED_AT });
      drawDocumentHeader(doc, { title: 'T' });
      await drawDataTable(doc, { columns, items: [...rows(count), { kind: 'total', label: 'Total confirmé de la sélection', cells: { amount: '1 FCFA' } }] });
      const pages = await pagesText(await doc.save());
      const withTotal = pages.find((page) => page.includes('Total confirmé de la sélection'))!;
      expect([count, withTotal.includes('KOFFI')]).toEqual([count, true]);
    }
  }, 60_000);

  it('ligne annulée : grisée, montant barré, statut en encre, hors total', async () => {
    const draws = spyDrawText();
    const lines: Array<{ thickness?: number }> = [];
    const lineSpy = vi.spyOn(PDFPage.prototype, 'drawLine').mockImplementation(function (this: PDFPage, options) { lines.push(options as never); return this; });
    const doc = await KitDocument.create({ branding: branding(), type: 'cash-journal', issuedAt: ISSUED_AT });
    await drawDataTable(doc, {
      columns: columns.map((col) => (col.key === 'status' ? { ...col, minWidth: 110 } : col)),
      items: [{ kind: 'row', state: 'cancelled', cells: { student: 'KOUASSI Fatou', class: '6ème A', reference: 'REF-2610', status: { text: 'Annulé', sub: 'par Direction Démo · 6 nov., 09:14', bold: true, keepInk: true }, amount: '100 000 FCFA' } }],
    });
    lineSpy.mockRestore();
    const grey = draws.filter((d) => d.text === 'KOUASSI Fatou');
    expect(grey[0]!.color).toEqual(KIT_PALETTE.faint);
    const status = draws.find((d) => d.text === 'Annulé')!;
    expect(status.color).toEqual(KIT_PALETTE.ink);
    expect(lines.some((l) => l.thickness === 0.7)).toBe(true);
    const text = (await pagesText(await doc.save()))[0]!;
    expect(text.replace(/\s+/g, ' ')).toContain('par Direction Démo · 6 nov., 09:14');
  });
});

describe('kit : case « Le chef de l’établissement »', () => {
  const render = async (type: Parameters<typeof KitDocument.create>[0]['type'], requested: boolean | null | undefined, seals: Parameters<typeof drawChiefBox>[1]['seals']): Promise<{ drawn: boolean; text: string }> => {
    const doc = await KitDocument.create({ branding: branding(), type, issuedAt: ISSUED_AT });
    drawDocumentHeader(doc, { title: 'T' });
    const drawn = await drawChiefBox(doc, { requested, seals, city: 'Yamoussoukro' });
    return { drawn, text: (await pagesText(await doc.save())).join('\n') };
  };

  it('journal : option désactivée → aucune case vide, le document se termine après les totaux', async () => {
    const result = await render('cash-journal', false, null);
    expect(result.drawn).toBe(false);
    expect(result.text).not.toContain('chef de l’établissement');
    expect(result.text).not.toContain('Fait à');
  });

  it('journal : option activée sans image → case vide avec libellé', async () => {
    const result = await render('cash-journal', true, null);
    expect(result.drawn).toBe(true);
    expect(result.text).toContain('Fait à Yamoussoukro, le 16 novembre 2026');
    expect(result.text).toContain("Le chef de l'établissement");
  });

  it('bulletin (required) : toujours présente ; reçu (none) : jamais, même demandée', async () => {
    expect((await render('report-card', undefined, null)).drawn).toBe(true);
    expect((await render('tuition-receipt', true, null)).drawn).toBe(false);
  });

  it('image illisible : la génération réussit quand même (case vide)', async () => {
    const result = await render('report-card', undefined, { unified: { bytes: new Uint8Array([1, 2, 3]), format: 'png' }, legacy: { stamp: null, signature: null } });
    expect(result.drawn).toBe(true);
    expect(result.text).toContain("Le chef de l'établissement");
  });

  it('image valide : intégrée', async () => {
    const png = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#404040' } }).png().toBuffer();
    const doc = await KitDocument.create({ branding: branding(), type: 'report-card' });
    drawDocumentHeader(doc, { title: 'T' });
    await drawChiefBox(doc, { seals: { unified: { bytes: new Uint8Array(png), format: 'png' }, legacy: { stamp: null, signature: null } }, city: null });
    const loaded = await PDFDocument.load(await doc.save());
    expect(loaded.context.enumerateIndirectObjects().some(([, obj]) => obj instanceof PDFRawStream && obj.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'))).toBe(true);
  });
});

describe('kit : robustesse du logo', () => {
  it('logo corrompu : le document est généré, avec le cartouche d’initiales', async () => {
    const warn = vi.fn();
    const doc = await KitDocument.create({ branding: branding({ logo: { bytes: new Uint8Array([0, 1, 2]), format: 'jpg' } }), type: 'cash-journal', issuedAt: ISSUED_AT, logger: { warn } });
    drawDocumentHeader(doc, { title: 'T' });
    const bytes = await doc.save();
    expect(Buffer.from(bytes.slice(0, 4)).toString('latin1')).toBe('%PDF');
    expect(warn).toHaveBeenCalledWith('[pdf] Unable to embed image', { kind: 'logo' });
  });
});

describe('kit : métadonnées', () => {
  it('titre, langue française, créateur IvoirEdu, aucune donnée personnelle', async () => {
    const doc = await KitDocument.create({ branding: branding(), type: 'tuition-receipt', issuedAt: ISSUED_AT });
    drawDocumentHeader(doc, { title: 'N° REC-1' });
    drawContextBox(doc, [[{ label: 'Élève', value: 'KOFFI Mohamed Ady' }]]);
    const loaded = await PDFDocument.load(await doc.save(), { updateMetadata: false });
    expect(loaded.getTitle()).toBe('Reçu de paiement - Collège des Flamboyants');
    expect(loaded.getCreator()).toBe('IvoirEdu');
    expect(loaded.getProducer()).toBe('IvoirEdu');
    expect(loaded.getAuthor()).toBeUndefined();
    expect(loaded.getSubject()).toBeUndefined();
    expect(String(loaded.catalog.get(PDFName.of('Lang')))).toContain('fr-FR');
    expect(`${loaded.getTitle()}${loaded.getKeywords() ?? ''}`).not.toContain('KOFFI');
  });
});

describe('kit : couleurs', () => {
  it('la palette ne contient que des gris (r = g = b)', () => {
    for (const [name, color] of Object.entries(KIT_PALETTE)) {
      const { red, green, blue } = color as { red: number; green: number; blue: number };
      expect([name, red === green && green === blue]).toEqual([name, true]);
    }
  });

  it('le PDF généré ne déclare aucune couleur non grise ni dégradé', async () => {
    const doc = await KitDocument.create({ branding: branding(), type: 'cash-journal', issuedAt: ISSUED_AT });
    drawDocumentHeader(doc, { title: 'T' });
    drawContextBox(doc, [[{ label: 'Classe', value: 'Toutes' }]]);
    drawSummaryStrip(doc, [{ label: 'A', value: '1', strong: true }, { label: 'B', value: '2' }, { label: 'C', value: '3' }]);
    await drawDataTable(doc, { columns, items: [...rows(5), { kind: 'row', state: 'cancelled', cells: { student: 'X', amount: '1 FCFA' } }, { kind: 'total', label: 'Total', cells: { amount: '1 FCFA' } }] });
    await drawChiefBox(doc, { requested: true, seals: null });
    const loaded = await PDFDocument.load(await doc.save());
    const streams = loaded.getPages().flatMap((page) => {
      const contents = page.node.Contents();
      const refs = contents && 'asArray' in contents ? (contents as unknown as { asArray(): unknown[] }).asArray() : [contents];
      return refs.map((ref) => loaded.context.lookup(ref as never)).filter((s): s is PDFRawStream => s instanceof PDFRawStream);
    });
    expect(streams.length).toBeGreaterThan(0);
    let colorOps = 0;
    for (const stream of streams) {
      const content = Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1');
      for (const match of content.matchAll(/([\d.]+) ([\d.]+) ([\d.]+) (rg|RG)\b/g)) {
        colorOps += 1;
        expect([match[1], match[2]]).toEqual([match[2], match[3]]);
      }
      expect(content).not.toMatch(/\b(k|K|sh|scn|SCN|cs|CS)\b\s*$/m);
      expect(content).not.toMatch(/\/(Pattern|Sh\d)/);
    }
    expect(colorOps).toBeGreaterThan(0);
  });

  it('le code du socle ne déclare aucune couleur hors de tokens.ts (aucun bleu, aucune couleur de marque)', () => {
    const dir = join(process.cwd(), 'src', 'shared', 'pdf', 'kit');
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts') && name !== 'tokens.ts')) {
      const source = readFileSync(join(dir, file), 'utf8');
      expect([file, /\brgb\(|\bhsl\(|#[0-9a-fA-F]{6}\b|brandColor|\bbrand\b|gradient/i.test(source)]).toEqual([file, false]);
    }
    const tokens = readFileSync(join(dir, 'tokens.ts'), 'utf8');
    for (const hex of tokens.match(/#[0-9a-fA-F]{6}\b/g) ?? []) {
      expect([hex.slice(1, 3), hex.slice(3, 5)]).toEqual([hex.slice(3, 5), hex.slice(5, 7)]);
    }
  });
});

describe('socle unique : plus d\'ancien gabarit bleu', () => {
  it('aucun gabarit ne déclare de couleur ni n\'utilise l\'ancien PdfBuilder ou son thème', () => {
    const root = join(process.cwd(), 'src', 'shared', 'pdf');
    expect(readdirSync(root)).not.toContain('theme.ts');
    // Le bulletin (référence validée, non modifié) a son propre garde-fou dans report-card.template.test.ts.
    const templates = readdirSync(join(root, 'templates')).filter((name) => name.endsWith('.ts') && name !== 'report-card.ts');
    expect(templates.length).toBeGreaterThanOrEqual(8);
    for (const file of templates) {
      const source = readFileSync(join(root, 'templates', file), 'utf8');
      expect([file, /PdfBuilder|theme\.js|\bhsl\(|brandColor|\bbrand\b|#[0-9a-fA-F]{6}\b|gradient/i.test(source)]).toEqual([file, false]);
    }
  });
});

// ── Outils de mesure ───────────────────────────────────────────────────────

type Draw = { text: string; x: number; y: number; width: number; size: number; color: unknown };
let spy: ReturnType<typeof vi.spyOn> | null = null;

afterEach(() => {
  spy?.mockRestore();
  spy = null;
  vi.restoreAllMocks();
});

/** Enregistre chaque texte dessiné (position et largeur réelles) sans modifier le rendu. */
function spyDrawText(): Draw[] {
  const draws: Draw[] = [];
  const original = PDFPage.prototype.drawText;
  spy = vi.spyOn(PDFPage.prototype, 'drawText').mockImplementation(function (this: PDFPage, text, options) {
    const font = (options as { font: { widthOfTextAtSize(t: string, s: number): number } }).font;
    const o = options as { x: number; y: number; size: number; color: unknown };
    draws.push({ text, x: o.x, y: o.y, size: o.size, color: o.color, width: font.widthOfTextAtSize(text, o.size) });
    return original.call(this, text, options as never);
  });
  return draws;
}

const expectInsideMargins = (draws: Draw[]): void => {
  expect(draws.length).toBeGreaterThan(0);
  for (const d of draws) {
    expect([d.text, d.x >= MARGIN - 0.5]).toEqual([d.text, true]);
    expect([d.text, d.x + d.width <= PAGE.width - MARGIN + 0.5]).toEqual([d.text, true]);
  }
};

/** Aucun texte de contenu ne descend dans la zone du pied de page (seuls « Page n / N » et la mention y figurent). */
const expectNothingInFooterZone = (draws: Draw[]): void => {
  const limit = PAGE.height - FOOTER_RULE_TOP;
  for (const d of draws) {
    const isFooter = d.text.startsWith('Page ') || d.text.includes('Document généré par IvoirEdu');
    if (!isFooter) expect([d.text, d.y > limit]).toEqual([d.text, true]);
  }
};
