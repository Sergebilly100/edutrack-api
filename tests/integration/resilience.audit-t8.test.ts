/**
 * Audit T8 (archives/audit-prod/08-load-resilience.md) - résilience aux pannes d'infrastructure.
 *
 * F-T8-01 : une connexion PostgreSQL empruntée (transaction en cours) coupée par le serveur
 * (redémarrage, bascule) ne doit pas arrêter le processus : la requête échoue, le pool repart.
 * Sans écouteur `error` sur le client emprunté, Node lève « Unhandled 'error' event »
 * (vitest le signale comme erreur non gérée et le passage échoue).
 */
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';

import { db, withTenantSchema } from '../../src/shared/database/db.js';
import { queryPublic, TEST_SCHEMA_NAME } from './setup.js';

const getRows = <T>(result: unknown): T[] => (result as { rows: T[] }).rows;

describe('F-T8-01 - coupure PostgreSQL pendant une requête', () => {
  it('une transaction dont la connexion est coupée échoue sans arrêter le processus', async () => {
    const outcome = db.transaction(async (tx) => {
      const [{ pid }] = getRows<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() AS pid`));
      // Coupure côté serveur, comme un redémarrage de PostgreSQL.
      await queryPublic('SELECT pg_terminate_backend($1)', [pid]);
      await tx.execute(sql`SELECT pg_sleep(0.2)`);
    });
    await expect(outcome).rejects.toThrow();
    // Laisse au client le temps d'émettre son événement `error`.
    await new Promise((resolve) => setTimeout(resolve, 300));

    // Le pool sert toujours de nouvelles requêtes.
    const rows = getRows<{ ok: number }>(await db.execute(sql`SELECT 1 AS ok`));
    expect(rows[0]!.ok).toBe(1);
  });

  it('une connexion d\'école empruntée et coupée ne fait pas tomber le processus', async () => {
    const outcome = withTenantSchema(TEST_SCHEMA_NAME, async (tenantDb) => {
      const [{ pid }] = getRows<{ pid: number }>(await tenantDb.execute(sql`SELECT pg_backend_pid() AS pid`));
      await queryPublic('SELECT pg_terminate_backend($1)', [pid]);
      await tenantDb.execute(sql`SELECT pg_sleep(0.2)`);
    });
    await expect(outcome).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const rows = await withTenantSchema(TEST_SCHEMA_NAME, async (tenantDb) =>
      getRows<{ ok: number }>(await tenantDb.execute(sql`SELECT 1 AS ok`)));
    expect(rows[0]!.ok).toBe(1);
  });
});
