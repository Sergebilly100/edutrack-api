/**
 * Audit T7b (archives/audit-prod/features/attendance.md) - parcours pointage prof.
 *
 * F-T7-01 : la fin de cours (check-out) réécrit `validation_status`. Elle ne doit
 * ni effacer une décision du directeur, ni sortir de la revue un pointage
 * synchronisé tardivement (règle F-T2-01).
 */
import { describe, expect, it } from 'vitest';

import { TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryTenant, request, tenantTable } from './setup.js';

const daysAgo = (days: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
};

const readValidation = async (teacherId: string, scheduleId: string, date: string) => {
  const [row] = await queryTenant<{ validation_status: string; checked_out_at: string | null }>(
    `SELECT validation_status::text, checked_out_at::text
     FROM ${tenantTable('attendances_teacher')}
     WHERE teacher_id = $1::uuid AND schedule_id = $2::uuid AND date = $3::date`,
    [teacherId, scheduleId, date]
  );
  return row;
};

describe('F-T7-01 - la fin de cours ne doit pas réécrire la décision de validation', () => {
  it('un pointage synchronisé tardivement reste « à revoir » après la fin de cours', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');
    const date = daysAgo(2);

    const checkIn = await request()
      .post('/api/v1/attendance/check-in')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date });
    expect(checkIn.status).toBe(200);
    expect((await readValidation(context.teacherId, context.scheduleId, date))?.validation_status).toBe('pending');

    const checkOut = await request()
      .post('/api/v1/attendance/check-out')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date });
    expect(checkOut.status).toBe(200);

    expect((await readValidation(context.teacherId, context.scheduleId, date))?.validation_status).toBe('pending');
  });

  it('une présence rejetée par le directeur reste rejetée après la fin de cours', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');
    const date = daysAgo(4);

    const checkIn = await request()
      .post('/api/v1/attendance/check-in')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date });
    expect(checkIn.status).toBe(200);

    await queryTenant(
      `UPDATE ${tenantTable('attendances_teacher')}
       SET validation_status = 'rejected', validated_at = NOW(), validation_reason = 'Audit T7 : cours non donné'
       WHERE teacher_id = $1::uuid AND schedule_id = $2::uuid AND date = $3::date`,
      [context.teacherId, context.scheduleId, date]
    );

    await request()
      .post('/api/v1/attendance/check-out')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date });

    expect((await readValidation(context.teacherId, context.scheduleId, date))?.validation_status).toBe('rejected');
  });
});

// Élève inscrit (confirmé) dans la classe du créneau de test.
const enrollStudentInSeedClass = async (suffix: string) => {
  const context = getSeedContext();
  const director = await getAuthHeaders('director');
  const [schedule] = await queryTenant<{ class_id: string }>(
    `SELECT class_id FROM ${tenantTable('schedules')} WHERE id = $1::uuid`,
    [context.scheduleId]
  );
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, status)
     VALUES ($1, $2, $3, 'active') RETURNING id`,
    [`t7-${suffix}`, daysAgo(60), daysAgo(-240)]
  );
  await queryTenant(
    `UPDATE ${tenantTable('classes')} SET school_year_id = $1::uuid WHERE id = $2::uuid`,
    [year!.id, schedule!.class_id]
  );
  const created = await request()
    .post('/api/v1/students')
    .set(director)
    .send({ class_id: schedule!.class_id, first_name: 'Awa', last_name: `Appel${suffix}`, parent_phone: '2250700002222' });
  expect(created.status).toBe(201);
  const studentId = created.body.data.id as string;
  await queryTenant(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'new_registration', 'confirmed')`,
    [studentId, schedule!.class_id, year!.id]
  );
  return studentId;
};

