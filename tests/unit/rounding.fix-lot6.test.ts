import { describe, expect, it } from 'vitest';

import { computeRankMap } from '../../src/modules/report-cards/report-cards.service.js';
import { formatDecimal } from '../../src/shared/pdf/report-card-format.js';
import { roundHalfUp } from '../../src/shared/utils/rounding.js';

describe('roundHalfUp (F2-U3-01, Q2-U3-5)', () => {
  it.each([
    [9.995, 2, 10],
    [8.045, 2, 8.05],
    [0.015, 2, 0.02],
    [1.005, 2, 1.01],
    [12.344, 2, 12.34],
    [-2.675, 2, -2.68],
    [0, 2, 0],
  ])('%s à %s décimales = %s', (value, digits, expected) => {
    expect(roundHalfUp(value, digits)).toBe(expected);
  });

  it('laisse intactes les valeurs non finies', () => {
    expect(roundHalfUp(Number.NaN)).toBeNaN();
    expect(roundHalfUp(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
  });

  it('formatDecimal imprime comme le SQL ROUND et le portail parent', () => {
    expect(formatDecimal(9.995)).toBe('10,00');
    expect(formatDecimal(8.045)).toBe('8,05');
    expect(formatDecimal(14.285)).toBe('14,29');
  });

  it('computeRankMap : 8,045 et 8,050 sont ex æquo, 7,994 vient après', () => {
    const ranks = computeRankMap([
      { key: 'a', value: 8.045 }, { key: 'b', value: 8.05 }, { key: 'c', value: 7.994 },
    ]);
    expect([ranks.get('a'), ranks.get('b'), ranks.get('c')]).toEqual([1, 1, 2]);
  });
});
