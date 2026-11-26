/**
 * Audit n°2, tâche U4 : pointage, validations, appel, paie (archives/audit-prod/audit-2/04-pointage-validations-paie.md).
 *
 * Tests ROUGES ATTENDUS jusqu'aux correctifs : F2-U4-01 (décision réécrite), F2-U4-02 (« tolérer » sans
 * heures ne paie rien), F2-U4-03 (auto-approbation GPS sans heures). Les autres tests sont des contrôles verts
 * (concurrence du paiement, rejeu, règle « heures courtes » identique en JS et en SQL).
 *
 * Chaque scénario crée son professeur et ses fiches sur des mois lointains (2070-2077) : aucune collision avec
 * les autres fichiers. Les heures sont lues par la règle unique de paie (`attendanceHoursSql`).
 */
import { randomUUID } from 'node:crypto';

import { afterAll, describe, expect, it } from 'vitest';

import { TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable } from './setup.js';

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

const paymentsOf = async (recordId: string) => {
  const rows = await queryTenant<{ hours_paid: string | null; amount_fcfa: number }>(
    `SELECT hours_paid::text, amount_fcfa FROM ${tenantTable('salary_payments')} WHERE salary_record_id = $1::uuid`,
    [recordId]
  );
  return {
    count: rows.length,
    hours: rows.reduce((sum, row) => sum + Number(row.hours_paid ?? 0), 0),
    amount: rows.reduce((sum, row) => sum + row.amount_fcfa, 0),
  };
};

// ───────────────────────── F2-U4-01 : une décision de la direction n'est jamais réécrite ─────────────────────────

describe('F2-U4-01 - une décision de la direction (approuvée ou rejetée) ne se réécrit pas', () => {
  it('refuse d\'approuver une présence déjà rejetée (409)', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const id = await insertSession({ teacherId, date: '2077-03-03', validation: 'pending', geo: 'suspicious', checkedOut: true, actualMinutes: 60 });

    const rejected = await request().patch(`/api/v1/validations/${id}/reject`).set(director).send({ reason: 'Cours non assuré' });
    expect(rejected.status).toBe(200);

    const approved = await request().patch(`/api/v1/validations/${id}/approve`).set(director).send({});
    expect(approved.status).toBe(409);
    expect((await readSession(id)).validation_status).toBe('rejected');
  });

  it('refuse de rejeter une présence déjà approuvée (409)', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const id = await insertSession({ teacherId, date: '2077-03-10', validation: 'pending', geo: 'suspicious', checkedOut: true, actualMinutes: 60 });

    const approved = await request().patch(`/api/v1/validations/${id}/approve`).set(director).send({});
    expect(approved.status).toBe(200);

    const rejected = await request().patch(`/api/v1/validations/${id}/reject`).set(director).send({ reason: 'Erreur de clic' });
    expect(rejected.status).toBe(409);
    expect((await readSession(id)).validation_status).toBe('approved');
  });

  it('le rejet puis l\'approbation ne laissent pas une séance « approuvée » mais comptée 0 h (caractérisation)', async () => {
    // État actuel : `reject` pose status = absent ; `approve` ne le rétablit pas. La séance est donc
    // « approuvée » (le professeur reçoit « validée, prise en compte dans votre paie ») mais exclue de la paie.
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const id = await insertSession({ teacherId, date: '2077-03-17', validation: 'pending', geo: 'suspicious', checkedOut: true, actualMinutes: 60 });
    await request().patch(`/api/v1/validations/${id}/reject`).set(director).send({ reason: 'Cours non assuré' });
    const approved = await request().patch(`/api/v1/validations/${id}/approve`).set(director).send({});
    const state = await readSession(id);

    const incoherent = approved.status === 200 && state.validation_status === 'approved' && state.status === 'absent';
    expect(incoherent).toBe(false); // rouge tant que l'état « approved + absent » est atteignable
  });

  it('deux directeurs simultanés (approuver / rejeter) : un seul gagne, l\'autre reçoit 409', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const id = await insertSession({ teacherId, date: '2077-03-24', validation: 'pending', geo: 'suspicious', checkedOut: true, actualMinutes: 60 });

    const [a, b] = await Promise.all([
      request().patch(`/api/v1/validations/${id}/approve`).set(director).send({}),
      request().patch(`/api/v1/validations/${id}/reject`).set(director).send({ reason: 'Cours non assuré' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
  });
});

// ───────────────────────── F2-U4-02 : « tolérer » un scan de fin manquant doit payer ─────────────────────────

describe('F2-U4-02 - « tolérer avec avertissement » sans heures précisées', () => {
  it('compte les heures prévues (le web promet « heures pleines », « salaire intact »)', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    // Mode heures réelles au pointage, arrivée enregistrée, aucun scan de fin.
    const id = await insertSession({ teacherId, date: '2077-04-07', realHours: true, validation: 'not_required' });
    expect(await hoursOf(id)).toBe(0); // contrôle : 0 h tant que la direction n'a pas décidé (Q-T7c-1)

    const response = await request()
      .post('/api/v1/validations/end-scan-action')
      .set(director)
      .send({ attendance_id: id, action: 'warned', reason: 'Scan de fin manquant - toléré avec avertissement' });
    expect(response.status).toBe(200);

    expect(await hoursOf(id)).toBe(await plannedHoursOfSeedSlot());
  });

  it('même constat pour la tolérance groupée', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    // Date passée : la tolérance groupée ne cible que les cours terminés depuis plus de 30 min.
    const id = await insertSession({ teacherId, date: '2026-03-10', realHours: true, validation: 'not_required' });

    const response = await request()
      .post('/api/v1/validations/bulk-warn-end-scans')
      .set(director)
      .send({ teacher_ids: [teacherId], month: '2026-03' });
    expect(response.status).toBe(200);
    expect((await readSession(id)).end_scan_action).toBe('warned');

    expect(await hoursOf(id)).toBe(await plannedHoursOfSeedSlot());
  });

  it('avec des heures précisées, elles sont créditées (contrôle vert)', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const id = await insertSession({ teacherId, date: '2077-04-21', realHours: true, validation: 'not_required' });

    const response = await request()
      .post('/api/v1/validations/end-scan-action')
      .set(director)
      .send({ attendance_id: id, action: 'warned', reason: 'Heures estimées créditées', validated_hours: 0.5 });
    expect(response.status).toBe(200);
    expect(await hoursOf(id)).toBe(0.5);
  });
});