describe('F-T7-02 - l\'appel du professeur ne doit pas effacer une absence justifiée', () => {
  // Décision Serge (Q-T10-2) : appel au plus tard 15 min après la fin du cours ; sinon non fait.
  it('refuse un appel envoyé en ligne le lendemain du cours (hors des 15 min)', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');
    const response = await request()
      .post('/api/v1/attendance/students/bulk')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date: daysAgo(1), absent_student_ids: [] });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('ROLLCALL_WINDOW_CLOSED');
  });

  it('un élève excusé reste excusé quand le professeur renvoie l\'appel', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');
    const studentId = await enrollStudentInSeedClass(`ex${Date.now()}`);
    const date = daysAgo(1);
    // Q-T10-2 : appel au plus tard 15 min après la fin du cours. L'appel d'hier est déclaré fait
    // 5 min après la fin (appel hors ligne synchronisé ensuite).
    const [slot] = await queryTenant<{ end_time: string }>(
      `SELECT ts.end_time::text AS end_time FROM ${tenantTable('schedules')} s
       JOIN ${tenantTable('time_slots')} ts ON ts.id = s.time_slot_id WHERE s.id = $1::uuid`, [context.scheduleId]
    );
    const doneAt = new Date(new Date(`${date}T${slot!.end_time}Z`).getTime() + 5 * 60_000).toISOString();
    const mark = (ids: string[]) => request()
      .post('/api/v1/attendance/students/bulk')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date, absent_student_ids: ids, client_timestamp: doneAt });

    expect((await mark([studentId])).status).toBe(200);
    // La vie scolaire justifie l'absence (même effet que la route d'excuse).
    await queryTenant(
      `UPDATE ${tenantTable('attendances_student')}
       SET status = 'excused', excuse_reason = 'Certificat médical', excused_at = NOW()
       WHERE student_id = $1::uuid AND schedule_id = $2::uuid AND date = $3::date`,
      [studentId, context.scheduleId, date]
    );

    // Le professeur rouvre l'appel pour corriger un autre élève et le renvoie.
    expect((await mark([studentId])).status).toBe(200);

    const [row] = await queryTenant<{ status: string }>(
      `SELECT status::text FROM ${tenantTable('attendances_student')}
       WHERE student_id = $1::uuid AND schedule_id = $2::uuid AND date = $3::date`,
      [studentId, context.scheduleId, date]
    );
    expect(row?.status).toBe('excused');
  });
});

