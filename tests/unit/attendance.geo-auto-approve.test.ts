import { describe, it, expect, beforeEach, vi } from 'vitest';
import { autoApproveOldGeoValidations } from '../../src/modules/attendance/attendance.geo-auto-approve.js';

const textOf = (query: { queryChunks: Array<{ value?: string[] }> }): string =>
  query.queryChunks.flatMap((chunk) => (Array.isArray(chunk.value) ? chunk.value : [])).join('');

describe('Geo Auto-Approve', () => {
  let tx: { execute: ReturnType<typeof vi.fn> };
  let mockDb: { transaction: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    tx = { execute: vi.fn() };
    // Fix-Lot 2 (F2-U4-03) : approbation + recalcul des fiches de salaire dans UNE transaction.
    mockDb = { transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)) };
  });

  it('approuve avec les heures prévues les séances en attente depuis plus de 7 jours, puis recalcule les fiches', async () => {
    tx.execute.mockResolvedValueOnce({
      rows: [
        { teacher_id: 't1', date: '2026-05-04' },
        { teacher_id: 't1', date: '2026-05-11' },
        { teacher_id: 't2', date: '2026-05-05' },
      ],
    });
    tx.execute.mockResolvedValue({ rows: [] });

    const count = await autoApproveOldGeoValidations(mockDb as never, 'school_abc');

    expect(count).toBe(3);
    const query = textOf(tx.execute.mock.calls[0]![0]);
    expect(query).toContain("validation_status = 'approved'");
    expect(query).toContain('validated_hours = e.planned_hours');
    expect(query).toContain("geo_status = 'verified'");
    expect(query).toContain("validation_status = 'pending'");
    expect(query).toContain("geo_status = 'suspicious'");
    expect(query).toContain('INTERVAL ');
    // Audit F-T3-10 : ancienneté depuis la synchro, pas de synchro tardive ni hors EDT.
    expect(query).toContain('COALESCE(at.synced_at, at.checked_in_at)');
    // 1 requête d'approbation + 1 recalcul par professeur et par mois (t1 en mai, t2 en mai).
    expect(tx.execute).toHaveBeenCalledTimes(1 + 2);
  });

  it('ne recalcule rien quand aucune séance n\'est éligible', async () => {
    tx.execute.mockResolvedValueOnce({ rows: [] });

    const count = await autoApproveOldGeoValidations(mockDb as never, 'school_xyz');

    expect(count).toBe(0);
    expect(tx.execute).toHaveBeenCalledTimes(1);
  });

  it('traite un résultat sans lignes comme zéro séance', async () => {
    tx.execute.mockResolvedValueOnce({});

    expect(await autoApproveOldGeoValidations(mockDb as never, 'school_empty')).toBe(0);
  });
});