// ───────────────────────── F2-U4-03 : auto-approbation nocturne d'un pointage GPS suspect ─────────────────────────

describe('F2-U4-03 - auto-approbation des pointages GPS suspects après 7 jours', () => {
  it('une séance auto-approuvée doit rester payable (heures prévues), pas tomber à 0 h', async () => {
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const date = await lastDateOnWeekday(await seedSlotWeekday(), 14);
    // Séance complète (arrivée, fin de cours), GPS suspect, synchronisée à l'heure : seule revue = GPS.
    const id = await insertSession({
      teacherId, date, validation: 'pending', geo: 'suspicious', checkedOut: true, actualMinutes: 60, realHours: false,
    });
    expect(await hoursOf(id)).toBe(0); // en attente = 0 h (règle F-T7-14)

    const { autoApproveOldGeoValidations } = await import('../../src/modules/attendance/attendance.geo-auto-approve.js');
    const count = await withTenantClient((_client, db) => autoApproveOldGeoValidations(db, TEST_SCHEMA_NAME));
    expect(count).toBeGreaterThanOrEqual(1);
    expect((await readSession(id)).validation_status).toBe('approved');

    expect(await hoursOf(id)).toBeGreaterThan(0);
  });
});

// ───────────────────────── F2-U4-04 : supprimer l'occurrence du jour efface les heures déjà pointées ─────────────────────────

describe('F2-U4-04 - supprimer une occurrence d\'EDT déjà pointée ne doit pas retirer ses heures de la paie', () => {
  it('refuse (ou conserve les heures) quand le professeur a déjà pointé ce jour-là', async () => {
    const director = await getAuthHeaders('director');
    const context = getSeedContext();
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    const [today] = await queryTenant<{ d: string }>(`SELECT CURRENT_DATE::text AS d`);
    // Séance du jour, déjà pointée et approuvée (1 h créditée) pour un créneau dont on supprimera l'occurrence.
    const id = await insertSession({ teacherId, date: today!.d, validation: 'approved', validatedHours: 1 });
    expect(await countedHoursOf(id)).toBe(1);

    const response = await request()
      .delete(`/api/v1/schedule/${context.scheduleId}?effective_from=${today!.d}&delete_scope=this`)
      .set(director);

    // Soit la suppression est refusée (409/400), soit les heures déjà pointées restent comptées.
    const hoursAfter = await countedHoursOf(id);
    await queryTenant(
      `DELETE FROM ${tenantTable('schedule_exceptions')} WHERE schedule_id = $1::uuid AND exception_date = $2::date`,
      [context.scheduleId, today!.d]
    );
    expect(response.status >= 400 || hoursAfter === 1).toBe(true);
  });
});