describe('F-T7-04 - le contrôle de conflit d\'EDT doit couvrir toute la durée du nouveau cours', () => {
  it('un cours hebdomadaire créé aujourd\'hui voit le cours ponctuel déjà prévu la semaine prochaine dans la même salle', async () => {
    const context = getSeedContext();
    const [seed] = await queryTenant<{
      schedule_period_id: string; teacher_id: string; class_id: string; time_slot_id: string; day_of_week: number;
    }>(
      `SELECT schedule_period_id, teacher_id, class_id, time_slot_id, day_of_week
       FROM ${tenantTable('schedules')} WHERE id = $1::uuid`,
      [context.scheduleId]
    );
    const suffix = `${Date.now()}`;
    const [room] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('rooms')} (name, qr_token) VALUES ($1, $2) RETURNING id`,
      [`Salle T7 ${suffix}`, `t7${suffix}`.padEnd(64, '0')]
    );
    // Prochaine occurrence du jour du créneau, au moins 7 jours plus tard.
    const occurrence = new Date();
    occurrence.setUTCDate(occurrence.getUTCDate() + 7);
    while (((occurrence.getUTCDay() + 6) % 7) + 1 !== seed!.day_of_week) {
      occurrence.setUTCDate(occurrence.getUTCDate() + 1);
    }
    const oneShotDate = occurrence.toISOString().slice(0, 10);
    const nextDay = new Date(occurrence);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);

    await queryTenant(`ALTER TABLE ${tenantTable('schedules')} DISABLE TRIGGER validate_schedule_subject_scope`);
    try {
      await queryTenant(
        `INSERT INTO ${tenantTable('schedules')}
           (schedule_period_id, teacher_id, class_id, room_id, time_slot_id, day_of_week, subject, is_active, start_date, end_date)
         VALUES ($1, $2, $3, $4, $5, $6, 'Rattrapage', true, $7::date, $8::date)`,
        [seed!.schedule_period_id, seed!.teacher_id, seed!.class_id, room!.id, seed!.time_slot_id,
          seed!.day_of_week, oneShotDate, nextDay.toISOString().slice(0, 10)]
      );
    } finally {
      await queryTenant(`ALTER TABLE ${tenantTable('schedules')} ENABLE TRIGGER validate_schedule_subject_scope`);
    }

    // Client dédié : n'emprunte pas de connexion au pool de l'application testée.
    const { Client } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { findScheduleConflicts } = await import('../../src/modules/schedule/schedule.repository.js');
    const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
    await client.connect();
    await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
    const conflicts = await findScheduleConflicts(drizzle(client) as never, {
      schedulePeriodId: seed!.schedule_period_id,
      teacherId: '00000000-0000-4000-8000-000000000001',
      classId: '00000000-0000-4000-8000-000000000002',
      roomId: room!.id,
      timeSlotId: seed!.time_slot_id,
      dayOfWeek: seed!.day_of_week,
      subject: 'Physique',
      subjectId: '00000000-0000-4000-8000-000000000003',
      startDate: daysAgo(0),
      isActive: true,
      referenceDate: daysAgo(0),
    } as never).finally(() => client.end());

    expect(conflicts.roomConflict).toBe(true);
  });
});

describe('F-T7-04 - un cours ponctuel peut remplacer une occurrence annulée', () => {
  it('pas de conflit avec un cours récurrent masqué par une exception ce jour-là', async () => {
    const context = getSeedContext();
    const [seed] = await queryTenant<{
      schedule_period_id: string; room_id: string; time_slot_id: string; day_of_week: number;
    }>(
      `SELECT schedule_period_id, room_id, time_slot_id, day_of_week
       FROM ${tenantTable('schedules')} WHERE id = $1::uuid`,
      [context.scheduleId]
    );
    // Prochaine occurrence du créneau (dans la période de test, ± 7 jours).
    const occurrence = new Date();
    occurrence.setUTCDate(occurrence.getUTCDate() + 1);
    while (((occurrence.getUTCDay() + 6) % 7) + 1 !== seed!.day_of_week) {
      occurrence.setUTCDate(occurrence.getUTCDate() + 1);
    }
    const date = occurrence.toISOString().slice(0, 10);
    const next = new Date(occurrence);
    next.setUTCDate(next.getUTCDate() + 1);

    const { Client } = await import('pg');
    const { drizzle } = await import('drizzle-orm/node-postgres');
    const { findScheduleConflicts } = await import('../../src/modules/schedule/schedule.repository.js');
    const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
    await client.connect();
    try {
      await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
      const oneShotInSeedRoom = () => findScheduleConflicts(drizzle(client) as never, {
        schedulePeriodId: seed!.schedule_period_id,
        teacherId: '00000000-0000-4000-8000-000000000011',
        classId: '00000000-0000-4000-8000-000000000012',
        roomId: seed!.room_id,
        timeSlotId: seed!.time_slot_id,
        dayOfWeek: seed!.day_of_week,
        subject: 'Rattrapage',
        subjectId: '00000000-0000-4000-8000-000000000013',
        startDate: date,
        endDate: next.toISOString().slice(0, 10),
        referenceDate: date,
      } as never);

      expect((await oneShotInSeedRoom()).roomConflict).toBe(true);
      await client.query(
        'INSERT INTO schedule_exceptions (schedule_id, exception_date) VALUES ($1::uuid, $2::date)',
        [context.scheduleId, date]
      );
      expect((await oneShotInSeedRoom()).roomConflict).toBe(false);
    } finally {
      await client.query('DELETE FROM schedule_exceptions WHERE schedule_id = $1::uuid', [context.scheduleId]);
      await client.end();
    }
  });
});

describe('F-T7-05 - pas de pointage sur un créneau qui n\'a pas lieu ce jour-là', () => {
  it('refuse un check-in sur une occurrence annulée (exception) du créneau', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');
    const today = daysAgo(0);
    await queryTenant(
      `INSERT INTO ${tenantTable('schedule_exceptions')} (schedule_id, exception_date) VALUES ($1::uuid, $2::date)`,
      [context.scheduleId, today]
    );
    try {
      const response = await request()
        .post('/api/v1/attendance/check-in')
        .set(teacher)
        .send({ schedule_id: context.scheduleId, date: today });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('SCHEDULE_NOT_ON_DATE');
    } finally {
      await queryTenant(`DELETE FROM ${tenantTable('schedule_exceptions')} WHERE schedule_id = $1::uuid`, [context.scheduleId]);
    }
  });

  it('refuse un check-in sur un créneau désactivé', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');
    // Créneau historique du harness (sans matière officielle) : trigger suspendu le temps de basculer.
    const setActive = async (active: boolean) => {
      await queryTenant(`ALTER TABLE ${tenantTable('schedules')} DISABLE TRIGGER validate_schedule_subject_scope`);
      try {
        await queryTenant(`UPDATE ${tenantTable('schedules')} SET is_active = $2 WHERE id = $1::uuid`, [context.scheduleId, active]);
      } finally {
        await queryTenant(`ALTER TABLE ${tenantTable('schedules')} ENABLE TRIGGER validate_schedule_subject_scope`);
      }
    };
    await setActive(false);
    try {
      const response = await request()
        .post('/api/v1/attendance/check-in')
        .set(teacher)
        .send({ schedule_id: context.scheduleId, date: daysAgo(1) });
      expect(response.status).not.toBe(200);
    } finally {
      await setActive(true);
    }
  });
});

describe('F-T7-03 - l\'appel ne doit pas être saisi pour un cours futur', () => {
  it('refuse un appel daté de la semaine prochaine', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');
    const studentId = await enrollStudentInSeedClass(`fu${Date.now()}`);
    const response = await request()
      .post('/api/v1/attendance/students/bulk')
      .set(teacher)
      .send({ schedule_id: context.scheduleId, date: daysAgo(-7), absent_student_ids: [studentId] });
    expect(response.status).toBe(400);
  });
});
