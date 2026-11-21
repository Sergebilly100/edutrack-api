/**
 * « Heures réelles » : la règle en vigueur AU POINTAGE (retour de Serge, nov. 2026).
 *
 * Avant, la paie, le tableau de progression et la file des validations lisaient l'état ACTUEL
 * de l'option : l'activer ou la désactiver changeait rétroactivement les heures des cours déjà
 * faits, et la carte « Heures effectuées » (règle propre) divergeait du tableau.
 *
 * Désormais `attendances_teacher.real_hours_enabled` mémorise la règle au pointage ; paie,
 * tableau et cartes passent par la même règle (shared/salary/salary-recompute.ts).
 */
import { readFile } from 'node:fs/promises';

import { afterAll, describe, expect, it } from 'vitest';

import { TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable, useLegacyScheduleFixtures } from './setup.js';

// Le test des cartes insère son créneau en SQL (créneau « historique », audit T12 C5).
useLegacyScheduleFixtures();

const MIGRATION_FILE = new URL('../../src/shared/database/migrations/0118_attendance_real_hours_snapshot.sql', import.meta.url);

const daysAgo = (days: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
};

const setUseRealHours = async (enabled: boolean): Promise<void> => {
  await queryPublic(
    `WITH tenant_row AS (
       INSERT INTO public.tenants (name, subdomain, schema_name)
       VALUES ($1, $2, $2)
       ON CONFLICT (schema_name) DO UPDATE SET updated_at = NOW()
       RETURNING id
     )
     INSERT INTO public.school_sms_features (tenant_id, use_real_hours)
     SELECT id, $3 FROM tenant_row
     ON CONFLICT ON CONSTRAINT school_sms_features_tenant_unique
     DO UPDATE SET use_real_hours = EXCLUDED.use_real_hours`,
    [`Integration ${TEST_SCHEMA_NAME}`, TEST_SCHEMA_NAME, enabled]
  );
};

const tenantId = async (): Promise<string> => {
  const [row] = await queryPublic<{ id: string }>(`SELECT id FROM public.tenants WHERE schema_name = $1`, [TEST_SCHEMA_NAME]);
  if (!row) throw new Error('[test] école de test introuvable');
  return row.id;
};

