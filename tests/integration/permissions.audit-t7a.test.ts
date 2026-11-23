/**
 * Audit T7a (archives/audit-prod/features/permissions-onboarding.md).
 *
 * F-T7-25 : un membre du personnel à qui l'on délègue la gestion des postes ne
 * doit pas pouvoir s'octroyer des droits qu'il n'a pas.
 * F-T7-26 : un compte administratif créé ou réinitialisé par un tiers doit
 * changer son mot de passe à la première connexion.
 */
import { describe, expect, it } from 'vitest';

import {
  TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable,
} from './setup.js';

// L'école de test doit exister dans public.tenants (catalogue, limites du plan).
const ensureTenantRow = () => queryPublic(
  `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
   VALUES ('Audit T7a', $1, $2, 'pro', 'active', 200, true)
   ON CONFLICT (schema_name) DO UPDATE SET updated_at = NOW()`,
  [`audit-t7a-${Date.now()}`, TEST_SCHEMA_NAME]
);

// Délègue au compte « staff » du harness un poste qui ne contient que la gestion des postes.
const delegatePositionsManagement = async () => {
  await ensureTenantRow();
  const context = getSeedContext();
  const director = await getAuthHeaders('director');
  const position = await request().post('/api/v1/permissions/positions').set(director)
    .send({ name: `Gestion postes ${Date.now()}`, permissions: ['settings.positions'] });
  expect(position.status, JSON.stringify(position.body)).toBe(201);
  const positionId = position.body.position.id as string;
  const assigned = await request().post(`/api/v1/permissions/positions/${positionId}/assign`).set(director)
    .send({ userId: context.staffUserId });
  expect(assigned.status, JSON.stringify(assigned.body)).toBeLessThan(300);
  return { staff: await getAuthHeaders('staff'), staffUserId: context.staffUserId, positionId };
};

const loginAs = (identifier: string, password: string) => request()
  .post('/api/v1/auth/login/teacher')
  .set('x-tenant-schema', TEST_SCHEMA_NAME)
  .send({ identifier, password });

describe('F-T7-25 - pas d\'escalade de droits par la gestion des postes', () => {
  it('refuse qu\'un délégué crée un poste avec un droit qu\'il ne détient pas', async () => {
    const { staff } = await delegatePositionsManagement();
    const response = await request().post('/api/v1/permissions/positions').set(staff)
      .send({ name: `Escalade ${Date.now()}`, permissions: ['settings.positions', 'payments.cancel'] });
    expect(response.status).toBe(403);
  });

  it('refuse qu\'un délégué ajoute un droit qu\'il ne détient pas à son propre poste', async () => {
    const { staff, positionId } = await delegatePositionsManagement();
    const response = await request().put(`/api/v1/permissions/positions/${positionId}`).set(staff)
      .send({ permissions: ['settings.positions', 'salary.mark_paid'] });
    expect(response.status).toBe(403);
  });

  it('refuse qu\'un délégué réinitialise le mot de passe d\'un autre compte administratif', async () => {
    const { staff } = await delegatePositionsManagement();
    const director = await getAuthHeaders('director');
    const created = await request().post('/api/v1/permissions/users').set(director)
      .send({ name: 'Comptable T7a', email: `comptable.t7a.${Date.now()}@edutrack.local`, password: 'Initial2026!' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    // Le comptable détient un droit que le délégué n'a pas (annulation de paiements).
    const cashier = await request().post('/api/v1/permissions/positions').set(director)
      .send({ name: `Comptable ${Date.now()}`, permissions: ['payments.cancel'] });
    expect(cashier.status).toBe(201);
    expect((await request().post(`/api/v1/permissions/positions/${cashier.body.position.id}/assign`).set(director)
      .send({ userId: created.body.user.id })).status).toBeLessThan(300);
    const reset = await request().post(`/api/v1/permissions/users/${created.body.user.id}/reset-password`).set(staff)
      .send({ newPassword: 'Connu2026!' });
    expect(reset.status).toBe(403);
    expect(reset.body.code).toBe('DELEGATION_EXCEEDS_OWN_PERMISSIONS');

    // Sur un compte qui n'a pas plus de droits que lui, le délégué peut agir.
    const peer = await request().post('/api/v1/permissions/users').set(director)
      .send({ name: 'Agent T7a', email: `agent.t7a.${Date.now()}@edutrack.local`, password: 'Initial2026!' });
    expect(peer.status).toBe(201);
    expect((await request().post(`/api/v1/permissions/users/${peer.body.user.id}/reset-password`).set(staff)
      .send({ newPassword: 'Temporaire2026!' })).status).toBe(200);
  });
});

describe('F-T7-26 - un compte administratif change le mot de passe fixé par un tiers', () => {
  it('le premier accès d\'un compte créé par le directeur exige un nouveau mot de passe', async () => {
    await ensureTenantRow();
    const director = await getAuthHeaders('director');
    const email = `secretaire.t7a.${Date.now()}@edutrack.local`;
    const created = await request().post('/api/v1/permissions/users').set(director)
      .send({ name: 'Secrétaire T7a', email, password: 'Initial2026!' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const login = await loginAs(email, 'Initial2026!');
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    const me = await request().get('/api/v1/permissions/me').set({
      authorization: `Bearer ${login.body.accessToken}`, 'x-tenant-schema': TEST_SCHEMA_NAME,
    });
    expect(me.status).toBe(403);
    expect(me.body.code).toBe('PASSWORD_CHANGE_REQUIRED');

    const [row] = await queryTenant<{ must_change_password: boolean }>(
      `SELECT must_change_password FROM ${tenantTable('users')} WHERE email = $1`, [email]
    );
    expect(row?.must_change_password).toBe(true);
  });
});

describe('quota de comptes staff sous verrou (nov. 2026)', () => {
  it('deux créations simultanées pour la dernière place : une seule réussit', async () => {
    await ensureTenantRow();
    const director = await getAuthHeaders('director');
    const [{ active }] = await queryTenant<{ active: number }>(
      `SELECT COUNT(*)::int AS active FROM ${tenantTable('users')} WHERE role::text IN ('secretary', 'staff') AND is_active = true`
    ) as [{ active: number }];
    const [{ previous }] = await queryPublic<{ previous: number }>(
      `SELECT max_admin_positions AS previous FROM public.tenants WHERE schema_name = $1`, [TEST_SCHEMA_NAME]
    ) as [{ previous: number }];
    await queryPublic(`UPDATE public.tenants SET max_admin_positions = $2 WHERE schema_name = $1`, [TEST_SCHEMA_NAME, active + 1]);
    try {
      const stamp = Date.now();
      const responses = await Promise.all([0, 1].map((index) => request().post('/api/v1/permissions/users').set(director)
        .send({ name: `Agent Quota ${index}`, email: `agent.quota.${stamp}.${index}@edutrack.local`, password: 'Initial2026!' })));
      expect(responses.map((response) => response.status).sort()).toEqual([201, 403]);
      expect(responses.find((response) => response.status === 403)!.body.code).toBe('ADMIN_USERS_LIMIT_REACHED');
      const [{ after }] = await queryTenant<{ after: number }>(
        `SELECT COUNT(*)::int AS after FROM ${tenantTable('users')} WHERE role::text IN ('secretary', 'staff') AND is_active = true`
      ) as [{ after: number }];
      expect(after).toBe(active + 1);
    } finally {
      await queryPublic(`UPDATE public.tenants SET max_admin_positions = $2 WHERE schema_name = $1`, [TEST_SCHEMA_NAME, previous]);
    }
  });
});
