/**
 * Audit T7f (archives/audit-prod/features/students-enrollments.md).
 *
 * F-T7-27 : le journal de caisse est la trace de l'argent reçu. Un encaissement
 * ne doit jamais en disparaître parce que l'élève a été supprimé ensuite.
 */
import { describe, expect, it } from 'vitest';

import { getAuthHeaders, queryTenant, request, tenantTable } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

const createPaidStudent = async (suffix: string) => {
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
    [`t7f-${suffix}`, isoDate(-90), isoDate(270), isoDate(180)]
  );
  const [level] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
    [`t7f-level-${suffix}`, 40_000 + Math.floor(Math.random() * 10_000)]
  );
  const [klass] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
     VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
    [`t7f-class-${suffix}`, level!.id, year!.id]
  );
  const [student] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
     VALUES ($1::uuid, 'Awa', 'Supprimée', $2) RETURNING id`,
    [klass!.id, `T7F-${suffix}`]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1, $2, $3, 'new_registration', 'confirmed')`,
    [student!.id, klass!.id, year!.id]
  );
  const headers = await getAuthHeaders('director');
  expect((await request().put(`/api/v1/tuition-plans/levels/${level!.id}`).set(headers).send({
    totalAmount: 100_000, schoolYearId: year!.id, currency: 'FCFA',
    scheduleSteps: [{ dueDate: isoDate(-1), cumulativeAmountExpected: 60_000 }],
  })).status).toBe(200);
  const pay = await request().post('/api/v1/payments').set(headers).send({
    studentId: student!.id, schoolYearId: year!.id, amount: 40_000, method: 'cash',
  });
  expect(pay.status).toBe(201);
  return { headers, studentId: student!.id, schoolYearId: year!.id, receiptNumber: pay.body.payment.receiptNumber as string };
};

describe('F-T7-27 - un encaissement reste au journal de caisse', () => {
  it('le paiement d\'un élève supprimé ensuite figure toujours au journal', async () => {
    const context = await createPaidStudent(`del${Date.now()}`);
    const journal = () => request()
      .get(`/api/v1/payments/cash-journal?school_year_id=${context.schoolYearId}&from=${isoDate(-1)}&to=${isoDate(1)}&limit=100`)
      .set(context.headers);
    const before = await journal();
    expect(before.status).toBe(200);
    const receipts = (body: { journal: { entries: Array<{ receiptNumber: string }> } }) =>
      body.journal.entries.map((entry) => entry.receiptNumber);
    expect(receipts(before.body)).toContain(context.receiptNumber);

    // Fiche désactivée avant le correctif F-T7-28 (ou classe archivée).
    await queryTenant(`UPDATE ${tenantTable('students')} SET is_active = false WHERE id = $1::uuid`, [context.studentId]);

    const after = await journal();
    expect(after.status).toBe(200);
    expect(receipts(after.body)).toContain(context.receiptNumber);
    const entry = after.body.journal.entries.find((item: { receiptNumber: string }) => item.receiptNumber === context.receiptNumber);
    expect(entry.studentDeleted).toBe(true);
  });
});

describe('F-T7-28 - un élève inscrit ou ayant payé ne se supprime pas', () => {
  it('refuse la suppression d\'un élève qui a payé, accepte celle d\'une fiche créée par erreur', async () => {
    const context = await createPaidStudent(`keep${Date.now()}`);
    const refused = await request().delete(`/api/v1/students/${context.studentId}`).set(context.headers);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('STUDENT_HAS_HISTORY');

    const [klass] = await queryTenant<{ class_id: string }>(
      `SELECT class_id FROM ${tenantTable('enrollments')} WHERE student_id = $1::uuid`, [context.studentId]
    );
    const [mistake] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
       VALUES ($1::uuid, 'Doublon', 'Erreur', $2) RETURNING id`,
      [klass!.class_id, `T7F-ERR-${Date.now()}`]
    );
    expect((await request().delete(`/api/v1/students/${mistake!.id}`).set(context.headers)).status).toBe(200);
  });
});
