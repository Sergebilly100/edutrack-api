/**
 * Audit n°2 - Fix-Lot 2 (F2-U4-01 à 04, 07) : tests des gestes ajoutés ou précisés par les réponses de Serge
 * (Q2-U4-1 à 4). Les scénarios « rouges puis verts » de l'audit restent dans `payroll.audit-u4.test.ts`.
 *
 * - annuler une décision (approbation ou rejet) : retour en file, motif, audit, notification ; refus si le salaire
 *   du mois est versé ou si la décision vient d'une action sur un scan de fin ;
 * - l'auto-approbation GPS ne touche pas une séance « heures courtes » (reste en attente) ;
 * - supprimer ou déplacer l'occurrence d'aujourd'hui d'un cours déjà pointé : 409 ;
 * - marquer « contesté » conserve le payeur.
 *
 * Mois lointains (2073-2075) : aucune collision avec les autres fichiers.
 */
import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryTenant, request, tenantTable } from './setup.js';

type Contract = 'vacataire' | 'permanent';

const withTenantClient = async <T>(callback: (client: import('pg').Client, db: never) => Promise<T>): Promise<T> => {
  const { Client } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
  await client.connect();
  try {
    await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
    return await callback(client, drizzle(client) as never);
  } finally {
    await client.end();
  }
};

/** Heures d'une séance selon la règle unique de paie (paie, tableau, cartes). */
const hoursOf = async (attendanceId: string): Promise<number> => {
  const { sql } = await import('drizzle-orm');
  const { attendanceHoursSql } = await import('../../src/shared/salary/salary-recompute.js');
  return withTenantClient(async (_client, db) => {
    const result = await (db as { execute: (q: unknown) => Promise<{ rows: Array<{ hours: string }> }> }).execute(sql`
      SELECT (${attendanceHoursSql()})::numeric(8,2)::text AS hours
      FROM attendances_teacher at
      INNER JOIN schedules s ON s.id = at.schedule_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      WHERE at.id = ${attendanceId}::uuid
    `);
    return Number(result.rows[0]?.hours ?? 'NaN');
  });
};

/** Heures réellement comptées en paie (règle de la fiche : séances comptées, occurrences annulées exclues). */
const countedHoursOf = async (attendanceId: string): Promise<number> => {
  const { sql } = await import('drizzle-orm');
  const { attendanceHoursSql, countedAttendanceJoinSql } = await import('../../src/shared/salary/salary-recompute.js');
  return withTenantClient(async (_client, db) => {
    const result = await (db as { execute: (q: unknown) => Promise<{ rows: Array<{ hours: string }> }> }).execute(sql`
      SELECT COALESCE(SUM(${attendanceHoursSql()}), 0)::numeric(8,2)::text AS hours
      ${countedAttendanceJoinSql}
        AND at.id = ${attendanceId}::uuid
    `);
    return Number(result.rows[0]?.hours ?? 'NaN');
  });
};

const plannedHoursOfSeedSlot = async (): Promise<number> => {
  const [slot] = await queryTenant<{ planned: string }>(
    `SELECT (EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 3600.0)::numeric(8,2)::text AS planned
       FROM ${tenantTable('schedules')} s INNER JOIN ${tenantTable('time_slots')} ts ON ts.id = s.time_slot_id
      WHERE s.id = $1::uuid`,
    [getSeedContext().scheduleId]
  );
  return Number(slot!.planned);
};

const createTeacher = async (type: Contract, input: { hourlyRate?: number; monthlySalary?: number } = {}): Promise<string> => {
  const suffix = randomUUID().slice(0, 8);
  const [user] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('users')} (role, name, email, password_hash, is_active)
     VALUES ('teacher', $2, $1, 'hash', true) RETURNING id`,
    [`u4.${suffix}@edutrack.local`, `Prof U4 ${suffix}`]
  );
  const [teacher] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('teachers')} (user_id, username, type, subjects, hourly_rate, monthly_salary)
     VALUES ($1::uuid, $2, $3::teacher_type, ARRAY['Français']::text[], $4, $5) RETURNING id`,
    [user!.id, `u4_${suffix}`, type, input.hourlyRate ?? null, input.monthlySalary ?? null]
  );
  return teacher!.id;
};

type SessionInput = {
  teacherId: string;
  date: string;
  status?: 'present' | 'late' | 'absent' | 'excused';
  validation?: 'not_required' | 'pending' | 'approved' | 'rejected';
  validatedHours?: number | null;
  realHours?: boolean | null;
  actualMinutes?: number | null;
  checkedOut?: boolean;
  geo?: 'suspicious' | 'verified' | 'not_checked';
  syncedOnTime?: boolean;
};

