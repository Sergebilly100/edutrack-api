/**
 * Doublons de paiement : un versement enregistré à la confirmation d'inscription ne doit pas
 * être ressaisi par la saisie rapide ou l'import Excel.
 */
import ExcelJS from 'exceljs';
import { beforeAll, describe, expect, it } from 'vitest';

import { getAuthHeaders, queryPublic, queryTenant, request, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

// Élève inscrit (confirmé), plan de 100 000 FCFA sur son niveau, année active.
const createStudent = async (suffix: string, enrollmentStatus: 'confirmed' | 'pending_cashier' = 'confirmed') => {
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
    [`dbl-${suffix}`, isoDate(-90), isoDate(270), isoDate(180)]
  );
  const [level] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
    [`dbl-level-${suffix}`, 30_000 + Math.floor(Math.random() * 10_000)]
  );
  const [klass] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
     VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
    [`dbl-class-${suffix}`, level!.id, year!.id]
  );
  const matricule = `DBL-${suffix}`;
  const [student] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
     VALUES ($1::uuid, 'Awa', 'Finance', $2) RETURNING id`,
    [klass!.id, matricule]
  );
  const [enrollment] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1, $2, $3, 'new_registration', $4) RETURNING id`,
    [student!.id, klass!.id, year!.id, enrollmentStatus]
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
  return { headers, enrollmentId: enrollment!.id, studentId: student!.id, schoolYearId: year!.id, matricule, setPlan };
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

beforeAll(async () => {
  await queryPublic(`INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
    VALUES ('Doublons test', $1, $2, 'pro', 'active', 50, true)
    ON CONFLICT (schema_name) DO NOTHING`, [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME]);
});

type Context = Awaited<ReturnType<typeof createStudent>>;

const confirmEnrollment = async (context: Context, body: Record<string, unknown>) => request()
  .post(`/api/v1/enrollments/${context.enrollmentId}/confirm-payment`).set(context.headers).send({ method: 'cash', ...body });

const pay = (context: Context, body: Record<string, unknown>) => request().post('/api/v1/payments').set(context.headers)
  .send({ studentId: context.studentId, schoolYearId: context.schoolYearId, method: 'cash', ...body });

/** Élève en attente de caisse, confirmé avec un reçu : le point de départ de tous les doublons. */
const enrolledWithReceipt = async (suffix: string) => {
  const context = await createStudent(suffix, 'pending_cashier');
  const receipt = `RC-${suffix}`;
  const response = await confirmEnrollment(context, { amount: 60_000, schoolReceiptReference: receipt });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return { ...context, receipt };
};

const importFile = async (context: Context, rows: Array<Array<string | number>>) => {
  expect((await request().put('/api/v1/payment-import/profile').set(context.headers).send(mappingBody)).status).toBe(200);
  return workbookBuffer(rows);
};

const upload = (context: Context, step: 'preview' | 'confirm', file: Buffer, query: Record<string, string> = {}) => request()
  .post(`/api/v1/payment-import/${step}`).query(query).set(context.headers).attach('file', file, 'releve.xlsx');

