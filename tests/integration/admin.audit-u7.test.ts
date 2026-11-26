/**
 * Audit n°2 - U7 #24 : console super-admin (création d'école, export, journal d'accès).
 * Les écoles créées sont supprimées en fin de fichier (modèle : billing.audit-u5.test.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import { getSeedContext, queryPublic, request, TEST_SCHEMA_NAME } from './setup.js';

const created: string[] = [];
let adminHeaders: Record<string, string>;
const stamp = String(Date.now()).slice(-8);

const body = (subdomain: string) => ({
  name: `École U7 ${subdomain}`, subdomain, city: 'Abidjan', address: 'Rue des tests 1', teaching_type: 'secondaire',
  director_name: 'Directeur Essai', director_phone: `225${String(Date.now() + Math.floor(Math.random() * 1000)).slice(-10)}`,
  active_school_year: '09/2026 - 06/2027', trial_days: 0,
  plan_config: { amount_fcfa: 100_000, billing_cycle: 'monthly', max_teachers: 10, max_staff: 2, sms_mode: 'free' },
});

beforeAll(async () => {
  await queryPublic(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('U7 test', $1, $2, 'pro', 'active', 50, true) ON CONFLICT (schema_name) DO NOTHING`,
    [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME]
  );
  const [tenant] = await queryPublic<{ id: string }>(`SELECT id::text FROM public.tenants WHERE schema_name = $1`, [TEST_SCHEMA_NAME]);
  adminHeaders = { authorization: `Bearer ${await signAccessToken({ sub: getSeedContext().directorUserId, role: 'super_admin', schemaName: TEST_SCHEMA_NAME, tenantId: tenant!.id })}` };
});

afterAll(async () => {
  for (const schema of created) {
    const tenant = `(SELECT id FROM public.tenants WHERE schema_name = $1)`;
    for (const table of ['audit_financial_events', 'school_sms_features', 'subscriptions', 'admin_access_log', 'school_plan_history']) {
      await queryPublic(`DELETE FROM public.${table} WHERE tenant_id IN ${tenant}`, [schema]).catch(() => undefined);
    }
    await queryPublic(`DELETE FROM public.tenants WHERE schema_name = $1`, [schema]);
    await queryPublic(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
  }
});

describe('#24 création d\'école', () => {
  it('contrôle : création (durée mesurée), sous-domaine pris → 409, deux créations simultanées → 201 + 409, aucun orphelin', async () => {
    const sub = `u7a${stamp}`;
    const t0 = Date.now();
    const first = await request().post('/api/v1/admin/schools').set(adminHeaders).send(body(sub));
    const ms = Date.now() - t0;
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    created.push(first.body.schoolSchemaName as string);
    console.log('U7-CREATE-MS', ms);
    const again = await request().post('/api/v1/admin/schools').set(adminHeaders).send(body(sub));
    expect([again.status, again.body.code]).toEqual([409, 'SUBDOMAIN_TAKEN']);
    const race = `u7b${stamp}`;
    const results = await Promise.all([
      request().post('/api/v1/admin/schools').set(adminHeaders).send(body(race)),
      request().post('/api/v1/admin/schools').set(adminHeaders).send(body(race)),
    ]);
    for (const r of results) if (r.status === 201) created.push(r.body.schoolSchemaName as string);
    expect(results.map((r) => r.status).sort(), JSON.stringify(results.map((r) => r.body))).toEqual([201, 409]);
    const [{ count }] = await queryPublic<{ count: string }>(`SELECT COUNT(*)::text AS count FROM public.tenants WHERE subdomain = $1`, [race]);
    expect(count).toBe('1');
  }, 180_000);

  it('F2-U7-05 : un sous-domaine trop long pour le nom de schéma répond 400 (pas 500)', async () => {
    const res = await request().post('/api/v1/admin/schools').set(adminHeaders).send(body(`u7c${stamp}${'x'.repeat(50)}`));
    expect(res.status, JSON.stringify(res.body)).toBe(400);
  }, 60_000);
});

describe('#24 export et journal d\'accès', () => {
  it('contrôle : lecture, utilisateurs et export d\'une école sont journalisés ; l\'export ne contient aucun hachage de mot de passe', async () => {
    const [tenant] = await queryPublic<{ id: string }>(`SELECT id::text FROM public.tenants WHERE schema_name = $1`, [created[0]]);
    const count = async () => Number((await queryPublic<{ c: string }>(`SELECT COUNT(*)::text AS c FROM public.admin_access_log WHERE tenant_id = $1::uuid`, [tenant!.id]))[0]!.c);
    const before = await count();
    expect((await request().get(`/api/v1/admin/schools/${tenant!.id}`).set(adminHeaders)).status).toBe(200);
    expect((await request().get(`/api/v1/admin/schools/${tenant!.id}/users`).set(adminHeaders)).status).toBe(200);
    const exportRes = await request().get(`/api/v1/admin/schools/${tenant!.id}/export`).set(adminHeaders).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(exportRes.status).toBe(200);
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(exportRes.body as Buffer);
    let leaked = '';
    const names: string[] = [];
    for (const [name, file] of Object.entries(zip.files)) {
      names.push(name);
      const text = await file.async('string');
      if (/\$argon2|password_hash|passwordHash/i.test(text)) leaked += `${name};`;
    }
    console.log('U7-EXPORT-FILES', names.join(','));
    expect(await count() - before, 'trois lectures = trois lignes de journal').toBe(3);
    expect(leaked, 'hachage de mot de passe dans l\'export').toBe('');
    // Sans jeton super_admin : refus, aucune ligne.
    const denied = await request().get(`/api/v1/admin/schools/${tenant!.id}/users`);
    expect([401, 403]).toContain(denied.status);
  }, 180_000);
});

describe('#24 fin de contrat : suspension / résiliation d\'une école', () => {
  it('contrôle : école suspendue ou résiliée → accès du directeur refusé tout de suite (403), export encore possible, réactivation restaure', async () => {
    const sub = `u7d${stamp}`;
    const made = await request().post('/api/v1/admin/schools').set(adminHeaders).send(body(sub));
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const schema = made.body.schoolSchemaName as string;
    created.push(schema);
    const tenantId = made.body.tenantId as string;
    const directorId = made.body.directorCredentials.userId as string;
    const director = { authorization: `Bearer ${await signAccessToken({ sub: directorId, role: 'director', schemaName: schema, tenantId })}` };
    const probe = async () => (await request().get('/api/v1/students').set(director)).status;
    expect(await probe(), 'avant : accès normal (compte à changer son mot de passe → 200 ou 403 PASSWORD_CHANGE)').not.toBe(401);
    const before = await probe();

    const results: Record<string, number> = {};
    for (const status of ['suspended', 'cancelled'] as const) {
      const patch = await request().patch(`/api/v1/admin/schools/${tenantId}/config`).set(adminHeaders).send({ status });
      expect(patch.status, JSON.stringify(patch.body)).toBe(200);
      const res = await request().get('/api/v1/students').set(director);
      results[status] = res.status;
      expect(res.body.code, `${status} : ${JSON.stringify(res.body)}`).toMatch(/SUSPENDED|CANCELLED|TENANT/);
    }
    expect(results).toEqual({ suspended: 403, cancelled: 403 });
    // Export des données possible après résiliation (le contrat prévoit la restitution).
    const exp = await request().get(`/api/v1/admin/schools/${tenantId}/export`).set(adminHeaders).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(exp.status).toBe(200);
    const reopen = await request().patch(`/api/v1/admin/schools/${tenantId}/config`).set(adminHeaders).send({ status: 'active' });
    expect(reopen.status).toBe(200);
    expect(await probe(), 'réactivation : l\'accès revient').toBe(before);
  }, 180_000);
});
