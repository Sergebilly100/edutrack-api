/**
 * Audit T1 (archives/audit-prod/01-security-tenancy.md) - tests d'attaque.
 *
 * Ces tests décrivent le comportement SÛR attendu. Écrits rouges pendant
 * l'audit (preuve des failles F-T1-01 et F-T1-02), ils protègent désormais
 * les correctifs contre toute régression.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { invalidateTenantStatusCache } from '../../src/shared/cache/tenant-status.js';
import {
  getAuthHeaders,
  getSeedContext,
  queryPublic,
  queryTenant,
  request,
  tenantTable,
  TEST_SCHEMA_NAME,
} from './setup.js';

const setTenantStatus = async (status: 'active' | 'suspended'): Promise<void> => {
  await queryPublic(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('Audit T1', $1, $2, 'pro', $3, 50, true)
     ON CONFLICT (schema_name) DO UPDATE SET status = EXCLUDED.status, updated_at = NOW()`,
    [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME, status]
  );
  await invalidateTenantStatusCache(TEST_SCHEMA_NAME);
};

describe('F-T1-01 - une école suspendue ne doit plus accéder aux données', () => {
  let directorHeaders: Record<string, string> = {};
  let teacherHeaders: Record<string, string> = {};
  let refreshCookie = '';

  beforeAll(async () => {
    await setTenantStatus('active');
    // Sessions ouvertes AVANT la suspension (cas réel : jetons déjà émis).
    directorHeaders = await getAuthHeaders('director');
    teacherHeaders = await getAuthHeaders('teacher');
    const { teacherUsername, teacherPassword } = getSeedContext();
    const login = await request()
      .post('/api/v1/auth/login/teacher')
      .set('x-tenant-schema', TEST_SCHEMA_NAME)
      .send({ identifier: teacherUsername, password: teacherPassword });
    const setCookie = ([] as string[]).concat(login.headers['set-cookie'] ?? []);
    refreshCookie = setCookie.find((cookie) => cookie.startsWith('refresh_token='))?.split(';')[0] ?? '';
    await setTenantStatus('suspended');
  });

  afterAll(async () => {
    await setTenantStatus('active');
  });

  it('contrôle : une route avec attachTenantDb est bien bloquée (403 TENANT_SUSPENDED)', async () => {
    const response = await request().get('/api/v1/schedule/periods').set(directorHeaders);
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('TENANT_SUSPENDED');
  });

  it('le directeur ne lit plus la liste des enseignants', async () => {
    const response = await request().get('/api/v1/teachers').set(directorHeaders);
    expect(response.status).toBe(403);
  });

  it('le professeur ne lit plus son pointage', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const response = await request().get(`/api/v1/attendance/teacher/me?date=${today}`).set(teacherHeaders);
    expect(response.status).toBe(403);
  });

  it('un nouveau login est refusé', async () => {
    const { teacherUsername, teacherPassword } = getSeedContext();
    const response = await request()
      .post('/api/v1/auth/login/teacher')
      .set('x-tenant-schema', TEST_SCHEMA_NAME)
      .send({ identifier: teacherUsername, password: teacherPassword });
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('TENANT_SUSPENDED');
    expect(response.body.accessToken).toBeUndefined();
  });

  it('un refresh token émis avant la suspension ne renouvelle plus la session', async () => {
    expect(refreshCookie).not.toBe('');
    const response = await request().post('/api/v1/auth/refresh').set('Cookie', refreshCookie).send({});
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('TENANT_SUSPENDED');
  });

  it('un mauvais mot de passe ne révèle pas le statut de l\'école', async () => {
    const { teacherUsername } = getSeedContext();
    const response = await request()
      .post('/api/v1/auth/login/teacher')
      .set('x-tenant-schema', TEST_SCHEMA_NAME)
      .send({ identifier: teacherUsername, password: 'mauvais-mot-de-passe' });
    expect(response.body.code).not.toBe('TENANT_SUSPENDED');
  });
});

describe('F-T1-02 - un document élève ne doit pas pointer vers un objet R2 arbitraire', () => {
  it('refuse une r2Key hors du préfixe student-documents/<schéma>/<élève>/', async () => {
    const director = await getAuthHeaders('director');
    const suffix = `t1-${Date.now()}`;
    const [year] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, status)
       VALUES ($1, '2090-09-01', '2091-06-30', 'draft') RETURNING id`,
      [`${suffix}-year`]
    );
    const [level] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class)
       VALUES ($1, 90, false) RETURNING id`,
      [`${suffix}-level`]
    );
    const [klass] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
       VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
      [`${suffix}-class`, level!.id, year!.id]
    );
    const [student] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
       VALUES ($1::uuid, 'Audit', 'T1', $2) RETURNING id`,
      [klass!.id, `${suffix}-001`]
    );
    await queryTenant(
      `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'pending_dossier')`,
      [student!.id, klass!.id, year!.id]
    );
    const [documentType] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('required_document_types')} (level_id, name, is_mandatory)
       VALUES ($1::uuid, 'Extrait de naissance', true) RETURNING id`,
      [level!.id]
    );

    // Clé d'un objet appartenant à UNE AUTRE école.
    const foreignKey = 'student-documents/school_autre_ecole/00000000-0000-4000-8000-000000000000/bulletin.pdf';
    const response = await request()
      .post(`/api/v1/students/${student!.id}/enrollment-documents`)
      .set(director)
      .send({ documentTypeId: documentType!.id, status: 'provided', r2Key: foreignKey });

    expect(response.status).toBe(400);
    const stored = await queryTenant<{ r2_key: string | null }>(
      `SELECT r2_key FROM ${tenantTable('student_documents')} WHERE student_id = $1::uuid`,
      [student!.id]
    );
    expect(stored.map((row) => row.r2_key)).not.toContain(foreignKey);

    const javascriptUrl = await request()
      .post(`/api/v1/students/${student!.id}/enrollment-documents`)
      .set(director)
      .send({ documentTypeId: documentType!.id, status: 'provided', fileUrl: 'javascript:alert(1)' });
    expect(javascriptUrl.status).toBe(400);

    const httpsUrl = await request()
      .post(`/api/v1/students/${student!.id}/enrollment-documents`)
      .set(director)
      .send({ documentTypeId: documentType!.id, status: 'provided', fileUrl: 'https://files.example.test/extrait.pdf' });
    expect(httpsUrl.status).toBe(201);

    // Ligne déjà polluée avant le correctif : le téléchargement refuse la clé étrangère.
    await queryTenant(
      `UPDATE ${tenantTable('student_documents')} SET r2_key = $2, file_url = NULL WHERE student_id = $1::uuid`,
      [student!.id, foreignKey]
    );
    const download = await request()
      .get(`/api/v1/student-documents/${httpsUrl.body.document.id}/download`)
      .set(director);
    expect(download.status).toBe(404);
    expect(download.body.code).toBe('DOCUMENT_FILE_NOT_FOUND');
  });
});
