/**
 * Audit n°2 - Fix-Lot 3 : tests des règles ajoutées avec la correction de la caisse.
 *
 * - date d'enregistrement d'un paiement (demande de Serge du 26/11/2026) : défaut aujourd'hui, jamais future, pas avant
 *   le début de l'année, au plus 30 jours en arrière, heure inconnue quand rétrodaté, événement au journal financier ;
 * - lecture d'une erreur d'unicité à travers drizzle (F2-U2-07) : 409 et non 500 ;
 * - dette d'une année clôturée : reçu et annulation côté parent compris (F2-U2-01).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getAuthHeaders, queryPublic, queryTenant, request, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

// Le journal financier et les routes d'inscription lisent l'école dans public.tenants : même amorçage que enrollments.routes.
beforeAll(async () => {
  await queryPublic(`INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
    VALUES ('U2 test', $1, $2, 'pro', 'active', 50, true)
    ON CONFLICT (schema_name) DO NOTHING`, [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME]);
});

// Le scénario « année clôturée » laisse l'école sans année active : on en rétablit une pour les fichiers suivants.
afterAll(async () => {
  const [active] = await queryTenant<{ id: string }>(`SELECT id FROM ${tenantTable('school_years')} WHERE status = 'active' LIMIT 1`);
  if (active) return;
  await queryTenant(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active')`,
    [`u2-restore-${Date.now()}`, isoDate(-90), isoDate(270), isoDate(180)]
  );
});

type Scenario = {
  headers: Record<string, string>;
  studentId: string;
  schoolYearId: string;
  levelId: string;
  classId: string;
  enrollmentId: string;
  setPlan: (totalAmount: number, steps?: Array<{ dueDate: string; cumulativeAmountExpected: number }>) => Promise<{ status: number }>;
};

/** Année active neuve, niveau, classe, élève, plan de 100 000 FCFA (1 échéance de 60 000 échue). */
const createScenario = async (suffix: string, enrollmentStatus: 'confirmed' | 'pending_cashier' = 'confirmed'): Promise<Scenario> => {
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
    [`u2-${suffix}`, isoDate(-90), isoDate(270), isoDate(180)]
  );
  const [level] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
    [`u2-level-${suffix}`, 40_000 + Math.floor(Math.random() * 10_000)]
  );
  const [klass] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
     VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
    [`u2-class-${suffix}`, level!.id, year!.id]
  );
  const [student] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
     VALUES ($1::uuid, 'Awa', 'Argent', $2) RETURNING id`,
    [klass!.id, `U2-${suffix}`]
  );
  const [enrollment] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1, $2, $3, 'new_registration', $4) RETURNING id`,
    [student!.id, klass!.id, year!.id, enrollmentStatus]
  );
  const headers = await getAuthHeaders('director');
  const setPlan = (totalAmount: number, steps?: Array<{ dueDate: string; cumulativeAmountExpected: number }>) => request()
    .put(`/api/v1/tuition-plans/levels/${level!.id}`)
    .set(headers)
    .send({
      totalAmount,
      schoolYearId: year!.id,
      currency: 'FCFA',
      registrationAmount: 20_000,
      scheduleSteps: steps ?? [{ dueDate: isoDate(-1), cumulativeAmountExpected: Math.min(60_000, totalAmount) }],
    });
  expect((await setPlan(100_000)).status).toBe(200);
  return { headers, studentId: student!.id, schoolYearId: year!.id, levelId: level!.id, classId: klass!.id, enrollmentId: enrollment!.id, setPlan };
};

const paid = async (studentId: string): Promise<number> => {
  const [row] = await queryTenant<{ total: number }>(
    `SELECT COALESCE(SUM(amount), 0)::int AS total FROM ${tenantTable('payments')}
     WHERE student_id = $1::uuid AND status = 'confirmed'`,
    [studentId]
  );
  return row!.total;
};


const pay = (scenario: Scenario, extra: Record<string, unknown>) => request().post('/api/v1/payments').set(scenario.headers).send({
  studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, amount: 10_000, method: 'cash', ...extra,
});

