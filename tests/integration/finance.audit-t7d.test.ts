/**
 * Audit T7d (archives/audit-prod/features/finance.md) - finance scolarité.
 *
 * Règle de Serge : les encaissements doivent correspondre à ce qui est
 * attendu (aucun trop-perçu). Ces tests vérifient chaque chemin qui crée un
 * paiement ou baisse le montant dû.
 */
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';

import { getAuthHeaders, queryTenant, request, tenantTable } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

// Élève inscrit (confirmé), plan de 100 000 FCFA sur son niveau, année active.
const createStudent = async (suffix: string) => {
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
    [`t7d-${suffix}`, isoDate(-90), isoDate(270), isoDate(180)]
  );
  const [level] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
    [`t7d-level-${suffix}`, 30_000 + Math.floor(Math.random() * 10_000)]
  );
  const [klass] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
     VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
    [`t7d-class-${suffix}`, level!.id, year!.id]
  );
  const matricule = `T7D-${suffix}`;
  const [student] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
     VALUES ($1::uuid, 'Awa', 'Finance', $2) RETURNING id`,
    [klass!.id, matricule]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1, $2, $3, 'new_registration', 'confirmed')`,
    [student!.id, klass!.id, year!.id]
  );
  const headers = await getAuthHeaders('director');
  const setPlan = (totalAmount: number) => request()
    .put(`/api/v1/tuition-plans/levels/${level!.id}`)
    .set(headers)
    .send({
      totalAmount,
      schoolYearId: year!.id,
      currency: 'FCFA',
      scheduleSteps: [{ dueDate: isoDate(-1), cumulativeAmountExpected: Math.min(60_000, totalAmount) }],
    });
  expect((await setPlan(100_000)).status).toBe(200);
  return { headers, studentId: student!.id, schoolYearId: year!.id, matricule, setPlan };
};

const confirmedPaid = async (studentId: string) => {
  const [row] = await queryTenant<{ total: number; count: number }>(
    `SELECT COALESCE(SUM(amount), 0)::int AS total, COUNT(*)::int AS count
     FROM ${tenantTable('payments')} WHERE student_id = $1::uuid AND status = 'confirmed'`,
    [studentId]
  );
  return row!;
};

const workbookBuffer = async (rows: Array<Array<string | number>>): Promise<Buffer> => {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Caisse');
  sheet.addRow(['Code élève', 'Somme', 'Jour', 'Réf', 'Canal']);
  rows.forEach((row) => sheet.addRow(row));
  return Buffer.from(await workbook.xlsx.writeBuffer());
};

const mappingBody = {
  label: 'Export caisse T7d',
  fields: [
    { sourceColumnLabel: 'Code élève', targetField: 'matricule', translations: [] },
    { sourceColumnLabel: 'Somme', targetField: 'montant', translations: [] },
    { sourceColumnLabel: 'Jour', targetField: 'date', translations: [] },
    { sourceColumnLabel: 'Réf', targetField: 'reference', translations: [] },
    { sourceColumnLabel: 'Canal', targetField: 'method', translations: [{ sourceValue: 'Caisse', targetValue: 'cash' }] },
  ],
};

describe('F-T7-17 - réimporter le même relevé ne crée pas de seconds paiements', () => {
  it('une référence déjà importée est écartée au second import', async () => {
    const context = await createStudent(`ri${Date.now()}`);
    expect((await request().put('/api/v1/payment-import/profile').set(context.headers).send(mappingBody)).status).toBe(200);
    const file = await workbookBuffer([[context.matricule, 30_000, isoDate(-2), 'REF-T7D-001', 'Caisse']]);

    const first = await request().post('/api/v1/payment-import/confirm').set(context.headers).attach('file', file, 'releve.xlsx');
    expect(first.status).toBe(201);
    const second = await request().post('/api/v1/payment-import/confirm').set(context.headers).attach('file', file, 'releve.xlsx');
    expect(second.status).toBe(201);
    expect(second.body.createdCount).toBe(0);
    expect(second.body.errors[0].reason).toContain('référence déjà importée');

    expect(await confirmedPaid(context.studentId)).toEqual({ total: 30_000, count: 1 });
  });

  it('deux lignes du même fichier avec la même référence ne sont pas importées deux fois', async () => {
    const context = await createStudent(`rf${Date.now()}`);
    await request().put('/api/v1/payment-import/profile').set(context.headers).send(mappingBody);
    const file = await workbookBuffer([
      [context.matricule, 20_000, isoDate(-2), 'REF-T7D-DUP', 'Caisse'],
      [context.matricule, 20_000, isoDate(-2), 'REF-T7D-DUP', 'Caisse'],
    ]);
    await request().post('/api/v1/payment-import/confirm').set(context.headers).attach('file', file, 'doublon.xlsx');
    expect((await confirmedPaid(context.studentId)).total).toBeLessThanOrEqual(20_000);
  });
});

describe('F-T7-18 - un import ne dépasse pas le reste dû', () => {
  it('écarte un paiement importé supérieur au reste à payer', async () => {
    const context = await createStudent(`ov${Date.now()}`);
    await request().put('/api/v1/payment-import/profile').set(context.headers).send(mappingBody);
    const file = await workbookBuffer([[context.matricule, 150_000, isoDate(-2), 'REF-T7D-OVER', 'Caisse']]);
    await request().post('/api/v1/payment-import/confirm').set(context.headers).attach('file', file, 'trop.xlsx');
    expect((await confirmedPaid(context.studentId)).total).toBeLessThanOrEqual(100_000);
  });
});

describe('F-T7-19 - une remise accordée après paiement ne crée pas de trop-perçu', () => {
  it('refuse une remise qui rendrait le montant payé supérieur au dû', async () => {
    const context = await createStudent(`rm${Date.now()}`);
    const pay = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId, schoolYearId: context.schoolYearId, amount: 100_000, method: 'cash',
    });
    expect(pay.status).toBe(201);
    const discount = await request().post('/api/v1/tuition/overrides').set(context.headers).send({
      studentId: context.studentId, schoolYearId: context.schoolYearId, discountAmount: 30_000,
      reason: 'Remise accordée après paiement complet',
    });
    expect(discount.status).toBe(409);
  });
});

describe('F-T7-20 - baisser le tarif d\'un niveau ne crée pas de trop-perçu silencieux', () => {
  it('refuse un tarif inférieur à ce qu\'un élève du niveau a déjà payé', async () => {
    const context = await createStudent(`pl${Date.now()}`);
    const pay = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId, schoolYearId: context.schoolYearId, amount: 100_000, method: 'cash',
    });
    expect(pay.status).toBe(201);
    const lowered = await context.setPlan(80_000);
    expect(lowered.status).toBe(409);
    expect(lowered.body.code).toBe('TUITION_PLAN_OVERPAYMENT');
    expect(lowered.body.context.students).toEqual([
      expect.objectContaining({ studentId: context.studentId, totalPaid: 100_000, totalDue: 80_000 }),
    ]);
    // Un tarif qui reste au-dessus de ce qui est payé reste accepté.
    expect((await context.setPlan(120_000)).status).toBe(200);
  });
});
