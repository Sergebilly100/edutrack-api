/**
 * Audit lot 10, F-T1-11 : un job PDF sans `type` (ancien format) était lisible par tout
 * détenteur de `salary.export`, quelle que soit son école. Le schéma de l'école est désormais
 * comparé EN PREMIER, pour tous les jobs.
 */
import { describe, expect, it } from 'vitest';

import { canReadPdfJob } from '../../src/modules/billing/billing.helpers.js';
import type { PermissionKey } from '../../src/shared/types/index.js';

const viewer = (schemaName: string, permissions: PermissionKey[], role = 'director', userId = 'u-1') => ({
  schemaName, role, userId, permissions: new Set(permissions),
});

describe('canReadPdfJob (F-T1-11)', () => {
  it("refuse un job sans type d'une autre école, même avec salary.export", () => {
    expect(canReadPdfJob({ schemaName: 'school_b' } as never, viewer('school_a', ['salary.export']))).toBe(false);
  });

  it("refuse un job sans type ni école (ancien format inconnu)", () => {
    expect(canReadPdfJob({} as never, viewer('school_a', ['salary.export']))).toBe(false);
    expect(canReadPdfJob(undefined, viewer('school_a', ['salary.export']))).toBe(false);
  });

  it('accepte un job sans type de sa propre école avec salary.export', () => {
    expect(canReadPdfJob({ schemaName: 'school_a' } as never, viewer('school_a', ['salary.export']))).toBe(true);
    expect(canReadPdfJob({ schemaName: 'school_a' } as never, viewer('school_a', []))).toBe(false);
  });

  it('garde les règles par type, toujours limitées à la même école', () => {
    const salary = { type: 'salary-export-school', schemaName: 'school_a', month: '2026-10' } as const;
    expect(canReadPdfJob(salary, viewer('school_a', ['salary.export']))).toBe(true);
    expect(canReadPdfJob(salary, viewer('school_b', ['salary.export']))).toBe(false);
    const receipt = { type: 'tuition-receipt', schemaName: 'school_a', parentId: 'p-1' } as never;
    expect(canReadPdfJob(receipt, viewer('school_a', [], 'parent', 'p-1'))).toBe(true);
    expect(canReadPdfJob(receipt, viewer('school_a', [], 'parent', 'p-2'))).toBe(false);
    expect(canReadPdfJob({ type: 'cash-journal', schemaName: 'school_a' } as never, viewer('school_a', ['payments.view']))).toBe(true);
    expect(canReadPdfJob({ type: 'inconnu', schemaName: 'school_a' } as never, viewer('school_a', ['salary.export']))).toBe(false);
  });
});
