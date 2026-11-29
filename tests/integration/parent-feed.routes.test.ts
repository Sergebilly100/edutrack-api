import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { AcademicGradingRepository } from '../../src/modules/academic/academic-grading.repository.js';
import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import { buildParentFeedService } from '../../src/modules/parent-feed/parent-feed.service.js';
import { withTenantSchema } from '../../src/shared/database/db.js';
import { cancelParentFeedItem, enqueueParentFeed } from '../../src/shared/parent-feed/parent-feed-outbox.js';
import type { ParentFeedType } from '../../src/shared/parent-feed/parent-feed-schedule.js';
import {
  enableFreeParentPortal,
  getSeedContext,
  queryPublic,
  queryTenant,
  request,
  TEST_SCHEMA_NAME,
} from './setup.js';

/**
 * Notifications parents in-app (outbox + tâche toutes les 5 min), avec temps simulé : l'horloge est
 * injectée dans la planification (`now`) et dans la livraison (`clock`). Fuseau Africa/Abidjan (UTC).
 */

type IdRow = { id: string };
const suffix = Date.now().toString(36);
let studentId = '';
let parentId = '';
let classId = '';
let parent: Record<string, string> = {};

const enqueue = (type: ParentFeedType, now: Date, extra: { itemId?: string; subjectName?: string; date?: string; moved?: boolean; immediate?: boolean } = {}) =>
  withTenantSchema(TEST_SCHEMA_NAME, (db) => enqueueParentFeed(db, {
    type, itemId: extra.itemId ?? randomUUID(), studentIds: [studentId], now, immediate: extra.immediate,
    payload: { subjectName: extra.subjectName ?? 'Mathématiques', date: extra.date ?? '2031-03-14', moved: extra.moved },
  }));
const deliver = (clock: Date) => withTenantSchema(TEST_SCHEMA_NAME, (db) => buildParentFeedService(db, () => clock).deliverDue());
const notifications = () => queryTenant<{ id: string; message: string; feed_type: string; read_at: string | null }>(
  `SELECT id::text, message, metadata->>'feedType' AS feed_type, metadata->>'read_at' AS read_at FROM notifications_log
   WHERE recipient_id = $1 AND metadata->>'kind' = 'parent_feed' ORDER BY created_at, message`, [parentId],
);
const reset = async () => {
  await queryTenant(`DELETE FROM parent_notification_events`);
  await queryTenant(`DELETE FROM notifications_log WHERE metadata->>'kind' = 'parent_feed'`);
};
const at = (iso: string) => new Date(`${iso}Z`);

