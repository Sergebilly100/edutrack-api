import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  dbExecute: vi.fn(),
  getBlockingTenantStatus: vi.fn(),
}));

vi.mock('../../src/shared/database/db.js', () => ({ db: { execute: mocks.dbExecute } }));
vi.mock('../../src/shared/cache/tenant-status.js', () => ({
  getBlockingTenantStatus: mocks.getBlockingTenantStatus,
}));

import {
  dispatchToOperationalTenants,
  isTenantDispatchJob,
  isTenantJobBlocked,
  removeLegacyTenantSchedulers,
  TENANT_DISPATCH_DATA,
} from '../../src/shared/queue/tenant-dispatch.js';

beforeEach(() => vi.clearAllMocks());

describe('répartiteur multi-écoles (audit F-T3-01 / F-T3-02)', () => {
  it('reconnaît le job répartiteur et rien d\'autre', () => {
    expect(isTenantDispatchJob(TENANT_DISPATCH_DATA)).toBe(true);
    expect(isTenantDispatchJob({ schemaName: 'school_a' })).toBe(false);
    expect(isTenantDispatchJob(null)).toBe(false);
  });

  it('crée un job par école opérationnelle, avec un jobId déterministe par exécution', async () => {
    mocks.dbExecute.mockResolvedValue({ rows: [{ schema_name: 'school_a' }, { schema_name: 'school_b' }] });
    const queue = { addBulk: vi.fn().mockResolvedValue([]) };

    const result = await dispatchToOperationalTenants(queue, 'mark-absences', 'repeat:absence-marking-all:1794');

    expect(result).toEqual({ dispatched: 2 });
    expect(queue.addBulk).toHaveBeenCalledWith([
      expect.objectContaining({ name: 'mark-absences', data: { schemaName: 'school_a' }, opts: expect.objectContaining({ jobId: 'mark-absences-school_a-repeat-absence-marking-all-1794' }) }),
      expect.objectContaining({ name: 'mark-absences', data: { schemaName: 'school_b' }, opts: expect.objectContaining({ jobId: 'mark-absences-school_b-repeat-absence-marking-all-1794' }) }),
    ]);
  });

  it('bloque les jobs d\'une école suspendue ou résiliée', async () => {
    mocks.getBlockingTenantStatus.mockResolvedValueOnce('suspended').mockResolvedValueOnce(null);
    expect(await isTenantJobBlocked('school_a')).toBe(true);
    expect(await isTenantJobBlocked('school_b')).toBe(false);
  });

  it('supprime les anciennes planifications par école et garde les globales', async () => {
    const queue = {
      getJobSchedulers: vi.fn().mockResolvedValue([
        { key: 'absence-marking-all' },
        { key: 'absence-marking-7f1c' },
        { key: 'absence-marking-9a2e' },
      ]),
      removeJobScheduler: vi.fn().mockResolvedValue(true),
    };
    const removed = await removeLegacyTenantSchedulers(queue as never, ['absence-marking-all']);
    expect(removed).toBe(2);
    expect(queue.removeJobScheduler).not.toHaveBeenCalledWith('absence-marking-all');
  });
});
