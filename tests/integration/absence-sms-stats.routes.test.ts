/**
 * Audit T4 (F-T4-02) : les statistiques et le détail des absences doivent
 * retrouver les SMS envoyés aux parents. Ce test exécute le vrai SQL (les tests
 * de route existants simulent le service, d'où le défaut passé inaperçu).
 */
import { afterAll, describe, expect, it } from 'vitest';

import { db, withTenantSchema } from '../../src/shared/database/db.js';
import { StudentsRepository } from '../../src/modules/students/students.repository.js';
import { absenceStatsQuerySchema, studentAbsencesQuerySchema } from '../../src/modules/students/students.types.js';
import { getSeedContext, queryTenant, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

describe('F-T4-02 - rattachement des SMS d\'absence', () => {
  const previousActiveYears: string[] = [];

  afterAll(async () => {
    if (previousActiveYears.length > 0) {
      await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
      await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'active' WHERE id = ANY($1::uuid[])`, [previousActiveYears]);
    }
  });

  it('compte les SMS envoyés (journal récent avec metadata et ancien journal sans metadata)', async () => {
    const context = getSeedContext();
    const suffix = `${Date.now()}`.slice(-8);
    const active = await queryTenant<{ id: string }>(`SELECT id FROM ${tenantTable('school_years')} WHERE status = 'active'`);
    previousActiveYears.push(...active.map((row) => row.id));
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
    const [year] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
       VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
      [`t4-${suffix}`, isoDate(-60), isoDate(200), isoDate(150)]
    );
    const [level] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
      [`t4-level-${suffix}`, 30_000 + Math.floor(Math.random() * 10_000)]
    );
    const [klass] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active) VALUES ($1, $2, $3, true) RETURNING id`,
      [`t4-class-${suffix}`, level!.id, year!.id]
    );
    const [student] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule, parent_phone, parent_phone_2, is_active)
       VALUES ($1, 'Awa', 'Sms', $2, '2250701000001', '2250701000002', true) RETURNING id`,
      [klass!.id, `T4-${suffix}`]
    );
    await queryTenant(
      `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
       VALUES ($1, $2, $3, 'new_registration', 'confirmed')`,
      [student!.id, klass!.id, year!.id]
    );
    // Audit T12 (C5) : jour décalé dans 1..6 (contrainte schedules_day_of_week_range) ; `% 7` donnait 7 le samedi.
    const [schedule] = await queryTenant<{ id: string }>(
      `WITH src AS (SELECT * FROM ${tenantTable('schedules')} WHERE id = $1::uuid)
       INSERT INTO ${tenantTable('schedules')} (schedule_period_id, teacher_id, class_id, room_id, time_slot_id, day_of_week, subject, subject_id, is_active)
       SELECT schedule_period_id, teacher_id, $2::uuid, room_id, time_slot_id, (day_of_week % 6) + 1, subject, subject_id, true FROM src
       RETURNING id`,
      [context.scheduleId, klass!.id]
    ).catch(async () => {
      // Le trigger « matière officielle » refuse un créneau sans matière : même contournement que le harnais.
      await queryTenant(`ALTER TABLE ${tenantTable('schedules')} DISABLE TRIGGER validate_schedule_subject_scope`);
      try {
        return await queryTenant<{ id: string }>(
          `WITH src AS (SELECT * FROM ${tenantTable('schedules')} WHERE id = $1::uuid)
           INSERT INTO ${tenantTable('schedules')} (schedule_period_id, teacher_id, class_id, room_id, time_slot_id, day_of_week, subject, is_active)
           SELECT schedule_period_id, teacher_id, $2::uuid, room_id, time_slot_id, (day_of_week % 6) + 1, subject, true FROM src
           RETURNING id`,
          [context.scheduleId, klass!.id]
        );
      } finally {
        await queryTenant(`ALTER TABLE ${tenantTable('schedules')} ENABLE TRIGGER validate_schedule_subject_scope`);
      }
    });

    const dayWithMetadata = isoDate(-3);
    const legacyDay = isoDate(-2);
    await queryTenant(
      `INSERT INTO ${tenantTable('attendances_student')} (student_id, schedule_id, date, status)
       VALUES ($1, $2, $3, 'absent'), ($1, $2, $4, 'absent')`,
      [student!.id, schedule!.id, dayWithMetadata, legacyDay]
    );
    // Journal récent : related_id = créneau + metadata { studentId, date } (format de l'envoi corrigé).
    await queryTenant(
      `INSERT INTO ${tenantTable('notifications_log')} (type, recipient_phone, message, status, related_id, sent_at, created_at, channel, metadata)
       VALUES ('student_absent_parent', '2250701000001', 'absence', 'sent', $1, $2::date + time '10:00', $2::date + time '10:00', 'sms',
               jsonb_build_object('studentId', $3::text, 'date', $2::text))`,
      [schedule!.id, dayWithMetadata, student!.id]
    );
    // Ancien journal : related_id = créneau, sans metadata, envoyé le jour de l'absence.
    await queryTenant(
      `INSERT INTO ${tenantTable('notifications_log')} (type, recipient_phone, message, status, related_id, sent_at, created_at, channel)
       VALUES ('student_absent_parent', '2250701000001', 'absence', 'sent', $1, $2::date + time '10:00', $2::date + time '10:00', 'sms')`,
      [schedule!.id, legacyDay]
    );

    const [stats, details] = await withTenantSchema(TEST_SCHEMA_NAME, async (tenantDb) => {
      const repository = new StudentsRepository(tenantDb as never, db as never);
      return Promise.all([
        repository.getStudentAbsenceStats(absenceStatsQuerySchema.parse({ from: isoDate(-10), to: isoDate(0), class_id: klass!.id })),
        repository.getStudentAbsenceDetails(student!.id, studentAbsencesQuerySchema.parse({ from: isoDate(-10), to: isoDate(0) })),
      ]);
    });

    const row = stats.find((entry) => entry.studentId === student!.id);
    expect(row?.absenceCount).toBe(2);
    expect(row?.smsSummary).toBe('all_sent');
    expect(details).toHaveLength(2);
    expect(details.every((detail) => detail.smsPhone1.status === 'sent')).toBe(true);
    expect(details.every((detail) => detail.smsPhone2.status === 'not_sent')).toBe(true);
  });
});
