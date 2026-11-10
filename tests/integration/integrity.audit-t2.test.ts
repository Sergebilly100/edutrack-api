/**
 * Audit T2 (archives/audit-prod/02-integrity.md) - intégrité, concurrence, idempotence.
 *
 * Écrits rouges pendant l'audit (preuve des failles), ils protègent désormais
 * les correctifs F-T2-01, F-T2-02 et F-T2-04. F-T2-03 est un garde-fou.
 */
import { describe, expect, it } from 'vitest';

import { getAuthHeaders, getSeedContext, queryTenant, request, tenantTable } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

// Même montage que finance.routes.test.ts : élève inscrit avec 100 000 FCFA dus.
const createStudentWithDebt = async (suffix: string) => {
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
    [`t2-${suffix}`, isoDate(-90), isoDate(270), isoDate(180)]
  );
  const [level] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
    [`t2-level-${suffix}`, 20_000 + Math.floor(Math.random() * 10_000)]
  );
  const [klass] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
     VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
    [`t2-class-${suffix}`, level!.id, year!.id]
  );
  const [student] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
     VALUES ($1::uuid, 'Awa', 'Caisse', $2) RETURNING id`,
    [klass!.id, `T2-${suffix}`]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1, $2, $3, 'new_registration', 'confirmed')`,
    [student!.id, klass!.id, year!.id]
  );
  const headers = await getAuthHeaders('director');
  const plan = await request()
    .put(`/api/v1/tuition-plans/levels/${level!.id}`)
    .set(headers)
    .send({
      totalAmount: 100_000,
      schoolYearId: year!.id,
      currency: 'FCFA',
      scheduleSteps: [{ dueDate: isoDate(-1), cumulativeAmountExpected: 60_000 }],
    });
  expect(plan.status).toBe(200);
  return { headers, studentId: student!.id, schoolYearId: year!.id };
};

const daysAgo = (days: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
};

const slotStartOf = async (scheduleId: string): Promise<string> => {
  const [row] = await queryTenant<{ start_time: string }>(
    `SELECT ts.start_time::text AS start_time
     FROM ${tenantTable('schedules')} s
     JOIN ${tenantTable('time_slots')} ts ON ts.id = s.time_slot_id
     WHERE s.id = $1::uuid`,
    [scheduleId]
  );
  return row!.start_time.slice(0, 8);
};

describe('F-T2-01 - un pointage ne doit pas pouvoir être antidaté par le téléphone', () => {
  it('un pointage envoyé aujourd\'hui pour un cours d\'il y a 3 jours n\'est pas validé automatiquement « présent »', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');
    const date = daysAgo(3);
    const start = await slotStartOf(context.scheduleId);

    // Le prof n'est jamais venu ; 3 jours plus tard il envoie un pointage
    // en déclarant l'heure exacte du début de cours.
    const response = await request()
      .post('/api/v1/attendance/check-in')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date, client_timestamp: `${date}T${start}.000Z` });

    const [row] = await queryTenant<{ status: string; validation_status: string }>(
      `SELECT status::text, validation_status::text
       FROM ${tenantTable('attendances_teacher')}
       WHERE teacher_id = $1::uuid AND schedule_id = $2::uuid AND date = $3::date`,
      [context.teacherId, context.scheduleId, date]
    );
    const autoValidatedPresent = response.status === 200
      && row?.status === 'present'
      && row?.validation_status === 'not_required';
    expect(autoValidatedPresent).toBe(false);
    expect(row?.validation_status).toBe('pending');

    // Le directeur le voit dans « Présences suspectes » avec le motif.
    const director = await getAuthHeaders('director');
    const pending = await request().get('/api/v1/validations/pending').set(director);
    expect(pending.status).toBe(200);
    const item = [...pending.body.gps_suspicious, ...pending.body.short_hours]
      .find((entry: { date: string; teacherId: string }) => entry.date === date && entry.teacherId === context.teacherId);
    expect(item?.kinds).toContain('late_sync');
    expect(item?.syncedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  });

  it('refuse un pointage au-delà de 7 jours après le cours', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');
    const response = await request()
      .post('/api/v1/attendance/check-in')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date: daysAgo(9) });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('ATTENDANCE_SYNC_WINDOW_EXPIRED');
  });

  it('refuse un pointage pour une date future', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');
    const response = await request()
      .post('/api/v1/attendance/check-in')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date: daysAgo(-2) });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('ATTENDANCE_DATE_IN_FUTURE');
  });
});

