/**
 * Une séance « à valider » ne disparaît jamais de la liste, même si un réglage lu à chaque
 * lecture (tolérance de retard) change après le pointage.
 *
 * Bug constaté (nov. 2026) : relever la tolérance de retard sortait la séance de la liste et du
 * compteur ; elle restait « en attente » (0 h payée), invisible et sans action possible.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable } from './setup.js';

const setTolerance = async (minutes: number) => {
  await queryPublic(
    `INSERT INTO public.tenants (name, subdomain, schema_name) VALUES ($1, $2, $2)
     ON CONFLICT (schema_name) DO UPDATE SET updated_at = NOW()`,
    [`Pending visibility ${TEST_SCHEMA_NAME}`, TEST_SCHEMA_NAME]
  );
  await queryPublic(`UPDATE public.tenants SET teacher_late_tolerance_minutes = $2 WHERE schema_name = $1`, [TEST_SCHEMA_NAME, minutes]);
};

afterEach(async () => {
  await setTolerance(15);
});

describe('séance en attente : toujours visible et comptée', () => {
  it('relever la tolérance de retard ne la fait pas disparaître de la liste ni du compteur', async () => {
    const context = getSeedContext();
    const director = await getAuthHeaders('director');
    await setTolerance(15);
    // Jour de la semaine du créneau, pour éviter le marqueur « hors EDT ».
    const [day] = await queryTenant<{ date: string }>(
      `SELECT ('2023-07-10'::date + (day_of_week - 1))::text AS date FROM ${tenantTable('schedules')} WHERE id = $1::uuid`,
      [context.scheduleId]
    );
    const date = day!.date;
    const [slot] = await queryTenant<{ checked_in_at: string; slot_end_at: string }>(
      `SELECT to_char(($1::date + ts.start_time + INTERVAL '40 minutes') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS checked_in_at,
              to_char(($1::date + ts.end_time) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS slot_end_at
       FROM ${tenantTable('schedules')} s INNER JOIN ${tenantTable('time_slots')} ts ON ts.id = s.time_slot_id WHERE s.id = $2::uuid`,
      [date, context.scheduleId]
    );
    const [row] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('attendances_teacher')}
         (teacher_id, schedule_id, date, status, checked_in_at, checked_out_at, room_scan_end_at, actual_minutes, validation_status, real_hours_enabled, room_mismatch, qr_alert_sent)
       VALUES ($1::uuid, $2::uuid, $3::date, 'late', $4::timestamptz, $5::timestamptz, $5::timestamptz, 20, 'pending', true, false, false) RETURNING id`,
      [context.teacherId, context.scheduleId, date, slot!.checked_in_at, slot!.slot_end_at]
    );

    const isListed = async () => {
      const response = await request().get('/api/v1/validations/pending').set(director);
      expect(response.status).toBe(200);
      return [...response.body.short_hours, ...response.body.gps_suspicious]
        .some((item: { attendanceId: string }) => item.attendanceId === row!.id);
    };
    const total = async () => (await request().get('/api/v1/validations/pending/count').set(director)).body.total as number;

    expect(await isListed()).toBe(true);
    // Colonne « Cours » : le libellé court (abréviation EDT) est toujours fourni, au pire le nom complet.
    const listed = await request().get('/api/v1/validations/pending').set(director);
    const item = [...listed.body.short_hours, ...listed.body.gps_suspicious]
      .find((entry: { attendanceId: string }) => entry.attendanceId === row!.id);
    expect(typeof item.courseDisplay).toBe('string');
    expect(item.courseDisplay.length).toBeGreaterThan(0);
    const countBefore = await total();

    await setTolerance(60);
    expect(await isListed()).toBe(true);
    expect(await total()).toBe(countBefore);

    // Toujours actionnable : la direction peut la traiter.
    const approved = await request().patch(`/api/v1/validations/${row!.id}/approve`).set(director).send({});
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(await isListed()).toBe(false);
  });
});
