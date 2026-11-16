import { describe, expect, it } from 'vitest';
import argon2 from 'argon2';

import { buildFinancialCacheService } from '../../src/modules/finance/financial-cache.service.js';
import { withTenantSchema } from '../../src/shared/database/db.js';
import {
  enableFreeParentPortal,
  getAuthHeaders,
  getSeedContext,
  queryPublic,
  queryTenant,
  request,
  tenantTable,
  TEST_SCHEMA_NAME,
} from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

const createFinanceContext = async (suffix: string, totalAmount = 100_000) => {
  const shortSuffix = suffix.slice(-15);
  const schoolYearStart = isoDate(-90);
  const schoolYearEnd = isoDate(270);
  const endOfYearReviewStart = isoDate(180);
  // La contrainte métier autorise une seule année active par établissement. Chaque
  // scénario crée son propre contexte afin de ne pas réutiliser une année ou un plan.
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const years = await queryTenant<{ id: string }>(`
    INSERT INTO ${tenantTable('school_years')}
      (label, start_date, end_date, end_of_year_review_start_date, status)
    VALUES ($1, $2, $3, $4, 'active')
    RETURNING id
  `, [`fin-${shortSuffix}`, schoolYearStart, schoolYearEnd, endOfYearReviewStart]);
  const levels = await queryTenant<{ id: string }>(`
    INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class)
    VALUES ($1, $2, false) RETURNING id
  `, [`finance-level-${suffix}`, 200 + Math.floor(Math.random() * 10_000)]);
  const classes = await queryTenant<{ id: string }>(`
    INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
    VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id
  `, [`finance-class-${suffix}`, levels[0]!.id, years[0]!.id]);
  const matricule = `FIN-${suffix}`;
  const students = await queryTenant<{ id: string }>(`
    INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
    VALUES ($1::uuid, 'Awa', 'Finance', $2) RETURNING id
  `, [classes[0]!.id, matricule]);
  await queryTenant(`INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
    VALUES ($1, $2, $3, 'new_registration', 'confirmed')`, [students[0]!.id, classes[0]!.id, years[0]!.id]);

  const headers = await getAuthHeaders('director');
  const plan = await request()
    .put(`/api/v1/tuition-plans/levels/${levels[0]!.id}`)
    .set(headers)
    .send({
      totalAmount,
      schoolYearId: years[0]!.id,
      currency: 'FCFA',
      scheduleSteps: [{ dueDate: isoDate(-1), cumulativeAmountExpected: 60_000 }],
    });
  expect(plan.status).toBe(200);
  return {
    headers,
    schoolYearId: years[0]!.id,
    classId: classes[0]!.id,
    levelId: levels[0]!.id,
    studentId: students[0]!.id,
    matricule,
  };
};

const createParentHeaders = async (studentId: string, suffix: string) => {
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status='closed' WHERE status='active'`);
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status='active'
    WHERE id=(SELECT school_year_id FROM ${tenantTable('enrollments')} WHERE student_id=$1::uuid AND status='confirmed')`, [studentId]);
  const password = 'FinanceParent!2026';
  const phone = `22505${suffix.replace(/\D/g, '').slice(-8).padStart(8, '0')}`;
  const hash = await argon2.hash(password);
  await queryPublic(`
    INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
    VALUES ('Integration Finance School', $1, $2, 'pro', 'active', 50, true)
    ON CONFLICT (schema_name) DO UPDATE SET status = 'active', updated_at = NOW()
  `, [`integration-finance-${suffix}`, TEST_SCHEMA_NAME]);
  const parents = await queryTenant<{ id: string }>(`
    INSERT INTO ${tenantTable('parents')}
      (full_name, phone, password_hash, must_change_password, is_active)
    VALUES ('Parent Finance', $1, $2, false, true)
    RETURNING id::text
  `, [phone, hash]);
  await queryTenant(`
    INSERT INTO ${tenantTable('parent_student_links')} (subscription_id, parent_id, student_id)
    VALUES (NULL, $1::uuid, $2::uuid)
  `, [parents[0]!.id, studentId]);
  // Audit T12 (C5) : portail parent activé (C46) ; le parent est le contact principal de l'élève.
  await queryTenant(`UPDATE ${tenantTable('students')} SET parent_phone = $1 WHERE id = $2::uuid`, [phone, studentId]);
  await enableFreeParentPortal();
  const login = await request()
    .post('/api/v1/auth/login/parent')
    .set('x-tenant-schema', TEST_SCHEMA_NAME)
    .send({ phone, password });
  expect(login.status, JSON.stringify(login.body)).toBe(200);
  return { authorization: `Bearer ${login.body.accessToken as string}` };
};

