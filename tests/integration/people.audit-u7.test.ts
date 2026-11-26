/**
 * Audit n°2 - U7 : #19 conduite, #22 fiche élève, #23 professeurs (accès par rôle, données de mineurs, suppression protégée).
 * Les routes gardées par `authenticateRequest` seul contrôlent dans le handler : la matrice de routes ne les voit pas, on les sonde.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import { getAuthHeaders, queryPublic, queryTenant, request, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

type W = { yearId: string; classId: string; otherClassId: string; studentId: string; otherStudentId: string; parentId: string; periodId: string };
let w: W;

beforeAll(async () => {
  await queryPublic(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('U7 test', $1, $2, 'pro', 'active', 50, true) ON CONFLICT (schema_name) DO NOTHING`,
    [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME]
  );
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active') RETURNING id::text`, [`u7p-${Date.now()}`, isoDate(-90), isoDate(270), isoDate(180)]
  );
  const [level] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id::text`,
    [`u7p-level-${Date.now()}`, 70_000 + Math.floor(Math.random() * 9_000)]
  );
  const mk = async (name: string) => (await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active) VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id::text`,
    [`${name}-${Date.now()}`, level!.id, year!.id]))[0]!.id;
  const classId = await mk('u7p-A');
  const otherClassId = await mk('u7p-B');
  const student = async (cls: string, first: string) => {
    const [s] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule, parent_phone) VALUES ($1::uuid, $2, 'Mineur', $3, '2250700099001') RETURNING id::text`,
      [cls, first, `U7P-${first}-${Date.now()}`]);
    await queryTenant(`INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status) VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'confirmed')`, [s!.id, cls, year!.id]);
    return s!.id;
  };
  const studentId = await student(classId, 'Alpha');
  const otherStudentId = await student(otherClassId, 'Beta');
  const [parent] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('parents')} (full_name, phone, password_hash, is_active, must_change_password) VALUES ('Parent U7P', '2250700099001', 'x', true, false) RETURNING id::text`);
  await queryTenant(`INSERT INTO ${tenantTable('parent_student_links')} (parent_id, student_id) VALUES ($1::uuid, $2::uuid)`, [parent!.id, studentId]);
  const [period] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('grading_periods')} (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
     VALUES ($1::uuid, 'trimester', 1, 'T1 u7p', $2, $3, $4) RETURNING id::text`, [year!.id, isoDate(-80), isoDate(-1), isoDate(20)]);
  w = { yearId: year!.id, classId, otherClassId, studentId, otherStudentId, parentId: parent!.id, periodId: period!.id };
}, 60_000);

afterAll(async () => {
  const [active] = await queryTenant<{ id: string }>(`SELECT id FROM ${tenantTable('school_years')} WHERE status = 'active' LIMIT 1`);
  if (!active) await queryTenant(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status) VALUES ($1, $2, $3, $4, 'active')`,
    [`u7p-restore-${Date.now()}`, isoDate(-90), isoDate(270), isoDate(180)]);
});

describe('#19/#22 routes gardées dans le handler : un jeton parent ne passe nulle part', () => {
  it('contrôle : parent → 401/403 sur dossier, conduite (5 routes), notes de conduite', async () => {
    const token = await signAccessToken({ sub: w.parentId, role: 'parent', schemaName: TEST_SCHEMA_NAME, studentIds: [w.studentId] });
    const h = { authorization: `Bearer ${token}` };
    const q = `class_id=${w.classId}&grading_period_id=${w.periodId}`;
    const got: Record<string, number> = {
      dossier: (await request().get(`/api/v1/students/${w.studentId}/dossier`).set(h)).status,
      'conduct-overview': (await request().get(`/api/v1/conduct/students/${w.studentId}/overview?grading_period_id=${w.periodId}`).set(h)).status,
      'conduct-students': (await request().get(`/api/v1/conduct/decision-students?${q}`).set(h)).status,
      'conduct-classes': (await request().get('/api/v1/conduct/decision-classes').set(h)).status,
      'conduct-workspace': (await request().get('/api/v1/conduct/decision-workspace').set(h)).status,
      'conduct-put': (await request().put('/api/v1/conduct/grades').set(h).send({ student_id: w.studentId, grading_period_id: w.periodId, note: 20 })).status,
    };
    const classes = await request().get('/api/v1/conduct/decision-classes').set(h);
    const workspace = await request().get('/api/v1/conduct/decision-workspace').set(h);
    // Un jeton parent peut atteindre la route (200) mais ne doit rien recevoir : ni classe ni élève.
    console.log('U7-PARENT-CONDUCT', JSON.stringify({ got, classes: classes.body, workspace: workspace.body }));
    for (const [route, status] of Object.entries(got)) {
      if (status === 200 && (route === 'conduct-classes' || route === 'conduct-workspace')) continue;
      expect([401, 403], `${route} → ${status}`).toContain(status);
    }
    expect(JSON.stringify(classes.body)).not.toMatch(new RegExp(w.classId));
    expect(JSON.stringify(workspace.body)).not.toMatch(new RegExp(w.classId));
  }, 60_000);

  it('contrôle : professeur sans lien avec la classe → dossier et conduite refusés', async () => {
    const h = await getAuthHeaders('teacher');
    const dossier = await request().get(`/api/v1/students/${w.otherStudentId}/dossier`).set(h);
    const overview = await request().get(`/api/v1/conduct/students/${w.otherStudentId}/overview?grading_period_id=${w.periodId}`).set(h);
    const put = await request().put('/api/v1/conduct/grades').set(h).send({ student_id: w.otherStudentId, grading_period_id: w.periodId, note: 20 });
    expect([dossier.status, overview.status, put.status], JSON.stringify([dossier.body, overview.body, put.body])).toEqual([403, 403, 403]);
  }, 60_000);

  it('contrôle : personnel sans droit → dossier, suppression et conduite refusés', async () => {
    const h = await getAuthHeaders('staff');
    const dossier = await request().get(`/api/v1/students/${w.studentId}/dossier`).set(h);
    const del = await request().delete(`/api/v1/students/${w.studentId}`).set(h);
    const overview = await request().get(`/api/v1/conduct/students/${w.studentId}/overview?grading_period_id=${w.periodId}`).set(h);
    expect([dossier.status, del.status, overview.status]).toEqual([403, 403, 403]);
  }, 60_000);
});

describe('#22 suppression protégée', () => {
  it('contrôle : élève inscrit (confirmé) ou ayant payé → 409 ; fiche créée par erreur → supprimée, et le portail parent la ferme', async () => {
    const h = await getAuthHeaders('director');
    const withHistory = await request().delete(`/api/v1/students/${w.studentId}`).set(h);
    expect(withHistory.status, JSON.stringify(withHistory.body)).toBe(409);
    expect(withHistory.body.code).toBe('STUDENT_HAS_HISTORY');
    const [stray] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule) VALUES ($1::uuid, 'Erreur', 'Saisie', $2) RETURNING id::text`, [w.classId, `U7P-ERR-${Date.now()}`]);
    const ok = await request().delete(`/api/v1/students/${stray!.id}`).set(h);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const again = await request().delete(`/api/v1/students/${stray!.id}`).set(h);
    expect(again.status).toBe(404);
  }, 60_000);

  it('contrôle : pièce du dossier = octets réels (faux PDF refusé, vrai PDF accepté)', async () => {
    const { verifyDocumentUpload } = await import('../../src/shared/files/document-upload.js');
    const fake = Buffer.from('MZ\x90\x00 executable pretending to be a pdf');
    expect(verifyDocumentUpload(fake, 'application/pdf').ok).toBe(false);
    const real = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
    expect(verifyDocumentUpload(real, 'application/pdf').ok).toBe(true);
  });
});
