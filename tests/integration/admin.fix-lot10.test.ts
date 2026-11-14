/**
 * Audit lot 10, F-T1-08 : le super-admin vivait dans le schéma d'une école. Il est déplacé dans un
 * schéma plateforme dédié ; le rôle super_admin ne vaut plus que pour ce schéma.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import { moveSuperAdmins } from '../../src/shared/auth/platform-admin.js';
import { TEST_SCHEMA_NAME, getSeedContext, queryPublic, queryTenant, request, tenantTable } from './setup.js';

const target = `platform_admin_l10_${randomBytes(3).toString('hex')}`;

const superAdminRow = async (schema: string) => {
  const rows = await queryPublic<{ id: string; password_hash: string; is_active: boolean; email: string }>(
    `SELECT id::text, password_hash, is_active, email FROM "${schema}".users WHERE id = $1::uuid`,
    [getSeedContext().superAdminUserId]
  );
  return rows[0];
};

afterAll(async () => {
  await queryPublic(`DROP SCHEMA IF EXISTS "${target}" CASCADE`);
  await queryTenant(`UPDATE ${tenantTable('users')} SET is_active = true WHERE id = $1::uuid`, [getSeedContext().superAdminUserId]);
});

describe('F-T1-08 : super-admin dans un schéma plateforme', () => {
  it('le déplacement est simulé, puis appliqué, puis sans effet au second passage', async () => {
    const dry = await moveSuperAdmins({ sourceSchema: TEST_SCHEMA_NAME, targetSchema: target, dryRun: true });
    expect(dry.found).toBeGreaterThanOrEqual(1);
    expect(dry.copied).toBe(0);
    const [schema] = await queryPublic<{ n: number }>(`SELECT COUNT(*)::int AS n FROM pg_namespace WHERE nspname = $1`, [target]);
    expect(schema!.n).toBe(0);

    const before = await superAdminRow(TEST_SCHEMA_NAME);
    const applied = await moveSuperAdmins({ sourceSchema: TEST_SCHEMA_NAME, targetSchema: target });
    expect(applied.copied).toBe(applied.found);
    expect(applied.deactivated).toBe(applied.found);

    const moved = await superAdminRow(target);
    expect(moved).toMatchObject({ id: before!.id, password_hash: before!.password_hash, is_active: true });
    expect((await superAdminRow(TEST_SCHEMA_NAME))!.is_active).toBe(false);
    // Le schéma plateforme n'est pas une école.
    const [tenant] = await queryPublic<{ n: number }>(`SELECT COUNT(*)::int AS n FROM public.tenants WHERE schema_name = $1`, [target]);
    expect(tenant!.n).toBe(0);

    expect(await moveSuperAdmins({ sourceSchema: TEST_SCHEMA_NAME, targetSchema: target }))
      .toMatchObject({ copied: 0, deactivated: 0 });
  });

  it('la connexion admin lit le schéma plateforme', async () => {
    const previous = process.env.AUTH_ADMIN_SCHEMA;
    process.env.AUTH_ADMIN_SCHEMA = target;
    try {
      const moved = await superAdminRow(target);
      const login = await request().post('/api/v1/auth/login/admin')
        .send({ identifier: moved!.email, password: getSeedContext().superAdminPassword });
      expect(login.status, JSON.stringify(login.body)).toBe(200);
      const admin = { authorization: `Bearer ${login.body.accessToken}` };
      expect((await request().get('/api/v1/admin/tenants').set(admin)).status).toBe(200);
    } finally {
      process.env.AUTH_ADMIN_SCHEMA = previous;
    }
  });

  it("un jeton super_admin émis pour une école n'ouvre pas la console", async () => {
    const schoolToken = await signAccessToken({
      sub: getSeedContext().superAdminUserId, role: 'super_admin', schemaName: target,
    } as never);
    // AUTH_ADMIN_SCHEMA vaut ici l'école de test : `target` n'est pas le schéma admin.
    const response = await request().get('/api/v1/admin/tenants').set('authorization', `Bearer ${schoolToken}`);
    expect(response.status).toBe(403);
  });
});
