import { describe, expect, it } from 'vitest';

import { formatStudentRank, formatStudentRankWithHeadcount } from '../../src/shared/utils/format-student-rank.js';

describe('formatStudentRank', () => {
  it.each([
    [1, '1er'], [2, '2ème'], [10, '10ème'],
    [null, null], [undefined, null], [0, null], [-1, null], [1.5, null], [NaN, null],
  ])('formate %s en %s', (rank, expected) => {
    expect(formatStudentRank(rank)).toBe(expected);
  });

  it('affiche l’effectif sans altérer le rang', () => {
    expect(formatStudentRankWithHeadcount(1, 30)).toBe('1er / 30');
    expect(formatStudentRankWithHeadcount(2, 30)).toBe('2ème / 30');
    expect(formatStudentRankWithHeadcount(null, 30)).toBeNull();
  });
});

// Décision Serge (Q-T12-6) : rang dense conservé, rang partagé signalé « ex æquo ».
describe('rangs ex æquo', () => {
  it('ajoute « ex æquo » à un rang partagé, avec ou sans effectif', () => {
    expect(formatStudentRank(1, true)).toBe('1er ex æquo');
    expect(formatStudentRank(2, true)).toBe('2ème ex æquo');
    expect(formatStudentRankWithHeadcount(1, 30, true)).toBe('1er ex æquo / 30');
    expect(formatStudentRank(2, false)).toBe('2ème');
  });
  it('n\'invente pas d\'ex æquo pour une valeur non booléenne ni sans rang', () => {
    expect(formatStudentRank(null, true)).toBeNull();
    expect([1, 2].map((rank, index) => formatStudentRank(rank, index as unknown as boolean))).toEqual(['1er', '2ème']);
  });
});
