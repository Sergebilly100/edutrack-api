import { describe, expect, it, vi } from 'vitest';

import { TeachersRepository, type QueryExecutor } from '../../src/modules/teachers/teachers.repository.js';

/** Forme de l'erreur telle que drizzle l'enveloppe : le SQLSTATE est sur `cause`. */
const dbError = (code: string) => Object.assign(new Error('Failed query'), { cause: { code } });
const repositoryWith = (transaction: ReturnType<typeof vi.fn>) =>
  new TeachersRepository({ execute: vi.fn(), transaction } as unknown as QueryExecutor);

describe('TeachersRepository : conflit de transaction sérialisable', () => {
  it('rejoue la transaction après un conflit (40001)', async () => {
    const transaction = vi.fn().mockRejectedValueOnce(dbError('40001')).mockResolvedValue(null);

    await expect(repositoryWith(transaction).updateTeacher('teacher-1', {})).resolves.toBeNull();
    expect(transaction).toHaveBeenCalledTimes(2);
  });

  it('abandonne après trois conflits', async () => {
    const transaction = vi.fn().mockRejectedValue(dbError('40001'));

    await expect(repositoryWith(transaction).updateTeacher('teacher-1', {})).rejects.toThrow('Failed query');
    expect(transaction).toHaveBeenCalledTimes(3);
  });

  it('ne rejoue pas une autre erreur', async () => {
    const transaction = vi.fn().mockRejectedValue(dbError('23505'));

    await expect(repositoryWith(transaction).updateTeacher('teacher-1', {})).rejects.toThrow('Failed query');
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});