describe('notifications parents — outbox et anti-surcharge', () => {
  beforeAll(async () => {
    await enableFreeParentPortal();
    await queryTenant(`UPDATE school_years SET status = 'closed' WHERE status = 'active'`);
    const yearId = (await queryTenant<IdRow>(
      `INSERT INTO school_years (label, start_date, end_date, end_of_year_review_start_date, status)
       VALUES ($1, CURRENT_DATE - 30, CURRENT_DATE + 300, CURRENT_DATE + 250, 'active') RETURNING id::text`, [`pf-${suffix}`],
    ))[0]!.id;
    const levelId = (await queryTenant<IdRow>(`INSERT INTO levels (name, order_index, is_exam_class) VALUES ($1, 9700, false) RETURNING id::text`, [`PF ${suffix}`]))[0]!.id;
    classId = (await queryTenant<IdRow>(`INSERT INTO classes (name, level_id, school_year_id) VALUES ($1, $2, $3) RETURNING id::text`, [`PF ${suffix}`, levelId, yearId]))[0]!.id;
    studentId = (await queryTenant<IdRow>(
      `INSERT INTO students (matricule, first_name, last_name, parent_phone, is_active) VALUES ($1, 'Aya', 'KONÉ', '2250762220000', true) RETURNING id::text`, [`PF-${suffix}`],
    ))[0]!.id;
    await queryTenant(`INSERT INTO enrollments (student_id, class_id, school_year_id, type, status) VALUES ($1, $2, $3, 'new_registration', 'confirmed')`, [studentId, classId, yearId]);
    parentId = (await queryTenant<IdRow>(
      `INSERT INTO parents (full_name, phone, password_hash, is_active, must_change_password) VALUES ('Parent PF', '2250762220000', 'x', true, false) RETURNING id::text`,
    ))[0]!.id;
    await queryTenant(`INSERT INTO parent_student_links (parent_id, student_id) VALUES ($1, $2)`, [parentId, studentId]);
    await queryTenant(`UPDATE lesson_log_settings SET daily_cap_per_child = 6, evaluation_group_minutes = 60, quiet_hours_start = '20:00', quiet_hours_end = '07:00', digest_times = '["12:30","18:00"]'::jsonb`);
    parent = { authorization: `Bearer ${await signAccessToken({ sub: parentId, role: 'parent', schemaName: TEST_SCHEMA_NAME, studentIds: [studentId] })}` };
  });

  it('plage silencieuse puis résumé de 12:30 : deux notes deviennent une notification', async () => {
    await reset();
    await enqueue('notes.disponibles', at('2031-03-10T21:00:00'), { subjectName: 'Anglais' });
    await enqueue('notes.disponibles', at('2031-03-10T22:30:00'), { subjectName: 'SVT' });
    expect((await deliver(at('2031-03-11T07:30:00'))).delivered).toBe(0); // résumé pas encore dû
    expect((await deliver(at('2031-03-11T06:00:00'))).delivered).toBe(0); // plage silencieuse
    expect((await deliver(at('2031-03-11T12:31:00'))).delivered).toBe(1);
    const list = await notifications();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ message: '2 nouvelles notes disponibles', feed_type: 'notes.disponibles' });
    // Idempotence : relance de la tâche, aucune nouvelle notification
    expect((await deliver(at('2031-03-11T12:36:00'))).delivered).toBe(0);
  });

  it('résumé de 18:00 ; après 18:00, résumé du lendemain 12:30', async () => {
    await reset();
    await enqueue('cahier.publie', at('2031-03-11T13:00:00'));
    await enqueue('cahier.publie', at('2031-03-11T18:30:00'), { subjectName: 'Français' });
    expect((await deliver(at('2031-03-11T18:01:00'))).delivered).toBe(1);
    expect((await notifications())[0]!.message).toBe('Cahier de textes · Mathématiques');
    expect((await deliver(at('2031-03-12T12:30:00'))).delivered).toBe(1);
  });

  it('devoir pour le prochain jour de cours : envoyé tout de suite (hors plage silencieuse)', async () => {
    await reset();
    await enqueue('cahier.publie', at('2031-03-11T10:00:00'), { immediate: true });
    expect((await deliver(at('2031-03-11T10:05:00'))).delivered).toBe(1);
    await enqueue('cahier.publie', at('2031-03-11T21:00:00'), { immediate: true });
    expect((await deliver(at('2031-03-11T21:05:00'))).delivered).toBe(0);
    expect((await deliver(at('2031-03-12T07:00:00'))).delivered).toBe(1);
  });

  it('évaluations planifiées dans la même fenêtre de 60 min : une seule notification', async () => {
    await reset();
    await enqueue('evaluation.planifiee', at('2031-03-11T09:00:00'), { subjectName: 'Anglais' });
    await enqueue('evaluation.planifiee', at('2031-03-11T09:40:00'), { subjectName: 'SVT' });
    expect((await deliver(at('2031-03-11T09:59:00'))).delivered).toBe(0);
    expect((await deliver(at('2031-03-11T10:01:00'))).delivered).toBe(1);
    expect((await notifications())[0]!.message).toBe('2 évaluations prévues');
  });

  it('remplacement (date modifiée) et annulation d’une notification non lue', async () => {
    await reset();
    const itemId = randomUUID();
    await enqueue('evaluation.planifiee', at('2031-03-11T09:00:00'), { itemId, date: '2031-03-14' });
    await deliver(at('2031-03-11T10:01:00'));
    expect((await notifications())[0]!.message).toBe('Évaluation prévue · Mathématiques · ven. 14 mars');
    // Date changée : l'ancienne notification non lue disparaît, la nouvelle dit « déplacée »
    await enqueue('evaluation.planifiee', at('2031-03-11T11:00:00'), { itemId, date: '2031-03-17', moved: true });
    expect(await notifications()).toHaveLength(0);
    await deliver(at('2031-03-11T12:01:00'));
    expect((await notifications())[0]!.message).toBe('Évaluation déplacée · Mathématiques · lun. 17 mars');
    expect(await queryTenant(`SELECT 1 FROM parent_notification_events WHERE item_id = $1`, [itemId])).toHaveLength(1);
    // Évaluation supprimée : la notification non lue est supprimée
    await withTenantSchema(TEST_SCHEMA_NAME, (db) => cancelParentFeedItem(db, { type: 'evaluation.planifiee', itemId }));
    expect(await notifications()).toHaveLength(0);
  });

  it('plafond quotidien par enfant : au-delà, « Résumé du jour »', async () => {
    await reset();
    await queryTenant(`UPDATE lesson_log_settings SET daily_cap_per_child = 2`);
    await enqueue('evaluation.planifiee', at('2031-03-11T08:00:00'), { immediate: true });
    await enqueue('notes.disponibles', at('2031-03-11T08:00:00'), { immediate: true });
    await enqueue('cahier.publie', at('2031-03-11T08:00:00'), { immediate: true });
    expect((await deliver(at('2031-03-11T08:01:00'))).delivered).toBe(2);
    const list = await notifications();
    expect(list.map((item) => item.feed_type).sort()).toEqual(['daily_summary', 'evaluation.planifiee']);
    expect(list.find((item) => item.feed_type === 'daily_summary')!.message).toBe('Résumé du jour');
    await queryTenant(`UPDATE lesson_log_settings SET daily_cap_per_child = 6`);
  });

  it('préférences parent (Compte) : un type désactivé ne part plus', async () => {
    await reset();
    await enqueue('notes.disponibles', at('2031-03-11T08:00:00'));
    expect((await request().get('/api/v1/parent/notification-preferences').set(parent)).body).toEqual({ evaluations: true, grades: true, lessonLog: true });
    const saved = await request().put('/api/v1/parent/notification-preferences').set(parent).send({ evaluations: true, grades: false, lessonLog: true });
    expect(saved.body.grades).toBe(false);
    expect((await queryTenant<{ status: string }>(`SELECT status FROM parent_notification_events`))[0]!.status).toBe('cancelled');
    expect((await enqueue('notes.disponibles', at('2031-03-11T08:00:00'))).queued).toBe(0);
    await request().put('/api/v1/parent/notification-preferences').set(parent).send({ evaluations: true, grades: true, lessonLog: true });
  });

  it('abonnement inactif (mode payant sans abonnement) : rien n’est envoyé', async () => {
    await reset();
    await enqueue('cahier.publie', at('2031-03-11T08:00:00'));
    await queryPublic(`UPDATE public.school_sms_features SET monetize_parent_alerts = true WHERE tenant_id = (SELECT id FROM public.tenants WHERE schema_name = $1)`, [TEST_SCHEMA_NAME]);
    try {
      expect((await deliver(at('2031-03-11T12:31:00')))).toEqual({ delivered: 0, cancelled: 1 });
      expect((await enqueue('cahier.publie', at('2031-03-11T08:00:00'))).queued).toBe(0);
    } finally {
      await enableFreeParentPortal();
    }
  });

  it('cloche du parent : liste, lecture automatique à l’ouverture de l’écran, rétention 30 jours', async () => {
    await reset();
    await enqueue('notes.disponibles', at('2031-03-11T08:00:00'), { immediate: true });
    await deliver(at('2031-03-11T08:01:00'));
    const bell = await request().get('/api/v1/parent/notifications').set(parent);
    expect(bell.status).toBe(200);
    expect(bell.body.unreadCount).toBe(1);
    expect(bell.body.notifications[0]).toMatchObject({ type: 'notes.disponibles', body: expect.any(String), link: expect.stringContaining(`student=${studentId}`) });
    expect((await request().post('/api/v1/parent/notifications/read-target').set(parent).send({ studentId, target: 'grades' })).body.marked).toBe(1);
    expect((await request().get('/api/v1/parent/notifications').set(parent)).body.unreadCount).toBe(0);
    expect((await request().post('/api/v1/parent/notifications/read-target').set(parent).send({ studentId: randomUUID(), target: 'grades' })).status).toBe(403);
    await queryTenant(`UPDATE notifications_log SET created_at = now() - interval '31 days' WHERE metadata->>'kind' = 'parent_feed'`);
    const purged = await withTenantSchema(TEST_SCHEMA_NAME, (db) => buildParentFeedService(db).purge());
    expect(purged.notifications).toBe(1);
  });

  it('déclencheurs des évaluations : planifiée (future seulement) et saisie terminée (une seule fois)', async () => {
    await reset();
    const { teacherId } = getSeedContext();
    const levelId = (await queryTenant<{ level_id: string }>(`SELECT level_id::text FROM classes WHERE id = $1`, [classId]))[0]!.level_id;
    const subjectId = (await queryTenant<IdRow>(`INSERT INTO subjects (level_id, name, coefficient) VALUES ($1, 'Histoire', 2) RETURNING id::text`, [levelId]))[0]!.id;
    const yearId = (await queryTenant<IdRow>(`SELECT id::text FROM school_years WHERE status = 'active'`))[0]!.id;
    const periodId = (await queryTenant<IdRow>(
      `INSERT INTO grading_periods (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
       VALUES ($1, 'trimester', 1, 'PF T1', CURRENT_DATE - 30, CURRENT_DATE + 60, CURRENT_DATE + 60) RETURNING id::text`, [yearId],
    ))[0]!.id;
    const evaluation = (date: string) => queryTenant<IdRow>(
      `INSERT INTO evaluations (subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label, evaluation_date)
       VALUES ($1, $2, $3, $4, 'scheduled', 1, 'Devoir', $5) RETURNING id::text`, [subjectId, classId, periodId, teacherId, date],
    ).then((rows) => rows[0]!.id);
    const future = await evaluation('2099-01-05');
    const past = await evaluation('2020-01-05');
    await withTenantSchema(TEST_SCHEMA_NAME, async (db) => {
      const repository = new AcademicGradingRepository(db as never);
      const load = async (id: string) => (await repository.findEvaluation(id))!;
      await repository.enqueueEvaluationPlanned(await load(future), false);
      await repository.enqueueEvaluationPlanned(await load(past), false);
      await repository.enqueueGradesAvailableIfComplete(await load(past)); // aucune note : rien
    });
    const planned = await queryTenant<{ item_id: string; type: string }>(`SELECT item_id::text, type FROM parent_notification_events`);
    expect(planned).toEqual([{ item_id: future, type: 'evaluation.planifiee' }]);

    await queryTenant(`INSERT INTO evaluation_grades (evaluation_id, student_id, score, max_score) VALUES ($1, $2, 14, 20)`, [past, studentId]);
    await withTenantSchema(TEST_SCHEMA_NAME, async (db) => {
      const repository = new AcademicGradingRepository(db as never);
      const loaded = (await repository.findEvaluation(past))!;
      await repository.enqueueGradesAvailableIfComplete(loaded);
      await repository.enqueueGradesAvailableIfComplete(loaded); // une seule annonce
    });
    const available = await queryTenant<{ payload: Record<string, unknown> }>(`SELECT payload FROM parent_notification_events WHERE type = 'notes.disponibles'`);
    expect(available).toHaveLength(1);
    expect(JSON.stringify(available[0]!.payload)).not.toContain('14'); // aucune valeur de note
  });
});
