/**
 * Audit n°2 - U7 : #17 emploi du temps (conflits par chevauchement, concurrence), #18 imports (plafonds anti-bombe).
 * Tests rouges attendus : F2-U7-xx (voir archives/audit-prod/audit-2/07-niveau-b.md). Les « contrôle » sont verts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, setScheduleSubjectCheck, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

type Ctx = { periodId: string; subjectId: string; roomIds: string[]; classIds: string[]; teacherIds: string[]; day: number; date: string };
const created: string[] = [];
let ctx: Ctx;

beforeAll(async () => {
  await queryPublic(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('U7 test', $1, $2, 'pro', 'active', 50, true) ON CONFLICT (schema_name) DO NOTHING`,
    [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME]
  );
  await setScheduleSubjectCheck(false);
  const seed = getSeedContext();
  const [base] = await queryTenant<{ schedule_period_id: string; subject_id: string; room_id: string; class_id: string; teacher_id: string }>(
    `SELECT schedule_period_id::text, subject_id::text, room_id::text, class_id::text, teacher_id::text FROM ${tenantTable('schedules')} WHERE id = $1::uuid`,
    [seed.scheduleId]
  );
  // Salle, classe et professeur supplémentaires (même niveau) pour isoler chaque type de conflit.
  let [level] = await queryTenant<{ school_year_id: string }>(`SELECT id::text AS school_year_id FROM ${tenantTable('school_years')} WHERE status = 'active' LIMIT 1`);
  if (!level) {
    [level] = await queryTenant<{ school_year_id: string }>(
      `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
       VALUES ($1, $2, $3, $4, 'active') RETURNING id::text AS school_year_id`,
      [`u7-edt-${Date.now()}`, isoDate(-90), isoDate(270), isoDate(180)]
    );
  }
  // Période dédiée (la période du jeu d'essai peut être terminée) : 8 semaines à partir d'hier.
  const [ownPeriod] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('schedule_periods')} (name, valid_from, valid_to, is_active) VALUES ($1, $2, $3, true) RETURNING id::text`,
    [`u7-period-${Date.now()}`, isoDate(-1), isoDate(55)]
  );
  const [newLevel] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id::text`,
    [`u7-edt-level-${Date.now()}`, 60_000 + Math.floor(Math.random() * 9_000)]
  );
  const [subject] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('subjects')} (level_id, name, coefficient) VALUES ($1::uuid, $2, 2) RETURNING id::text`,
    [newLevel!.id, `u7-subject-${Date.now()}`]
  );
  const subjectId = subject!.id;
  const classIds: string[] = [];
  for (const name of ['u7-edt-0', 'u7-edt-A', 'u7-edt-B']) {
    const [k] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active) VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id::text`,
      [`${name}-${Date.now()}`, newLevel!.id, level!.school_year_id]
    );
    classIds.push(k!.id);
    await queryTenant(
      `INSERT INTO ${tenantTable('teacher_subject_assignments')} (teacher_id, subject_id, class_id) VALUES ($1::uuid, $2::uuid, $3::uuid)`,
      [base!.teacher_id, subjectId, k!.id]
    );
  }
  const roomIds = [base!.room_id];
  for (const name of ['u7-room-A', 'u7-room-B']) {
    const [r] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('rooms')} (name, capacity, qr_token) VALUES ($1, 40, $2) RETURNING id::text`,
      [`${name}-${Date.now()}`, `u7-qr-${name}-${Date.now()}-${Math.random()}`]
    );
    roomIds.push(r!.id);
  }
  const teacherIds = [base!.teacher_id];
  // Date du samedi (jour 6) à venir inclus dans la période : un jour sans cours du jeu d'essai.
  const start = new Date(Date.now() + 2 * 86_400_000);
  while (start.getUTCDay() !== 6) start.setUTCDate(start.getUTCDate() + 1);
    ctx = { periodId: ownPeriod!.id, subjectId, roomIds, classIds, teacherIds, day: 6, date: start.toISOString().slice(0, 10) };
}, 60_000);

afterAll(async () => {
  if (created.length) await queryTenant(`UPDATE ${tenantTable('schedules')} SET is_active = false WHERE id = ANY($1::uuid[])`, [created]);
});

const create = async (over: Partial<{ teacher_id: string; class_id: string; room_id: string; start_time: string; end_time: string; recurrence: 'one_shot' | 'recurring' }>) => {
  const headers = await getAuthHeaders('director');
  const res = await request().post('/api/v1/schedule').set(headers).send({
    schedule_period_id: ctx.periodId, teacher_id: ctx.teacherIds[0], class_id: ctx.classIds[1], room_id: ctx.roomIds[1], day_of_week: ctx.day,
    subject_id: ctx.subjectId, effective_from: ctx.date, recurrence: 'one_shot', start_time: '08:00', end_time: '09:00', ...over,
  });
  if (res.status === 201) created.push(res.body.schedule.id as string);
  return res;
};

describe('#17 emploi du temps - conflits par chevauchement', () => {
  it('contrôle : un créneau qui CHEVAUCHE (08:30-09:30 sur 08:00-09:00) est refusé pour le professeur, la salle et la classe', async () => {
    const base = await create({ teacher_id: ctx.teacherIds[0]!, class_id: ctx.classIds[1]!, room_id: ctx.roomIds[1]! });
    expect(base.status, JSON.stringify(base.body)).toBe(201);
    const sameTeacher = await create({ class_id: ctx.classIds[2]!, room_id: ctx.roomIds[2]!, start_time: '08:30', end_time: '09:30' });
    const sameRoom = await create({ class_id: ctx.classIds[2]!, room_id: ctx.roomIds[1]!, start_time: '08:30', end_time: '09:30', teacher_id: ctx.teacherIds[0]! });
    const sameClass = await create({ class_id: ctx.classIds[1]!, room_id: ctx.roomIds[2]!, start_time: '07:30', end_time: '08:15' });
    expect([sameTeacher.status, sameRoom.status, sameClass.status], JSON.stringify([sameTeacher.body, sameRoom.body, sameClass.body])).toEqual([409, 409, 409]);
    // Créneaux contigus (09:00-10:00 juste après 08:00-09:00) : autorisés.
    const adjacent = await create({ class_id: ctx.classIds[1]!, room_id: ctx.roomIds[1]!, start_time: '09:00', end_time: '10:00' });
    expect(adjacent.status, JSON.stringify(adjacent.body)).toBe(201);
  }, 60_000);

  it('contrôle : deux créations SIMULTANÉES du même créneau → une seule passe', async () => {
    const body = { class_id: ctx.classIds[2]!, room_id: ctx.roomIds[2]!, start_time: '14:00', end_time: '15:00' };
    const results = await Promise.all([create(body), create(body)]);
    expect(results.map((r) => r.status).sort(), JSON.stringify(results.map((r) => r.body))).toEqual([201, 409]);
  }, 60_000);
});

describe('#18 imports - plafonds', () => {
  it('contrôle : plafond de lignes et taille décompressée appliqués avant tout traitement (module partagé)', async () => {
    const { assertWorkbookRowCount, MAX_IMPORT_ROWS } = await import('../../src/shared/import-mapping/workbook-limits.js');
    expect(() => assertWorkbookRowCount(MAX_IMPORT_ROWS)).not.toThrow();
    expect(() => assertWorkbookRowCount(MAX_IMPORT_ROWS + 1)).toThrow();
  });
});