// ───────────────────────── Paiement : concurrence et rejeu ─────────────────────────

describe('Paiement de salaire : pas de doublon, même concurrent ou rejoué', () => {
  const seedVacataire = async (month: string, hoursEach: number, count: number) => {
    const teacherId = await createTeacher('vacataire', { hourlyRate: 2000 });
    for (let i = 0; i < count; i += 1) {
      await insertSession({
        teacherId, date: `${month.slice(0, 7)}-${String(2 + i).padStart(2, '0')}`, validation: 'approved', validatedHours: hoursEach,
      });
    }
    const recordId = await createSalaryRecord({
      teacherId, month, hoursDone: hoursEach * count, hourlyRate: 2000, totalFcfa: hoursEach * count * 2000, contract: 'vacataire',
    });
    return { teacherId, recordId };
  };

  it('deux paiements simultanés de 6 h sur 10 h dues, clés différentes : un seul passe', async () => {
    const director = await getAuthHeaders('director');
    const { recordId } = await seedVacataire('2076-05-01', 5, 2);

    const pay = (requestId: string) =>
      request().patch(`/api/v1/billing/salary/${recordId}/status`).set(director).send({ status: 'paid', hoursToPay: 6, requestId });
    const [a, b] = await Promise.all([pay(randomUUID()), pay(randomUUID())]);

    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const paid = await paymentsOf(recordId);
    expect(paid.count).toBe(1);
    expect(paid.hours).toBe(6);
    expect(paid.amount).toBe(12000);
  });

  it('deux envois simultanés de la même clé (rejeu hors ligne) : un seul paiement', async () => {
    const director = await getAuthHeaders('director');
    const { recordId } = await seedVacataire('2076-06-01', 5, 2);
    const requestId = randomUUID();

    const pay = () => request().patch(`/api/v1/billing/salary/${recordId}/status`).set(director).send({ status: 'paid', hoursToPay: 3, requestId });
    const [a, b] = await Promise.all([pay(), pay()]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect((await paymentsOf(recordId)).count).toBe(1);
  });

  it('permanent : double clic sans clé, un seul versement, le second répond 409', async () => {
    const director = await getAuthHeaders('director');
    const teacherId = await createTeacher('permanent', { monthlySalary: 350000 });
    const recordId = await createSalaryRecord({ teacherId, month: '2076-07-01', hoursDone: 0, hourlyRate: 0, totalFcfa: 350000, contract: 'permanent' });

    const pay = () => request().patch(`/api/v1/billing/salary/${recordId}/status`).set(director).send({ status: 'paid' });
    const [a, b] = await Promise.all([pay(), pay()]);

    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const paid = await paymentsOf(recordId);
    expect(paid.count).toBe(1);
    expect(paid.amount).toBe(350000);
  });

  it('paiement groupé rejoué : la seconde passe ne paie rien (lignes ignorées)', async () => {
    const director = await getAuthHeaders('director');
    const { recordId } = await seedVacataire('2076-08-01', 5, 2);
    const body = { items: [{ recordId, hoursToPay: 10 }] };

    const first = await request().post('/api/v1/billing/salary/bulk-mark-paid').set(director).send(body);
    const second = await request().post('/api/v1/billing/salary/bulk-mark-paid').set(director).send(body);

    expect(first.body.paid).toBe(1);
    expect(second.body.paid).toBe(0);
    expect(second.body.skipped).toBe(1);
    expect((await paymentsOf(recordId)).hours).toBe(10);
  });

  it('une séance validée après un paiement partiel devient un complément, pas un impayé (statut jamais rétrogradé)', async () => {
    const director = await getAuthHeaders('director');
    const { teacherId, recordId } = await seedVacataire('2076-09-01', 5, 2);
    const paid = await request().patch(`/api/v1/billing/salary/${recordId}/status`).set(director)
      .send({ status: 'paid', hoursToPay: 10, requestId: randomUUID() });
    expect(paid.status).toBe(200);

    // Nouvelle séance validée plus tard sur le mois soldé.
    const late = await insertSession({ teacherId, date: '2076-09-20', validation: 'pending', geo: 'suspicious', checkedOut: true, actualMinutes: 60 });
    const approved = await request().patch(`/api/v1/validations/${late}/approve`).set(director).send({ validated_hours: 1 });
    expect(approved.status).toBe(200);

    const [record] = await queryTenant<{ status: string; hours_done: string }>(
      `SELECT status::text, hours_done::text FROM ${tenantTable('salary_records')} WHERE id = $1::uuid`, [recordId]
    );
    expect(record!.status).toBe('paid');
    expect(Number(record!.hours_done)).toBe(11);
    // Le complément reste payable : 1 h, et pas davantage.
    const complement = await request().patch(`/api/v1/billing/salary/${recordId}/status`).set(director)
      .send({ status: 'paid', hoursToPay: 1, requestId: randomUUID() });
    expect(complement.status).toBe(200);
    const tooMuch = await request().patch(`/api/v1/billing/salary/${recordId}/status`).set(director)
      .send({ status: 'paid', hoursToPay: 0.5, requestId: randomUUID() });
    expect(tooMuch.status).toBe(400);
  });
});

// ───────────────────────── Règle « heures courtes » : JS (check-out) = SQL (file des validations) ─────────────────────────

describe('Règle « heures courtes » : même résultat en JS et en SQL', () => {
  it('500 cas aléatoires dont les bornes exactes', async () => {
    const { sql } = await import('drizzle-orm');
    const { isBeyondCourseToleranceSql } = await import('../../src/shared/attendance/review-markers.js');
    const { isBeyondCourseTolerance } = await import('../../src/modules/attendance/attendance.service.js');

    const date = '2077-06-02';
    const slotStart = new Date(`${date}T08:00:00.000Z`);
    const slotEnd = new Date(`${date}T09:00:00.000Z`);
    let seed = 20261126;
    const rand = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };

    const cases: Array<{ lateTol: number; outTol: number; inSec: number; outSec: number }> = [];
    for (let i = 0; i < 500; i += 1) {
      const lateTol = Math.floor(rand() * 31);
      const outTol = Math.floor(rand() * 16);
      const exact = i % 5 === 0;
      const inSec = exact ? lateTol * 60 + (Math.floor(rand() * 3) - 1) : Math.floor(rand() * 3000) - 600;
      const outSec = exact ? -outTol * 60 + (Math.floor(rand() * 3) - 1) : Math.floor(rand() * 2400) - 1800;
      cases.push({ lateTol, outTol, inSec, outSec });
    }

    const mismatches: string[] = [];
    await withTenantClient(async (_client, db) => {
      const executor = db as { execute: (q: unknown) => Promise<{ rows: Array<{ beyond: boolean }> }> };
      for (const c of cases) {
        const checkedIn = new Date(slotStart.getTime() + c.inSec * 1000);
        const checkedOut = new Date(slotEnd.getTime() + c.outSec * 1000);
        const js = isBeyondCourseTolerance({
          checkedInAt: checkedIn, checkedOutAt: checkedOut, slotStart, slotEnd,
          lateArrivalToleranceMinutes: c.lateTol, checkoutToleranceMinutes: c.outTol,
        });
        const result = await executor.execute(sql`
          WITH feature_flags AS (SELECT ${c.lateTol}::int AS late_arrival_tolerance_minutes, ${c.outTol}::int AS checkout_tolerance_minutes)
          SELECT ${isBeyondCourseToleranceSql} AS beyond
          FROM (SELECT ${date}::date AS date, ${checkedIn.toISOString()}::timestamptz AS checked_in_at,
                       ${checkedOut.toISOString()}::timestamptz AS checked_out_at, NULL::timestamptz AS room_scan_end_at,
                       NULL::int AS actual_minutes) at
          CROSS JOIN (SELECT '08:00'::time AS start_time, '09:00'::time AS end_time) ts
        `);
        if (result.rows[0]?.beyond !== js) mismatches.push(JSON.stringify({ ...c, js, sql: result.rows[0]?.beyond }));
      }
    });
    expect(mismatches).toEqual([]);
  });
});

afterAll(async () => {
  await queryPublic(`SELECT 1`);
});
