/**
 * Audit n°2 - Fix-Lot 1 (F2-U6-03) : `/ready` signale des écoles en retard de migrations.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const execute = vi.hoisted(() => vi.fn());

vi.mock('../../src/shared/database/db.js', () => ({ db: { execute } }));
vi.mock('../../src/shared/database/migration-runner.js', () => ({
  loadMigrationFiles: async () => [{ name: '0123_a.sql' }, { name: '0124_school_plan_history.sql' }],
}));

// Le cache et la dernière migration connue vivent dans le module : on le recharge à neuf pour chaque test.
const load = () => import('../../src/shared/database/schema-version.js');

const answers = (tenants: string[], tracked: string[], versions: Array<[string, string | null]>) => {
  execute
    .mockResolvedValueOnce({ rows: tenants.map((schema_name) => ({ schema_name })) })
    .mockResolvedValueOnce({ rows: tracked.map((table_schema) => ({ table_schema })) })
    .mockResolvedValueOnce({ rows: versions.map(([schema_name, last_name]) => ({ schema_name, last_name })) });
};

describe('computeSchemaVersionStatus', () => {
  beforeEach(() => {
    execute.mockReset();
    vi.resetModules();
  });

  it('toutes les écoles à jour : aucun retard', async () => {
    answers(['school_a', 'school_b'], ['school_a', 'school_b'], [['school_a', '0124_school_plan_history.sql'], ['school_b', '0124_school_plan_history.sql']]);
    expect(await (await load()).computeSchemaVersionStatus()).toMatchObject({ latest: '0124_school_plan_history.sql', behind: 0, untracked: 0, checked: 2 });
  });

  it('compte les écoles dont la dernière migration est antérieure', async () => {
    answers(['school_a', 'school_b', 'school_c'], ['school_a', 'school_b', 'school_c'], [
      ['school_a', '0124_school_plan_history.sql'], ['school_b', '0107_x.sql'], ['school_c', null],
    ]);
    expect(await (await load()).computeSchemaVersionStatus()).toMatchObject({ behind: 2, untracked: 0, checked: 3 });
  });

  it('compte les écoles sans table de suivi', async () => {
    answers(['school_a', 'school_b'], ['school_a'], [['school_a', '0124_school_plan_history.sql']]);
    expect(await (await load()).computeSchemaVersionStatus()).toMatchObject({ behind: 0, untracked: 1, checked: 2 });
  });

  it('aucune école : rien à signaler, une seule requête', async () => {
    execute.mockResolvedValueOnce({ rows: [] });
    expect(await (await load()).computeSchemaVersionStatus()).toMatchObject({ behind: 0, untracked: 0, checked: 0 });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('getSchemaVersionStatus', () => {
  beforeEach(() => {
    execute.mockReset();
    vi.resetModules();
  });

  it('met le résultat en cache (une seule série de requêtes pour deux appels)', async () => {
    answers(['school_a'], ['school_a'], [['school_a', '0124_school_plan_history.sql']]);
    const { getSchemaVersionStatus } = await load();
    await getSchemaVersionStatus();
    await getSchemaVersionStatus();
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it('retourne null (inconnu, jamais bloquant) quand la base échoue', async () => {
    execute.mockRejectedValueOnce(new Error('base indisponible'));
    expect(await (await load()).getSchemaVersionStatus()).toBeNull();
  });
});

describe('isSchemaReadinessBlocking', async () => {
  const { isSchemaReadinessBlocking } = await load();
  const behind = { latest: 'x', behind: 3, untracked: 0, checked: 10, checkedAt: '' };
  const current = { ...behind, behind: 0 };

  it('par défaut un retard est signalé mais ne bloque pas', () => {
    expect(isSchemaReadinessBlocking(behind, {})).toBe(false);
  });

  it('bloque seulement si READY_FAIL_ON_SCHEMA_BEHIND=true ET au moins une école en retard', () => {
    expect(isSchemaReadinessBlocking(behind, { READY_FAIL_ON_SCHEMA_BEHIND: 'true' })).toBe(true);
    expect(isSchemaReadinessBlocking(current, { READY_FAIL_ON_SCHEMA_BEHIND: 'true' })).toBe(false);
  });

  it('un contrôle inconnu (null) ne bloque jamais', () => {
    expect(isSchemaReadinessBlocking(null, { READY_FAIL_ON_SCHEMA_BEHIND: 'true' })).toBe(false);
  });
});