const clearFeatureAudit = async (): Promise<void> => {
  await queryPublic(
    `DELETE FROM public.audit_financial_events WHERE tenant_id = $1::uuid AND action = 'update_school_features'`,
    [await tenantId()]
  );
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

type InsertInput = {
  scheduleId?: string;
  date: string;
  status?: string;
  snapshot: boolean | null;
  actualMinutes?: number | null;
  validation?: string;
};

const insertAttendance = async (input: InsertInput): Promise<string> => {
  const context = getSeedContext();
  const [row] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('attendances_teacher')}
       (teacher_id, schedule_id, date, status, checked_in_at, actual_minutes, validation_status, real_hours_enabled, room_mismatch, qr_alert_sent)
     VALUES ($1::uuid, $2::uuid, $3::date, $4::attendance_teacher_status, $3::date + time '08:00', $5::int,
             $6::attendance_validation_status, $7::boolean, false, false)
     RETURNING id`,
    [
      context.teacherId,
      input.scheduleId ?? context.scheduleId,
      input.date,
      input.status ?? 'present',
      input.actualMinutes ?? null,
      input.validation ?? 'not_required',
      input.snapshot,
    ]
  );
  return row!.id;
};

/** Heures de la séance selon la règle unique de paie (celle de la paie, du tableau et des cartes). */
const hoursOf = async (attendanceId: string): Promise<number> => {
  const { Client } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const { sql } = await import('drizzle-orm');
  const { attendanceHoursSql } = await import('../../src/shared/salary/salary-recompute.js');
  const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
  await client.connect();
  try {
    await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
    const result = await drizzle(client).execute<{ hours: string }>(sql`
      SELECT (${attendanceHoursSql()})::numeric(8,2)::text AS hours
      FROM attendances_teacher at
      INNER JOIN schedules s ON s.id = at.schedule_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      WHERE at.id = ${attendanceId}::uuid
    `);
    return Number(result.rows[0]?.hours ?? 'NaN');
  } finally {
    await client.end();
  }
};

afterAll(async () => {
  await setUseRealHours(false);
  await clearFeatureAudit();
});

describe('règle unique de paie : l’instantané du pointage prime sur l’option actuelle', () => {
  it('sans check-out : séance pointée hors heures réelles → heures prévues ; pointée en heures réelles → 0 ; sans instantané → option actuelle', async () => {
    const planned = await plannedHoursOfSeedSlot();
    const beforeActivation = await insertAttendance({ date: '2023-03-06', snapshot: false });
    const duringActivation = await insertAttendance({ date: '2023-03-07', snapshot: true });
    const unknown = await insertAttendance({ date: '2023-03-08', snapshot: null });

    // Option activée aujourd'hui : le cours d'avant l'activation garde ses heures prévues (cas démo).
    await setUseRealHours(true);
    expect(await hoursOf(beforeActivation)).toBe(planned);
    expect(await hoursOf(duringActivation)).toBe(0);
    expect(await hoursOf(unknown)).toBe(0);

    // Option désactivée ensuite : le cours pointé en heures réelles ne redevient PAS payé d'office.
    await setUseRealHours(false);
    expect(await hoursOf(beforeActivation)).toBe(planned);
    expect(await hoursOf(duringActivation)).toBe(0);
    expect(await hoursOf(unknown)).toBe(planned);
  });

  it('une décision du directeur et une durée mesurée restent prioritaires sur l’instantané', async () => {
    const planned = await plannedHoursOfSeedSlot();
    await setUseRealHours(true);
    const measured = await insertAttendance({ date: '2023-03-09', snapshot: true, actualMinutes: 30 });
    const granted = await insertAttendance({ date: '2023-03-10', snapshot: true, validation: 'approved' });
    await queryTenant(`UPDATE ${tenantTable('attendances_teacher')} SET validated_hours = 0.5 WHERE id = $1::uuid`, [granted]);
    const inReview = await insertAttendance({ date: '2023-03-11', snapshot: false, validation: 'pending' });

    expect(await hoursOf(measured)).toBe(planned);
    expect(await hoursOf(granted)).toBe(0.5);
    expect(await hoursOf(inReview)).toBe(0);
  });
});

describe('reprise de l’historique (migration 0118) : règle en vigueur à l’heure du pointage', () => {
  const backfillStatement = async (): Promise<string> => {
    const content = await readFile(MIGRATION_FILE, 'utf8');
    const statement = content.split('--> statement-breakpoint')[1];
    if (!statement) throw new Error('[test] reprise de l’historique introuvable dans la migration');
    return statement.replaceAll('"tenant"', `"${TEST_SCHEMA_NAME}"`);
  };

  const addFeatureEvent = async (at: string, before: boolean | null, after: boolean): Promise<void> => {
    await queryPublic(
      `INSERT INTO public.audit_financial_events (tenant_id, actor_role, action, payload_before, payload_after, created_at)
       VALUES ($1::uuid, 'super_admin', 'update_school_features', $2::jsonb, $3::jsonb, $4::timestamptz)`,
      [
        await tenantId(),
        before === null ? null : JSON.stringify({ use_real_hours: before, geo_check_enabled: false }),
        JSON.stringify({ use_real_hours: after, geo_check_enabled: false }),
        at,
      ]
    );
  };

  const snapshotOf = async (attendanceId: string): Promise<boolean | null> => {
    const [row] = await queryTenant<{ real_hours_enabled: boolean | null }>(
      `SELECT real_hours_enabled FROM ${tenantTable('attendances_teacher')} WHERE id = $1::uuid`,
      [attendanceId]
    );
    return row!.real_hours_enabled;
  };

  it('reconstitue la règle de chaque pointage depuis le journal activation / désactivation / réactivation', async () => {
    await setUseRealHours(true);
    await clearFeatureAudit();
    // Activation le 8 mars, désactivation le 10, réactivation le 12 (première entrée sans état « avant »).
    await addFeatureEvent('2023-03-08T10:00:00Z', null, true);
    await addFeatureEvent('2023-03-10T10:00:00Z', true, false);
    await addFeatureEvent('2023-03-12T10:00:00Z', false, true);

    try {
      const beforeFirst = await insertAttendance({ date: '2023-03-06', snapshot: null });
      const whileOn = await insertAttendance({ date: '2023-03-09', snapshot: null });
      const whileOff = await insertAttendance({ date: '2023-03-11', snapshot: null });
      const afterReactivation = await insertAttendance({ date: '2023-03-13', snapshot: null });
      const alreadySet = await insertAttendance({ date: '2023-03-14', snapshot: false });

      await queryTenant(await backfillStatement());

      expect(await snapshotOf(beforeFirst)).toBe(false);
      expect(await snapshotOf(whileOn)).toBe(true);
      expect(await snapshotOf(whileOff)).toBe(false);
      expect(await snapshotOf(afterReactivation)).toBe(true);
      // Idempotent : un instantané déjà mémorisé n'est jamais réécrit.
      expect(await snapshotOf(alreadySet)).toBe(false);
    } finally {
      await clearFeatureAudit();
    }
  });

  it('sans journal, la reprise retient l’option actuelle de l’école', async () => {
    await clearFeatureAudit();
    const id = await insertAttendance({ date: '2023-03-15', snapshot: null });

    await setUseRealHours(true);
    await queryTenant(await backfillStatement());
    expect(await snapshotOf(id)).toBe(true);

    await queryTenant(`UPDATE ${tenantTable('attendances_teacher')} SET real_hours_enabled = NULL WHERE id = $1::uuid`, [id]);
    await setUseRealHours(false);
    await queryTenant(await backfillStatement());
    expect(await snapshotOf(id)).toBe(false);
  });
});

describe('pointage : la règle est mémorisée à l’arrivée et respectée à la fin du cours', () => {
  const readSnapshot = async (date: string) => {
    const context = getSeedContext();
    const [row] = await queryTenant<{ real_hours_enabled: boolean | null }>(
      `SELECT real_hours_enabled FROM ${tenantTable('attendances_teacher')}
       WHERE teacher_id = $1::uuid AND schedule_id = $2::uuid AND date = $3::date`,
      [context.teacherId, context.scheduleId, date]
    );
    return row?.real_hours_enabled;
  };

  it('le check-in mémorise l’option en vigueur', async () => {
    const context = getSeedContext();
    const teacher = await getAuthHeaders('teacher');

    await setUseRealHours(true);
    const on = await request().post('/api/v1/attendance/check-in').set(teacher)
      .send({ schedule_id: context.scheduleId, date: daysAgo(2) });
    expect(on.status).toBe(200);
    expect(await readSnapshot(daysAgo(2))).toBe(true);

    await setUseRealHours(false);
    const off = await request().post('/api/v1/attendance/check-in').set(teacher)
      .send({ schedule_id: context.scheduleId, date: daysAgo(3) });
    expect(off.status).toBe(200);
    expect(await readSnapshot(daysAgo(3))).toBe(false);
  });

  const slotTimes = async (date: string) => {
    const [slot] = await queryTenant<{ checked_in_at: string; slot_end_at: string }>(
      `SELECT
         to_char(($1::date + ts.start_time + INTERVAL '40 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS checked_in_at,
         to_char(($1::date + ts.end_time) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS slot_end_at
       FROM ${tenantTable('schedules')} s
       INNER JOIN ${tenantTable('time_slots')} ts ON ts.id = s.time_slot_id
       WHERE s.id = $2::uuid`,
      [date, getSeedContext().scheduleId]
    );
    if (!slot) throw new Error('[test] créneau du seed introuvable');
    return slot;
  };

  const insertLate = async (date: string, snapshot: boolean) => {
    const context = getSeedContext();
    const slot = await slotTimes(date);
    const [row] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('attendances_teacher')}
         (teacher_id, schedule_id, date, status, checked_in_at, room_scan_end_at, validation_status, real_hours_enabled, room_mismatch, qr_alert_sent)
       VALUES ($1::uuid, $2::uuid, $3::date, 'late', $4::timestamptz, $5::timestamptz, 'not_required', $6::boolean, false, false)
       RETURNING id`,
      [context.teacherId, context.scheduleId, date, slot.checked_in_at, slot.slot_end_at, snapshot]
    );
    return { id: row!.id, slotEnd: slot.slot_end_at };
  };

  const checkOut = async (date: string, slotEnd: string) =>
    request().post('/api/v1/attendance/check-out').set(await getAuthHeaders('teacher'))
      .send({ schedule_id: getSeedContext().scheduleId, date, client_timestamp: slotEnd });

  it('arrivée en heures réelles puis option désactivée : la fin de cours reste soumise à validation', async () => {
    const date = daysAgo(5);
    const { id, slotEnd } = await insertLate(date, true);
    await setUseRealHours(false);

    expect((await checkOut(date, slotEnd)).status).toBe(200);
    const [stored] = await queryTenant<{ validation_status: string; validated_hours: string | null }>(
      `SELECT validation_status::text, validated_hours::text FROM ${tenantTable('attendances_teacher')} WHERE id = $1::uuid`,
      [id]
    );
    expect(stored).toEqual({ validation_status: 'pending', validated_hours: null });
    expect(await hoursOf(id)).toBe(0);
  });

  it('arrivée hors heures réelles puis option activée : pas de revue, heures prévues conservées', async () => {
    const date = daysAgo(6);
    const { id, slotEnd } = await insertLate(date, false);
    await setUseRealHours(true);

    expect((await checkOut(date, slotEnd)).status).toBe(200);
    const [stored] = await queryTenant<{ validation_status: string; validated_hours: string | null }>(
      `SELECT validation_status::text, validated_hours::text FROM ${tenantTable('attendances_teacher')} WHERE id = $1::uuid`,
      [id]
    );
    expect(stored).toEqual({ validation_status: 'not_required', validated_hours: null });
    expect(await hoursOf(id)).toBe(await plannedHoursOfSeedSlot());

    const pending = await request().get('/api/v1/validations/pending').set(await getAuthHeaders('director'));
    expect(pending.status).toBe(200);
    expect(pending.body.short_hours.some((entry: { attendanceId: string }) => entry.attendanceId === id)).toBe(false);
  });
});

