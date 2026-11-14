/**
 * Audit production readiness, Fix-Lot 2 « Validations sûres ».
 *
 * - F-T3-10 : le job de nuit ne doit pas auto-approuver un pointage GPS suspect
 *   antidaté et synchronisé tard, ni un pointage hors jour EDT, avant que le
 *   directeur ait pu le voir (l'ancienneté se compte depuis la synchro).
 * - F-T2-05 : sanction / tolérance de fin de scan et annulation de sanction
 *   s'exécutent dans UNE transaction, avec verrou de la présence en première
 *   requête (aucune écriture partielle, une seule action concurrente réussit).
 */
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import {
  TEST_SCHEMA_NAME,
  getAuthHeaders,
  getSeedContext,
  queryTenant,
  request,
  tenantTable,
} from './setup.js';

const withTenantClient = async <T>(
  callback: (client: import('pg').Client, db: never) => Promise<T>
): Promise<T> => {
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

const runGeoAutoApprove = async (): Promise<number> => {
  const { autoApproveOldGeoValidations } = await import(
    '../../src/modules/attendance/attendance.geo-auto-approve.js'
  );
  return withTenantClient((_client, db) => autoApproveOldGeoValidations(db, TEST_SCHEMA_NAME));
};

type SlotInfo = { day_of_week: number; start_time: string; end_time: string };

const readSlot = async (): Promise<SlotInfo> => {
  const [row] = await queryTenant<SlotInfo>(
    `SELECT s.day_of_week, ts.start_time::text, ts.end_time::text
       FROM ${tenantTable('schedules')} s
       INNER JOIN ${tenantTable('time_slots')} ts ON ts.id = s.time_slot_id
      WHERE s.id = $1`,
    [getSeedContext().scheduleId]
  );
  return row!;
};

/** Dernier jour ISO `dow` situé au moins `minDaysAgo` jours avant aujourd'hui. */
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

const insertGeoAttendance = async (input: {
  date: string;
  checkedInOffsetMinutes: number; // depuis le début du créneau
  syncedAt: 'on_time' | 'late' | 'null';
}): Promise<string> => {
  const [row] = await queryTenant<{ id: string }>(
    `
      INSERT INTO ${tenantTable('attendances_teacher')} (
        teacher_id, schedule_id, date, status, checked_in_at, synced_at,
        validation_status, geo_status
      )
      SELECT
        $1, $2, $3::date, 'present',
        ($3::date + ts.start_time + ($4::int * INTERVAL '1 minute')) AT TIME ZONE 'Africa/Abidjan',
        CASE $5::text
          WHEN 'on_time' THEN ($3::date + ts.start_time + INTERVAL '2 minutes') AT TIME ZONE 'Africa/Abidjan'
          WHEN 'late' THEN ($3::date + ts.end_time + INTERVAL '1 day') AT TIME ZONE 'Africa/Abidjan'
          ELSE NULL
        END,
        'pending', 'suspicious'
      FROM ${tenantTable('schedules')} s
      INNER JOIN ${tenantTable('time_slots')} ts ON ts.id = s.time_slot_id
      WHERE s.id = $2
      RETURNING id
    `,
    [getSeedContext().teacherId, getSeedContext().scheduleId, input.date, input.checkedInOffsetMinutes, input.syncedAt]
  );
  return row!.id;
};

const readValidation = async (id: string) => {
  const [row] = await queryTenant<{ validation_status: string; geo_status: string }>(
    `SELECT validation_status::text, geo_status::text FROM ${tenantTable('attendances_teacher')} WHERE id = $1`,
    [id]
  );
  return row!;
};

describe('F-T3-10 : auto-approbation nocturne des pointages GPS suspects', () => {
  it('laisse en attente un pointage antidaté synchronisé tard', async () => {
    const slot = await readSlot();
    const date = await lastDateOnWeekday(slot.day_of_week, 14);
    const id = await insertGeoAttendance({ date, checkedInOffsetMinutes: 1, syncedAt: 'late' });

    await runGeoAutoApprove();

    expect((await readValidation(id)).validation_status).toBe('pending');
  });

  it("laisse en attente un pointage daté d'un autre jour que l'EDT", async () => {
    const slot = await readSlot();
    const onSchedule = await lastDateOnWeekday(slot.day_of_week, 14);
    const [off] = await queryTenant<{ d: string }>(`SELECT ($1::date - 1)::text AS d`, [onSchedule]);
    const id = await insertGeoAttendance({ date: off!.d, checkedInOffsetMinutes: 1, syncedAt: 'on_time' });

    await runGeoAutoApprove();

    expect((await readValidation(id)).validation_status).toBe('pending');
  });

  it("n'accorde aucune heure payable aux deux pointages restés en attente", async () => {
    const slot = await readSlot();
    const onSchedule = await lastDateOnWeekday(slot.day_of_week, 14);
    const [off] = await queryTenant<{ d: string }>(`SELECT ($1::date - 1)::text AS d`, [onSchedule]);
    const lateId = await insertGeoAttendance({ date: onSchedule, checkedInOffsetMinutes: 1, syncedAt: 'late' });
    const offId = await insertGeoAttendance({ date: off!.d, checkedInOffsetMinutes: 1, syncedAt: 'on_time' });

    await runGeoAutoApprove();

    const { attendanceHoursSql } = await import('../../src/shared/salary/salary-recompute.js');
    const hours = await withTenantClient(async (_client, db) => {
      const result = await (db as { execute: (q: unknown) => Promise<{ rows: Array<{ hours: string }> }> }).execute(sql`
        SELECT COALESCE(SUM(${attendanceHoursSql()}), 0)::text AS hours
        FROM attendances_teacher at
        INNER JOIN schedules s ON s.id = at.schedule_id
        INNER JOIN time_slots ts ON ts.id = s.time_slot_id
        WHERE at.id IN (${lateId}::uuid, ${offId}::uuid)
      `);
      return Number(result.rows[0]?.hours ?? 'NaN');
    });
    expect(hours).toBe(0);
    expect((await readValidation(lateId)).validation_status).toBe('pending');
    expect((await readValidation(offId)).validation_status).toBe('pending');
  });

  it('auto-approuve toujours un vrai pointage GPS suspect ancien, synchronisé à l’heure', async () => {
    const slot = await readSlot();
    const date = await lastDateOnWeekday(slot.day_of_week, 14);
    const id = await insertGeoAttendance({ date, checkedInOffsetMinutes: 1, syncedAt: 'on_time' });

    const approved = await runGeoAutoApprove();

    expect(approved).toBe(1);
    expect(await readValidation(id)).toEqual({ validation_status: 'approved', geo_status: 'verified' });
  });

  it('auto-approuve un pointage historique sans synchro (synced_at NULL) de plus de 7 jours', async () => {
    const slot = await readSlot();
    const date = await lastDateOnWeekday(slot.day_of_week, 14);
    const id = await insertGeoAttendance({ date, checkedInOffsetMinutes: 1, syncedAt: 'null' });

    await runGeoAutoApprove();

    expect((await readValidation(id)).validation_status).toBe('approved');
  });
});

// ── F-T2-05 ────────────────────────────────────────────────────────────────

const insertCheckedInAttendance = async (): Promise<string> => {
  const [row] = await queryTenant<{ id: string }>(
    `
      INSERT INTO ${tenantTable('attendances_teacher')} (
        teacher_id, schedule_id, date, status, checked_in_at, validation_status
      )
      VALUES ($1, $2, '2024-03-15'::date, 'present', NOW() - INTERVAL '2 hours', 'not_required')
      RETURNING id
    `,
    [getSeedContext().teacherId, getSeedContext().scheduleId]
  );
  return row!.id;
};

const readEndScan = async (id: string) => {
  const [row] = await queryTenant<{
    end_scan_action: string | null;
    end_scan_action_cancelled_at: string | null;
    validation_status: string;
    status: string;
  }>(
    `SELECT end_scan_action::text, end_scan_action_cancelled_at::text, validation_status::text, status::text
       FROM ${tenantTable('attendances_teacher')} WHERE id = $1`,
    [id]
  );
  return row!;
};

const countNotifications = async (type: string): Promise<number> => {
  const [row] = await queryTenant<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM ${tenantTable('notifications_log')} WHERE type = $1`,
    [type]
  );
  return row?.n ?? 0;
};

/** Fait échouer l'insertion de la notification (dernière écriture de l'action). */
const withFailingNotificationInsert = async (type: string, body: () => Promise<void>): Promise<void> => {
  await queryTenant(`
    CREATE OR REPLACE FUNCTION ${tenantTable('fix_lot2_fail_notification')}() RETURNS trigger AS $$
    BEGIN
      IF NEW.type = '${type}' THEN
        RAISE EXCEPTION 'echec injecte fix-lot2';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await queryTenant(`
    CREATE TRIGGER fix_lot2_fail_notification BEFORE INSERT ON ${tenantTable('notifications_log')}
    FOR EACH ROW EXECUTE FUNCTION ${tenantTable('fix_lot2_fail_notification')}()
  `);
  try {
    await body();
  } finally {
    await queryTenant(`DROP TRIGGER IF EXISTS fix_lot2_fail_notification ON ${tenantTable('notifications_log')}`);
    await queryTenant(`DROP FUNCTION IF EXISTS ${tenantTable('fix_lot2_fail_notification')}()`);
  }
};

describe('F-T2-05 : actions de fin de scan transactionnelles', () => {
  it("n'écrit rien si la notification échoue après la sanction", async () => {
    const id = await insertCheckedInAttendance();
    const headers = await getAuthHeaders('director');

    await withFailingNotificationInsert('scan_end_sanction', async () => {
      const response = await request()
        .post('/api/v1/validations/end-scan-action')
        .set(headers)
        .send({ attendance_id: id, action: 'sanctioned', reason: 'Absent confirmé' });
      expect(response.status).toBe(500);
    });

    const row = await readEndScan(id);
    expect(row.end_scan_action).toBeNull();
    expect(row.validation_status).toBe('not_required');
    expect(row.status).toBe('present');
  });

  it("n'écrit rien si la notification échoue après la tolérance avec heures", async () => {
    const id = await insertCheckedInAttendance();
    const headers = await getAuthHeaders('director');

    await withFailingNotificationInsert('scan_end_warning', async () => {
      const response = await request()
        .post('/api/v1/validations/end-scan-action')
        .set(headers)
        .send({ attendance_id: id, action: 'warned', reason: 'Oubli', validated_hours: 1 });
      expect(response.status).toBe(500);
    });

    const row = await readEndScan(id);
    expect(row.end_scan_action).toBeNull();
    expect(row.validation_status).toBe('not_required');
  });

  it("n'écrit rien si la notification échoue lors de l'annulation d'une sanction", async () => {
    const id = await insertCheckedInAttendance();
    const headers = await getAuthHeaders('director');
    const cancelledBefore = await countNotifications('scan_end_sanction_cancelled');
    const created = await request()
      .post('/api/v1/validations/end-scan-action')
      .set(headers)
      .send({ attendance_id: id, action: 'sanctioned', reason: 'Absent confirmé' });
    expect(created.status).toBe(200);

    await withFailingNotificationInsert('scan_end_sanction_cancelled', async () => {
      const response = await request()
        .post('/api/v1/validations/cancel-end-scan-sanction')
        .set(headers)
        .send({ attendance_id: id, reason: 'Erreur de saisie' });
      expect(response.status).toBe(500);
    });

    const row = await readEndScan(id);
    expect(row.end_scan_action).toBe('sanctioned');
    expect(row.end_scan_action_cancelled_at).toBeNull();
    expect(row.validation_status).toBe('rejected');
    expect((await countNotifications('scan_end_sanction_cancelled')) - cancelledBefore).toBe(0);
  });

  it("une action posée en concurrence pendant l'attente du verrou fait répondre 409 END_SCAN_ACTION_ALREADY_SET", async () => {
    const id = await insertCheckedInAttendance();
    const headers = await getAuthHeaders('director');

    await withTenantClient(async (client) => {
      // Un autre directeur tient la ligne et pose « warned » avant de valider.
      await client.query('BEGIN');
      await client.query(`SELECT id FROM attendances_teacher WHERE id = $1 FOR UPDATE`, [id]);

      let settled = false;
      const pending = request()
        .post('/api/v1/validations/end-scan-action')
        .set(headers)
        .send({ attendance_id: id, action: 'sanctioned', reason: 'Seconde action' })
        .then((response) => {
          settled = true;
          return response;
        });

      await new Promise((resolve) => setTimeout(resolve, 600));
      // Avec le verrou en première requête, la requête attend : elle ne peut pas être terminée.
      expect(settled).toBe(false);

      await client.query(
        `UPDATE attendances_teacher
            SET end_scan_action = 'warned', end_scan_action_at = NOW(), end_scan_action_reason = 'Première action'
          WHERE id = $1`,
        [id]
      );
      await client.query('COMMIT');

      const response = await pending;
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('END_SCAN_ACTION_ALREADY_SET');
    });

    const row = await readEndScan(id);
    expect(row.end_scan_action).toBe('warned');
    expect(row.validation_status).toBe('not_required');
  });

  it('deux sanctions simultanées : une seule réussit', async () => {
    const id = await insertCheckedInAttendance();
    const headers = await getAuthHeaders('director');
    const notificationsBefore = await countNotifications('scan_end_sanction');

    const send = () =>
      request()
        .post('/api/v1/validations/end-scan-action')
        .set(headers)
        .send({ attendance_id: id, action: 'sanctioned', reason: 'Absent confirmé' });
    const responses = await Promise.all([send(), send()]);

    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);
    expect((await countNotifications('scan_end_sanction')) - notificationsBefore).toBe(1);
  });
});
