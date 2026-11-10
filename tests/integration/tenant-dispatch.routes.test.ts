import { randomBytes } from 'node:crypto';

import { afterAll, describe, expect, it } from 'vitest';

import { listOperationalTenantSchemas } from '../../src/shared/queue/tenant-dispatch.js';
import { queryPublic, TEST_SCHEMA_NAME } from './setup.js';

// Audit F-T3-01 / F-T3-02 : la liste lue à chaque exécution des crons.
describe('listOperationalTenantSchemas', () => {
  const suffix = randomBytes(3).toString('hex');
  const ghostSchema = `school_ghost_${suffix}`;

  afterAll(async () => {
    await queryPublic(`DELETE FROM public.tenants WHERE schema_name = $1`, [ghostSchema]);
    await queryPublic(`UPDATE public.tenants SET status = 'active' WHERE schema_name = $1`, [TEST_SCHEMA_NAME]);
  });

  it('inclut une école active provisionnée, exclut suspendues et schémas absents', async () => {
    await queryPublic(
      `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
       VALUES ('Dispatch T3', $1, $2, 'pro', 'active', 50, true)
       ON CONFLICT (schema_name) DO UPDATE SET status = 'active'`,
      [`dispatch-${suffix}`, TEST_SCHEMA_NAME]
    );
    // Ligne orpheline : école active mais schéma PostgreSQL inexistant.
    await queryPublic(
      `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
       VALUES ('Ghost T3', $1, $2, 'pro', 'active', 50, true)`,
      [`ghost-${suffix}`, ghostSchema]
    );

    let schemas = await listOperationalTenantSchemas();
    expect(schemas).toContain(TEST_SCHEMA_NAME);
    expect(schemas).not.toContain(ghostSchema);

    await queryPublic(`UPDATE public.tenants SET status = 'suspended' WHERE schema_name = $1`, [TEST_SCHEMA_NAME]);
    schemas = await listOperationalTenantSchemas();
    expect(schemas).not.toContain(TEST_SCHEMA_NAME);
  });
});
