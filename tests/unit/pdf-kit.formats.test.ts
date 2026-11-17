import { describe, expect, it } from 'vitest';

import {
  display,
  formatAmount,
  formatDateRange,
  formatLongDate,
  formatLongDateWithWeekday,
  formatMonthLong,
  formatMonthSpan,
  formatName,
  formatNumber,
  formatShortDate,
  formatShortDayTime,
} from '../../src/shared/pdf/kit/formats.js';

/** Les espaces insécables sont remplacés par des espaces simples pour comparer le texte lisible. */
const plain = (value: string): string => value.replace(/ /g, ' ');

describe('kit/formats : dates', () => {
  it('date longue et courte en français, jamais AAAA-MM-JJ', () => {
    expect(plain(formatLongDate('2026-11-05'))).toBe('5 novembre 2026');
    expect(plain(formatShortDate('2026-11-05'))).toBe('5 nov. 2026');
    expect(plain(formatShortDate('2026-01-01'))).toBe('1er janv. 2026');
    expect(plain(formatLongDateWithWeekday('2026-11-05'))).toBe('Jeudi 5 novembre 2026');
  });

  it('accepte un datetime ISO (partie date) et un instant (fuseau de l’école)', () => {
    expect(plain(formatLongDate('2026-11-05T23:30:00.000Z'))).toBe('5 novembre 2026');
    expect(plain(formatLongDate(new Date('2026-11-16T10:00:00Z')))).toBe('16 novembre 2026');
  });

  it('date absente ou invalide : « — »', () => {
    for (const bad of [null, undefined, '', 'n’importe quoi', '2026-13-01', '2026-02-30']) {
      expect(formatLongDate(bad)).toBe('—');
      expect(formatShortDate(bad)).toBe('—');
    }
    expect(formatLongDate(new Date('invalid'))).toBe('—');
  });

  it('plage dans le même mois, dans des mois différents, sur deux années', () => {
    expect(plain(formatDateRange('2026-11-01', '2026-11-16'))).toBe('Du 1er au 16 nov. 2026');
    expect(plain(formatDateRange('2026-09-01', '2026-11-16'))).toBe('Du 1er sept. au 16 nov. 2026');
    expect(plain(formatDateRange('2025-12-20', '2026-01-05'))).toBe('Du 20 déc. 2025 au 5 janv. 2026');
  });

  it('plage : même jour, bornes absentes', () => {
    expect(plain(formatDateRange('2026-11-05', '2026-11-05'))).toBe('5 nov. 2026');
    expect(plain(formatDateRange('2026-11-05', undefined))).toBe('À partir du 5 nov. 2026');
    expect(plain(formatDateRange(undefined, '2026-11-05'))).toBe('Jusqu\'au 5 nov. 2026');
    expect(formatDateRange(undefined, null)).toBe('Toutes les dates');
  });

  it('jamais de format AAAA-MM-JJ dans une plage', () => {
    expect(formatDateRange('2026-11-01', '2026-11-16')).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  it('heure : « 6 nov., 09:14 » dans le fuseau de l’école', () => {
    expect(plain(formatShortDayTime(new Date('2026-11-06T09:14:00Z')))).toBe('6 nov., 09:14');
    expect(formatShortDayTime(null)).toBe('—');
  });

  it('période mensuelle : même mois, même année, années différentes', () => {
    expect(plain(formatMonthSpan('2026-09', '2026-11'))).toBe('Sept. – nov. 2026');
    expect(plain(formatMonthSpan('2026-09', '2026-09'))).toBe('Septembre 2026');
    expect(plain(formatMonthSpan('2025-12', '2026-03'))).toBe('Déc. 2025 – mars 2026');
    expect(formatMonthSpan('2026-13', '2026-03')).toBe('—');
    expect(plain(formatMonthLong('2026-10'))).toBe('Octobre 2026');
  });
});

describe('kit/formats : montants', () => {
  it('espaces insécables et suffixe FCFA', () => {
    expect(formatAmount(100000)).toBe('100 000 FCFA');
    expect(plain(formatAmount(0))).toBe('0 FCFA');
    expect(plain(formatAmount(1234567))).toBe('1 234 567 FCFA');
    expect(plain(formatAmount(999.6))).toBe('1 000 FCFA');
    expect(plain(formatAmount(-1500))).toBe('-1 500 FCFA');
    expect(formatNumber(12345)).toBe('12 345');
  });

  it('montant absent : « — »', () => {
    expect(formatAmount(null)).toBe('—');
    expect(formatAmount(undefined)).toBe('—');
    expect(formatAmount(Number.NaN)).toBe('—');
  });
});

describe('kit/formats : valeurs et noms', () => {
  it('valeur absente : jamais vide, « null » ni « undefined »', () => {
    for (const bad of [null, undefined, '', '   ', 'null', 'undefined']) expect(display(bad)).toBe('—');
    expect(display(0)).toBe('0');
    expect(display('  REF-2532 ')).toBe('REF-2532');
  });

  it('noms « NOM Prénoms » : prénoms composés, apostrophes, accents', () => {
    expect(formatName({ lastName: 'koffi', firstName: 'mohamed ady' })).toBe('KOFFI Mohamed Ady');
    expect(formatName({ lastName: 'Kouamé', firstName: 'jean-pierre' })).toBe('KOUAMÉ Jean-Pierre');
    expect(formatName({ lastName: 'n’guessan', firstName: 'aya marie' })).toBe('N’GUESSAN Aya Marie');
    expect(formatName({ lastName: 'diabaté', firstName: 'nadia' })).toBe('DIABATÉ Nadia');
    expect(formatName({ lastName: 'Traoré', firstName: null })).toBe('TRAORÉ');
    expect(formatName({})).toBe('—');
  });
});
