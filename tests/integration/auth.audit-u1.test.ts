/**
 * Audit n°2 - U1 : tests rouges des constats « garde appliquée à l'écran mais pas à l'API »
 * et des sessions non révoquées. Ils décrivent le comportement SÛR attendu : rouges tant que
 * le correctif n'est pas appliqué (statut des constats : archives/audit-prod/audit-2/FINDINGS-2.md).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import { recordPasswordReset } from '../../src/shared/auth/token-version.js';
import {
  enableFreeParentPortal,
  getAuthHeaders,
  getSeedContext,
  queryTenant,
  request,
  tenantTable,
  TEST_SCHEMA_NAME,
} from './setup.js';

const suffix = String(Date.now());
type IdRow = { id: string };

describe('U1 - permissions : le droit doit être contrôlé par l\'API, pas seulement par l\'écran', () => {
  let staff: Record<string, string> = {};
  let director: Record<string, string> = {};
  let staffUserId = '';
  let directorUserId = '';
  const positions: string[] = [];

  const givePermissions = async (permissions: string[]): Promise<void> => {
    await queryTenant(`DELETE FROM ${tenantTable('position_assignments')} WHERE user_id = $1::uuid`, [staffUserId]);
    if (permissions.length === 0) return;
    const [position] = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('admin_positions')} (name, permissions, created_by)
       VALUES ($1, $2::jsonb, $3::uuid) RETURNING id`,
      [`u1-${suffix}-${positions.length}`, JSON.stringify(permissions), directorUserId]
    );
    positions.push(position!.id);
    await queryTenant(
      `INSERT INTO ${tenantTable('position_assignments')} (position_id, user_id, assigned_by) VALUES ($1::uuid, $2::uuid, $3::uuid)`,
      [position!.id, staffUserId, directorUserId]
    );
  };

  beforeAll(async () => {
    const context = getSeedContext();
    staffUserId = context.staffUserId;
    directorUserId = context.directorUserId;
    staff = await getAuthHeaders('staff');
    director = await getAuthHeaders('director');
  }, 60_000);

  afterAll(async () => {
    await queryTenant(`DELETE FROM ${tenantTable('position_assignments')} WHERE user_id = $1::uuid`, [staffUserId]);
    await queryTenant(`DELETE FROM ${tenantTable('schedule_periods')} WHERE name LIKE $1`, [`u1-${suffix}%`]);
    if (positions.length) await queryTenant(`DELETE FROM ${tenantTable('admin_positions')} WHERE id = ANY($1::uuid[])`, [positions]);
    await queryTenant(`UPDATE ${tenantTable('teachers')} SET is_blocked = false, blocked_reason = NULL WHERE id = $1::uuid`, [getSeedContext().teacherId]);
  });

  it('F2-U1-01 - /dashboard/stats ne renvoie ni salaires ni abonnements à un personnel qui n\'a que attendance.view', async () => {
    await givePermissions(['attendance.view']);
    const response = await request().get('/api/v1/dashboard/stats').set(staff);
    expect(response.status).toBe(200);
    expect(response.body.salaries, 'masse salariale visible sans salary.view').toBeUndefined();
    expect(response.body.subscriptions, 'revenus abonnements visibles sans subscriptions.view').toBeUndefined();
  });

  it('F2-U1-02 - sans schedule.edit, le personnel ne peut pas créer une période d\'emploi du temps', async () => {
    await givePermissions(['students.view']);
    // Un lundi au hasard dans le futur lointain, valable jusqu'au dimanche suivant.
    const monday = new Date(Date.UTC(2160, 0, 1));
    while (monday.getUTCDay() !== 1) monday.setUTCDate(monday.getUTCDate() + 1);
    const sunday = new Date(monday);
    sunday.setUTCDate(sunday.getUTCDate() + 6);
    const response = await request().post('/api/v1/schedule/periods').set(staff).send({
      name: `u1-${suffix}`, valid_from: monday.toISOString().slice(0, 10), valid_to: sunday.toISOString().slice(0, 10),
    });
    expect(response.status, JSON.stringify(response.body)).toBe(403);
  });

  it('F2-U1-02b - sans schedule.view, le personnel ne lit pas l\'emploi du temps de la semaine', async () => {
    await givePermissions(['students.view']);
    const response = await request().get('/api/v1/schedule/weekly').set(staff);
    expect(response.status).toBe(403);
  });

  it('F2-U1-03a - teachers.block seul (sans teachers.edit) permet de bloquer un professeur, comme l\'écran le propose', async () => {
    await givePermissions(['teachers.view', 'teachers.block']);
    const response = await request().put(`/api/v1/teachers/${getSeedContext().teacherId}`).set(staff)
      .send({ is_blocked: true, blocked_reason: 'audit u1' });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
  });

  it('F2-U1-03b - teachers.edit sans teachers.block ne permet pas de bloquer un professeur', async () => {
    await givePermissions(['teachers.view', 'teachers.edit']);
    const response = await request().put(`/api/v1/teachers/${getSeedContext().teacherId}`).set(staff)
      .send({ is_blocked: true, blocked_reason: 'audit u1' });
    expect(response.status, JSON.stringify(response.body)).toBe(403);
  });

  it('contrôle - le directeur reste servi sur ces routes', async () => {
    expect((await request().get('/api/v1/dashboard/stats').set(director)).status).toBe(200);
    expect((await request().get('/api/v1/schedule/weekly').set(director)).status).toBe(200);
  });
});

describe('U1 - sessions : une réinitialisation de mot de passe doit couper les sessions ouvertes', () => {
  it('F2-U1-04 - professeur : après POST /teachers/:id/reset-password, l\'ancien jeton d\'accès et l\'ancien refresh sont refusés', async () => {
    const context = getSeedContext();
    const director = await getAuthHeaders('director');
    const login = await request().post('/api/v1/auth/login/teacher').set('x-tenant-schema', TEST_SCHEMA_NAME)
      .send({ identifier: context.teacherUsername, password: context.teacherPassword });
    expect(login.status).toBe(200);
    const oldAccess = login.body.accessToken as string;
    const cookies = ([] as string[]).concat(login.headers['set-cookie'] ?? []);
    const refreshCookie = cookies.find((cookie) => cookie.startsWith('refresh_token='))?.split(';')[0] ?? '';
    expect(refreshCookie).not.toBe('');

    // Les jetons sont datés à la seconde : on laisse passer la seconde de la connexion.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const reset = await request().post(`/api/v1/teachers/${context.teacherId}/reset-password`).set(director).send({});
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    // Le mot de passe du compte de test a changé : le restaurer pour les autres fichiers.
    const argon2 = (await import('argon2')).default;
    await queryTenant(
      `UPDATE ${tenantTable('users')} SET password_hash = $1, must_change_password = false WHERE id = (SELECT user_id FROM ${tenantTable('teachers')} WHERE id = $2::uuid)`,
      [await argon2.hash(context.teacherPassword), context.teacherId]
    );

    const withOldAccess = await request().get('/api/v1/teacher/notifications').set({ authorization: `Bearer ${oldAccess}`, 'x-tenant-schema': TEST_SCHEMA_NAME });
    const withOldRefresh = await request().post('/api/v1/auth/refresh').set('Cookie', refreshCookie).send({});
    expect({ access: withOldAccess.status, refresh: withOldRefresh.status }).toEqual({ access: 401, refresh: 401 });
  }, 60_000);

  it('F2-U0-06 - parent : requireParent applique la révocation de jeton (F2-U0-06)', async () => {
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET status='closed' WHERE status='active'`);
    const [year] = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
       VALUES ($1, '2111-09-01', '2112-06-30', '2112-05-01', 'active') RETURNING id::text`, [`u1-${suffix}`]);
    const [level] = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, 99910, false) RETURNING id::text`, [`U1 level ${suffix}`]);
    const [klass] = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active) VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id::text`,
      [`U1 class ${suffix}`, level!.id, year!.id]);
    const [student] = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule, parent_phone)
       VALUES ($1::uuid, 'U1', 'Kid', $2, '2250760099001') RETURNING id::text`, [klass!.id, `U1-${suffix}`]);
    await queryTenant(
      `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'confirmed')`, [student!.id, klass!.id, year!.id]);
    await enableFreeParentPortal();
    const [parent] = await queryTenant<IdRow>(
      `INSERT INTO ${tenantTable('parents')} (full_name, phone, password_hash, is_active, must_change_password)
       VALUES ('Parent U1', '2250760099001', 'not-used', true, false) RETURNING id::text`);
    await queryTenant(`INSERT INTO ${tenantTable('parent_student_links')} (parent_id, student_id) VALUES ($1::uuid, $2::uuid)`, [parent!.id, student!.id]);

    const token = await signAccessToken({ sub: parent!.id, role: 'parent', schemaName: TEST_SCHEMA_NAME, studentIds: [student!.id] });
    const headers = { authorization: `Bearer ${token}` };
    expect((await request().get('/api/v1/parent/students').set(headers)).status).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    await recordPasswordReset(TEST_SCHEMA_NAME, parent!.id);
    const after = await request().get('/api/v1/parent/students').set(headers);
    expect(after.status).toBe(401);
  }, 60_000);

  it('F2-U0-07 - PATCH /auth/me est refusé pour un jeton révoqué (F2-U0-07)', async () => {
    const context = getSeedContext();
    const headers = await getAuthHeaders('staff');
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await recordPasswordReset(TEST_SCHEMA_NAME, context.staffUserId);
    const response = await request().patch('/api/v1/auth/me').set(headers).send({ name: 'Integration Staff' });
    expect(response.status).toBe(401);
  }, 60_000);
});

describe('U1 - connexion : le numéro tapé comme sur un téléphone doit être accepté (comme pour les parents, fe3e430)', () => {
  const loginAs = (identifier: string, password: string) =>
    request().post('/api/v1/auth/login/teacher').set('x-tenant-schema', TEST_SCHEMA_NAME).send({ identifier, password });

  it('F2-U1-05 - le directeur se connecte avec « 07 01 23 45 67 », « 0701234567 » et « +225 07 01 23 45 67 »', async () => {
    const { directorPassword } = getSeedContext();
    // Contrôle : le format stocké (225 + 10 chiffres) fonctionne.
    expect((await loginAs('2250701234567', directorPassword)).status).toBe(200);
    const statuses: Record<string, number> = {};
    for (const typed of ['07 01 23 45 67', '0701234567', '+225 07 01 23 45 67']) {
      statuses[typed] = (await loginAs(typed, directorPassword)).status;
    }
    expect(statuses).toEqual({ '07 01 23 45 67': 200, '0701234567': 200, '+225 07 01 23 45 67': 200 });
  }, 60_000);
});