describe('cartes salaires = tableau de progression (cas démo : retard sans scan de fin avant l’activation)', () => {
  it('une séance pointée hors heures réelles compte pareil dans la carte et dans le tableau, quelle que soit l’option actuelle', async () => {
    const context = getSeedContext();
    const director = await getAuthHeaders('director');
    const date = new Date();
    do {
      date.setUTCDate(date.getUTCDate() - 1);
    } while (date.getUTCDay() === 0);
    const dateIso = date.toISOString().slice(0, 10);
    const subject = `Snapshot heures ${Date.now()}`;

    const [source] = await queryTenant<{ schedule_period_id: string; class_id: string; room_id: string }>(
      `SELECT schedule_period_id, class_id, room_id FROM ${tenantTable('schedules')} WHERE id = $1::uuid`,
      [context.scheduleId]
    );
    const [slot] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('time_slots')} (label, start_time, end_time, sort_order)
       VALUES ($1, '08:00'::time, '10:00'::time, 997) RETURNING id`,
      [`snapshot-${Date.now()}`]
    );
    const [schedule] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('schedules')}
         (schedule_period_id, teacher_id, class_id, room_id, time_slot_id, day_of_week, subject, is_active)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7, true) RETURNING id`,
      [source!.schedule_period_id, context.teacherId, source!.class_id, source!.room_id, slot!.id, date.getUTCDay(), subject]
    );

    const cardCompletedHours = async (): Promise<number> => {
      const response = await request().get(`/api/v1/salaries/summary?month=${dateIso.slice(0, 7)}`).set(director);
      expect(response.status).toBe(200);
      return Number(response.body.economy.completedHours);
    };
    const tableHours = async (): Promise<number> => {
      const response = await request()
        .get(`/api/v1/teachers/attendance-stats?from=${dateIso}&to=${dateIso}&teacher_id=${context.teacherId}&subject=${encodeURIComponent(subject)}`)
        .set(director);
      expect(response.status).toBe(200);
      return Number(response.body[0]?.hours_done ?? 0);
    };

    try {
      await setUseRealHours(true);
      const baseline = await cardCompletedHours();
      // Retard, sans scan de fin ni durée mesurée, pointé avant l'activation des heures réelles.
      const attendanceId = await insertAttendance({ scheduleId: schedule!.id, date: dateIso, status: 'late', snapshot: false });

      expect(await tableHours()).toBe(2);
      expect((await cardCompletedHours()) - baseline).toBe(2);

      // Désactiver l'option ne change rien à ce cours.
      await setUseRealHours(false);
      expect(await tableHours()).toBe(2);
      expect((await cardCompletedHours()) - baseline).toBe(2);

      // Même séance pointée EN heures réelles, sans scan de fin : 0 h partout, option active ou non.
      await queryTenant(`UPDATE ${tenantTable('attendances_teacher')} SET real_hours_enabled = true WHERE id = $1::uuid`, [attendanceId]);
      for (const enabled of [true, false]) {
        await setUseRealHours(enabled);
        expect(await tableHours()).toBe(0);
        expect((await cardCompletedHours()) - baseline).toBe(0);
      }
    } finally {
      await queryTenant(`DELETE FROM ${tenantTable('attendances_teacher')} WHERE schedule_id = $1::uuid`, [schedule!.id]);
      await queryTenant(`DELETE FROM ${tenantTable('schedules')} WHERE id = $1::uuid`, [schedule!.id]);
      await queryTenant(`DELETE FROM ${tenantTable('time_slots')} WHERE id = $1::uuid`, [slot!.id]);
      await setUseRealHours(false);
    }
  });
});
