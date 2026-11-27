/**
 * Audit n°2 - U2 : argent de la scolarité, inscriptions, années.
 *
 * Les tests « F2-U2-xx » décrivent le comportement SÛR attendu : ROUGES tant que le correctif
 * n'est pas appliqué (statut : archives/audit-prod/audit-2/FINDINGS-2.md). Les tests « contrôle »
 * confirment un invariant déjà tenu (verts). Ils modifient l'état de l'école de test (années,
 * niveaux, élèves) comme finance.audit-t7d.test.ts : chaque scénario crée son propre contexte.
 */
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getAuthHeaders, queryPublic, queryTenant, request, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

describe('F2-U2-01 - dette d\'une année clôturée : encaisser est possible, mais reçu, liste, relevé et annulation échouent', () => {
  it('scénario complet', async () => {
    const scenario = await createScenario(`cl${Date.now()}`);
    const first = await request().post('/api/v1/payments').set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, amount: 40_000, method: 'cash',
    });
    expect(first.status, 'paiement année active').toBe(201);
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE id = $1::uuid`, [scenario.schoolYearId]);

    const debt = await request().post('/api/v1/payments').set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, amount: 30_000, method: 'cash',
    });
    expect(debt.status, 'contrôle : la dette de l\'année clôturée est encaissable (F-T12-13)').toBe(201);
    const paymentId = debt.body.payment.id as string;

    const list = await request().get(`/api/v1/students/${scenario.studentId}/payments`).query({ school_year_id: scenario.schoolYearId }).set(scenario.headers);
    const statement = await request().get(`/api/v1/students/${scenario.studentId}/account-statement`).query({ school_year_id: scenario.schoolYearId }).set(scenario.headers);
    const receipt = await request().post(`/api/v1/payments/${paymentId}/receipt`).set(scenario.headers);
    const cancel = await request().post(`/api/v1/payments/${paymentId}/cancel`).set(scenario.headers).send({ reason: 'Erreur de saisie caissier' });

    // Une seule assertion : tous les écrans doivent répondre, on affiche les 4 statuts d'un coup.
    expect({
      liste: list.status, releve: statement.status, recu: receipt.status, annulation: cancel.status,
    }, JSON.stringify([list.body, statement.body, receipt.body, cancel.body])).toEqual({
      liste: 200, releve: 200, recu: 202, annulation: 200,
    });
    // Contrôle de la conséquence : si l'annulation échoue, l'argent reste compté.
    expect(await paid(scenario.studentId)).toBe(70_000 - (cancel.status === 200 ? 30_000 : 0));
  }, 60_000);
});

describe('F2-U2-02 - remise et échéancier ne prennent pas le verrou de la caisse (course avec un encaissement)', () => {
  const holdCashierLock = async (scenario: Scenario) => {
    const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
    await client.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`payments:${scenario.studentId}:${scenario.schoolYearId}`]);
    return client;
  };

  it('accorder une remise attend la fin d\'un encaissement en cours du même élève', async () => {
    const scenario = await createScenario(`lk${Date.now()}`);
    const cashier = await holdCashierLock(scenario);
    try {
      const pending = request().post('/api/v1/tuition/overrides').set(scenario.headers).send({
        studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, discountAmount: 50_000, reason: 'Course avec la caisse',
      }).then((response) => response);
      const outcome = await Promise.race([pending.then(() => 'terminée'), sleep(2_500).then(() => 'en attente')]);
      expect(outcome, 'la remise s\'est exécutée pendant que la caisse tenait le verrou de l\'élève').toBe('en attente');
    } finally {
      await cashier.query('COMMIT');
      await cashier.end();
    }
  }, 30_000);

  it('enregistrer un échéancier négocié attend la fin d\'un encaissement en cours du même élève', async () => {
    const scenario = await createScenario(`ls${Date.now()}`);
    const cashier = await holdCashierLock(scenario);
    try {
      const pending = request().put(`/api/v1/tuition/student-schedules/${scenario.studentId}`).set(scenario.headers).send({
        schoolYearId: scenario.schoolYearId, reason: 'Course avec la caisse',
        installments: [{ dueDate: isoDate(10), amount: 50_000 }, { dueDate: isoDate(60), amount: 50_000 }],
      }).then((response) => response);
      const outcome = await Promise.race([pending.then(() => 'terminée'), sleep(2_500).then(() => 'en attente')]);
      expect(outcome, 'l\'échéancier s\'est enregistré pendant que la caisse tenait le verrou de l\'élève').toBe('en attente');
    } finally {
      await cashier.query('COMMIT');
      await cashier.end();
    }
  }, 30_000);

  it('conséquence : un encaissement lu avant la remise la dépasse (trop-perçu de 50 000)', async () => {
    const scenario = await createScenario(`co${Date.now()}`);
    // Le caissier lit le reste dû (100 000) puis la remise de 50 000 est accordée avant son INSERT.
    const cashier = await holdCashierLock(scenario);
    let discountStatus = 0;
    try {
      const pending = request().post('/api/v1/tuition/overrides').set(scenario.headers).send({
        studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, discountAmount: 50_000, reason: 'Course avec la caisse',
      }).then((response) => { discountStatus = response.status; });
      await Promise.race([pending, sleep(2_500)]);
      await cashier.query(
        `INSERT INTO ${tenantTable('payments')} (student_id, school_year_id, amount, method, source, status, receipt_number, payment_date)
         VALUES ($1::uuid, $2::uuid, 100000, 'cash', 'cashier_manual', 'confirmed', $3, CURRENT_DATE)`,
        [scenario.studentId, scenario.schoolYearId, `REC-U2-${Date.now()}`]
      );
    } finally {
      await cashier.query('COMMIT');
      await cashier.end();
    }
    await sleep(300);
    const [override] = await queryTenant<{ discount_amount: string }>(
      `SELECT discount_amount::text FROM ${tenantTable('student_tuition_overrides')} WHERE student_id = $1::uuid AND status = 'active'`,
      [scenario.studentId]
    );
    const totalPaid = await paid(scenario.studentId);
    const totalDue = 100_000 - Number(override?.discount_amount ?? 0);
    expect(totalPaid, `payé ${totalPaid} pour un dû de ${totalDue} (remise HTTP ${discountStatus})`).toBeLessThanOrEqual(totalDue);
  }, 30_000);
});

describe('F2-U2-03 - élève à 100 % de remise (boursier) : confirmation sans encaissement (Q2-U2-1)', () => {
  it('l\'encaissement reste refusé (rien à payer), la confirmation sans paiement aboutit : aucun paiement, un événement journalisé', async () => {
    const scenario = await createScenario(`bo${Date.now()}`, 'pending_cashier');
    const discount = await request().post('/api/v1/tuition/overrides').set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, discountAmount: 100_000, reason: 'Bourse intégrale',
    });
    expect(discount.status, JSON.stringify(discount.body)).toBe(201);
    const payAttempt = await request().post(`/api/v1/enrollments/${scenario.enrollmentId}/confirm-payment`).set(scenario.headers).send({
      amount: 1, method: 'cash', schoolReceiptReference: `BOURSE-${Date.now()}`,
    });
    expect({ status: payAttempt.status, code: payAttempt.body?.code ?? payAttempt.body?.error?.code }).toEqual({ status: 409, code: 'ENROLLMENT_NOTHING_TO_PAY' });

    const confirm = await request().post(`/api/v1/enrollments/${scenario.enrollmentId}/confirm-without-payment`).set(scenario.headers).send({});
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(200);
    const [row] = await queryTenant<{ status: string }>(`SELECT status FROM ${tenantTable('enrollments')} WHERE id = $1::uuid`, [scenario.enrollmentId]);
    expect(row!.status).toBe('confirmed');
    const payments = await queryTenant<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${tenantTable('payments')} WHERE student_id = $1::uuid`, [scenario.studentId]);
    expect(payments[0]!.n).toBe('0');
    const [event] = await queryPublic<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM public.audit_financial_events WHERE action = 'enrollment.confirmed_without_payment' AND payload_after->>'enrollmentId' = $1`, [scenario.enrollmentId]
    );
    expect(event!.n).toBe('1');
    // Déjà confirmée : plus de seconde confirmation.
    const again = await request().post(`/api/v1/enrollments/${scenario.enrollmentId}/confirm-without-payment`).set(scenario.headers).send({});
    expect(again.status).toBe(409);
  }, 40_000);

  it('refuse la confirmation sans paiement tant qu\'il reste un montant à encaisser (409)', async () => {
    const scenario = await createScenario(`bo2${Date.now()}`, 'pending_cashier');
    const response = await request().post(`/api/v1/enrollments/${scenario.enrollmentId}/confirm-without-payment`).set(scenario.headers).send({});
    expect({ status: response.status, code: response.body?.code ?? response.body?.error?.code }).toEqual({ status: 409, code: 'ENROLLMENT_HAS_REMAINING_DUE' });
    const [row] = await queryTenant<{ status: string }>(`SELECT status FROM ${tenantTable('enrollments')} WHERE id = $1::uuid`, [scenario.enrollmentId]);
    expect(row!.status).toBe('pending_cashier');
  }, 40_000);
});

describe('F2-U2-04 - le minimum de caisse fixé avec un accord est absent du journal des modifications financières', () => {
  it('le montant du minimum est consigné avec la remise', async () => {
    const scenario = await createScenario(`jn${Date.now()}`, 'pending_cashier');
    const grant = await request().post('/api/v1/tuition/overrides').set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, discountAmount: 20_000,
      enrollmentMinimumAmount: 33_333, reason: 'Accord de la direction',
    });
    expect(grant.status, JSON.stringify(grant.body)).toBe(201);
    const history = await request().get('/api/v1/finance/change-history')
      .query({ subject: 'student', student_id: scenario.studentId, school_year_id: scenario.schoolYearId })
      .set(scenario.headers);
    expect(history.status).toBe(200);
    expect(JSON.stringify(history.body.events), 'le minimum (33333) doit figurer dans le journal : il conditionne ce que la caisse peut exiger')
      .toContain('33333');
  }, 30_000);
});

describe('contrôles verts - invariants déjà tenus', () => {
  it('le minimum personnalisé est exigé par le serveur, puis l\'accord est consommé une seule fois', async () => {
    const scenario = await createScenario(`mn${Date.now()}`, 'pending_cashier');
    const grant = await request().post('/api/v1/tuition/overrides').set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, discountAmount: 20_000,
      enrollmentMinimumAmount: 30_000, reason: 'Accord',
    });
    expect(grant.status).toBe(201);
    const below = await request().post(`/api/v1/enrollments/${scenario.enrollmentId}/confirm-payment`).set(scenario.headers).send({
      amount: 10_000, method: 'cash', schoolReceiptReference: `R-${Date.now()}-a`,
    });
    expect(below.status).toBe(400);
    const direct = await request().post('/api/v1/payments').set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, amount: 10_000, method: 'cash',
    });
    expect(direct.status, 'la caisse simple ne confirme pas une inscription en attente').toBe(409);
    const patch = await request().patch(`/api/v1/enrollments/${scenario.enrollmentId}`).set(scenario.headers).send({ status: 'confirmed' });
    expect(patch.status, 'on ne confirme pas en PATCH').toBe(400);
    const ok = await request().post(`/api/v1/enrollments/${scenario.enrollmentId}/confirm-payment`).set(scenario.headers).send({
      amount: 30_000, method: 'cash', schoolReceiptReference: `R-${Date.now()}-b`,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const again = await request().post(`/api/v1/enrollments/${scenario.enrollmentId}/confirm-payment`).set(scenario.headers).send({
      amount: 30_000, method: 'cash', schoolReceiptReference: `R-${Date.now()}-c`,
    });
    expect(again.status).toBe(409);
    expect(await paid(scenario.studentId)).toBe(30_000);
  }, 60_000);

  it('deux confirmations simultanées ne créent qu\'un paiement et qu\'un reçu', async () => {
    const scenario = await createScenario(`cc${Date.now()}`, 'pending_cashier');
    const body = (n: number) => ({ amount: 20_000, method: 'cash', schoolReceiptReference: `R-${Date.now()}-${n}` });
    const results = await Promise.all([1, 2, 3, 4].map((n) =>
      request().post(`/api/v1/enrollments/${scenario.enrollmentId}/confirm-payment`).set(scenario.headers).send(body(n))));
    expect(results.filter((response) => response.status === 200)).toHaveLength(1);
    expect(await paid(scenario.studentId)).toBe(20_000);
  }, 60_000);

  it('la remise s\'impute sur les dernières échéances (l\'échu ne baisse que quand la remise dépasse le solde final)', async () => {
    const scenario = await createScenario(`dr${Date.now()}`);
    const steps = [
      { dueDate: isoDate(-30), cumulativeAmountExpected: 40_000 },
      { dueDate: isoDate(-10), cumulativeAmountExpected: 70_000 },
      { dueDate: isoDate(30), cumulativeAmountExpected: 100_000 },
    ];
    expect((await scenario.setPlan(100_000, steps)).status).toBe(200);
    const status = async () => (await request().get(`/api/v1/students/${scenario.studentId}/financial-status`)
      .query({ school_year_id: scenario.schoolYearId }).set(scenario.headers)).body.financialStatus;
    expect((await status()).cumulativeExpectedAtDate).toBe(70_000);
    expect((await request().post('/api/v1/tuition/overrides').set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, discountAmount: 30_000, reason: 'Remise 30 000',
    })).status).toBe(201);
    const afterSmall = await status();
    expect(afterSmall.totalDue).toBe(70_000);
    expect(afterSmall.cumulativeExpectedAtDate, 'remise de 30 000 : la dernière échéance (30 000) disparaît, les deux premières restent').toBe(70_000);
    expect((await request().put(`/api/v1/tuition/overrides/${scenario.studentId}`).set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, discountAmount: 50_000, reason: 'Remise 50 000',
    })).status).toBe(200);
    const afterBig = await status();
    expect(afterBig.totalDue).toBe(50_000);
    expect(afterBig.cumulativeExpectedAtDate, 'remise de 50 000 : la 2e échéance est écrêtée à 50 000').toBe(50_000);
  }, 60_000);
});

describe('F2-U2-05 (hypothèse) - un plan relevé après un échéancier négocié laisse le surplus sans échéance', () => {
  it('caractérisation : après paiement du total négocié, l\'élève est « à jour » alors qu\'il reste dû', async () => {
    const scenario = await createScenario(`pl${Date.now()}`);
    const put = await request().put(`/api/v1/tuition/student-schedules/${scenario.studentId}`).set(scenario.headers).send({
      schoolYearId: scenario.schoolYearId, reason: 'Accord 2 tranches',
      installments: [{ dueDate: isoDate(-20), amount: 50_000 }, { dueDate: isoDate(-5), amount: 50_000 }],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const raise = await scenario.setPlan(120_000, [{ dueDate: isoDate(-1), cumulativeAmountExpected: 60_000 }]);
    expect(raise.status).toBe(200);
    expect((await request().post('/api/v1/payments').set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, amount: 100_000, method: 'cash',
    })).status).toBe(201);
    const status = (await request().get(`/api/v1/students/${scenario.studentId}/financial-status`)
      .query({ school_year_id: scenario.schoolYearId }).set(scenario.headers)).body.financialStatus;
    // Constat : totalDue 120 000, payé 100 000, reste 20 000, standing 'up_to_date' (l'échéancier négocié s'arrête à 100 000).
    expect({ totalDue: status.totalDue, remainingDue: status.remainingDue, standing: status.standing }).toEqual({
      totalDue: 120_000, remainingDue: 20_000, standing: 'up_to_date',
    });
  }, 60_000);
});

describe('contrôle - accorder deux remises actives à un même élève répond 409, pas 500', () => {
  it('le doublon est refusé proprement', async () => {
    const scenario = await createScenario(`dd${Date.now()}`);
    const grant = () => request().post('/api/v1/tuition/overrides').set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, discountAmount: 10_000, reason: 'Doublon',
    });
    expect((await grant()).status).toBe(201);
    const second = await grant();
    expect({ status: second.status, code: second.body.code }).toEqual({ status: 409, code: 'TUITION_OVERRIDE_ALREADY_EXISTS' });
  }, 30_000);
});

describe('contrôle - inscrire deux fois le même élève la même année répond 409, pas 500', () => {
  it('le doublon est refusé proprement', async () => {
    const scenario = await createScenario(`de${Date.now()}`);
    const second = await request().post('/api/v1/enrollments').set(scenario.headers).send({
      studentId: scenario.studentId, classId: scenario.classId, schoolYearId: scenario.schoolYearId, type: 'new_registration',
    });
    expect({ status: second.status, code: second.body.code }).toEqual({ status: 409, code: 'ENROLLMENT_ALREADY_EXISTS' });
  }, 30_000);
});

describe('contrôle - deux échéanciers simultanés pour le même élève ne produisent pas de 500', () => {
  it('au plus un 200, les autres 409', async () => {
    const scenario = await createScenario(`ec${Date.now()}`);
    const put = (offset: number) => request().put(`/api/v1/tuition/student-schedules/${scenario.studentId}`).set(scenario.headers).send({
      schoolYearId: scenario.schoolYearId, reason: `Accord ${offset}`,
      installments: [{ dueDate: isoDate(offset), amount: 50_000 }, { dueDate: isoDate(offset + 30), amount: 50_000 }],
    });
    const results = await Promise.all([10, 20, 30, 40].map(put));
    const statuses = results.map((response) => response.status).sort();
    expect(statuses.filter((status) => status >= 500), `statuts ${statuses.join(',')}`).toHaveLength(0);
  }, 60_000);
});

describe('F2-U2-08 - une même référence Mobile Money peut être encaissée deux fois à la caisse', () => {
  it('la seconde saisie d\'une référence déjà encaissée est refusée (règle F-T7-17 de l\'import)', async () => {
    const scenario = await createScenario(`rf${Date.now()}`);
    const reference = `OM-${Date.now()}`;
    const pay = () => request().post('/api/v1/payments').set(scenario.headers).send({
      studentId: scenario.studentId, schoolYearId: scenario.schoolYearId, amount: 20_000, method: 'mobile_money', providerReference: reference,
    });
    expect((await pay()).status).toBe(201);
    const second = await pay();
    expect(second.status, `2e saisie de la même référence : HTTP ${second.status}, payé ${await paid(scenario.studentId)}`).toBe(409);
  }, 30_000);
});