describe('finance routes integration', () => {
  it('rejoue la migration financière de façon idempotente', async () => {
    const { createTenantSchema } = await import('../../src/shared/database/tenant-init.js');
    await createTenantSchema(TEST_SCHEMA_NAME);
    const tables = await queryTenant<{ count: number }>(`
      SELECT COUNT(*)::int AS count
      FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name IN (
          'tuition_plans', 'tuition_schedule_steps', 'student_tuition_overrides',
          'student_tuition_schedule_steps', 'student_tuition_schedule_agreements', 'payment_provider_settings', 'payments', 'subscription_plans'
        )
    `);
    expect(tables[0]!.count).toBe(8);
    const columns = await queryTenant<{ column_name: string }>(`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'tuition_plans'
      ORDER BY column_name
    `);
    expect(columns.map((column) => column.column_name)).toEqual(expect.arrayContaining(['level_id', 'school_year_id']));
    expect(columns.map((column) => column.column_name)).not.toContain('class_id');
  });

  it('applique un même plan à toutes les classes du niveau pour une année scolaire', async () => {
    const context = await createFinanceContext(`shared-level-${Date.now()}`);
    const secondClass = await queryTenant<{ id: string }>(`
      INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
      VALUES ('finance-class-sibling', $1::uuid, $2::uuid, true)
      RETURNING id::text
    `, [context.levelId, context.schoolYearId]);
    const secondStudent = await queryTenant<{ id: string }>(`
      INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
      VALUES ($1::uuid, 'Koffi', 'Même Niveau', $2)
      RETURNING id::text
    `, [secondClass[0]!.id, `LEVEL-${Date.now()}`]);
    await queryTenant(`INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
      VALUES ($1, $2, $3, 'new_registration', 'confirmed')`, [secondStudent[0]!.id, secondClass[0]!.id, context.schoolYearId]);

    const status = await request()
      .get(`/api/v1/students/${secondStudent[0]!.id}/financial-status?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(status.status, JSON.stringify(status.body)).toBe(200);
    expect(status.body.financialStatus.totalDue).toBe(100_000);

    const plans = await request()
      .get(`/api/v1/tuition-plans?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(plans.status).toBe(200);
    expect(plans.body.tuitionPlans).toEqual([
      expect.objectContaining({ level_id: context.levelId, school_year_id: context.schoolYearId }),
    ]);
  });

  it('enregistre le paiement complet du montant dû et prépare le reçu', async () => {
    const context = await createFinanceContext(`full-${Date.now()}`);
    const response = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId,
      schoolYearId: context.schoolYearId,
      amount: 100_000,
      method: 'cash',
      schoolReceiptReference: 'CARNET-42',
    });

    expect(response.status).toBe(201);
    expect(response.body.payment).toMatchObject({
      amount: 100_000,
      source: 'cashier_manual',
      status: 'confirmed',
      schoolReceiptReference: 'CARNET-42',
    });
    // Audit T12 (C5) : numéro de reçu journalier « REC-AAAAMMJJ-NNNN ».
    expect(response.body.payment.receiptNumber).toMatch(/^REC-\d{8}-\d{4}$/);
    expect(response.body.financialStatus).toMatchObject({
      confirmedPaid: 100_000,
      remainingDue: 0,
      standing: 'up_to_date',
    });
    expect(response.body.receiptJobId).toBeTruthy();

    const history = await request()
      .get(`/api/v1/students/${context.studentId}/payments?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(history.status, JSON.stringify(history.body)).toBe(200);
    expect(history.body.payments).toHaveLength(1);
    expect(history.body.payments[0]).toMatchObject({ id: response.body.payment.id, amount: 100_000 });
  });

  it('isole le dossier financier parent et maintient le paiement direct désactivé', async () => {
    const suffix = String(Date.now());
    const linked = await createFinanceContext(`parent-linked-${suffix}`);
    const other = await createFinanceContext(`parent-other-${suffix}`);
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'active' WHERE id = $1::uuid`, [linked.schoolYearId]);
    const recorded = await request().post('/api/v1/payments').set(linked.headers).send({
      studentId: linked.studentId,
      schoolYearId: linked.schoolYearId,
      amount: 30_000,
      method: 'cash',
    });
    expect(recorded.status).toBe(201);

    const provider = await request().put('/api/v1/payment-provider-settings').set(linked.headers).send({
      provider: 'orange_money',
      merchantNumber: '0700000000',
      apiCredentials: { token: 'integration-secret' },
      isActive: true,
    });
    expect(provider.status, JSON.stringify(provider.body)).toBe(200);
    expect(provider.body.setting.is_active).toBe(false);
    const preserved = await request().put('/api/v1/payment-provider-settings').set(linked.headers).send({
      provider: 'orange_money',
      merchantNumber: '0700000000',
      apiCredentials: {},
      isActive: true,
    });
    expect(preserved.status).toBe(200);
    expect(preserved.body.setting).toMatchObject({ is_active: false, has_credentials: true });

    const parentHeaders = await createParentHeaders(linked.studentId, suffix);
    const status = await request()
      .get(`/api/v1/parent/students/${linked.studentId}/financial-status?school_year_id=${linked.schoolYearId}`)
      .set(parentHeaders);
    expect(status.status).toBe(200);
    expect(status.body.financialStatus).toMatchObject({ confirmedPaid: 30_000, remainingDue: 70_000 });

    const history = await request()
      .get(`/api/v1/parent/students/${linked.studentId}/payments?school_year_id=${linked.schoolYearId}`)
      .set(parentHeaders);
    expect(history.status).toBe(200);
    expect(history.body.payments).toHaveLength(1);

    const forbidden = await request()
      .get(`/api/v1/parent/students/${other.studentId}/payments?school_year_id=${other.schoolYearId}`)
      .set(parentHeaders);
    expect(forbidden.status).toBe(403);

    const receipt = await request()
      .post(`/api/v1/parent/students/${linked.studentId}/payments/${recorded.body.payment.id}/receipt`)
      .set(parentHeaders);
    expect(receipt.status).toBe(202);
    expect(receipt.body.jobId).toBeTruthy();

    const options = await request().get('/api/v1/parent/payment-options').set(parentHeaders);
    expect(options.status).toBe(200);
    expect(options.body).toMatchObject({
      inAppPaymentActive: false,
      disabledReason: 'temporarily_disabled',
      manualPaymentChannels: [{ provider: 'orange_money', merchant_number: '0700000000' }],
    });
    expect(JSON.stringify(options.body)).not.toContain('integration-secret');
  });

  it('classe un paiement partiel sous le seuil cumulé comme en retard', async () => {
    const context = await createFinanceContext(`partial-${Date.now()}`);
    const response = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId,
      schoolYearId: context.schoolYearId,
      amount: 20_000,
      method: 'bank_transfer',
    });

    expect(response.status).toBe(201);
    expect(response.body.financialStatus).toMatchObject({
      confirmedPaid: 20_000,
      cumulativeExpectedAtDate: 60_000,
      standing: 'late',
    });
  });

  it('recalcule manuellement la vue financière et filtre l’historique paginé', async () => {
    const context = await createFinanceContext(`manual-recalc-${Date.now()}`);
    const payment = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId,
      schoolYearId: context.schoolYearId,
      amount: 20_000,
      method: 'cash',
    });
    expect(payment.status).toBe(201);

    const recalculation = await request()
      .post(`/api/v1/finance/recalculate?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(recalculation.status, JSON.stringify(recalculation.body)).toBe(200);
    expect(recalculation.body.result).toMatchObject({ schoolYearId: context.schoolYearId, studentCount: 1 });

    const today = isoDate(0);
    const history = await request()
      .get(`/api/v1/finance/payment-history?school_year_id=${context.schoolYearId}&from=${today}&to=${today}&level_id=${context.levelId}&class_id=${context.classId}&status=late&page=1&limit=20`)
      .set(context.headers);
    expect(history.status, JSON.stringify(history.body)).toBe(200);
    expect(history.body.history.entries).toEqual([expect.objectContaining({
      studentId: context.studentId,
      levelId: context.levelId,
      classId: context.classId,
      financialStatus: 'late',
    })]);
    expect(history.body.history.pagination).toEqual({ page: 1, limit: 20, total: 1, totalPages: 1 });
  });

  it('génère le journal filtré et l’état de compte avec solde progressif', async () => {
    const context = await createFinanceContext(`journal-${Date.now()}`);
    for (const [amount, method] of [[20_000, 'cash'], [15_000, 'mobile_money']] as const) {
      const response = await request().post('/api/v1/payments').set(context.headers).send({
        studentId: context.studentId, schoolYearId: context.schoolYearId, amount, method,
      });
      expect(response.status).toBe(201);
    }
    const today = isoDate(0);
    await queryTenant(`
      INSERT INTO ${tenantTable('payments')} (
        student_id, school_year_id, amount, method, source, status, receipt_number, payment_date
      ) VALUES ($1::uuid, $2::uuid, 20_000, 'cash', 'migration_import', 'confirmed', $3, CURRENT_DATE)
    `, [context.studentId, context.schoolYearId, `MIG-${Date.now()}`]);

    const journal = await request()
      .get(`/api/v1/payments/cash-journal?school_year_id=${context.schoolYearId}&class_id=${context.classId}&from=${today}&to=${today}&page=1&limit=1`)
      .set(context.headers);
    expect(journal.status, JSON.stringify(journal.body)).toBe(200);
    expect(journal.body.journal.totals).toMatchObject({ cash: 20_000, mobile_money: 15_000, grandTotal: 35_000 });
    expect(journal.body.journal.entries).toHaveLength(1);
    expect(journal.body.journal.pagination).toEqual({ page: 1, limit: 1, total: 2, totalPages: 2 });
    expect(journal.body.journal.entries.some((entry: { source: string }) => entry.source === 'migration_import')).toBe(false);

    const secondJournalPage = await request()
      .get(`/api/v1/payments/cash-journal?school_year_id=${context.schoolYearId}&class_id=${context.classId}&from=${today}&to=${today}&page=2&limit=1`)
      .set(context.headers);
    expect(secondJournalPage.status, JSON.stringify(secondJournalPage.body)).toBe(200);
    expect(secondJournalPage.body.journal.entries).toHaveLength(1);
    expect(secondJournalPage.body.journal.pagination).toEqual({ page: 2, limit: 1, total: 2, totalPages: 2 });

    const excel = await request()
      .get(`/api/v1/payments/cash-journal/export?format=xlsx&school_year_id=${context.schoolYearId}&from=${today}&to=${today}`)
      .set(context.headers);
    expect(excel.status).toBe(200);
    expect(excel.headers['content-type']).toContain('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');

    const pdf = await request()
      .get(`/api/v1/payments/cash-journal/export?format=pdf&school_year_id=${context.schoolYearId}&from=${today}&to=${today}`)
      .set(context.headers);
    expect(pdf.status).toBe(202);
    expect(pdf.body.jobId).toBeTruthy();

    const statement = await request()
      .get(`/api/v1/students/${context.studentId}/account-statement?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(statement.status, JSON.stringify(statement.body)).toBe(200);
    expect(statement.body.statement.student).toMatchObject({
      name: 'FINANCE Awa', // Audit T12 (C5) : format « NOM Prénom »
      matricule: context.matricule,
    });
    expect(statement.body.statement.movements.map((item: { balanceAfter: number }) => item.balanceAfter)).toEqual([80_000, 65_000, 45_000]);

    const financialStatus = await request()
      .get(`/api/v1/students/${context.studentId}/financial-status?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(financialStatus.status, JSON.stringify(financialStatus.body)).toBe(200);
    expect(financialStatus.body.financialStatus).toMatchObject({ confirmedPaid: 55_000, remainingDue: 45_000 });

    await withTenantSchema(TEST_SCHEMA_NAME, async (db) =>
      buildFinancialCacheService(db).recalcStudent(context.studentId, context.schoolYearId));
    const financialSummary = await request()
      .get(`/api/v1/finance/financial-summary?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(financialSummary.status, JSON.stringify(financialSummary.body)).toBe(200);
    expect(Number(financialSummary.body.school.total_paid)).toBeGreaterThanOrEqual(55_000);
    const classSummary = financialSummary.body.classes.find(
      (summary: { class_id: string }) => summary.class_id === context.classId
    );
    expect(Number(classSummary.total_paid)).toBe(55_000);
    const levelSummary = financialSummary.body.levels.find(
      (summary: { level_id: string }) => summary.level_id === context.levelId
    );
    expect(Number(levelSummary.total_paid)).toBe(55_000);
    expect(financialSummary.body.collections.length).toBeGreaterThanOrEqual(12);
    expect(financialSummary.body.collections.length).toBeLessThanOrEqual(13);
    expect(financialSummary.body.collections.some((point: { total_paid: string }) => Number(point.total_paid) === 55_000)).toBe(true);
    const cashMethod = financialSummary.body.paymentMethods.find((item: { method: string }) => item.method === 'cash');
    const mobileMoneyMethod = financialSummary.body.paymentMethods.find((item: { method: string }) => item.method === 'mobile_money');
    expect(cashMethod).toMatchObject({ method: 'cash', payment_count: 2 });
    expect(Number(cashMethod.total_paid)).toBe(40_000);
    expect(mobileMoneyMethod).toMatchObject({ method: 'mobile_money', payment_count: 1 });
    expect(Number(mobileMoneyMethod.total_paid)).toBe(15_000);
    expect(financialSummary.body.upcomingInstallments).toEqual(expect.any(Array));
    expect(financialSummary.body.installmentScheduleComplete).toBe(false);
    expect(financialSummary.body.aging).toBeNull();
    expect(financialSummary.body.recentPayments).toEqual(expect.arrayContaining([
      expect.objectContaining({
        payment_id: expect.any(String),
        student_id: context.studentId,
        student_name: 'FINANCE Awa',
        student_matricule: context.matricule,
        method: 'cash',
      }),
    ]));
  });

  it('refuse une annulation sans justification puis conserve la trace complète', async () => {
    const context = await createFinanceContext(`cancel-${Date.now()}`);
    const recorded = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId,
      schoolYearId: context.schoolYearId,
      amount: 25_000,
      method: 'mobile_money',
      providerReference: 'MM-CANCEL-01',
    });
    expect(recorded.status).toBe(201);

    const invalid = await request()
      .post(`/api/v1/payments/${recorded.body.payment.id}/cancel`)
      .set(context.headers)
      .send({ reason: '   ' });
    expect(invalid.status).toBe(400);

    const cancelled = await request()
      .post(`/api/v1/payments/${recorded.body.payment.id}/cancel`)
      .set(context.headers)
      .send({ reason: 'Référence attribuée au mauvais élève' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.payment).toMatchObject({
      status: 'cancelled',
      cancellationReason: 'Référence attribuée au mauvais élève',
      cancelledByUserId: getSeedContext().directorUserId,
    });
    expect(cancelled.body.payment.cancelledAt).toBeTruthy();
  });

  it('accorde une remise et notifie systématiquement le responsable', async () => {
    const context = await createFinanceContext(`discount-${Date.now()}`);
    const response = await request().post('/api/v1/tuition/overrides').set(context.headers).send({
      studentId: context.studentId,
      schoolYearId: context.schoolYearId,
      discountAmount: 15_000,
      reason: 'Soutien exceptionnel validé',
    });
    expect(response.status).toBe(201);

    const register = await request()
      .get(`/api/v1/finance/agreements?school_year_id=${context.schoolYearId}&kind=overrides&status=all&page=1&limit=20`)
      .set(context.headers);
    expect(register.status, JSON.stringify(register.body)).toBe(200);
    expect(register.body.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: response.body.override.id, student_id: context.studentId, status: 'active' }),
    ]));
    expect(register.body.pagination).toMatchObject({ page: 1, limit: 20 });

    const summary = await request()
      .get(`/api/v1/finance/financial-summary?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(summary.status, JSON.stringify(summary.body)).toBe(200);
    expect(summary.body.agreementMetrics).toMatchObject({ activeOverrides: 1, activeSchedules: 0 });

    const overridesSummary = await request()
      .get(`/api/v1/finance/agreements/overrides-summary?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(overridesSummary.status, JSON.stringify(overridesSummary.body)).toBe(200);
    expect(overridesSummary.body).toEqual({
      beneficiaries: 1,
      discountCount: 1,
      customTotalCount: 0,
      totalDiscounts: 15_000,
      lateCount: expect.any(Number),
      lateAmount: expect.any(Number),
      totalPaid: 0,
      remainingDue: expect.any(Number),
    });

    const detail = await request()
      .get(`/api/v1/finance/agreements/overrides/${response.body.override.id}`)
      .set(context.headers);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.agreement).toMatchObject({ id: response.body.override.id, reason: 'Soutien exceptionnel validé' });

    const notifications = await queryTenant<{ related_id: string; metadata: { event?: string } }>(`
      SELECT related_id::text, metadata
      FROM ${tenantTable('notifications_log')}
      WHERE related_id = $1::uuid AND type = 'custom'
    `, [response.body.override.id]);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.metadata.event).toBe('tuition_discount_granted');

    const replacement = await request()
      .put(`/api/v1/tuition/overrides/${context.studentId}`)
      .set(context.headers)
      .send({
        studentId: context.studentId,
        schoolYearId: context.schoolYearId,
        discountAmount: 15_000,
        reason: 'Remise révisée après étude du dossier',
      });
    expect(replacement.status, JSON.stringify(replacement.body)).toBe(200);

    const replacementRegister = await request()
      .get(`/api/v1/finance/agreements?school_year_id=${context.schoolYearId}&kind=overrides&status=all&page=1&limit=20`)
      .set(context.headers);
    expect(replacementRegister.status, JSON.stringify(replacementRegister.body)).toBe(200);
    expect(replacementRegister.body.entries.filter((entry: { status: string }) => entry.status === 'active')).toHaveLength(1);
    expect(replacementRegister.body.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: response.body.override.id, status: 'withdrawn' }),
      expect.objectContaining({ id: replacement.body.override.id, status: 'active', discount_amount: 15_000 }),
    ]));

    // L'accord remplacé n'est plus compté : un seul bénéficiaire actif, pas de double comptage.
    const afterReplacement = await request()
      .get(`/api/v1/finance/agreements/overrides-summary?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(afterReplacement.status, JSON.stringify(afterReplacement.body)).toBe(200);
    expect(afterReplacement.body).toMatchObject({ beneficiaries: 1, discountCount: 1, totalDiscounts: 15_000 });
  });

  it('enregistre un échéancier négocié complet et audité, recalcule son statut, puis revient au plan commun', async () => {
    const context = await createFinanceContext(`student-schedule-${Date.now()}`);
    const saved = await request()
      .put(`/api/v1/tuition/student-schedules/${context.studentId}`)
      .set(context.headers)
      .send({
        schoolYearId: context.schoolYearId,
        reason: 'Accord documenté avec le parent',
        installments: [
          { dueDate: isoDate(-1), amount: 15_000 },
          { dueDate: isoDate(30), amount: 85_000 },
        ],
      });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.agreement).toMatchObject({ reason: 'Accord documenté avec le parent' });
    expect(saved.body.agreement.scheduleSteps).toEqual([
      { dueDate: isoDate(-1), cumulativeAmountExpected: 15_000 },
      { dueDate: isoDate(30), cumulativeAmountExpected: 100_000 },
    ]);

    const scheduleDetail = await request()
      .get(`/api/v1/finance/agreements/schedules/${saved.body.agreement.id}`)
      .set(context.headers);
    expect(scheduleDetail.status, JSON.stringify(scheduleDetail.body)).toBe(200);
    expect(scheduleDetail.body.agreement).toMatchObject({
      id: saved.body.agreement.id,
      kind: 'schedule',
      reason: 'Accord documenté avec le parent',
      schedule_steps: saved.body.agreement.scheduleSteps,
    });
    expect(scheduleDetail.body.agreement.created_by_name).toEqual(expect.any(String));

    const scheduleRegister = await request()
      .get(`/api/v1/finance/agreements?school_year_id=${context.schoolYearId}&kind=schedules&status=all&page=1&limit=20`)
      .set(context.headers);
    expect(scheduleRegister.status, JSON.stringify(scheduleRegister.body)).toBe(200);
    expect(scheduleRegister.body.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: saved.body.agreement.id,
        active_discount_amount: 0,
        created_by_name: expect.any(String),
      }),
    ]));

    const [readOnlyPosition] = await queryTenant<{ id: string }>(`
      INSERT INTO ${tenantTable('admin_positions')} (name, permissions, created_by)
      VALUES ($1, '["tuition.view", "tuition.grant_discount"]'::jsonb, $2::uuid)
      RETURNING id::text
    `, [`Lecture échéancier ${Date.now()}`, getSeedContext().directorUserId]);
    await queryTenant(`
      INSERT INTO ${tenantTable('position_assignments')} (user_id, position_id, assigned_by)
      VALUES ($1::uuid, $2::uuid, $3::uuid)
    `, [getSeedContext().staffUserId, readOnlyPosition!.id, getSeedContext().directorUserId]);
    const readOnlyHeaders = await getAuthHeaders('staff');
    const redactedSchedule = await request()
      .get(`/api/v1/tuition/student-schedules/${context.studentId}?school_year_id=${context.schoolYearId}`)
      .set(readOnlyHeaders);
    expect(redactedSchedule.status, JSON.stringify(redactedSchedule.body)).toBe(200);
    expect(redactedSchedule.body.agreement).toMatchObject({ id: saved.body.agreement.id, scheduleSteps: saved.body.agreement.scheduleSteps });
    expect(redactedSchedule.body.agreement).not.toHaveProperty('reason');
    const forbiddenScheduleWrite = await request()
      .put(`/api/v1/tuition/student-schedules/${context.studentId}`)
      .set(readOnlyHeaders)
      .send({
        schoolYearId: context.schoolYearId,
        reason: 'Le droit de remise ne doit pas suffire',
        installments: [{ dueDate: isoDate(30), amount: 100_000 }],
      });
    expect(forbiddenScheduleWrite.status).toBe(403);

    const summaryWithAgreement = await request()
      .get(`/api/v1/finance/financial-summary?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(summaryWithAgreement.status, JSON.stringify(summaryWithAgreement.body)).toBe(200);
    expect(summaryWithAgreement.body.upcomingInstallments).toEqual(expect.arrayContaining([
      expect.objectContaining({ due_date: isoDate(30), expected_amount: '85000.00', student_count: 1 }),
    ]));
    expect(summaryWithAgreement.body.installmentScheduleComplete).toBe(true);
    expect(summaryWithAgreement.body.aging).toEqual(expect.arrayContaining([
      expect.objectContaining({ bucket: '0-30', total_amount: '15000.00', student_count: 1 }),
      expect.objectContaining({ bucket: '31-60', total_amount: '0.00', student_count: 0 }),
      expect.objectContaining({ bucket: '>60', total_amount: '0.00', student_count: 0 }),
    ]));

    const schedule = await request()
      .get(`/api/v1/tuition/student-schedules/${context.studentId}?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(schedule.status, JSON.stringify(schedule.body)).toBe(200);
    expect(schedule.body.agreement.scheduleSteps).toEqual(saved.body.agreement.scheduleSteps);

    const audit = await queryPublic<{ action: string; payload_before: unknown; payload_after: { studentId: string; schoolYearId: string } }>(`
      SELECT action, payload_before, payload_after
      FROM public.audit_financial_events
      WHERE action = 'tuition.student_schedule.created'
      ORDER BY created_at DESC LIMIT 1
    `);
    expect(audit[0]).toMatchObject({
      action: 'tuition.student_schedule.created',
      payload_before: null,
      payload_after: { studentId: context.studentId, schoolYearId: context.schoolYearId },
    });

    const payment = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId,
      schoolYearId: context.schoolYearId,
      amount: 20_000,
      method: 'cash',
    });
    expect(payment.status).toBe(201);
    expect(payment.body.financialStatus).toMatchObject({
      cumulativeExpectedAtDate: 15_000,
      standing: 'up_to_date',
    });

    const reset = await request()
      .delete(`/api/v1/tuition/student-schedules/${context.studentId}?school_year_id=${context.schoolYearId}`)
      .set(context.headers)
      .send({ reason: 'Accord terminé, retour au calendrier commun' });
    expect(reset.status, JSON.stringify(reset.body)).toBe(200);
    expect(reset.body.deleted).toBe(true);

    const status = await request()
      .get(`/api/v1/students/${context.studentId}/financial-status?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(status.status).toBe(200);
    expect(status.body.financialStatus).toMatchObject({
      cumulativeExpectedAtDate: 60_000,
      standing: 'late',
    });

    const remainingToPlan = await request()
      .get(`/api/v1/tuition/student-schedules/${context.studentId}?school_year_id=${context.schoolYearId}`)
      .set(context.headers);
    expect(remainingToPlan.status, JSON.stringify(remainingToPlan.body)).toBe(200);
    expect(remainingToPlan.body).toMatchObject({
      totalTuitionAmount: 100_000,
      confirmedPaid: 20_000,
      remainingToPlan: 80_000,
    });

    const wrongRemainingSchedule = await request()
      .put(`/api/v1/tuition/student-schedules/${context.studentId}`)
      .set(context.headers)
      .send({
        schoolYearId: context.schoolYearId,
        reason: 'Ne doit pas reprogrammer le paiement déjà encaissé',
        installments: [{ dueDate: isoDate(45), amount: 100_000 }],
      });
    expect(wrongRemainingSchedule.status, JSON.stringify(wrongRemainingSchedule.body)).toBe(400);
    expect(wrongRemainingSchedule.body.code).toBe('INVALID_STUDENT_NEGOTIATED_SCHEDULE');

    const remainingSchedule = await request()
      .put(`/api/v1/tuition/student-schedules/${context.studentId}`)
      .set(context.headers)
      .send({
        schoolYearId: context.schoolYearId,
        reason: 'Planification du seul reste à payer',
        installments: [{ dueDate: isoDate(45), amount: 80_000 }],
      });
    expect(remainingSchedule.status, JSON.stringify(remainingSchedule.body)).toBe(200);
    expect(remainingSchedule.body).toMatchObject({
      totalTuitionAmount: 100_000,
      confirmedPaid: 20_000,
      remainingToPlan: 80_000,
      agreement: { scheduleSteps: [{ dueDate: isoDate(45), cumulativeAmountExpected: 100_000 }] },
    });
  });

  it('journal : les annulés sont visibles avec payments.cancel, exclus des totaux et masqués sans ce droit', async () => {
    const context = await createFinanceContext(`journal-cancel-${Date.now()}`);
    const cash = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId, schoolYearId: context.schoolYearId, amount: 20_000, method: 'cash',
    });
    const mobile = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId, schoolYearId: context.schoolYearId, amount: 15_000, method: 'mobile_money', providerReference: 'MM-JRN-01',
    });
    expect(cash.status).toBe(201);
    expect(mobile.status).toBe(201);
    const cancel = await request().post(`/api/v1/payments/${mobile.body.payment.id}/cancel`).set(context.headers).send({ reason: 'Erreur de saisie' });
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);

    const today = isoDate(0);
    const base = `/api/v1/payments/cash-journal?school_year_id=${context.schoolYearId}&class_id=${context.classId}&from=${today}&to=${today}`;

    const all = await request().get(base).set(context.headers);
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.journal.entries).toHaveLength(2);
    expect(all.body.journal.counts).toEqual({ confirmed: 1, cancelled: 1 });
    expect(all.body.journal.totals).toMatchObject({ cash: 20_000, mobile_money: 0, bank_transfer: 0, grandTotal: 20_000 });
    const cancelledEntry = all.body.journal.entries.find((entry: { status: string }) => entry.status === 'cancelled');
    expect(cancelledEntry).toMatchObject({ cancellationReason: 'Erreur de saisie', cancelledByUserId: getSeedContext().directorUserId });
    expect(cancelledEntry.cancelledBy).toEqual(expect.any(String));
    expect(cancelledEntry.cancelledAt).toBeTruthy();

    const onlyCancelled = await request().get(`${base}&status=cancelled`).set(context.headers);
    expect(onlyCancelled.body.journal.entries).toHaveLength(1);
    expect(onlyCancelled.body.journal.pagination.total).toBe(1);
    expect(onlyCancelled.body.journal.totals.grandTotal).toBe(20_000);
    const onlyConfirmed = await request().get(`${base}&status=confirmed`).set(context.headers);
    expect(onlyConfirmed.body.journal.entries).toHaveLength(1);
    expect(onlyConfirmed.body.journal.entries[0].status).toBe('confirmed');

    const excel = await request().get(`/api/v1/payments/cash-journal/export?format=xlsx&school_year_id=${context.schoolYearId}&from=${today}&to=${today}`).set(context.headers);
    expect(excel.status).toBe(200);

    // Personnel avec payments.view seulement : jamais d'annulé, ni lecture ni export dédié.
    await queryTenant(`DELETE FROM ${tenantTable('position_assignments')} WHERE user_id = $1::uuid`, [getSeedContext().staffUserId]);
    const [viewOnly] = await queryTenant<{ id: string }>(`
      INSERT INTO ${tenantTable('admin_positions')} (name, permissions, created_by)
      VALUES ($1, '["payments.view"]'::jsonb, $2::uuid) RETURNING id::text
    `, [`Lecture caisse ${Date.now()}`, getSeedContext().directorUserId]);
    await queryTenant(`
      INSERT INTO ${tenantTable('position_assignments')} (user_id, position_id, assigned_by) VALUES ($1::uuid, $2::uuid, $3::uuid)
    `, [getSeedContext().staffUserId, viewOnly!.id, getSeedContext().directorUserId]);
    const staffHeaders = await getAuthHeaders('staff');

    const staffJournal = await request().get(base).set(staffHeaders);
    expect(staffJournal.status, JSON.stringify(staffJournal.body)).toBe(200);
    expect(staffJournal.body.journal.entries).toHaveLength(1);
    expect(staffJournal.body.journal.entries[0].status).toBe('confirmed');
    expect(staffJournal.body.journal.counts).toEqual({ confirmed: 1, cancelled: 0 });
    expect((await request().get(`${base}&status=cancelled`).set(staffHeaders)).status).toBe(403);
    expect((await request().get(`/api/v1/payments/cash-journal/export?format=xlsx&status=cancelled&school_year_id=${context.schoolYearId}`).set(staffHeaders)).status).toBe(403);
    expect((await request().get(`/api/v1/payments/cash-journal/export?format=xlsx&school_year_id=${context.schoolYearId}`).set(staffHeaders)).status).toBe(200);
  });

  it('recouvrement : recherche et filtre de statut côté serveur sur les élèves d’une classe', async () => {
    const context = await createFinanceContext(`recovery-search-${Date.now()}`);
    const payment = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId, schoolYearId: context.schoolYearId, amount: 20_000, method: 'cash',
    });
    expect(payment.status).toBe(201);
    const recalculation = await request().post(`/api/v1/finance/recalculate?school_year_id=${context.schoolYearId}`).set(context.headers);
    expect(recalculation.status, JSON.stringify(recalculation.body)).toBe(200);

    const base = `/api/v1/finance/recovery/class-students?school_year_id=${context.schoolYearId}&class_id=${context.classId}`;
    const byName = await request().get(`${base}&search=awa`).set(context.headers);
    expect(byName.status, JSON.stringify(byName.body)).toBe(200);
    expect(byName.body.students).toHaveLength(1);
    expect(byName.body.pagination.total).toBe(1);
    const byMatricule = await request().get(`${base}&search=${encodeURIComponent(context.matricule.toLowerCase())}`).set(context.headers);
    expect(byMatricule.body.students).toHaveLength(1);
    const none = await request().get(`${base}&search=zzz-inconnu`).set(context.headers);
    expect(none.body.students).toHaveLength(0);
    expect(none.body.counts.all).toBe(1);
    const wildcard = await request().get(`${base}&search=${encodeURIComponent('%')}`).set(context.headers);
    expect(wildcard.body.students).toHaveLength(0);

    const late = await request().get(`${base}&status=late`).set(context.headers);
    expect(late.body.students).toHaveLength(1);
    expect(late.body.counts).toEqual({ all: 1, late: 1, upToDate: 0 });
    const upToDate = await request().get(`${base}&status=up_to_date`).set(context.headers);
    expect(upToDate.body.students).toHaveLength(0);
    expect((await request().get(`${base}&status=inconnu`).set(context.headers)).status).toBe(400);
  });
});
