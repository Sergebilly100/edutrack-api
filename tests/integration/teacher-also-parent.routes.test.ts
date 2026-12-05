import argon2 from 'argon2';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  enableFreeParentPortal,
  ensureTestTenant,
  getAuthHeaders,
  queryTenant,
  request,
  tenantTable,
  TEST_SCHEMA_NAME,
} from './setup.js';
import { ensureParentAccountForStudent } from '../../src/modules/parents/parent-accounts.repository.js';
import { withTenantSchema } from '../../src/shared/database/db.js';

const phone = '2250707770001';
const email = 'prof.parent@ecole.test';

describe('un professeur peut aussi être parent d’élève', () => {
  beforeAll(async () => {
    await ensureTestTenant();
    await enableFreeParentPortal();
  });

  it('crée le compte parent puis le compte professeur avec le même numéro et le même e-mail', async () => {
    const student = (await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (first_name, last_name, parent_phone, is_active)
       VALUES ('Enfant', 'Du Prof', $1, true) RETURNING id::text`, [phone]
    ))[0]!;
    const hash = await argon2.hash('Parent1234');
    const parent = await withTenantSchema(TEST_SCHEMA_NAME, (db) => ensureParentAccountForStudent(
      db, { studentId: student.id, fullName: 'Awa Koné', phone, email },
      async () => ({ plainPassword: 'Parent1234', passwordHash: hash })
    ));
    expect(parent.created).toBe(true);

    const created = await request()
      .post('/api/v1/teachers')
      .set(await getAuthHeaders('director'))
      .send({ first_name: 'Awa', last_name: 'Koné', phone, email, type: 'vacataire', subjects: [], hourly_rate: 3000, monthly_salary: null });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const accounts = await queryTenant<{ source: string }>(
      `SELECT 'users' AS source FROM ${tenantTable('users')} WHERE phone = $1
       UNION ALL SELECT 'parents' FROM ${tenantTable('parents')} WHERE phone = $1`, [phone]
    );
    expect(accounts.map((row) => row.source).sort()).toEqual(['parents', 'users']);

    // Deux comptes indépendants : chacun se connecte avec son propre mot de passe sur son propre accès.
    const classId = (await queryTenant<{ id: string }>(`SELECT id::text FROM ${tenantTable('classes')} LIMIT 1`))[0]!.id;
    const yearId = (await queryTenant<{ id: string }>(`INSERT INTO ${tenantTable('school_years')}
      (label, start_date, end_date, status) VALUES ('Prof parent', '2026-01-01', '2028-12-31', 'active') RETURNING id::text`))[0]!.id;
    await queryTenant(`UPDATE ${tenantTable('classes')} SET school_year_id = $1::uuid WHERE id = $2::uuid`, [yearId, classId]);
    await queryTenant(`UPDATE ${tenantTable('students')} SET class_id = $1::uuid WHERE id = $2::uuid`, [classId, student.id]);
    await queryTenant(`INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
      VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'confirmed')`, [student.id, classId, yearId]);
    await queryTenant(`UPDATE ${tenantTable('users')} SET password_hash = $1 WHERE phone = $2`, [await argon2.hash('Prof12345'), phone]);

    const asTeacher = await request().post('/api/v1/auth/login/teacher').set('x-tenant-schema', TEST_SCHEMA_NAME)
      .send({ identifier: phone, password: 'Prof12345' });
    expect(asTeacher.status, JSON.stringify(asTeacher.body)).toBe(200);
    expect(asTeacher.body.user.role).toBe('teacher');

    const asParent = await request().post('/api/v1/auth/login/parent').set('x-tenant-schema', TEST_SCHEMA_NAME)
      .send({ phone, password: 'Parent1234' });
    expect(asParent.status, JSON.stringify(asParent.body)).toBe(200);
  });

  it('à la modification : accepte l’e-mail d’un parent, et nomme le compte du personnel qui détient déjà un e-mail', async () => {
    const director = await getAuthHeaders('director');
    const parentEmail = 'autre.parent@ecole.test';
    await queryTenant(
      `INSERT INTO ${tenantTable('parents')} (full_name, phone, email, password_hash, is_active) VALUES ('Autre Parent', '2250707770002', $1, 'x', true)`,
      [parentEmail]
    );
    const created = await request().post('/api/v1/teachers').set(director)
      .send({ first_name: 'Yao', last_name: 'Brou', email: 'yao.brou@ecole.test', type: 'vacataire', subjects: [], hourly_rate: 3000, monthly_salary: null });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const path = `/api/v1/teachers/${created.body.teacher?.id ?? created.body.id}`;

    const shared = await request().put(path).set(director).send({ email: parentEmail });
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);

    const taken = await request().put(path).set(director).send({ email });
    expect(taken.status).toBe(409);
    expect(taken.body.code).toBe('EMAIL_ALREADY_EXISTS');
    expect(taken.body.error).toContain('par le compte de Awa Koné (professeur)');
  });
});