const insertSession = async (input: SessionInput): Promise<string> => {
  const [row] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('attendances_teacher')}
       (teacher_id, schedule_id, date, status, checked_in_at, checked_out_at, actual_minutes, validation_status,
        validated_hours, real_hours_enabled, geo_status, synced_at, room_mismatch, qr_alert_sent)
     SELECT $1::uuid, $2::uuid, $3::date, $4::attendance_teacher_status,
            ($3::date + ts.start_time + INTERVAL '2 minutes') AT TIME ZONE 'Africa/Abidjan',
            CASE WHEN $8::boolean THEN ($3::date + ts.end_time) AT TIME ZONE 'Africa/Abidjan' ELSE NULL END,
            $5::int, $6::attendance_validation_status, $7::numeric, $9::boolean, $10::text,
            CASE WHEN $11::boolean THEN ($3::date + ts.start_time + INTERVAL '5 minutes') AT TIME ZONE 'Africa/Abidjan' ELSE NULL END,
            false, false
       FROM ${tenantTable('schedules')} s INNER JOIN ${tenantTable('time_slots')} ts ON ts.id = s.time_slot_id
      WHERE s.id = $2::uuid
      RETURNING id`,
    [
      input.teacherId,
      getSeedContext().scheduleId,
      input.date,
      input.status ?? 'present',
      input.actualMinutes ?? null,
      input.validation ?? 'not_required',
      input.validatedHours ?? null,
      input.checkedOut ?? false,
      input.realHours ?? null,
      input.geo ?? 'not_checked',
      input.syncedOnTime ?? true,
    ]
  );
  return row!.id;
};

const readSession = async (id: string) => {
  const [row] = await queryTenant<{ validation_status: string; status: string; validated_hours: string | null; end_scan_action: string | null }>(
    `SELECT validation_status::text, status::text, validated_hours::text, end_scan_action::text
       FROM ${tenantTable('attendances_teacher')} WHERE id = $1::uuid`,
    [id]
  );
  return row!;
};

const lastDateOnWeekday = async (dow: number, minDaysAgo: number): Promise<string> => {
  const [row] = await queryTenant<{ d: string }>(
    `SELECT (d)::text AS d
       FROM generate_series(CURRENT_DATE - ($2::int + 7), CURRENT_DATE - $2::int, INTERVAL '1 day') AS d
      WHERE EXTRACT(ISODOW FROM d)::int = $1
      ORDER BY d DESC LIMIT 1`,
    [dow, minDaysAgo]
  );
  return row!.d;
};

const seedSlotWeekday = async (): Promise<number> => {
  const [row] = await queryTenant<{ day_of_week: number }>(
    `SELECT day_of_week FROM ${tenantTable('schedules')} WHERE id = $1::uuid`,
    [getSeedContext().scheduleId]
  );
  return row!.day_of_week;
};

const createSalaryRecord = async (input: {
  teacherId: string; month: string; hoursDone: number; hourlyRate: number; totalFcfa: number; contract: Contract;
}): Promise<string> => {
  const [row] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('salary_records')}
       (teacher_id, period_month, hours_planned, hours_done, hourly_rate, total_fcfa, status, contract_type)
     VALUES ($1::uuid, $2::date, $3, $3, $4, $5, 'pending', $6::teacher_type) RETURNING id`,
    [input.teacherId, input.month, input.hoursDone, input.hourlyRate, input.totalFcfa, input.contract]
  );
  return row!.id;
};


const notificationsOf = async (userId: string) =>
  queryTenant<{ message: string; metadata: { kind?: string } }>(
    `SELECT message, metadata FROM ${tenantTable('notifications_log')}
      WHERE recipient_id = $1::uuid AND type = 'custom' AND metadata->>'kind' = 'attendance_decision_cancelled'`,
    [userId]
  );

const teacherUserIdOf = async (teacherId: string): Promise<string> => {
  const [row] = await queryTenant<{ user_id: string }>(`SELECT user_id FROM ${tenantTable('teachers')} WHERE id = $1::uuid`, [teacherId]);
  return row!.user_id;
};