describe('F-T2-02 - un nouveau pointage ne doit pas écraser une décision du directeur', () => {
  it('une présence rejetée reste rejetée après un nouveau check-in du professeur', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');
    const date = daysAgo(5);

    const first = await request()
      .post('/api/v1/attendance/check-in')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date });
    expect(first.status).toBe(200);

    await queryTenant(
      `UPDATE ${tenantTable('attendances_teacher')}
       SET validation_status = 'rejected', validated_at = NOW(), validation_reason = 'Audit T2 : cours non donné'
       WHERE teacher_id = $1::uuid AND schedule_id = $2::uuid AND date = $3::date`,
      [context.teacherId, context.scheduleId, date]
    );

    await request()
      .post('/api/v1/attendance/check-in')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date });

    const [row] = await queryTenant<{ validation_status: string }>(
      `SELECT validation_status::text
       FROM ${tenantTable('attendances_teacher')}
       WHERE teacher_id = $1::uuid AND schedule_id = $2::uuid AND date = $3::date`,
      [context.teacherId, context.scheduleId, date]
    );
    expect(row?.validation_status).toBe('rejected');
  });
});

describe('F-T2-03 - un salaire de permanent ne doit être payé qu\'une fois', () => {
  it('deux clics simultanés sur « payé » ne créent qu\'un seul paiement', async () => {
    const director = await getAuthHeaders('director');
    const suffix = Date.now();
    const [user] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('users')} (role, name, email, password_hash, is_active)
       VALUES ('teacher', 'Permanent T2', $1, 'hash', true) RETURNING id`,
      [`permanent.t2.${suffix}@edutrack.local`]
    );
    const [teacherRow] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('teachers')} (user_id, username, type, subjects, hourly_rate, monthly_salary)
       VALUES ($1::uuid, $2, 'permanent', ARRAY['Français']::text[], NULL, 350000) RETURNING id`,
      [user!.id, `permanent_t2_${suffix}`]
    );
    const [record] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('salary_records')}
         (teacher_id, period_month, hours_planned, hours_done, hourly_rate, total_fcfa, status)
       VALUES ($1::uuid, '2079-01-01', 0, 0, 0, 350000, 'pending') RETURNING id`,
      [teacherRow!.id]
    );

    const pay = () => request()
      .patch(`/api/v1/billing/salary/${record!.id}/status`)
      .set(director)
      .send({ status: 'paid', notes: 'Audit T2 double clic' });
    // Garde-fou de non-régression : la fenêtre de course (lecture du cumul puis
    // insertion, sans verrou) n'a pas été reproduite en local avec 10 requêtes
    // simultanées ; elle reste ouverte par conception (voir F-T2-03).
    const responses = await Promise.all(Array.from({ length: 10 }, () => pay()));

    const [payments] = await queryTenant<{ count: number; total: number }>(
      `SELECT COUNT(*)::int AS count, COALESCE(SUM(amount_fcfa), 0)::int AS total
       FROM ${tenantTable('salary_payments')} WHERE salary_record_id = $1::uuid`,
      [record!.id]
    );
    expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
    expect(payments).toEqual({ count: 1, total: 350000 });
  });
});

describe('F-T2-04 - la caisse ne doit pas encaisser plus que le reste dû', () => {
  it('refuse un paiement supérieur au reste à payer', async () => {
    const context = await createStudentWithDebt(`over-${Date.now()}`);
    const response = await request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId, schoolYearId: context.schoolYearId, amount: 250_000, method: 'cash',
    });
    expect(response.status).toBe(400);
  });

  it('deux encaissements simultanés du solde complet n\'en acceptent qu\'un', async () => {
    const context = await createStudentWithDebt(`race-${Date.now()}`);
    const pay = () => request().post('/api/v1/payments').set(context.headers).send({
      studentId: context.studentId, schoolYearId: context.schoolYearId, amount: 100_000, method: 'cash',
    });
    await Promise.all([pay(), pay()]);
    const [paid] = await queryTenant<{ total: number }>(
      `SELECT COALESCE(SUM(amount), 0)::int AS total FROM ${tenantTable('payments')}
       WHERE student_id = $1::uuid AND school_year_id = $2::uuid AND status = 'confirmed'`,
      [context.studentId, context.schoolYearId]
    );
    expect(paid!.total).toBeLessThanOrEqual(100_000);
  });
});