describe('saisie rapide après une confirmation d’inscription', () => {
  it('même référence de reçu : refusée, même confirmée, avec le paiement existant désigné', async () => {
    const context = await enrolledWithReceipt(`a${Date.now()}`);
    const again = await pay(context, { amount: 10_000, schoolReceiptReference: ` ${context.receipt.toLowerCase()} `, confirmDuplicate: true });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('PAYMENT_REFERENCE_ALREADY_USED');
    expect(again.body.error).toContain('déjà dans le système');
    expect(again.body.context).toMatchObject({ field: 'schoolReceiptReference', existingPayment: { amount: 60_000 } });
    expect(await confirmedPaid(context.studentId)).toEqual({ total: 60_000, count: 1 });
  });

  it('même montant sans référence : signalé, puis enregistré sur confirmation et journalisé', async () => {
    const context = await createStudent(`b${Date.now()}`);
    expect((await pay(context, { amount: 20_000 })).status).toBe(201);
    const flagged = await pay(context, { amount: 20_000 });
    expect(flagged.status).toBe(409);
    expect(flagged.body.code).toBe('PAYMENT_POSSIBLE_DUPLICATE');
    expect(flagged.body.error).toContain('déjà dans le système');
    expect(await confirmedPaid(context.studentId)).toEqual({ total: 20_000, count: 1 });
    expect((await pay(context, { amount: 20_000, confirmDuplicate: true })).status).toBe(201);
    expect(await confirmedPaid(context.studentId)).toEqual({ total: 40_000, count: 2 });
    const events = await queryTenant<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.audit_financial_events WHERE action = 'payment.duplicate_confirmed' AND payload_after->>'studentId' = $1`, [context.studentId]);
    expect(events[0]!.n).toBe(1);
  });

  it('un autre montant ne déclenche rien', async () => {
    const context = await enrolledWithReceipt(`c${Date.now()}`);
    expect((await pay(context, { amount: 15_000 })).status).toBe(201);
  });
});

describe('confirmation d’inscription', () => {
  it('une référence de reçu déjà portée par un autre élève demande une confirmation', async () => {
    const first = await createStudent(`d${Date.now()}`);
    const receipt = `RC-FRATRIE-${Date.now()}`;
    expect((await pay(first, { amount: 10_000, schoolReceiptReference: receipt })).status).toBe(201);
    const [level] = await queryTenant<{ class_id: string }>(`SELECT class_id FROM ${tenantTable('students')} WHERE id = $1::uuid`, [first.studentId]);
    const [sibling] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule) VALUES ($1::uuid, 'Ama', 'Finance', $2) RETURNING id`,
      [level!.class_id, `DBL-S-${Date.now()}`]);
    const [enrollment] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status) VALUES ($1, $2, $3, 'new_registration', 'pending_cashier') RETURNING id`,
      [sibling!.id, level!.class_id, first.schoolYearId]);
    const context = { ...first, studentId: sibling!.id, enrollmentId: enrollment!.id };
    const flagged = await confirmEnrollment(context, { amount: 60_000, schoolReceiptReference: receipt });
    expect(flagged.status).toBe(409);
    expect(flagged.body.code).toBe('PAYMENT_POSSIBLE_DUPLICATE');
    expect(await confirmedPaid(sibling!.id)).toEqual({ total: 0, count: 0 });
    const accepted = await confirmEnrollment(context, { amount: 60_000, schoolReceiptReference: receipt, confirmDuplicate: true });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  });
});

describe('import Excel après une confirmation d’inscription', () => {
  it('la référence du reçu de l’inscription recopiée dans le fichier ne crée pas un second paiement', async () => {
    const context = await enrolledWithReceipt(`e${Date.now()}`);
    const file = await importFile(context, [[context.matricule, 10_000, isoDate(0), context.receipt, 'Caisse']]);
    const result = await upload(context, 'confirm', file);
    expect(result.status).toBe(201);
    // La référence figure sur un paiement du même élève : doublon certain.
    expect(result.body.createdCount).toBe(0);
    expect(result.body.errors[0].reason).toContain('déjà dans le système');
    expect(await confirmedPaid(context.studentId)).toEqual({ total: 60_000, count: 1 });
  });

  it('même montant sous une autre référence : écarté par défaut, importé seulement si la ligne est cochée', async () => {
    const context = await enrolledWithReceipt(`f${Date.now()}`);
    const file = await importFile(context, [[context.matricule, 40_000, isoDate(0), `X1-${context.receipt}`, 'Caisse'],
      [context.matricule, 60_000, isoDate(0), `X2-${context.receipt}`, 'Caisse']]);
    await context.setPlan(200_000);
    const preview = await upload(context, 'preview', file);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.validRows.map((row: { rowNumber: number }) => row.rowNumber)).toHaveLength(1);
    expect(preview.body.possibleDuplicates).toHaveLength(1);
    expect(preview.body.possibleDuplicates[0]).toMatchObject({ amount: 60_000 });
    expect(preview.body.possibleDuplicates[0].reason).toContain('déjà dans le système');

    const skipped = await upload(context, 'confirm', file);
    expect(skipped.body.createdCount).toBe(1);
    expect(skipped.body.errors[0].reason).toContain('doublon probable non confirmé');
    expect(await confirmedPaid(context.studentId)).toEqual({ total: 100_000, count: 2 });

    const forced = await upload(context, 'confirm', file, { confirm_duplicate_rows: String(preview.body.possibleDuplicates[0].rowNumber) });
    expect(forced.body.createdCount).toBe(1);
    expect(await confirmedPaid(context.studentId)).toEqual({ total: 160_000, count: 3 });
  });

  it('deux lignes jumelles dans le même fichier : la seconde est signalée', async () => {
    const context = await createStudent(`g${Date.now()}`);
    const file = await importFile(context, [[context.matricule, 12_000, isoDate(-2), `T1-${context.matricule}`, 'Caisse'],
      [context.matricule, 12_000, isoDate(-2), `T2-${context.matricule}`, 'Caisse']]);
    const preview = await upload(context, 'preview', file);
    expect(preview.body.validRows).toHaveLength(1);
    expect(preview.body.possibleDuplicates[0].reason).toContain('ligne');
  });
});
