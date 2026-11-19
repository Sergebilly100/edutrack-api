import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import { agreementsRegisterQuerySchema } from '../../src/modules/finance/finance.types.js';
import { FinanceRepository } from '../../src/modules/finance/finance.repository.js';

const schoolYearId = '11f746a0-1222-4444-8888-8a0aba160c29';

describe('registre des accords : filtre de situation de paiement', () => {
  it('accepte late / up_to_date / all et vaut all par défaut', () => {
    expect(agreementsRegisterQuerySchema.parse({ school_year_id: schoolYearId }).payment).toBe('all');
    expect(agreementsRegisterQuerySchema.parse({ school_year_id: schoolYearId, payment: 'late' }).payment).toBe('late');
    expect(() => agreementsRegisterQuerySchema.parse({ school_year_id: schoolYearId, payment: 'x' })).toThrow();
  });

  it.each(['overrides', 'schedules'] as const)('%s : « en retard » filtre sur le statut financier de l’élève', async (kind) => {
    const dialect = new PgDialect();
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const execute = vi.fn(async (query: Parameters<PgDialect['sqlToQuery']>[0]) => {
      executed.push(dialect.sqlToQuery(query));
      return { rows: [] };
    });
    await new FinanceRepository({ execute } as never).listAgreementsRegister({
      schoolYearId, kind, status: 'all', payment: 'late', page: 1, limit: 20,
    });
    const query = executed[0]!;
    expect(query.sql).toContain("sfs.status = 'late'");
    expect(query.sql).toContain("sfs.status IS DISTINCT FROM 'late'");
    expect(query.params).toContain('late');
  });
});
