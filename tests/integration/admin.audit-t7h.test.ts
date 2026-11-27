/**
 * Audit T7h (archives/audit-prod/features/dashboard-risk-admin.md) - tests rouges.
 *
 * Ils décrivent le comportement attendu ; écrits pendant l'audit, ils échouent
 * tant que les findings ne sont pas corrigés.
 * - F-T7-33 : une source en erreur ne doit pas figer toutes les actions du tableau de bord.
 * - F-T7-34 : une suspension envoyée avec un changement de plan prend effet immédiatement.
 * - F-T7-35 : créer une école avec un sous-domaine déjà pris ne touche pas l'école existante.
 * - F-T7-36 : le directeur créé par le super-admin doit changer son mot de passe initial.
 * - F-T7-37 : l'import de professeurs respecte la limite du plan ; les quotas sont portés par le plan de l'école.
 * - F-T7-38 : export complet des données d'une école ; le journal d'accès ne bloque plus la suppression.
 * - F-T7-39 : une action réservée au directeur n'est close que par lui.
 */
import { inflateRawSync } from 'node:zlib';

import ExcelJS from 'exceljs';
import { afterAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import { invalidateTenantStatusCache } from '../../src/shared/cache/tenant-status.js';
import {
  TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable,
} from './setup.js';

const ensureTenantRow = async (overrides: { maxUsers?: number; onboardingCompleted?: boolean } = {}) => {
  const rows = await queryPublic<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('Audit T7h', $1, $2, 'pro', 'active', $3, $4)
     ON CONFLICT (schema_name) DO UPDATE
       SET status = 'active', plan = 'pro', max_users = EXCLUDED.max_users,
           onboarding_completed = EXCLUDED.onboarding_completed, updated_at = NOW()
     RETURNING id::text`,
    [`audit-t7h-${Date.now()}`, TEST_SCHEMA_NAME, overrides.maxUsers ?? 200, overrides.onboardingCompleted ?? true]
  );
  await invalidateTenantStatusCache(TEST_SCHEMA_NAME);
  return rows[0]!.id;
};

const superAdminHeaders = async (tenantId: string) => ({
  authorization: `Bearer ${await signAccessToken({
    sub: getSeedContext().superAdminUserId, role: 'super_admin', schemaName: TEST_SCHEMA_NAME, tenantId,
  })}`,
});

const schoolBody = (subdomain: string) => ({
  name: `Audit T7h ${subdomain}`,
  subdomain,
  city: 'Abidjan',
  address: 'Cocody, rue des audits',
  teaching_type: 'secondaire',
  director_name: 'Directeur Audit',
  director_phone: `225${String(Date.now()).slice(-10)}`,
  active_school_year: '09/2026 - 06/2027',
  plan_config: { amount_fcfa: 30000, billing_cycle: 'monthly', max_teachers: 20, max_staff: 5, sms_mode: 'free' },
});

afterAll(async () => {
  await ensureTenantRow();
});

describe('F-T7-33 - recalcul des actions du tableau de bord « tout ou rien »', () => {
  it('une source en erreur (configuration) ne fige pas les autres actions', async () => {
    await ensureTenantRow();
    const director = await getAuthHeaders('director');
    // Action « relances paiements » ouverte : toujours vidée par un recalcul réussi.
    await queryTenant(`DELETE FROM ${tenantTable('dashboard_action_items')} WHERE type = 'payment_reminder_needed'`);
    await queryTenant(
      `INSERT INTO ${tenantTable('dashboard_action_items')} (type, reference_id, priority, message)
       VALUES ('payment_reminder_needed', NULL, 'medium', 'Relance obsolète (audit T7h)')`
    );
    // La source « configuration » échoue : la ligne public.tenants de l'école est introuvable.
    await queryPublic(`UPDATE public.tenants SET schema_name = schema_name || '_off' WHERE schema_name = $1`, [TEST_SCHEMA_NAME]);
    try {
      const response = await request().get('/api/v1/dashboard/action-items').set(director);
      expect(response.status).toBe(200);
      const stale = response.body.items.filter((item: { type: string }) => item.type === 'payment_reminder_needed');
      expect(stale).toHaveLength(0);
    } finally {
      await queryPublic(`UPDATE public.tenants SET schema_name = $1 WHERE schema_name = $2`, [TEST_SCHEMA_NAME, `${TEST_SCHEMA_NAME}_off`]);
    }
  });
});

describe('F-T7-34 - routes héritées /admin/tenants et suspension', () => {
  it('les routes héritées (création, modification, impersonation) n\'existent plus', async () => {
    const tenantId = await ensureTenantRow();
    const admin = await superAdminHeaders(tenantId);
    expect((await request().post('/api/v1/admin/tenants').set(admin).send({})).status).toBe(404);
    expect((await request().patch(`/api/v1/admin/tenants/${tenantId}`).set(admin).send({ status: 'suspended' })).status).toBe(404);
    expect((await request().post(`/api/v1/admin/tenants/${tenantId}/impersonate`).set(admin)).status).toBe(404);
  });

  it('une suspension envoyée avec un changement de plan bloque l\'école immédiatement', async () => {
    const tenantId = await ensureTenantRow();
    const director = await getAuthHeaders('director');
    // Statut « active » mis en cache (60 s) par une requête normale.
    expect((await request().get('/api/v1/permissions/me').set(director)).status).toBe(200);

    const patch = await request().patch(`/api/v1/admin/schools/${tenantId}/config`)
      .set(await superAdminHeaders(tenantId)).send({ status: 'suspended' });
    expect(patch.status).toBe(200);
    try {
      const response = await request().get('/api/v1/permissions/me').set(director);
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('TENANT_SUSPENDED');
    } finally {
      await ensureTenantRow();
    }
  });
});

describe('F-T7-35 - sous-domaine déjà pris à la création d\'une école', () => {
  it('refuse avant de toucher au schéma de l\'école existante', async () => {
    const tenantId = await ensureTenantRow();
    // L'école existante a renommé sa salle par défaut « Salle A1 ».
    const renamed = `Salle A1 renommée ${Date.now()}`;
    await queryTenant(`UPDATE ${tenantTable('rooms')} SET name = $1 WHERE name = 'Salle A1'`, [renamed]);
    try {
      // Sous-domaine dont le schéma généré est celui de l'école existante.
      const subdomain = TEST_SCHEMA_NAME.replace(/^school_/, '').replaceAll('_', '-');
      const response = await request().post('/api/v1/admin/schools')
        .set(await superAdminHeaders(tenantId)).send(schoolBody(subdomain));
      expect(response.status).toBe(409);
      const recreated = await queryTenant(`SELECT 1 FROM ${tenantTable('rooms')} WHERE name = 'Salle A1'`);
      expect(recreated, 'salle par défaut recréée dans l\'école existante').toHaveLength(0);
      expect(response.body.code).toBe('SUBDOMAIN_TAKEN');
      expect(response.body.error).not.toContain('compte de cette école');
    } finally {
      await queryTenant(`DELETE FROM ${tenantTable('rooms')} WHERE name = 'Salle A1'
        AND NOT EXISTS (SELECT 1 FROM ${tenantTable('schedules')} s WHERE s.room_id = ${tenantTable('rooms')}.id)`);
      await queryTenant(`UPDATE ${tenantTable('rooms')} SET name = 'Salle A1' WHERE name = $1`, [renamed]);
    }
  }, 120_000);
});

describe('F-T7-36 - directeur créé par le super-admin', () => {
  const createdSchemas: string[] = [];

  afterAll(async () => {
    for (const schema of createdSchemas) {
      await queryPublic(`DELETE FROM public.school_sms_features WHERE tenant_id IN (SELECT id FROM public.tenants WHERE schema_name = $1)`, [schema]);
      await queryPublic(`DELETE FROM public.subscriptions WHERE tenant_id IN (SELECT id FROM public.tenants WHERE schema_name = $1)`, [schema]);
      // Journal d'accès super-admin : clé étrangère sans cascade vers public.tenants.
      await queryPublic(`DELETE FROM public.admin_access_log WHERE tenant_id IN (SELECT id FROM public.tenants WHERE schema_name = $1)`, [schema]);
      await queryPublic(`DELETE FROM public.tenants WHERE schema_name = $1`, [schema]);
      await queryPublic(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    }
  });

  it('doit changer le mot de passe initial communiqué par la plateforme', async () => {
    const tenantId = await ensureTenantRow();
    const subdomain = `audit-t7h-${Date.now()}`;
    const response = await request().post('/api/v1/admin/schools')
      .set(await superAdminHeaders(tenantId)).send(schoolBody(subdomain));
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const schema = response.body.schoolSchemaName as string;
    createdSchemas.push(schema);

    const rows = await queryPublic<{ must_change_password: boolean }>(
      `SELECT must_change_password FROM "${schema}".users WHERE role = 'director'`
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.must_change_password).toBe(true);
  }, 180_000);
});

describe('F-T7-37 - limite du plan et import de professeurs', () => {
  it('l\'import ne dépasse pas le nombre maximal de professeurs du plan', async () => {
    const [{ count }] = await queryTenant<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM ${tenantTable('users')} WHERE role = 'teacher' AND is_active = true`
    );
    // Quota plein (même règle que POST /teachers : professeurs actifs >= max_users).
    await ensureTenantRow({ maxUsers: Number(count), onboardingCompleted: false });
    const director = await getAuthHeaders('director');

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sheet1');
    sheet.columns = ['Nom*', 'Prénom*', 'Type*', 'Matières*', 'Taux horaire FCFA', 'Email']
      .map((header) => ({ header, key: header }));
    const prefix = `t7h${Date.now()}`;
    sheet.addRow({
      'Nom*': prefix, 'Prénom*': 'Quota', 'Type*': 'vacataire', 'Matières*': 'Physique',
      'Taux horaire FCFA': '4000', Email: `${prefix}@test.ci`,
    });
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    const response = await request().post('/api/v1/import/teachers/confirm').set(director)
      .attach('file', buffer, {
        filename: 'teachers.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
    try {
      const [{ count: after }] = await queryTenant<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM ${tenantTable('users')} WHERE role = 'teacher' AND is_active = true`
      );
      expect(Number(after), JSON.stringify(response.body)).toBe(Number(count));
    } finally {
      await ensureTenantRow();
    }
  });
});

describe('F-T7-37 - quotas portés par le plan de l’école (plan personnalisé, nov. 2026)', () => {
  it('la configuration ne modifie plus les quotas ; seul PUT /plan les écrit', async () => {
    const tenantId = await ensureTenantRow({ maxUsers: 999 });
    const admin = await superAdminHeaders(tenantId);
    const config = await request().patch(`/api/v1/admin/schools/${tenantId}/config`).set(admin).send({ name: 'Audit T7h', max_users: 77 });
    expect(config.status, JSON.stringify(config.body)).toBe(200);
    const [unchanged] = await queryPublic<{ max_users: number }>(`SELECT max_users FROM public.tenants WHERE id = $1`, [tenantId]);
    expect(unchanged!.max_users).toBe(999);

    const plan = await request().put(`/api/v1/admin/schools/${tenantId}/plan`).set(admin).send({
      amount_fcfa: 0, billing_cycle: 'monthly', max_teachers: 77, max_staff: 9, sms_mode: 'free',
    });
    expect(plan.status, JSON.stringify(plan.body)).toBe(200);
    const [tenant] = await queryPublic<{ max_users: number; max_admin_positions: number }>(
      `SELECT max_users, max_admin_positions FROM public.tenants WHERE id = $1`, [tenantId]
    );
    expect(tenant).toEqual({ max_users: 77, max_admin_positions: 9 });
  });
});

/** Lecture minimale d'une archive ZIP (répertoire central) : nom → contenu texte. */
const readZip = (buffer: Buffer): Map<string, string> => {
  const files = new Map<string, string>();
  let offset = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const entries = buffer.readUInt16LE(offset + 10);
  offset = buffer.readUInt32LE(offset + 16);
  for (let index = 0; index < entries; index += 1) {
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const data = buffer.subarray(start, start + compressedSize);
    files.set(name, (method === 8 ? inflateRawSync(data) : data).toString('utf8'));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
};

describe('F-T7-38 - réversibilité : export et suppression d\'une école', () => {
  it('exporte toutes les tables de l\'école en CSV, sans aucun secret', async () => {
    const tenantId = await ensureTenantRow();
    const response = await request().get(`/api/v1/admin/schools/${tenantId}/export`)
      .set(await superAdminHeaders(tenantId))
      .buffer(true)
      .parse((res, callback) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => callback(null, Buffer.concat(chunks)));
      });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('application/zip');
    const files = readZip(response.body as Buffer);
    expect([...files.keys()]).toEqual(expect.arrayContaining(['ecole.csv', 'students.csv', 'users.csv', 'teachers.csv', 'rooms.csv']));

    const [{ count }] = await queryTenant<{ count: number }>(`SELECT COUNT(*)::int AS count FROM ${tenantTable('users')}`);
    const users = files.get('users.csv')!.replace(/^﻿/, '').trim().split('\r\n');
    expect(users).toHaveLength(Number(count) + 1);
    const header = users[0]!.split(';');
    expect(header).toContain('name');
    expect(header).not.toContain('password_hash');
    expect(files.get('rooms.csv')!.split('\r\n')[0]).not.toContain('qr_token');
  }, 120_000);

  it('une école supprimée garde son journal d\'accès super-admin (tenant_id à NULL)', async () => {
    const schema = `audit_t7h_fk_${Date.now()}`;
    const [tenant] = await queryPublic<{ id: string }>(
      `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users)
       VALUES ('FK T7h', $1, $1, 'essential', 'active', 5) RETURNING id::text`, [schema.replaceAll('_', '-')]
    );
    const [log] = await queryPublic<{ id: string }>(
      `INSERT INTO public.admin_access_log (admin_id, tenant_id, action) VALUES ($1::uuid, $2::uuid, 'audit-t7h') RETURNING id::text`,
      [getSeedContext().superAdminUserId, tenant!.id]
    );
    await queryPublic(`DELETE FROM public.tenants WHERE id = $1::uuid`, [tenant!.id]);
    const [kept] = await queryPublic<{ tenant_id: string | null }>(`SELECT tenant_id FROM public.admin_access_log WHERE id = $1::uuid`, [log!.id]);
    expect(kept).toEqual({ tenant_id: null });
    await queryPublic(`DELETE FROM public.admin_access_log WHERE id = $1::uuid`, [log!.id]);
  });
});

describe('F-T7-39 - clôture d\'une action réservée au directeur', () => {
  it('un administratif ne clôt pas une action réservée au directeur, le directeur oui', async () => {
    await ensureTenantRow();
    const context = getSeedContext();
    const [position] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('admin_positions')} (name, permissions, created_by)
       VALUES ($1, $2::jsonb, $3::uuid) RETURNING id::text`,
      [`Secrétariat T7h ${Date.now()}`, JSON.stringify(['students.view']), context.directorUserId]
    );
    await queryTenant(
      `INSERT INTO ${tenantTable('position_assignments')} (user_id, position_id, assigned_by) VALUES ($1::uuid, $2::uuid, $3::uuid)`,
      [context.staffUserId, position!.id, context.directorUserId]
    );
    await queryTenant(`DELETE FROM ${tenantTable('dashboard_action_items')} WHERE type = 'spontaneous_grade_high'`);
    const [item] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('dashboard_action_items')} (type, reference_id, priority, message)
       VALUES ('spontaneous_grade_high', NULL, 'low', 'Audit T7h') RETURNING id::text`
    );
    try {
      const staff = { authorization: `Bearer ${await signAccessToken({
        sub: context.staffUserId, role: 'staff', schemaName: TEST_SCHEMA_NAME,
      })}`, 'x-tenant-schema': TEST_SCHEMA_NAME };
      const denied = await request().post(`/api/v1/dashboard/action-items/${item!.id}/resolve`).set(staff);
      expect(denied.status).toBe(200);
      expect(denied.body.resolved).toBe(false);

      const director = await getAuthHeaders('director');
      const allowed = await request().post(`/api/v1/dashboard/action-items/${item!.id}/resolve`).set(director);
      expect(allowed.body.resolved).toBe(true);
    } finally {
      await queryTenant(`DELETE FROM ${tenantTable('position_assignments')} WHERE position_id = $1::uuid`, [position!.id]);
      await queryTenant(`DELETE FROM ${tenantTable('admin_positions')} WHERE id = $1::uuid`, [position!.id]);
      await queryTenant(`DELETE FROM ${tenantTable('dashboard_action_items')} WHERE id = $1::uuid`, [item!.id]);
    }
  });
});
