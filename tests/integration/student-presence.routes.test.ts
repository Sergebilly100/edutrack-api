import argon2 from 'argon2';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  enableFreeParentPortal,
  getAuthHeaders,
  getSeedContext,
  queryTenant,
  request,
  TEST_SCHEMA_NAME,
} from './setup.js';

/**
 * Présence élève : un taux ne porte que sur les appels faits. Un cours non
 * assuré (professeur absent) n'est jamais compté comme une absence des
 * élèves, ni côté école (tableau de bord, statistiques d'absences) ni côté
 * parent (emploi du temps, taux du mois).
 */
type IdRow = { id: string };

const DAY = '2026-01-01'; // jeudi (ISODOW 4)
const WEEK = '2026-W01';
const PARENT_PHONE = '2250709993333';
const PARENT_PASSWORD = '4242';

let classId = '';
let yearId = '';
let studentIds: string[] = [];

const insertTeacherStatus = async (status: 'present' | 'absent' | 'excused', date = DAY) => {
  const { teacherId, scheduleId } = getSeedContext();
  await queryTenant(
    `INSERT INTO attendances_teacher (teacher_id, schedule_id, date, status) VALUES ($1, $2, $3::date, $4)`,
    [teacherId, scheduleId, date, status]
  );
};

const insertRollcall = async (statuses: Array<'present' | 'absent' | 'excused'>, date = DAY) => {
  const { scheduleId } = getSeedContext();
  for (const [index, status] of statuses.entries()) {
    await queryTenant(
      `INSERT INTO attendances_student (student_id, schedule_id, date, status) VALUES ($1, $2, $3::date, $4)`,
      [studentIds[index], scheduleId, date, status]
    );
  }
};

const dashboardStudentAttendance = async () => {
  const response = await request()
    .get(`/api/v1/dashboard/stats?date=${DAY}&month=2026-01`)
    .set(await getAuthHeaders('director'));
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.studentAttendance;
};

const parentToken = async (): Promise<string> => {
  const response = await request()
    .post('/api/v1/auth/login/parent')
    .set('x-tenant-schema', TEST_SCHEMA_NAME)
    .send({ phone: PARENT_PHONE, password: PARENT_PASSWORD });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.accessToken as string;
};

const parentSlotStatus = async (): Promise<string> => {
  const response = await request()
    .get(`/api/v1/parent/students/${studentIds[0]}/schedule?week=${WEEK}`)
    .set('authorization', `Bearer ${await parentToken()}`);
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  const day = response.body.days.find((item: { day: string }) => item.day === DAY);
  expect(day?.slots).toHaveLength(1);
  return day.slots[0].status as string;
};

