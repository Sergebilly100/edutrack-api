/**
 * Audit T7c (archives/audit-prod/features/validations-salaries.md).
 *
 * Trois recalculs écrivent `salary_records` (paie, validations, écouteur
 * salaries après check-out/paiement) avec des règles différentes. Ces tests
 * fixent les invariants attendus de tous les recalculs :
 * - F-T7-13 : un recalcul ne repasse jamais une fiche soldée en « à payer » ;
 * - F-T7-14 : des heures en attente de revue ne sont jamais payables.
 */
import { describe, expect, it } from 'vitest';

import { TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryTenant, request, tenantTable } from './setup.js';

// Service des salaires exécuté sur un client dédié (pas sur le pool de l'app).
const recalculateWithSalariesService = async (teacherId: string, month: string) => {
  const { Client } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const { SalariesService } = await import('../../src/modules/salaries/salaries.service.js');
  const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
  await client.connect();
  try {
    await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
    await new SalariesService(drizzle(client) as never).recalculateForTeacherMonth({ teacherId, month });
  } finally {
    await client.end();
  }
};

const readRecord = async (recordId: string) => {
  const [row] = await queryTenant<{ status: string; hours_done: string; total_fcfa: number }>(
    `SELECT status::text, hours_done::text, total_fcfa FROM ${tenantTable('salary_records')} WHERE id = $1::uuid`,
    [recordId]
  );
  return row!;
};

const insertAttendance = async (input: {
  teacherId: string; scheduleId: string; date: string; validation: string; validatedHours?: number | null;
}) => {
  const [row] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('attendances_teacher')}
       (teacher_id, schedule_id, date, status, checked_in_at, validation_status, validated_hours, room_mismatch, qr_alert_sent)
     VALUES ($1::uuid, $2::uuid, $3::date, 'present', $3::date + time '08:00', $4::attendance_validation_status, $5::numeric, false, false)
     RETURNING id`,
    [input.teacherId, input.scheduleId, input.date, input.validation, input.validatedHours ?? null]
  );
  return row!.id;
};

describe('F-T7-13 - un recalcul ne doit pas repasser un salaire payé en « à payer »', () => {
  it('permanent payé : le recalcul déclenché après le paiement le laisse « payé »', async () => {
    const director = await getAuthHeaders('director');
    const suffix = Date.now();
    const [user] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('users')} (role, name, email, password_hash, is_active)
       VALUES ('teacher', 'Permanent T7', $1, 'hash', true) RETURNING id`,
      [`permanent.t7.${suffix}@edutrack.local`]
    );
    const [teacher] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('teachers')} (user_id, username, type, subjects, hourly_rate, monthly_salary)
       VALUES ($1::uuid, $2, 'permanent', ARRAY['Français']::text[], NULL, 350000) RETURNING id`,
      [user!.id, `permanent_t7_${suffix}`]
    );
    const [record] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('salary_records')}
         (teacher_id, period_month, hours_planned, hours_done, hourly_rate, total_fcfa, status)
       VALUES ($1::uuid, '2079-02-01', 20, 0, 0, 350000, 'pending') RETURNING id`,
      [teacher!.id]
    );

    const pay = await request()
      .patch(`/api/v1/billing/salary/${record!.id}/status`)
      .set(director)
      .send({ status: 'paid', notes: 'Audit T7c' });
    expect(pay.status).toBe(200);
    expect((await readRecord(record!.id)).status).toBe('paid');

    // Ce que fait l'écouteur `salary.payment_recorded` juste après le paiement.
    await recalculateWithSalariesService(teacher!.id, '2079-02');

    expect((await readRecord(record!.id)).status).toBe('paid');
  });

  it('vacataire soldé : rejeter une autre séance du mois ne le repasse pas « à payer »', async () => {
    const context = getSeedContext();
    const director = await getAuthHeaders('director');
    await insertAttendance({
      teacherId: context.teacherId, scheduleId: context.scheduleId,
      date: '2079-04-07', validation: 'approved', validatedHours: 1,
    });
    const underReview = await insertAttendance({
      teacherId: context.teacherId, scheduleId: context.scheduleId,
      date: '2079-04-14', validation: 'pending',
    });
    const [record] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('salary_records')}
         (teacher_id, period_month, hours_planned, hours_done, hourly_rate, total_fcfa, status)
       VALUES ($1::uuid, '2079-04-01', 2, 1, 5000, 5000, 'pending') RETURNING id`,
      [context.teacherId]
    );

    const pay = await request()
      .patch(`/api/v1/billing/salary/${record!.id}/status`)
      .set(director)
      .send({ status: 'paid', hoursToPay: 1, notes: 'Audit T7c' });
    expect(pay.status).toBe(200);
    expect((await readRecord(record!.id)).status).toBe('paid');

    const reject = await request()
      .patch(`/api/v1/validations/${underReview}/reject`)
      .set(director)
      .send({ reason: 'Cours non donné' });
    expect(reject.status).toBe(200);

    expect((await readRecord(record!.id)).status).toBe('paid');
  });
});

describe('F-T7-14 - des heures en attente de revue ne sont jamais payables', () => {
  it('le recalcul après check-out ne compte pas une séance en revue', async () => {
    const context = getSeedContext();
    await insertAttendance({
      teacherId: context.teacherId, scheduleId: context.scheduleId,
      date: '2079-05-05', validation: 'pending',
    });
    const [record] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('salary_records')}
         (teacher_id, period_month, hours_planned, hours_done, hourly_rate, total_fcfa, status)
       VALUES ($1::uuid, '2079-05-01', 1, 0, 5000, 0, 'nothing_to_pay') RETURNING id`,
      [context.teacherId]
    );

    // Ce que fait l'écouteur `teacher.checkout_completed`.
    await recalculateWithSalariesService(context.teacherId, '2079-05');

    const after = await readRecord(record!.id);
    expect(Number(after.hours_done)).toBe(0);
    expect(after.total_fcfa).toBe(0);
  });
});