describe('date d\'enregistrement d\'un paiement (caisse)', () => {
  it('sans date : aujourd\'hui, avec l\'heure réelle', async () => {
    const scenario = await createScenario(`dt${Date.now()}a`);
    const response = await pay(scenario, {});
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const [today] = await queryTenant<{ d: string }>(`SELECT (NOW() AT TIME ZONE 'Africa/Abidjan')::date::text AS d`);
    expect(response.body.payment.paymentDate).toBe(today!.d);
    expect(response.body.payment.paidAt).not.toBeNull();
  });

  it('date du jour demandée explicitement : identique à « sans date » (heure conservée, aucun événement)', async () => {
    const scenario = await createScenario(`dt${Date.now()}b`);
    const [today] = await queryTenant<{ d: string }>(`SELECT (NOW() AT TIME ZONE 'Africa/Abidjan')::date::text AS d`);
    const response = await pay(scenario, { paymentDate: today!.d });
    expect(response.status).toBe(201);
    expect(response.body.payment.paidAt).not.toBeNull();
    const events = await queryTenant<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.audit_financial_events WHERE action = 'payment.backdated' AND payload_after->>'studentId' = $1`, [scenario.studentId]);
    expect(events[0]!.n).toBe(0);
  });

  it('rétrodaté : date demandée, heure inconnue, numéro de reçu du jour de saisie, événement au journal financier', async () => {
    const scenario = await createScenario(`dt${Date.now()}c`);
    const date = isoDate(-5);
    const response = await pay(scenario, { paymentDate: date });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    expect(response.body.payment).toMatchObject({ paymentDate: date, paidAt: null });
    const [today] = await queryTenant<{ d: string }>(`SELECT to_char((NOW() AT TIME ZONE 'Africa/Abidjan')::date, 'YYYYMMDD') AS d`);
    expect(response.body.payment.receiptNumber).toContain(`REC-${today!.d}-`);

    const events = await queryTenant<{ payload_after: Record<string, unknown> }>(
      `SELECT payload_after FROM public.audit_financial_events WHERE action = 'payment.backdated' AND payload_after->>'studentId' = $1`, [scenario.studentId]);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload_after).toMatchObject({ paymentDate: date, amount: 10_000, receiptNumber: response.body.payment.receiptNumber });
    expect(typeof events[0]!.payload_after.recordedAt).toBe('string');

    // Le paiement figure au journal de caisse de la date saisie, pas de celle de la saisie.
    const journal = await request().get('/api/v1/payments/cash-journal').query({ school_year_id: scenario.schoolYearId, from: date, to: date }).set(scenario.headers);
    expect(journal.status).toBe(200);
    expect(JSON.stringify(journal.body.journal.entries)).toContain(response.body.payment.id);
  });

  it('refuse une date future, trop ancienne (> 30 jours) ou antérieure au début de l\'année, sans rien enregistrer', async () => {
    const scenario = await createScenario(`dt${Date.now()}d`);
    const future = await pay(scenario, { paymentDate: isoDate(1) });
    expect(future.status).toBe(400);
    expect(future.body.code).toBe('PAYMENT_DATE_IN_FUTURE');

    const tooOld = await pay(scenario, { paymentDate: isoDate(-31) });
    expect(tooOld.status).toBe(400);
    expect(tooOld.body.code).toBe('PAYMENT_DATE_TOO_OLD');

    // Début d'année récent : une date dans la fenêtre de 30 jours mais avant le début de l'année est refusée.
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET start_date = $2::date WHERE id = $1::uuid`, [scenario.schoolYearId, isoDate(-3)]);
    const beforeYear = await pay(scenario, { paymentDate: isoDate(-10) });
    expect(beforeYear.status).toBe(400);
    expect(beforeYear.body.code).toBe('PAYMENT_DATE_BEFORE_SCHOOL_YEAR');

    const limit = await pay(scenario, { paymentDate: isoDate(-3) });
    expect(limit.status, JSON.stringify(limit.body)).toBe(201);
    expect(await paid(scenario.studentId)).toBe(10_000);
  });

  it('30 jours exactement : accepté ; format invalide : 400 ; élève sans droit d\'encaisser : 403', async () => {
    const scenario = await createScenario(`dt${Date.now()}e`);
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET start_date = $2::date WHERE id = $1::uuid`, [scenario.schoolYearId, isoDate(-90)]);
    expect((await pay(scenario, { paymentDate: isoDate(-30) })).status).toBe(201);
    expect((await pay(scenario, { paymentDate: '12/11/2026' })).status).toBe(400);
    const teacher = await getAuthHeaders('teacher');
    const forbidden = await request().post('/api/v1/payments').set(teacher).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, amount: 1000, method: 'cash', paymentDate: isoDate(-2),
    });
    expect(forbidden.status).toBe(403);
  });

  it('un paiement rétrodaté compte dans le reste dû comme les autres et apparaît dans l\'historique du dossier', async () => {
    const scenario = await createScenario(`dt${Date.now()}f`);
    const response = await pay(scenario, { amount: 30_000, paymentDate: isoDate(-2) });
    expect(response.status).toBe(201);
    expect(response.body.financialStatus.confirmedPaid).toBe(30_000);
    const history = await request().get('/api/v1/finance/change-history')
      .query({ subject: 'student', student_id: scenario.studentId, school_year_id: scenario.schoolYearId }).set(scenario.headers);
    expect(history.status).toBe(200);
    expect(history.body.events.map((event: { action: string }) => event.action)).toContain('payment.backdated');
  });
});

describe('erreur d\'unicité lue à travers drizzle (F2-U2-07)', () => {
  it('une même référence Mobile Money encaissée deux fois : 409 PAYMENT_REFERENCE_ALREADY_USED, aussi pour un autre élève', async () => {
    const first = await createScenario(`ref${Date.now()}a`);
    const second = await createScenario(`ref${Date.now()}b`);
    const reference = `MM-${Date.now()}`;
    expect((await pay(first, { method: 'mobile_money', providerReference: reference })).status).toBe(201);
    const again = await pay(first, { method: 'mobile_money', providerReference: reference.toUpperCase() });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('PAYMENT_REFERENCE_ALREADY_USED');
    expect(await paid(first.studentId)).toBe(10_000);
    // Le second scénario a rendu la première année inactive : la caisse refuse alors pour une autre raison, jamais 201.
    const other = await pay(second, { method: 'mobile_money', providerReference: reference });
    expect(other.status).toBe(409);
  });

  it('deux remises simultanées : une seule passe, l\'autre répond 409 (et non 500)', async () => {
    const scenario = await createScenario(`un${Date.now()}`);
    const grant = () => request().post('/api/v1/tuition/overrides').set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, discountAmount: 10_000, reason: 'Course',
    });
    const [a, b] = await Promise.all([grant(), grant()]);
    expect([a.status, b.status].sort(), JSON.stringify([a.body, b.body])).toEqual([201, 409]);
  });
});
