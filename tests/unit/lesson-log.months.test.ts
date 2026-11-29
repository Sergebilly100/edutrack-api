import { describe, expect, it } from 'vitest';

import { monthBounds, schoolYearMonths } from '../../src/modules/lesson-log/lesson-log.service.js';

describe('monthBounds', () => {
  it('donne le premier et le dernier jour du mois', () => {
    expect(monthBounds('2026-10')).toEqual({ fromDate: '2026-10-01', toDate: '2026-10-31' });
    expect(monthBounds('2026-11')).toEqual({ fromDate: '2026-11-01', toDate: '2026-11-30' });
  });

  it('gère février, bissextile ou non', () => {
    expect(monthBounds('2027-02').toDate).toBe('2027-02-28');
    expect(monthBounds('2028-02').toDate).toBe('2028-02-29');
  });
});

describe('schoolYearMonths', () => {
  it('liste les mois de l\'année scolaire du plus récent au plus ancien, jusqu\'au mois courant', () => {
    expect(schoolYearMonths('2026-09-14', '2027-07-10', '2026-11-29')).toEqual(['2026-11', '2026-10', '2026-09']);
  });

  it('couvre toute l\'année pour une année terminée, en passant le changement d\'année civile', () => {
    const months = schoolYearMonths('2025-09-15', '2026-06-30', '2026-11-29');
    expect(months[0]).toBe('2026-06');
    expect(months.at(-1)).toBe('2025-09');
    expect(months).toHaveLength(10);
    expect(months).toContain('2026-01');
  });

  it('ne propose rien si l\'année n\'a pas encore commencé', () => {
    expect(schoolYearMonths('2027-09-01', '2028-07-01', '2026-11-29')).toEqual([]);
  });
});