describe('annuler une décision de la direction (Q2-U4-1)', () => {
  it('approbation annulée : la séance retourne en attente (0 h, motif, notification) et peut être décidée à nouveau', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const id = await insertSession({ teacherId, date: '2075-03-03', validation: 'pending', geo: 'suspicious', checkedOut: true, actualMinutes: 60 });
    expect((await request().patch(`/api/v1/validations/${id}/approve`).set(director).send({})).status).toBe(200);
    expect(await hoursOf(id)).toBeGreaterThan(0);

    const cancelled = await request().post('/api/v1/validations/cancel-decision').set(director).send({ attendance_id: id, reason: 'Approuvé par erreur' });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);

    const state = await readSession(id);
    expect(state).toMatchObject({ validation_status: 'pending', validated_hours: null, status: 'present' });
    expect(await hoursOf(id)).toBe(0);
    const notifications = await notificationsOf(await teacherUserIdOf(teacherId));
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.message).toContain('Approuvé par erreur');

    // La direction peut maintenant décider autrement : rejet accepté.
    expect((await request().patch(`/api/v1/validations/${id}/reject`).set(director).send({ reason: 'Cours non assuré' })).status).toBe(200);
  });

  it('rejet annulé : le statut de présence est rétabli (plus « absent ») et l\'approbation devient possible', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const id = await insertSession({ teacherId, date: '2075-03-10', validation: 'pending', geo: 'suspicious', checkedOut: true, actualMinutes: 60 });
    await request().patch(`/api/v1/validations/${id}/reject`).set(director).send({ reason: 'Cours non assuré' });
    expect((await readSession(id)).status).toBe('absent');

    expect((await request().post('/api/v1/validations/cancel-decision').set(director).send({ attendance_id: id, reason: 'Rejet injustifié' })).status).toBe(200);
    expect(await readSession(id)).toMatchObject({ validation_status: 'pending', status: 'present' });

    expect((await request().patch(`/api/v1/validations/${id}/approve`).set(director).send({})).status).toBe(200);
    const state = await readSession(id);
    expect(state.status).toBe('present');
    expect(await hoursOf(id)).toBeGreaterThan(0);
  });

  it('un cours sans fin enregistrée retrouve « non requis » (onglet des scans de fin) après annulation', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const id = await insertSession({ teacherId, date: '2075-03-17', realHours: true, validation: 'not_required' });
    expect((await request().patch('/api/v1/validations/invalidate-session').set(director).send({ attendance_id: id, reason: 'Scan de fin manquant' })).status).toBe(200);
    expect((await readSession(id)).validation_status).toBe('rejected');

    expect((await request().post('/api/v1/validations/cancel-decision').set(director).send({ attendance_id: id, reason: 'Finalement présent' })).status).toBe(200);
    expect(await readSession(id)).toMatchObject({ validation_status: 'not_required', status: 'present' });
  });

  it('refuse (409) sans décision, ou quand le salaire du mois est déjà versé, ou pour une sanction de scan de fin', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });

    const pending = await insertSession({ teacherId, date: '2075-04-07', validation: 'pending', geo: 'suspicious', checkedOut: true, actualMinutes: 60 });
    const none = await request().post('/api/v1/validations/cancel-decision').set(director).send({ attendance_id: pending, reason: 'Pas de décision' });
    expect(none.status).toBe(409);
    expect(none.body.code).toBe('NO_DECISION_TO_CANCEL');

    const approved = await insertSession({ teacherId, date: '2075-05-05', validation: 'approved', validatedHours: 1, checkedOut: true, actualMinutes: 60 });
    const recordId = await createSalaryRecord({ teacherId, month: '2075-05-01', hoursDone: 1, hourlyRate: 2000, totalFcfa: 2000, contract: 'vacataire' });
    const paid = await request().patch(`/api/v1/billing/salary/${recordId}/status`).set(director).send({ status: 'paid', hoursToPay: 1, requestId: randomUUID() });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    const locked = await request().post('/api/v1/validations/cancel-decision').set(director).send({ attendance_id: approved, reason: 'Trop tard' });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('SALARY_ALREADY_PAID');
    expect((await readSession(approved)).validation_status).toBe('approved');

    const sanctioned = await insertSession({ teacherId, date: '2075-06-02', realHours: true, validation: 'not_required' });
    const sanction = await request().post('/api/v1/validations/end-scan-action').set(director).send({ attendance_id: sanctioned, action: 'sanctioned', reason: 'Absent' });
    expect(sanction.status).toBe(200);
    const viaDecision = await request().post('/api/v1/validations/cancel-decision').set(director).send({ attendance_id: sanctioned, reason: 'Essai' });
    expect(viaDecision.status).toBe(409);
    expect(viaDecision.body.code).toBe('DECISION_FROM_END_SCAN_ACTION');
  });

  it('le motif est obligatoire et le droit validations.reject est exigé', async () => {
    const director = await getAuthHeaders('director');
    const teacher = await getAuthHeaders('teacher');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const id = await insertSession({ teacherId, date: '2075-07-07', validation: 'approved', validatedHours: 1 });
    expect((await request().post('/api/v1/validations/cancel-decision').set(director).send({ attendance_id: id })).status).toBe(400);
    expect((await request().post('/api/v1/validations/cancel-decision').set(director).send({ attendance_id: id, reason: 'ab' })).status).toBe(400);
    expect((await request().post('/api/v1/validations/cancel-decision').set(teacher).send({ attendance_id: id, reason: 'Essai professeur' })).status).toBe(403);
  });
});

