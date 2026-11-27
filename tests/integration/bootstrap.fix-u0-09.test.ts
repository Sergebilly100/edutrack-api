/**
 * Audit n°2 - F2-U0-09 : installation d'un serveur vierge (`bootstrap-database.ts`).
 *
 * La base de test n'est pas vierge : on contrôle ici l'idempotence (rien à refaire, rien de cassé) et la liste des
 * tables attendues. Le scénario « base vide » (socle 0000 -> platform_admin -> super-admin -> première école) a été
 * rejoué à la main sur un cluster jetable : voir `docs/technique/deploiement-passation.md` (« Premier serveur »).
 */
import { describe, expect, it } from 'vitest';

import { bootstrapDatabase, EXPECTED_PUBLIC_TABLES } from '../../src/shared/database/bootstrap-database.js';
import { queryPublic } from './setup.js';

describe('bootstrap-database sur une base déjà installée', () => {
  it('ne réapplique pas le socle, ne crée aucun compte et ne signale aucune table manquante', async () => {
    const before = await queryPublic<{ n: string }>(`SELECT COUNT(*)::text AS n FROM public.tenants`);
    const result = await bootstrapDatabase(process.env.DATABASE_URL_TEST ?? process.env.DATABASE_URL!);
    expect(result.baselineApplied).toBe(false);
    expect(result.missingPublicTables).toEqual([]);
    expect(result.superAdminCreated).toBe(false); // variables BOOTSTRAP_* absentes
    const after = await queryPublic<{ n: string }>(`SELECT COUNT(*)::text AS n FROM public.tenants`);
    expect(after[0]!.n).toBe(before[0]!.n);
  }, 120_000);

  it('toutes les tables attendues de public existent', async () => {
    const rows = await queryPublic<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [[...EXPECTED_PUBLIC_TABLES]]
    );
    expect(rows.map((row) => row.table_name).sort()).toEqual([...EXPECTED_PUBLIC_TABLES].sort());
  });
});