describe('présence élève : cours non assuré ≠ absence', () => {
  beforeAll(async () => {
    const { scheduleId } = getSeedContext();
    classId = (await queryTenant<IdRow>('SELECT class_id::text AS id FROM schedules WHERE id = $1', [scheduleId]))[0]!.id;
    await queryTenant(`UPDATE schedule_periods SET valid_from = $2::date, valid_to = $2::date
      WHERE id = (SELECT schedule_period_id FROM schedules WHERE id = $1)`, [scheduleId, DAY]);
    await queryTenant(`UPDATE time_slots SET start_time = '08:00', end_time = '10:00'
      WHERE id = (SELECT time_slot_id FROM schedules WHERE id = $1)`, [scheduleId]);
    await queryTenant('UPDATE schedules SET day_of_week = 4, start_date = NULL, end_date = NULL WHERE id = $1', [scheduleId]);

    yearId = (await queryTenant<IdRow>(`SELECT id::text AS id FROM school_years WHERE status = 'active' LIMIT 1`))[0]?.id
      ?? (await queryTenant<IdRow>(`INSERT INTO school_years (label, start_date, end_date, status)
        VALUES ('Présence', '2025-09-01', '2027-08-31', 'active') RETURNING id::text AS id`))[0]!.id;
    await queryTenant('UPDATE classes SET school_year_id = $1 WHERE id = $2', [yearId, classId]);

    studentIds = (await queryTenant<IdRow>(`INSERT INTO students (class_id, first_name, last_name, parent_phone, is_active)
      VALUES ($1, 'Awa', 'KONE', $2, true), ($1, 'Ali', 'TRAORE', NULL, true), ($1, 'Ines', 'BAMBA', NULL, true)
      RETURNING id::text AS id`, [classId, PARENT_PHONE])).map((row) => row.id);
    for (const studentId of studentIds) {
      await queryTenant(`INSERT INTO enrollments (student_id, class_id, school_year_id, type, status)
        VALUES ($1, $2, $3, 'new_registration', 'confirmed')`, [studentId, classId, yearId]);
    }

    await enableFreeParentPortal();
    const parentId = (await queryTenant<IdRow>(`INSERT INTO parents (full_name, phone, password_hash, must_change_password, is_active)
      VALUES ('Parent Présence', $1, $2, false, true) RETURNING id::text AS id`,
    [PARENT_PHONE, await argon2.hash(PARENT_PASSWORD)]))[0]!.id;
    await queryTenant(`INSERT INTO parent_student_links (parent_id, student_id, subscription_id) VALUES ($1, $2, NULL)`,
      [parentId, studentIds[0]]);
  });

  describe('tableau de bord école', () => {
    it('sans appel : pas de taux (null), pas de 0 %', async () => {
      const stats = await dashboardStudentAttendance();
      expect(stats).toMatchObject({
        rate: null, present: 0, absent: 0, excused: 0, notMarked: 3, total: 3,
        courses: { total: 1, rollcallDone: 0, notHeld: 0, pending: 1 },
      });
    });

    it('professeur absent : cours non assuré, sorti des attendus', async () => {
      await insertTeacherStatus('absent');
      const stats = await dashboardStudentAttendance();
      expect(stats).toMatchObject({
        rate: null, notMarked: 0, total: 0,
        courses: { total: 1, rollcallDone: 0, notHeld: 1, pending: 0 },
      });
    });

    it('absence justifiée : comptée absente, jamais présente', async () => {
      await insertTeacherStatus('present');
      await insertRollcall(['present', 'present', 'excused']);
      const stats = await dashboardStudentAttendance();
      expect(stats).toMatchObject({
        rate: 66.7, present: 2, absent: 0, excused: 1, notMarked: 0, total: 3,
        courses: { total: 1, rollcallDone: 1, notHeld: 0, pending: 0 },
      });
    });

    it('un appel fait prime sur un pointage professeur absent', async () => {
      await insertTeacherStatus('absent');
      await insertRollcall(['present', 'absent', 'absent']);
      const stats = await dashboardStudentAttendance();
      expect(stats).toMatchObject({
        rate: 33.3, present: 1, absent: 2,
        courses: { total: 1, rollcallDone: 1, notHeld: 0, pending: 0 },
      });
    });
  });

  describe('portail parent', () => {
    it.each([
      { teacher: 'absent' as const, rollcall: [] as Array<'present' | 'absent' | 'excused'>, expected: 'not_held' },
      { teacher: 'excused' as const, rollcall: [], expected: 'not_held' },
      { teacher: 'present' as const, rollcall: [], expected: 'not_recorded' },
      { teacher: null, rollcall: [], expected: 'not_recorded' },
      { teacher: 'present' as const, rollcall: ['excused' as const], expected: 'excused' },
      { teacher: 'present' as const, rollcall: ['absent' as const], expected: 'absent' },
      { teacher: 'absent' as const, rollcall: ['present' as const], expected: 'present' },
    ])('prof $teacher, appel $rollcall → $expected', async ({ teacher, rollcall, expected }) => {
      if (teacher) await insertTeacherStatus(teacher);
      await insertRollcall(rollcall);
      expect(await parentSlotStatus()).toBe(expected);
    });

    it('taux du mois sur les seuls appels faits, absences justifiées à part', async () => {
      const monthStart = (await queryTenant<{ d: string }>(`SELECT date_trunc('month', CURRENT_DATE)::date::text AS d`))[0]!.d;
      const { scheduleId } = getSeedContext();
      // Trois séances de l'élève : présent, absent, absence justifiée (dates distinctes du mois).
      for (const [offset, status] of (['present', 'absent', 'excused'] as const).entries()) {
        await queryTenant(`INSERT INTO attendances_student (student_id, schedule_id, date, status)
          VALUES ($1, $2, $3::date + $4::int, $5)`, [studentIds[0], scheduleId, monthStart, offset, status]);
      }

      const response = await request()
        .get(`/api/v1/parent/students/${studentIds[0]}/stats`)
        .set('authorization', `Bearer ${await parentToken()}`);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body).toMatchObject({
        absences_this_month: 1,
        excused_this_month: 1,
        recorded_sessions_month: 3,
        attendance_rate_month: 33.3,
        absence_rate_month: 66.7,
      });
    });

    it('la liste des absences montre les absences non justifiées ET justifiées, avec le motif', async () => {
      await insertRollcall(['absent']);
      await insertRollcall(['excused'], '2026-01-08');
      await queryTenant(`UPDATE attendances_student SET excuse_reason = 'Certificat médical'
        WHERE student_id = $1 AND status = 'excused'`, [studentIds[0]]);

      const response = await request()
        .get(`/api/v1/parent/students/${studentIds[0]}/absences?month=2026-01`)
        .set('authorization', `Bearer ${await parentToken()}`);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.data).toEqual([
        expect.objectContaining({ date: '2026-01-08', status: 'excused', excuse_reason: 'Certificat médical' }),
        expect.objectContaining({ date: DAY, status: 'absent', excuse_reason: null }),
      ]);
    });

    it('total de l’année : depuis la rentrée scolaire de l’élève, pas depuis le 1er janvier', async () => {
      // Rentrée maîtrisée par le test : 1er septembre de l'année scolaire en cours.
      const yearStart = (await queryTenant<{ d: string }>(`SELECT make_date(
        EXTRACT(YEAR FROM CURRENT_DATE)::int - CASE WHEN EXTRACT(MONTH FROM CURRENT_DATE) < 9 THEN 1 ELSE 0 END, 9, 1)::text AS d`))[0]!.d;
      await queryTenant('UPDATE school_years SET start_date = $1::date WHERE id = $2', [yearStart, yearId]);
      const { scheduleId } = getSeedContext();
      // Veille de la rentrée (année précédente) : non comptée. Rentrée et lendemain : comptés,
      // même s'ils tombent avant le 1er janvier civil.
      for (const offset of [-1, 0, 1]) {
        await queryTenant(`INSERT INTO attendances_student (student_id, schedule_id, date, status)
          VALUES ($1, $2, $3::date + $4::int, 'absent')`, [studentIds[0], scheduleId, yearStart, offset]);
      }

      const response = await request()
        .get(`/api/v1/parent/students/${studentIds[0]}/stats`)
        .set('authorization', `Bearer ${await parentToken()}`);
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.total_absences_year).toBe(2);
    });

    it('sans aucun appel ce mois : taux null, pas 0 % ni 100 %', async () => {
      const response = await request()
        .get(`/api/v1/parent/students/${studentIds[0]}/stats`)
        .set('authorization', `Bearer ${await parentToken()}`);
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ attendance_rate_month: null, absence_rate_month: null, recorded_sessions_month: 0 });
    });
  });

  describe('statistiques d’absences école', () => {
    it('taux d’absence sur les cours avec appel, pas sur les cours planifiés', async () => {
      // Deux jeudis : un cours assuré avec appel (absent), un cours non assuré sans appel.
      await insertTeacherStatus('present');
      await insertRollcall(['absent', 'present', 'present']);
      await queryTenant(`UPDATE schedule_periods SET valid_to = '2026-01-08'
        WHERE id = (SELECT schedule_period_id FROM schedules WHERE id = $1)`, [getSeedContext().scheduleId]);
      await insertTeacherStatus('absent', '2026-01-08');

      const response = await request()
        .get('/api/v1/students/absence-stats?from=2026-01-01&to=2026-01-08')
        .set(await getAuthHeaders('director'));
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const row = (response.body as Array<{ studentId: string }>).find((item) => item.studentId === studentIds[0]);
      expect(row).toMatchObject({ absenceCount: 1, totalScheduled: 1, absenceRate: 100 });
    });
  });
});