describe('auto-approbation GPS : une séance « heures courtes » reste en attente (Q2-U4-3)', () => {
  it('arrivée tardive au-delà de la tolérance en mode heures réelles : non approuvée ; séance dans les tolérances : heures prévues', async () => {
    // Un professeur par séance : une seule présence par professeur, créneau et date.
    const shortTeacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const normalTeacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const date = await lastDateOnWeekday(await seedSlotWeekday(), 14);
    // Courte : heures réelles actives, 20 minutes mesurées, aucune fin enregistrée.
    const shortId = await insertSession({ teacherId: shortTeacherId, date, validation: 'pending', geo: 'suspicious', realHours: true, actualMinutes: 20 });
    const normalId = await insertSession({ teacherId: normalTeacherId, date, validation: 'pending', geo: 'suspicious', checkedOut: true, actualMinutes: 60, realHours: true });

    const { autoApproveOldGeoValidations } = await import('../../src/modules/attendance/attendance.geo-auto-approve.js');
    await withTenantClient((_client, db) => autoApproveOldGeoValidations(db, TEST_SCHEMA_NAME));

    expect((await readSession(shortId)).validation_status).toBe('pending');
    expect(await hoursOf(shortId)).toBe(0);
    const normal = await readSession(normalId);
    expect(normal.validation_status).toBe('approved');
    expect(Number(normal.validated_hours)).toBe(await plannedHoursOfSeedSlot());
  });
});

describe('supprimer ou déplacer l\'occurrence d\'un cours déjà pointé (Q2-U4-4)', () => {
  it('suppression « cette occurrence » refusée (409), aucune exception créée, heures conservées', async () => {
    const director = await getAuthHeaders('director');
    const context = getSeedContext();
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const [today] = await queryTenant<{ d: string }>(`SELECT CURRENT_DATE::text AS d`);
    const id = await insertSession({ teacherId, date: today!.d, validation: 'approved', validatedHours: 1 });

    const response = await request()
      .delete(`/api/v1/schedule/${context.scheduleId}?effective_from=${today!.d}&delete_scope=this`)
      .set(director);

    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.code).toBe('OCCURRENCE_ALREADY_ATTENDED');
    const [exceptions] = await queryTenant<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${tenantTable('schedule_exceptions')} WHERE schedule_id = $1::uuid AND exception_date = $2::date`,
      [context.scheduleId, today!.d]
    );
    expect(exceptions!.n).toBe(0);
    expect(await countedHoursOf(id)).toBe(1);
  });
});

describe('marquer une fiche « contestée » (F2-U4-07)', () => {
  it('conserve le payeur d\'un versement déjà fait', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    await insertSession({ teacherId, date: '2075-08-04', validation: 'approved', validatedHours: 2 });
    const recordId = await createSalaryRecord({ teacherId, month: '2075-08-01', hoursDone: 2, hourlyRate: 2000, totalFcfa: 4000, contract: 'vacataire' });
    // Fiche déjà versée en partie, avec son payeur (état d'une fiche historique ou d'un ancien versement).
    await queryTenant(
      `UPDATE ${tenantTable('salary_records')} SET paid_by = $2::uuid, paid_at = NOW() WHERE id = $1::uuid`,
      [recordId, await teacherUserIdOf(teacherId)]
    );
    const [before] = await queryTenant<{ paid_by: string | null }>(`SELECT paid_by::text FROM ${tenantTable('salary_records')} WHERE id = $1::uuid`, [recordId]);
    expect(before!.paid_by).not.toBeNull();

    const disputed = await request().patch(`/api/v1/billing/salary/${recordId}/status`).set(director).send({ status: 'disputed', notes: 'Écart à vérifier' });
    expect(disputed.status, JSON.stringify(disputed.body)).toBe(200);
    const [after] = await queryTenant<{ paid_by: string | null; status: string }>(`SELECT paid_by::text, status::text FROM ${tenantTable('salary_records')} WHERE id = $1::uuid`, [recordId]);
    expect(after!.status).toBe('disputed');
    expect(after!.paid_by).toBe(before!.paid_by);
  });
});