describe('F-T7-15 - un mois payé garde son montant après une révision du salaire', () => {
  it('permanent payé puis augmenté : le recalcul du mois ne change pas le total', async () => {
    const director = await getAuthHeaders('director');
    const suffix = Date.now();
    const [user] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('users')} (role, name, email, password_hash, is_active)
       VALUES ('teacher', 'Permanent T7 bis', $1, 'hash', true) RETURNING id`,
      [`permanent.t7b.${suffix}@edutrack.local`]
    );
    const [teacher] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('teachers')} (user_id, username, type, subjects, hourly_rate, monthly_salary)
       VALUES ($1::uuid, $2, 'permanent', ARRAY['Français']::text[], NULL, 350000) RETURNING id`,
      [user!.id, `permanent_t7b_${suffix}`]
    );
    const [record] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('salary_records')}
         (teacher_id, period_month, hours_planned, hours_done, hourly_rate, total_fcfa, status)
       VALUES ($1::uuid, '2079-06-01', 20, 0, 0, 350000, 'pending') RETURNING id`,
      [teacher!.id]
    );
    const pay = await request()
      .patch(`/api/v1/billing/salary/${record!.id}/status`)
      .set(director)
      .send({ status: 'paid', notes: 'Audit T7c' });
    expect(pay.status).toBe(200);

    await queryTenant(`UPDATE ${tenantTable('teachers')} SET monthly_salary = 400000 WHERE id = $1::uuid`, [teacher!.id]);
    await recalculateWithSalariesService(teacher!.id, '2079-06');

    const after = await readRecord(record!.id);
    expect(after.total_fcfa).toBe(350000);
    expect(after.status).toBe('paid');
  });
});

describe('F-T7-16 - les heures validées ne dépassent pas la durée du cours', () => {
  it('refuse 10 h validées sur une séance d\'une durée inférieure', async () => {
    const context = getSeedContext();
    const director = await getAuthHeaders('director');
    const attendanceId = await insertAttendance({
      teacherId: context.teacherId, scheduleId: context.scheduleId,
      date: '2079-07-07', validation: 'pending',
    });

    const tooMany = await request()
      .patch(`/api/v1/validations/${attendanceId}/approve`)
      .set(director)
      .send({ validated_hours: 10 });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.code).toBe('VALIDATED_HOURS_EXCEED_SLOT');

    const ok = await request()
      .patch(`/api/v1/validations/${attendanceId}/approve`)
      .set(director)
      // Le créneau du harness peut ne durer que quelques minutes en fin de journée.
      .send({ validated_hours: 0.1 });
    expect(ok.status).toBe(200);
  });
});
