import { beforeAll, describe, expect, it } from 'vitest';

import { getAuthHeaders, queryPublic, queryTenant, request, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

type IdRow = { id: string };

const suffix = String(Date.now());

let sharedYearId: string | undefined;

/** Une seule année active (libellé unique) pour tout le fichier. */
const ensureActiveYear = async (): Promise<string> => {
  if (sharedYearId) return sharedYearId;
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status='closed' WHERE status='active'`);
  const years = await queryTenant<IdRow>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, '2111-09-01', '2112-06-30', '2112-05-01', 'active') RETURNING id::text`,
    [`pea-${suffix}`]
  );
  sharedYearId = years[0]!.id;
  return sharedYearId;
};

/** Niveau + classe, plan 300 000 FCFA (inscription 100 000) et un élève dont l'inscription attend la caisse. */
const createPendingStudent = async (label: string) => {
  const schoolYearId = await ensureActiveYear();
  const levels = await queryTenant<IdRow>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, 99960, false) RETURNING id::text`,
    [`PEA level ${suffix}-${label}`]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('tuition_plans')} (level_id, school_year_id, total_amount, registration_amount)
     VALUES ($1::uuid, $2::uuid, 300000, 100000)`,
    [levels[0]!.id, schoolYearId]
  );
  const classes = await queryTenant<IdRow>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
     VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id::text`,
    [`PEA class ${label}`, levels[0]!.id, schoolYearId]
  );
  const students = await queryTenant<IdRow>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
     VALUES ($1::uuid, 'Attente', $2, $3) RETURNING id::text`,
    [classes[0]!.id, `Caisse${label}`, `PEA-${suffix}-${label}`]
  );
  const enrollments = await queryTenant<IdRow>(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'pending_cashier') RETURNING id::text`,
    [students[0]!.id, classes[0]!.id, schoolYearId]
  );
  return { schoolYearId, studentId: students[0]!.id, enrollmentId: enrollments[0]!.id };
};

describe('remise et échéancier avant la caisse (inscription en attente)', () => {
  beforeAll(async () => {
    // Les routes d'inscription lisent l'école dans public.tenants (Alertes Parents) : même amorçage que enrollments.routes.
    await queryPublic(`INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
      VALUES ('PEA test', $1, $2, 'pro', 'active', 50, true)
      ON CONFLICT (schema_name) DO NOTHING`, [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME]);
  });

  it('liste l’élève en attente, accorde la remise avec un minimum personnalisé et le fait respecter à la caisse', async () => {
    const director = await getAuthHeaders('director');
    const { schoolYearId, studentId, enrollmentId } = await createPendingStudent('A');

    // Sélecteur Finance : l'élève n'apparaît qu'avec l'option explicite.
    const search = `/api/v1/students/financial-profiles?school_year_id=${schoolYearId}&search=CaisseA&limit=10`;
    const without = await request().get(search).set(director);
    expect(without.status).toBe(200);
    expect(without.body.data.some((row: { id: string }) => row.id === studentId)).toBe(false);
    const withPending = await request().get(`${search}&include_pending_enrollments=true`).set(director);
    expect(withPending.status).toBe(200);
    expect(withPending.body.data.find((row: { id: string }) => row.id === studentId)).toMatchObject({ pendingEnrollment: true });

    // Minimum du plan avant accord : première échéance (100 000).
    const before = await request().get(`/api/v1/enrollments/${enrollmentId}/payment-summary`).set(director);
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ minimumToConfirm: 100000, customMinimumAmount: null, amountDue: 300000 });

    // Un minimum supérieur au reste dû après remise est refusé, sans rien écrire.
    const tooHigh = await request().post('/api/v1/tuition/overrides').set(director).send({
      studentId, schoolYearId, discountAmount: 100000, enrollmentMinimumAmount: 200001, reason: 'Famille nombreuse',
    });
    expect(tooHigh.status).toBe(400);
    expect(tooHigh.body.code).toBe('ENROLLMENT_MINIMUM_EXCEEDS_DUE');
    const noOverride = await queryTenant(`SELECT id FROM ${tenantTable('student_tuition_overrides')} WHERE student_id=$1::uuid`, [studentId]);
    expect(noOverride).toHaveLength(0);

    // Remise 100 000 + minimum personnalisé 20 000 (inférieur à celui du plan).
    const granted = await request().post('/api/v1/tuition/overrides').set(director).send({
      studentId, schoolYearId, discountAmount: 100000, enrollmentMinimumAmount: 20000, reason: 'Famille nombreuse',
    });
    expect(granted.status).toBe(201);

    const after = await request().get(`/api/v1/enrollments/${enrollmentId}/payment-summary`).set(director);
    expect(after.body).toMatchObject({ minimumToConfirm: 20000, customMinimumAmount: 20000, amountDue: 200000 });

    // Le registre des accords montre l'accord de l'élève encore en attente de caisse.
    const register = await request().get(`/api/v1/finance/agreements?school_year_id=${schoolYearId}&kind=overrides&status=all&search=CaisseA`).set(director);
    expect(register.status).toBe(200);
    expect(register.body.entries.find((entry: { student_id: string }) => entry.student_id === studentId)).toMatchObject({ enrollment_status: 'pending_cashier' });

    // Caisse : en dessous du minimum personnalisé → refus serveur (même sans alertes parents) ; au minimum → confirmé.
    const below = await request().post(`/api/v1/enrollments/${enrollmentId}/confirm-payment`).set(director)
      .send({ amount: 19999, method: 'cash', schoolReceiptReference: `RC-PEA-${suffix}-1` });
    expect(below.status).toBe(400);
    expect(below.body.code).toBe('ENROLLMENT_PAYMENT_BELOW_MINIMUM');
    const exact = await request().post(`/api/v1/enrollments/${enrollmentId}/confirm-payment`).set(director)
      .send({ amount: 20000, method: 'cash', schoolReceiptReference: `RC-PEA-${suffix}-2` });
    expect(exact.status).toBe(200);
    expect(exact.body.enrollment).toMatchObject({ status: 'confirmed' });

    // Une fois confirmée, l'inscription n'accepte plus de minimum ; la remise reste active et le dû est celui attendu.
    const late = await request().put(`/api/v1/tuition/overrides/${studentId}`).set(director).send({
      studentId, schoolYearId, discountAmount: 100000, enrollmentMinimumAmount: 5000, reason: 'Trop tard',
    });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('ENROLLMENT_MINIMUM_NOT_APPLICABLE');
    const status = await request().get(`/api/v1/students/${studentId}/financial-status?school_year_id=${schoolYearId}`).set(director);
    expect(status.status).toBe(200);
    expect(status.body.financialStatus).toMatchObject({ totalDue: 200000, remainingDue: 180000, confirmedPaid: 20000 });
  });

  it('le minimum du plan reste exigé côté serveur sans accord (plus seulement avec Alertes Parents)', async () => {
    const director = await getAuthHeaders('director');
    const { enrollmentId } = await createPendingStudent('B');
    const below = await request().post(`/api/v1/enrollments/${enrollmentId}/confirm-payment`).set(director)
      .send({ amount: 99999, method: 'cash', schoolReceiptReference: `RC-PEA-${suffix}-3` });
    expect(below.status).toBe(400);
    expect(below.body.code).toBe('ENROLLMENT_PAYMENT_BELOW_MINIMUM');
  });

  it('un échéancier négocié peut être créé pour une inscription en attente, avec son minimum personnalisé', async () => {
    const director = await getAuthHeaders('director');
    const { schoolYearId, studentId, enrollmentId } = await createPendingStudent('C');
    const saved = await request().put(`/api/v1/tuition/student-schedules/${studentId}`).set(director).send({
      schoolYearId,
      reason: 'Paiement en trois fois',
      enrollmentMinimumAmount: 50000,
      installments: [
        { dueDate: '2111-10-15', amount: 100000 },
        { dueDate: '2111-12-15', amount: 100000 },
        { dueDate: '2112-02-15', amount: 100000 },
      ],
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ totalTuitionAmount: 300000, confirmedPaid: 0, remainingToPlan: 300000 });
    const summary = await request().get(`/api/v1/enrollments/${enrollmentId}/payment-summary`).set(director);
    expect(summary.body).toMatchObject({ minimumToConfirm: 50000, customMinimumAmount: 50000 });

    // Retour au minimum du plan : null efface le minimum personnalisé.
    const cleared = await request().put(`/api/v1/tuition/student-schedules/${studentId}`).set(director).send({
      schoolYearId,
      reason: 'Retour au minimum du plan',
      enrollmentMinimumAmount: null,
      installments: [
        { dueDate: '2111-10-15', amount: 150000 },
        { dueDate: '2112-02-15', amount: 150000 },
      ],
    });
    expect(cleared.status).toBe(200);
    const reset = await request().get(`/api/v1/enrollments/${enrollmentId}/payment-summary`).set(director);
    expect(reset.body).toMatchObject({ minimumToConfirm: 100000, customMinimumAmount: null });
  });

  it('refuse toujours une remise pour un élève sans inscription (ni confirmée ni en attente)', async () => {
    const director = await getAuthHeaders('director');
    const { schoolYearId, studentId, enrollmentId } = await createPendingStudent('D');
    await queryTenant(`UPDATE ${tenantTable('enrollments')} SET status='blocked_unpaid' WHERE id=$1::uuid`, [enrollmentId]);
    const refused = await request().post('/api/v1/tuition/overrides').set(director).send({
      studentId, schoolYearId, discountAmount: 10000, reason: 'Sans inscription valide',
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('CONFIRMED_ENROLLMENT_REQUIRED');
  });
});
