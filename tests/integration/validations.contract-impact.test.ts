/**
 * Validation horaire : l'effet d'une décision dépend du contrat (retour de Serge, nov. 2026).
 *
 * - vacataire (payé à l'heure) : les heures validées entrent dans la paie ;
 * - permanent (salaire fixe) : aucun impact financier, seulement l'heure réelle et l'assiduité.
 *
 * Les messages au professeur (dans l'app), la liste des validations et l'alerte de paiement
 * (heures en attente de décision) doivent suivre cette distinction.
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  TEST_SCHEMA_NAME,
  getAuthHeaders,
  getSeedContext,
  queryPublic,
  queryTenant,
  request,
  tenantTable,
  useLegacyScheduleFixtures,
} from './setup.js';

// Le test de l'alerte de paiement insère son créneau en SQL (créneau « historique », audit T12 C5).
useLegacyScheduleFixtures();

const setContract = async (contract: 'vacataire' | 'permanent'): Promise<void> => {
  const context = getSeedContext();
  if (contract === 'permanent') {
    await queryTenant(`UPDATE ${tenantTable('teachers')} SET type = 'permanent', monthly_salary = 180000 WHERE id = $1::uuid`, [context.teacherId]);
  } else {
    await queryTenant(`UPDATE ${tenantTable('teachers')} SET type = 'vacataire', monthly_salary = NULL WHERE id = $1::uuid`, [context.teacherId]);
  }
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

let dayOffset = 20;
const nextDate = (): string => `2023-05-${String(dayOffset++).padStart(2, '0')}`;

/** Présence « heures courtes » en attente : 30 min mesurées sur le créneau du seed. */
const insertPending = async (): Promise<string> => {
  const context = getSeedContext();
  const [row] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('attendances_teacher')}
       (teacher_id, schedule_id, date, status, checked_in_at, actual_minutes, validation_status, real_hours_enabled, room_mismatch, qr_alert_sent)
     VALUES ($1::uuid, $2::uuid, $3::date, 'present', NOW() - INTERVAL '2 hours', 30, 'pending', true, false, false)
     RETURNING id`,
    [context.teacherId, context.scheduleId, nextDate()]
  );
  return row!.id;
};

const lastMessage = async (type: string, attendanceId: string): Promise<string> => {
  const [row] = await queryTenant<{ message: string }>(
    `SELECT message FROM ${tenantTable('notifications_log')}
     WHERE type = $1::notification_type AND related_id = $2::uuid
     ORDER BY created_at DESC LIMIT 1`,
    [type, attendanceId]
  );
  return row?.message ?? '';
};

afterEach(async () => {
  await setContract('vacataire');
  await setUseRealHours(false);
});

describe('liste des validations : le contrat du professeur est exposé', () => {
  it.each(['vacataire', 'permanent'] as const)('un %s remonte avec son contrat', async (contract) => {
    await setContract(contract);
    await setUseRealHours(true);
    const id = await insertPending();

    const response = await request().get('/api/v1/validations/pending').set(await getAuthHeaders('director'));
    expect(response.status).toBe(200);
    const items = [...response.body.short_hours, ...response.body.gps_suspicious] as Array<{ attendanceId: string; teacherType: string }>;
    expect(items.find((item) => item.attendanceId === id)?.teacherType).toBe(contract);
  });
});

describe('message au professeur après un accord d’heures', () => {
  it('vacataire : heures retenues sur les prévues et effet sur la paie', async () => {
    await setContract('vacataire');
    const id = await insertPending();
    const response = await request().patch(`/api/v1/validations/${id}/approve`).set(await getAuthHeaders('director')).send({ validated_hours: 0.25 });
    expect(response.status).toBe(200);

    const message = await lastMessage('attendance_approved', id);
    expect(message).toMatch(/retenues sur/);
    expect(message).toMatch(/seules ces heures sont payées/);
    expect(message).toMatch(/paie/);
    expect(message).not.toMatch(/salaire fixe/);
  });

  it('permanent : salaire fixe inchangé, effet sur les heures effectuées et l’assiduité, jamais de paie', async () => {
    await setContract('permanent');
    const id = await insertPending();
    const response = await request().patch(`/api/v1/validations/${id}/approve`).set(await getAuthHeaders('director')).send({ validated_hours: 0.25 });
    expect(response.status).toBe(200);

    const message = await lastMessage('attendance_approved', id);
    expect(message).toMatch(/retenues sur/);
    expect(message).toMatch(/salaire fixe n'est pas modifié/);
    expect(message).toMatch(/assiduité/);
    expect(message).not.toMatch(/paie|payées/);
  });
});

describe('message au professeur après un refus', () => {
  it('vacataire : le cours n’est pas comptabilisé dans la paie', async () => {
    await setContract('vacataire');
    const id = await insertPending();
    const response = await request().patch(`/api/v1/validations/${id}/reject`).set(await getAuthHeaders('director')).send({ reason: 'Cours non assuré' });
    expect(response.status).toBe(200);
    expect(await lastMessage('attendance_rejected', id)).toMatch(/n'est pas comptabilisé dans votre paie/);
  });

  it('permanent : le cours n’est pas compté dans les heures effectuées, salaire fixe inchangé', async () => {
    await setContract('permanent');
    const id = await insertPending();
    const response = await request().patch(`/api/v1/validations/${id}/reject`).set(await getAuthHeaders('director')).send({ reason: 'Cours non assuré' });
    expect(response.status).toBe(200);
    const message = await lastMessage('attendance_rejected', id);
    expect(message).toMatch(/heures effectuées \(assiduité\)/);
    expect(message).toMatch(/salaire fixe n'est pas modifié/);
    expect(message).not.toMatch(/paie/);
  });
});

describe('alerte au moment de marquer payé : heures en attente de décision', () => {
  it('le détail du salaire signale les cours dont les heures attendent la direction', async () => {
    const context = getSeedContext();
    const director = await getAuthHeaders('director');
    const date = new Date();
    do {
      date.setUTCDate(date.getUTCDate() - 1);
    } while (date.getUTCDay() === 0);
    const dateIso = date.toISOString().slice(0, 10);

    const [source] = await queryTenant<{ schedule_period_id: string; class_id: string; room_id: string }>(
      `SELECT schedule_period_id, class_id, room_id FROM ${tenantTable('schedules')} WHERE id = $1::uuid`,
      [context.scheduleId]
    );
    const [slot] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('time_slots')} (label, start_time, end_time, sort_order)
       VALUES ($1, '08:00'::time, '10:00'::time, 996) RETURNING id`,
      [`awaiting-${Date.now()}`]
    );
    const [schedule] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('schedules')}
         (schedule_period_id, teacher_id, class_id, room_id, time_slot_id, day_of_week, subject, is_active)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7, true) RETURNING id`,
      [source!.schedule_period_id, context.teacherId, source!.class_id, source!.room_id, slot!.id, date.getUTCDay(), `Attente ${Date.now()}`]
    );
    const details = async () => {
      const response = await request().get(`/api/v1/billing/salary/${context.teacherId}?month=${dateIso.slice(0, 7)}`).set(director);
      expect(response.status).toBe(200);
      return response.body.summary as { sessionsAwaitingDecision: number; hoursAwaitingDecision: number };
    };

    try {
      const baseline = await details();

      // Heures réelles actives au pointage, sans fin de cours : 0 h en attendant la direction.
      await queryTenant(
        `INSERT INTO ${tenantTable('attendances_teacher')}
           (teacher_id, schedule_id, date, status, checked_in_at, validation_status, real_hours_enabled, room_mismatch, qr_alert_sent)
         VALUES ($1::uuid, $2::uuid, $3::date, 'present', $3::date + time '08:00', 'not_required', true, false, false)`,
        [context.teacherId, schedule!.id, dateIso]
      );
      const waiting = await details();
      expect(waiting.sessionsAwaitingDecision - baseline.sessionsAwaitingDecision).toBe(1);
      expect(waiting.hoursAwaitingDecision - baseline.hoursAwaitingDecision).toBe(2);

      // Pointé hors heures réelles : heures prévues payées, rien n'attend.
      await queryTenant(`UPDATE ${tenantTable('attendances_teacher')} SET real_hours_enabled = false WHERE schedule_id = $1::uuid`, [schedule!.id]);
      const settled = await details();
      expect(settled.sessionsAwaitingDecision).toBe(baseline.sessionsAwaitingDecision);
      expect(settled.hoursAwaitingDecision).toBe(baseline.hoursAwaitingDecision);
    } finally {
      await queryTenant(`DELETE FROM ${tenantTable('attendances_teacher')} WHERE schedule_id = $1::uuid`, [schedule!.id]);
      await queryTenant(`DELETE FROM ${tenantTable('schedules')} WHERE id = $1::uuid`, [schedule!.id]);
      await queryTenant(`DELETE FROM ${tenantTable('time_slots')} WHERE id = $1::uuid`, [slot!.id]);
    }
  });
});
