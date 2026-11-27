/**
 * Audit n°2 - U7 : #14 portail parent, #16 PDF financiers (archives/audit-prod/audit-2/07-niveau-b.md).
 *
 * Les tests « F2-U7-xx » décrivent le comportement SÛR attendu : ROUGES tant que le correctif n'est pas appliqué.
 * Les tests « contrôle » confirment un invariant déjà tenu (verts). Chaque scénario crée sa propre année active.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import {
  enableFreeParentPortal,
  getAuthHeaders,
  getSeedContext,
  queryPublic,
  queryTenant,
  request,
  setScheduleSubjectCheck,
  tenantTable,
  TEST_SCHEMA_NAME,
} from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

beforeAll(async () => {
  await queryPublic(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('U7 test', $1, $2, 'pro', 'active', 50, true) ON CONFLICT (schema_name) DO NOTHING`,
    [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME]
  );
});

afterAll(async () => {
  const [active] = await queryTenant<{ id: string }>(`SELECT id FROM ${tenantTable('school_years')} WHERE status = 'active' LIMIT 1`);
  if (active) return;
  await queryTenant(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active')`,
    [`u7-restore-${Date.now()}`, isoDate(-90), isoDate(270), isoDate(180)]
  );
});

type World = {
  yearId: string;
  levelId: string;
  classId: string;
  scheduleId: string;
  students: Record<'a' | 'b' | 'c', string>;
  parents: { p: string; q: string };
};


/** Année active neuve, classe, 3 élèves (a, b : parent P ; c : parent Q), un créneau récurrent dans la classe. */
const createWorld = async (suffix: string): Promise<World & { phoneP: string; phoneQ: string }> => {
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
    [`u7-${suffix}`, isoDate(-90), isoDate(270), isoDate(180)]
  );
  const [level] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
    [`u7-level-${suffix}`, 50_000 + Math.floor(Math.random() * 10_000)]
  );
  const [klass] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
     VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
    [`u7-class-${suffix}`, level!.id, year!.id]
  );
  const phoneP = `2250${String(Date.now()).slice(-8)}`.slice(0, 13);
  const phoneQ = `2250${String(Date.now() + 7).slice(-8)}`.slice(0, 13);
  const ids: string[] = [];
  for (const [first, parentPhone] of [['Ama', phoneP], ['Bao', phoneP], ['Cyr', phoneQ]] as const) {
    const [student] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule, parent_phone)
       VALUES ($1::uuid, $2, 'Portail', $3, $4) RETURNING id`,
      [klass!.id, first, `U7-${suffix}-${first}`, parentPhone]
    );
    await queryTenant(
      `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'confirmed')`,
      [student!.id, klass!.id, year!.id]
    );
    ids.push(student!.id);
  }
  const parentIds: string[] = [];
  for (const [name, parentPhone] of [['Parent P', phoneP], ['Parent Q', phoneQ]] as const) {
    const [parent] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('parents')} (full_name, phone, password_hash, is_active, must_change_password)
       VALUES ($1, $2, 'not-used', true, false) RETURNING id`,
      [name, parentPhone]
    );
    parentIds.push(parent!.id);
  }
  await queryTenant(
    `INSERT INTO ${tenantTable('parent_student_links')} (parent_id, student_id)
     VALUES ($1::uuid, $2::uuid), ($1::uuid, $3::uuid), ($4::uuid, $5::uuid)`,
    [parentIds[0], ids[0], ids[1], parentIds[1], ids[2]]
  );
  // Créneau récurrent de la classe, copié du créneau du jeu d'essai (même période, salle, professeur).
  const seed = getSeedContext();
  await setScheduleSubjectCheck(false);
  await queryTenant(
    `UPDATE ${tenantTable('schedules')} SET is_active = false WHERE class_id IN (SELECT id FROM ${tenantTable('classes')} WHERE name LIKE 'u7-class-%')`
  );
  const [schedule] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('schedules')} (schedule_period_id, teacher_id, class_id, room_id, time_slot_id, day_of_week, subject, subject_id, start_date)
     SELECT schedule_period_id, teacher_id, $2::uuid, room_id, time_slot_id, (day_of_week % 6) + 1, subject, subject_id, $3::date
     FROM ${tenantTable('schedules')} WHERE id = $1::uuid RETURNING id`,
    [seed.scheduleId, klass!.id, isoDate(-60)]
  );
  await enableFreeParentPortal();
  return {
    yearId: year!.id, levelId: level!.id, classId: klass!.id, scheduleId: schedule!.id,
    students: { a: ids[0]!, b: ids[1]!, c: ids[2]! }, parents: { p: parentIds[0]!, q: parentIds[1]! },
    phoneP, phoneQ,
  };
};

const parentHeaders = async (parentId: string, studentIds: string[]): Promise<Record<string, string>> => ({
  authorization: `Bearer ${await signAccessToken({ sub: parentId, role: 'parent', schemaName: TEST_SCHEMA_NAME, studentIds })}`,
});

const CHILD_ROUTES = (id: string): string[] => [
  `/api/v1/parent/students/${id}/overview`,
  `/api/v1/parent/students/${id}/stats`,
  `/api/v1/parent/students/${id}/grades`,
  `/api/v1/parent/students/${id}/absences?month=${new Date().toISOString().slice(0, 7)}`,
  `/api/v1/parent/students/${id}/schedule?week=${new Date().toISOString().slice(0, 4)}-W10`,
];

describe('#14 portail parent - un parent ne voit que ses enfants', () => {
  it('contrôle : liste = ses 2 enfants ; les 5 routes enfant refusent l\'enfant d\'un autre parent, même avec un jeton qui le déclare', async () => {
    const w = await createWorld(`iso${Date.now()}`);
    // Jeton « menteur » : studentIds contient l'enfant de Q. Le serveur doit relire la base, pas le jeton.
    const headers = await parentHeaders(w.parents.p, [w.students.a, w.students.b, w.students.c]);
    const list = await request().get('/api/v1/parent/students').set(headers);
    expect(list.status).toBe(200);
    expect((list.body.data as Array<{ id: string }>).map((s) => s.id).sort()).toEqual([w.students.a, w.students.b].sort());
    const verdicts: Record<string, number> = {};
    for (const route of CHILD_ROUTES(w.students.c)) verdicts[route.split('/').pop()!.split('?')[0]!] = (await request().get(route).set(headers)).status;
    expect(verdicts).toEqual({ overview: 403, stats: 403, grades: 403, absences: 403, schedule: 403 });
    // Les enfants de P restent lisibles.
    expect((await request().get(CHILD_ROUTES(w.students.a)[0]!).set(headers)).status).toBe(200);
  }, 60_000);

  it('contrôle : élève inactif ou ancien élève (hors année active) disparaît de la liste et des routes, sans fuite sur l\'autre enfant', async () => {
    const w = await createWorld(`old${Date.now()}`);
    const headers = await parentHeaders(w.parents.p, [w.students.a, w.students.b]);
    await queryTenant(`UPDATE ${tenantTable('students')} SET is_active = false WHERE id = $1::uuid`, [w.students.b]);
    const list = await request().get('/api/v1/parent/students').set(headers);
    expect((list.body.data as Array<{ id: string }>).map((s) => s.id)).toEqual([w.students.a]);
    expect((await request().get(CHILD_ROUTES(w.students.b)[0]!).set(headers)).status).toBe(403);
    // Plus aucun enfant éligible : tout le portail se ferme (403), pas une liste vide trompeuse.
    await queryTenant(`UPDATE ${tenantTable('students')} SET is_active = false WHERE id = $1::uuid`, [w.students.a]);
    const closed = await request().get('/api/v1/parent/students').set(headers);
    expect(closed.status).toBe(403);
    expect(closed.body.code).toBe('PARENT_PORTAL_ACCESS_DENIED');
  }, 60_000);

  it('contrôle : parent désactivé → plus d\'accès avec un jeton encore valide', async () => {
    const w = await createWorld(`off${Date.now()}`);
    const headers = await parentHeaders(w.parents.p, [w.students.a]);
    expect((await request().get('/api/v1/parent/students').set(headers)).status).toBe(200);
    await queryTenant(`UPDATE ${tenantTable('parents')} SET is_active = false WHERE id = $1::uuid`, [w.parents.p]);
    expect([401, 403]).toContain((await request().get('/api/v1/parent/students').set(headers)).status);
  }, 60_000);

  it('absences : justifiées ET non justifiées visibles, présent jamais ; une exception d\'EDT masque la séance', async () => {
    const w = await createWorld(`abs${Date.now()}`);
    const headers = await parentHeaders(w.parents.p, [w.students.a, w.students.b]);
    const month = new Date().toISOString().slice(0, 7);
    const day = (n: number) => `${month}-${String(n).padStart(2, '0')}`;
    await queryTenant(
      `INSERT INTO ${tenantTable('attendances_student')} (student_id, schedule_id, date, status, excuse_reason)
       VALUES ($1::uuid, $2::uuid, $3::date, 'absent', NULL),
              ($1::uuid, $2::uuid, $4::date, 'excused', 'Certificat médical'),
              ($1::uuid, $2::uuid, $5::date, 'present', NULL),
              ($1::uuid, $2::uuid, $6::date, 'absent', NULL)`,
      [w.students.a, w.scheduleId, day(2), day(3), day(4), day(5)]
    );
    // Séance du 5 annulée par l'école (exception) : ne doit pas apparaître comme absence.
    await queryTenant(`INSERT INTO ${tenantTable('schedule_exceptions')} (schedule_id, exception_date) VALUES ($1::uuid, $2::date)`, [w.scheduleId, day(5)]);
    const res = await request().get(`/api/v1/parent/students/${w.students.a}/absences?month=${month}`).set(headers);
    expect(res.status).toBe(200);
    const rows = (Array.isArray(res.body) ? res.body : res.body.data ?? res.body.absences ?? []) as Array<{ date: string; status: string; excuse_reason?: string | null; excuseReason?: string | null }>;
    const byDate = Object.fromEntries(rows.map((r) => [r.date, r.status]));
    expect(byDate).toEqual({ [day(2)]: 'absent', [day(3)]: 'excused' });
    // Frère b : aucune absence, et le parent de c ne les voit pas.
    const other = await parentHeaders(w.parents.q, [w.students.c]);
    expect((await request().get(`/api/v1/parent/students/${w.students.a}/absences?month=${month}`).set(other)).status).toBe(403);
  }, 60_000);
});

describe('#16 reçus et PDF financiers', () => {
  it('F2-U7-02 : le reçu d\'un paiement ANNULÉ ne doit pas être éditable comme un reçu valide', async () => {
    const w = await createWorld(`rec${Date.now()}`);
    const headers = await getAuthHeaders('director');
    await request().put(`/api/v1/tuition-plans/levels/${w.levelId}`).set(headers).send({
      totalAmount: 100_000, schoolYearId: w.yearId, currency: 'FCFA', registrationAmount: 20_000,
      scheduleSteps: [{ dueDate: isoDate(-1), cumulativeAmountExpected: 60_000 }],
    });
    const pay = await request().post('/api/v1/payments').set(headers).send({
      studentId: w.students.a, schoolYearId: w.yearId, amount: 40_000, method: 'cash',
    });
    expect(pay.status).toBe(201);
    const paymentId = pay.body.payment.id as string;
    const cancel = await request().post(`/api/v1/payments/${paymentId}/cancel`).set(headers).send({ reason: 'Erreur de saisie caissier' });
    expect(cancel.status).toBe(200);
    // Service direct : ce que le worker PDF imprimerait.
    const { withTenantSchema } = await import('../../src/shared/database/db.js');
    const { buildFinanceService } = await import('../../src/modules/finance/finance.service.js');
    const payload = await withTenantSchema(TEST_SCHEMA_NAME, (db) => buildFinanceService(db).getReceiptPayload(paymentId)).catch((e: unknown) => ({ error: String(e) }));
    const route = await request().post(`/api/v1/payments/${paymentId}/receipt`).set(headers);
    // Décision (Fix-Lot 6) : un paiement annulé n'a pas de reçu - 409 PAYMENT_CANCELLED, route comme worker.
    expect(route.status, `route ${route.status} ; charge utile ${JSON.stringify(payload)}`).toBe(409);
    expect(route.body.code).toBe('PAYMENT_CANCELLED');
    expect(JSON.stringify(payload)).toContain('annulé');
  }, 60_000);

  it('contrôle : un reçu valide porte montant, cumul et reste cohérents avec le relevé', async () => {
    const w = await createWorld(`rec2${Date.now()}`);
    const headers = await getAuthHeaders('director');
    await request().put(`/api/v1/tuition-plans/levels/${w.levelId}`).set(headers).send({
      totalAmount: 100_000, schoolYearId: w.yearId, currency: 'FCFA', registrationAmount: 20_000,
      scheduleSteps: [{ dueDate: isoDate(-1), cumulativeAmountExpected: 60_000 }],
    });
    const p1 = await request().post('/api/v1/payments').set(headers).send({ studentId: w.students.a, schoolYearId: w.yearId, amount: 40_000, method: 'cash' });
    const p2 = await request().post('/api/v1/payments').set(headers).send({ studentId: w.students.a, schoolYearId: w.yearId, amount: 25_000, method: 'cash' });
    expect([p1.status, p2.status]).toEqual([201, 201]);
    const { withTenantSchema } = await import('../../src/shared/database/db.js');
    const { buildFinanceService } = await import('../../src/modules/finance/finance.service.js');
    const r1 = await withTenantSchema(TEST_SCHEMA_NAME, (db) => buildFinanceService(db).getReceiptPayload(p1.body.payment.id));
    const r2 = await withTenantSchema(TEST_SCHEMA_NAME, (db) => buildFinanceService(db).getReceiptPayload(p2.body.payment.id));
    expect({ a: [r1.amount, r1.cumulativePaidAfterPayment, r1.remainingAfterPayment], b: [r2.amount, r2.cumulativePaidAfterPayment, r2.remainingAfterPayment], total: r1.totalDue })
      .toEqual({ a: [40_000, 40_000, 60_000], b: [25_000, 65_000, 35_000], total: 100_000 });
  }, 60_000);
});

describe('#16 somme en lettres', () => {
  it('contrôle : valeurs de référence (orthographe traditionnelle)', async () => {
    const { amountInWordsFcfa } = await import('../../src/shared/utils/amount-in-words.js');
    const table: Array<[number, string]> = [
      [1, 'un franc CFA'],
      [80, 'quatre-vingts francs CFA'],
      [81, 'quatre-vingt-un francs CFA'],
      [71, 'soixante et onze francs CFA'],
      [91, 'quatre-vingt-onze francs CFA'],
      [200, 'deux cents francs CFA'],
      [201, 'deux cent un francs CFA'],
      [1_000, 'mille francs CFA'],
      [1_200, 'mille deux cents francs CFA'],
      [21_000, 'vingt et un mille francs CFA'],
      [80_000, 'quatre-vingt mille francs CFA'],
      [200_000, 'deux cent mille francs CFA'],
      [250_000, 'deux cent cinquante mille francs CFA'],
      [1_000_000, 'un million de francs CFA'],
      [2_500_000, 'deux millions cinq cent mille francs CFA'],
      [80_000_000, 'quatre-vingts millions de francs CFA'],
          ];
    const got = Object.fromEntries(table.map(([n]) => [n, amountInWordsFcfa(n)]));
    expect(got).toEqual(Object.fromEntries(table));
  });
});
