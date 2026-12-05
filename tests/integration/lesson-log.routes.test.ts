import { describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import { buildLessonLogService } from '../../src/modules/lesson-log/lesson-log.service.js';
import { buildParentFeedService } from '../../src/modules/parent-feed/parent-feed.service.js';
import { withTenantSchema } from '../../src/shared/database/db.js';
import { createTenantSchema } from '../../src/shared/database/tenant-init.js';
import {
  enableFreeParentPortal,
  getAuthHeaders,
  getSeedContext,
  queryPublic,
  queryTenant,
  request,
  TEST_SCHEMA_NAME,
  useLegacyScheduleFixtures,
} from './setup.js';

/**
 * Cahier de textes — parcours complet (professeur → direction → parent), droits par rôle,
 * pièces jointes, duplication multi-classes, rappels, isolation entre écoles, carte du tableau de bord.
 * Tout est dans un seul test : le harnais vide les pointages entre deux tests.
 */

useLegacyScheduleFixtures();
// Stockage local signé (HMAC) : le test ne doit jamais écrire dans le bucket R2 configuré en local.
process.env.R2_ACCOUNT_ID = '';

type IdRow = { id: string };
const suffix = Date.now().toString(36);
const isoDay = (offset: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};
// PNG minimal valide (signature + IHDR) : le type est contrôlé sur les octets.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);

const staffWithPermissions = async (name: string, permissions: string[]): Promise<Record<string, string>> => {
  const staffUserId = getSeedContext().staffUserId;
  await queryTenant(`DELETE FROM position_assignments WHERE user_id = $1`, [staffUserId]);
  const position = (await queryTenant<IdRow>(
    `INSERT INTO admin_positions (name, permissions, created_by) VALUES ($1, $2::jsonb, $3) RETURNING id::text`,
    [`${name} ${suffix}`, JSON.stringify(permissions), getSeedContext().directorUserId],
  ))[0]!.id;
  await queryTenant(
    `INSERT INTO position_assignments (user_id, position_id, assigned_by) VALUES ($1, $2, $3)`,
    [staffUserId, position, getSeedContext().directorUserId],
  );
  return getAuthHeaders('staff');
};

describe('cahier de textes — parcours complet', () => {
  it('professeur rédige, direction valide et publie, parent consulte ; droits et isolation', async () => {
    const { teacherId, directorUserId } = getSeedContext();
    const yesterday = isoDay(-1);
    const fourDaysAgo = isoDay(-4);

    // ── Données : année active, période, niveau, 2 classes, matière, créneaux, pointages ──
    await queryTenant(`UPDATE school_years SET status = 'closed' WHERE status = 'active'`);
    const yearId = (await queryTenant<IdRow>(
      `INSERT INTO school_years (label, start_date, end_date, end_of_year_review_start_date, status)
       VALUES ($1, $2, $3, $4, 'active') RETURNING id::text`,
      [`ll-${suffix}`, isoDay(-90), isoDay(200), isoDay(150)],
    ))[0]!.id;
    const periodId = (await queryTenant<IdRow>(
      `INSERT INTO grading_periods (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
       VALUES ($1, 'trimester', 1, 'Trimestre test', $2, $3, $3) RETURNING id::text`,
      [yearId, isoDay(-90), isoDay(100)],
    ))[0]!.id;
    const levelId = (await queryTenant<IdRow>(
      `INSERT INTO levels (name, order_index, is_exam_class) VALUES ($1, 9800, false) RETURNING id::text`, [`6ème ${suffix}`],
    ))[0]!.id;
    const classA = (await queryTenant<IdRow>(
      `INSERT INTO classes (name, level_id, school_year_id) VALUES ($1, $2, $3) RETURNING id::text`, [`6A ${suffix}`, levelId, yearId],
    ))[0]!.id;
    const classB = (await queryTenant<IdRow>(
      `INSERT INTO classes (name, level_id, school_year_id) VALUES ($1, $2, $3) RETURNING id::text`, [`6B ${suffix}`, levelId, yearId],
    ))[0]!.id;
    const subjectId = (await queryTenant<IdRow>(
      `INSERT INTO subjects (level_id, name, coefficient) VALUES ($1, 'Mathématiques', 4) RETURNING id::text`, [levelId],
    ))[0]!.id;
    await queryTenant(
      `INSERT INTO teacher_subject_assignments (teacher_id, subject_id, class_id) VALUES ($1, $2, $3), ($1, $2, $4)`,
      [teacherId, subjectId, classA, classB],
    );
    const room = (await queryTenant<IdRow>(`SELECT id::text FROM rooms LIMIT 1`))[0]!.id;
    const schedulePeriod = (await queryTenant<IdRow>(
      `INSERT INTO schedule_periods (name, valid_from, valid_to, is_active, created_by) VALUES ($1, $2, $3, true, $4) RETURNING id::text`,
      [`EDT ${suffix}`, isoDay(-90), isoDay(200), directorUserId],
    ))[0]!.id;
    const slot = async (label: string, start: string, end: string) => (await queryTenant<IdRow>(
      `INSERT INTO time_slots (label, start_time, end_time, sort_order) VALUES ($1, $2, $3, 90) RETURNING id::text`, [`${label} ${suffix}`, start, end],
    ))[0]!.id;
    const schedule = async (classId: string, slotId: string, day: number) => (await queryTenant<IdRow>(
      `INSERT INTO schedules (schedule_period_id, teacher_id, class_id, room_id, time_slot_id, day_of_week, subject, subject_id, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, 'Mathématiques', $7, true) RETURNING id::text`,
      [schedulePeriod, teacherId, classId, room, slotId, day, subjectId],
    ))[0]!.id;
    const scheduleA1 = await schedule(classA, await slot('LL1', '07:00', '08:00'), 2);
    const scheduleA2 = await schedule(classA, await slot('LL2', '08:00', '09:00'), 3);
    const scheduleB = await schedule(classB, await slot('LL3', '09:00', '10:00'), 4);
    await queryTenant(
      `INSERT INTO attendances_teacher (teacher_id, schedule_id, date, status, checked_in_at)
       VALUES ($1, $2, $5, 'present', now() - interval '1 day'),
              ($1, $3, $6, 'late', now() - interval '4 days'),
              ($1, $4, $5, 'present', now() - interval '1 day')`,
      [teacherId, scheduleA1, scheduleA2, scheduleB, yesterday, fourDaysAgo],
    );
    await queryTenant(`UPDATE lesson_log_settings SET tracking_start_date = $1, validation_required = true, max_files_per_entry = 5, max_file_size_mb = 10`, [isoDay(-30)]);

    // Élève de 6A + parent principal (portail gratuit)
    await enableFreeParentPortal();
    const studentId = (await queryTenant<IdRow>(
      `INSERT INTO students (matricule, first_name, last_name, parent_phone, is_active) VALUES ($1, 'Aya', 'KONÉ', '2250761110000', true) RETURNING id::text`,
      [`LL-${suffix}`],
    ))[0]!.id;
    await queryTenant(
      `INSERT INTO enrollments (student_id, class_id, school_year_id, type, status) VALUES ($1, $2, $3, 'new_registration', 'confirmed')`,
      [studentId, classA, yearId],
    );
    const parentId = (await queryTenant<IdRow>(
      `INSERT INTO parents (full_name, phone, password_hash, is_active, must_change_password) VALUES ('Parent KONÉ', '2250761110000', 'x', true, false) RETURNING id::text`,
    ))[0]!.id;
    await queryTenant(`INSERT INTO parent_student_links (parent_id, student_id) VALUES ($1, $2)`, [parentId, studentId]);
    const parent = { authorization: `Bearer ${await signAccessToken({ sub: parentId, role: 'parent', schemaName: TEST_SCHEMA_NAME, studentIds: [studentId] })}` };

    const director = await getAuthHeaders('director');
    const teacher = await getAuthHeaders('teacher');
    const filters = `schoolYearId=${yearId}&gradingPeriodId=${periodId}`;

    // ── Droits : personnel sans poste, professeur, parent → 403 sur la direction ──
    await queryTenant(`DELETE FROM position_assignments WHERE user_id = $1`, [getSeedContext().staffUserId]);
    const bareStaff = await getAuthHeaders('staff');
    expect((await request().get(`/api/v1/cahier-textes/summary?${filters}`).set(bareStaff)).status).toBe(403);
    expect((await request().get(`/api/v1/cahier-textes/summary?${filters}`).set(teacher)).status).toBe(403);
    expect((await request().get(`/api/v1/cahier-textes/summary?${filters}`).set(parent)).status).toBe(403);
    expect((await request().get('/api/v1/cahier-textes/teacher/summary').set(director)).status).toBe(403);
    expect((await request().get('/api/v1/dashboard/progression').set(bareStaff)).status).toBe(403);
    const forbidden = await request().post('/api/v1/cahier-textes/reminders').set(bareStaff)
      .send({ sessions: [{ scheduleId: scheduleA2, sessionDate: fourDaysAgo }], message: 'Bonjour, merci de compléter.' });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toMatchObject({ code: 'FORBIDDEN', statusCode: 403 });

    // ── Direction : indicateurs agrégés côté base ──
    const summary = await request().get(`/api/v1/cahier-textes/summary?${filters}`).set(director);
    expect(summary.status).toBe(200);
    expect(summary.body).toMatchObject({ held: 3, written: 0, toWrite: 2, late: 1, toValidate: 0, published: 0, teachersToRemind: 1 });
    const lateList = await request().get(`/api/v1/cahier-textes/sessions?${filters}&status=late`).set(director);
    expect(lateList.body.items).toHaveLength(1);
    expect(lateList.body.items[0]).toMatchObject({ scheduleId: scheduleA2, status: 'late', subjectName: 'Mathématiques' });

    // ── Rappels : immédiat (cloche du professeur) puis programmé « demain 07:00 » ──
    const reminder = await request().post('/api/v1/cahier-textes/reminders').set(director).send({
      sessions: [{ scheduleId: scheduleA2, sessionDate: fourDaysAgo }], template: 'courteous',
      message: 'Bonjour, la séance de {matière} en {classe} du {date} n’est pas renseignée.', sendAt: 'now',
    });
    expect(reminder.status).toBe(201);
    expect(reminder.body).toMatchObject({ teachers: 1, sessions: 1, scheduledFor: null });
    const bell = await request().get('/api/v1/teacher/notifications').set(teacher);
    expect(JSON.stringify(bell.body)).toContain('Mathématiques en 6A');
    const scheduled = await request().post('/api/v1/cahier-textes/reminders').set(director).send({
      sessions: [{ scheduleId: scheduleA2, sessionDate: fourDaysAgo }], template: 'urgent', message: 'Urgent : {matière} {classe} {date}.', sendAt: 'tomorrow_morning',
    });
    expect(scheduled.body.scheduledFor).toMatch(/T07:00:00/);
    const tomorrow = new Date(Date.now() + 36 * 3_600_000);
    const sent = await withTenantSchema(TEST_SCHEMA_NAME, (db) => buildLessonLogService(db, () => tomorrow).processDueReminders());
    expect(sent.sent).toBe(1);
    const history = await request().get(`/api/v1/cahier-textes/reminders?scheduleId=${scheduleA2}&sessionDate=${fourDaysAgo}`).set(director);
    expect(history.body.items).toHaveLength(2);
    expect(history.body.items.every((item: { status: string }) => item.status === 'sent')).toBe(true);

    // ── Professeur : résumé, contexte (autres classes de la même matière) ──
    expect((await request().get('/api/v1/cahier-textes/teacher/summary').set(teacher)).body).toMatchObject({ held: expect.any(Number), toWrite: 3, late: 1 });
    const context = await request().get(`/api/v1/cahier-textes/teacher/sessions/${scheduleA1}/${yesterday}`).set(teacher);
    expect(context.status).toBe(200);
    expect(context.body.settings.validationRequired).toBe(true);
    expect(context.body.otherClasses).toEqual([expect.objectContaining({ classId: classB, scheduleId: scheduleB })]);

    const emptySubmit = await request().post('/api/v1/cahier-textes/teacher/entries').set(teacher)
      .send({ scheduleId: scheduleA1, sessionDate: yesterday, content: '  ', action: 'submit' });
    expect(emptySubmit.status).toBe(400);
    expect(emptySubmit.body.code).toBe('CONTENT_REQUIRED');

    // Brouillon + pièce jointe, puis envoi pour validation avec copie vers 6B
    const draft = await request().post('/api/v1/cahier-textes/teacher/entries').set(teacher)
      .send({ scheduleId: scheduleA1, sessionDate: yesterday, content: 'Fractions', action: 'draft' });
    expect(draft.status).toBe(201);
    const entryA = draft.body.entry.id as string;
    expect(draft.body.entry.status).toBe('draft');

    const upload = await request().post(`/api/v1/cahier-textes/teacher/entries/${entryA}/attachments`).set(teacher)
      .attach('file', PNG, { filename: 'Tableau du 27 nov.png', contentType: 'image/png' });
    expect(upload.status).toBe(201);
    expect(upload.body.attachment.fileName).toBe('Tableau-du-27-nov.png');
    const fakePng = await request().post(`/api/v1/cahier-textes/teacher/entries/${entryA}/attachments`).set(teacher)
      .attach('file', Buffer.from('ceci est un texte'), { filename: 'faux.png', contentType: 'image/png' });
    expect(fakePng.status).toBe(415);
    await queryTenant(`UPDATE lesson_log_settings SET max_file_size_mb = 1`);
    const tooBig = await request().post(`/api/v1/cahier-textes/teacher/entries/${entryA}/attachments`).set(teacher)
      .attach('file', Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(1_100_000, 32)]), { filename: 'gros.pdf', contentType: 'application/pdf' });
    expect(tooBig.status).toBe(413);
    await queryTenant(`UPDATE lesson_log_settings SET max_file_size_mb = 10, max_files_per_entry = 1`);
    const tooMany = await request().post(`/api/v1/cahier-textes/teacher/entries/${entryA}/attachments`).set(teacher)
      .attach('file', PNG, { filename: 'second.png', contentType: 'image/png' });
    expect(tooMany.status).toBe(409);
    await queryTenant(`UPDATE lesson_log_settings SET max_files_per_entry = 5`);

    const submit = await request().put(`/api/v1/cahier-textes/teacher/entries/${entryA}`).set(teacher).send({
      scheduleId: scheduleA1, sessionDate: yesterday, content: 'Addition de fractions de même dénominateur.', action: 'submit',
      homework: { type: 'exercises', description: 'Exercices 8 et 9 page 53', dueDate: isoDay(5) },
      alsoFor: [{ scheduleId: scheduleB, sessionDate: yesterday }],
    });
    expect(submit.status).toBe(200);
    expect(submit.body.entry).toMatchObject({ status: 'submitted', homework: { type: 'exercises', dueDate: isoDay(5) } });
    expect(submit.body.duplicated).toHaveLength(1);
    const entryB = submit.body.duplicated[0].entryId as string;
    const keys = await queryTenant<{ entry_id: string; storage_key: string; group_id: string }>(
      `SELECT a.entry_id::text, a.storage_key, e.group_id::text FROM lesson_log_attachments a JOIN lesson_log_entries e ON e.id = a.entry_id
       WHERE a.entry_id IN ($1, $2) AND a.deleted_at IS NULL`, [entryA, entryB],
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]!.storage_key).toBe(keys[1]!.storage_key); // partagée par référence
    expect(keys[0]!.storage_key).toMatch(new RegExp(`^${TEST_SCHEMA_NAME}/cahier/${entryA}/[0-9a-f-]{36}-Tableau-du-27-nov\\.png$`));
    expect(keys[0]!.group_id).toBe(keys[1]!.group_id);

    // Pas encore visible des parents
    expect((await request().get(`/api/v1/parent/students/${studentId}/cahier-textes`).set(parent)).body.entries).toHaveLength(0);
    expect((await request().delete(`/api/v1/cahier-textes/teacher/entries/${entryA}`).set(teacher)).status).toBe(409);

    // ── Censeur (poste par défaut) : consulter + valider, mais pas paramétrer ──
    const censeur = await staffWithPermissions('Censeur', ['cahier_textes.consulter', 'cahier_textes.valider', 'cahier_textes.relancer', 'dashboard.progression.consulter']);
    expect((await request().put('/api/v1/cahier-textes/settings').set(censeur).send({ lateThresholdHours: 24 })).status).toBe(403);
    const toValidate = await request().get(`/api/v1/cahier-textes/sessions?${filters}&status=to_validate`).set(censeur);
    expect(toValidate.body.items).toHaveLength(2);

    // Demande de correction → notification au professeur → renvoi → « À valider » sans correction
    const correction = await request().post(`/api/v1/cahier-textes/entries/${entryA}/request-correction`).set(censeur).send({ comment: 'Précisez la page du manuel.' });
    expect(correction.status).toBe(200);
    expect((await request().get(`/api/v1/cahier-textes/sessions/${scheduleA1}/${yesterday}`).set(censeur)).body.entry.correctionRequested).toBe(true);
    expect(JSON.stringify((await request().get('/api/v1/teacher/notifications').set(teacher)).body)).toContain('Précisez la page du manuel.');
    await request().put(`/api/v1/cahier-textes/teacher/entries/${entryA}`).set(teacher).send({
      scheduleId: scheduleA1, sessionDate: yesterday, content: 'Addition de fractions, manuel page 52.', action: 'submit',
      homework: { type: 'exercises', description: 'Exercices 8 et 9 page 53', dueDate: isoDay(5) },
    });
    expect((await request().get(`/api/v1/cahier-textes/sessions/${scheduleA1}/${yesterday}`).set(censeur)).body.entry).toMatchObject({ status: 'submitted', correctionRequested: false });

    // Rôle personnalisé : consulter seulement → valider refusé
    const reader = await staffWithPermissions('Lecteur cahier', ['cahier_textes.consulter']);
    expect((await request().get(`/api/v1/cahier-textes/summary?${filters}`).set(reader)).status).toBe(200);
    expect((await request().post('/api/v1/cahier-textes/entries/publish').set(reader).send({ entryIds: [entryA] })).status).toBe(403);
    expect((await request().post('/api/v1/cahier-textes/reminders').set(reader).send({ sessions: [{ scheduleId: scheduleA2, sessionDate: fourDaysAgo }], message: 'Bonjour, merci.' })).status).toBe(403);

    // Éducateur : consulter + relancer, pas valider
    const educateur = await staffWithPermissions('Éducateur', ['cahier_textes.consulter', 'cahier_textes.relancer']);
    expect((await request().post(`/api/v1/cahier-textes/entries/${entryA}/publish`).set(educateur)).status).toBe(403);

    // ── Validation en lot par le directeur → publication → parents ──
    const published = await request().post('/api/v1/cahier-textes/entries/publish').set(director).send({ entryIds: [entryA, entryB] });
    expect(published.status).toBe(200);
    expect(published.body).toMatchObject({ published: 2, skipped: [] });
    const parentList = await request().get(`/api/v1/parent/students/${studentId}/cahier-textes`).set(parent);
    expect(parentList.status).toBe(200);
    expect(parentList.body.entries).toHaveLength(1); // seulement la classe de l'enfant
    expect(parentList.body).toMatchObject({ weekHomeworkCount: 1, nextDueDate: isoDay(5), counts: { all: 1, homework: 1, attachments: 1 } });
    expect(parentList.body.periods).toHaveLength(1);
    expect(parentList.body.months).toContain(yesterday.slice(0, 7));
    expect(parentList.body).toMatchObject({ gradingPeriodId: null, month: null });
    // Filtres période / mois (le mois prime) : la séance d'hier est dans la période et dans son mois, pas dans un mois sans séance.
    const parentPeriodId = parentList.body.periods[0].id as string;
    expect(parentPeriodId).toBe(periodId);
    const byPeriod = await request().get(`/api/v1/parent/students/${studentId}/cahier-textes?gradingPeriodId=${parentPeriodId}`).set(parent);
    expect(byPeriod.status).toBe(200);
    expect(byPeriod.body.entries).toHaveLength(1);
    expect(byPeriod.body.gradingPeriodId).toBe(parentPeriodId);
    expect((await request().get(`/api/v1/parent/students/${studentId}/cahier-textes?month=${yesterday.slice(0, 7)}`).set(parent)).body.entries).toHaveLength(1);
    const emptyMonth = await request().get(`/api/v1/parent/students/${studentId}/cahier-textes?month=2001-01&gradingPeriodId=${parentPeriodId}`).set(parent);
    expect(emptyMonth.body.entries).toHaveLength(0);
    expect(emptyMonth.body.counts).toEqual({ all: 0, homework: 0, attachments: 0 });
    expect(emptyMonth.body.weekHomeworkCount).toBe(1); // les devoirs de la semaine ne dépendent pas du filtre
    expect((await request().get(`/api/v1/parent/students/${studentId}/cahier-textes?gradingPeriodId=00000000-0000-4000-8000-000000000000`).set(parent)).status).toBe(404);
    expect((await request().get(`/api/v1/parent/students/${studentId}/cahier-textes?month=2026-13`).set(parent)).status).toBe(400);
    expect((await request().get(`/api/v1/parent/students/${studentId}/cahier-textes/${entryB}`).set(parent)).status).toBe(404);
    const detail = await request().get(`/api/v1/parent/students/${studentId}/cahier-textes/${entryA}`).set(parent);
    expect(detail.body.attachments).toHaveLength(1);
    const download = await request().get(`/api/v1/parent/students/${studentId}/cahier-textes/attachments/${detail.body.attachments[0].id}/download`).set(parent);
    expect(download.status).toBe(200);
    expect(download.body.expiresInSeconds).toBe(300);
    const file = await request().get(download.body.url);
    expect(file.status).toBe(200);
    expect(Buffer.from(file.body).equals(PNG)).toBe(true);
    const tampered = await request().get(String(download.body.url).replace(/sig=([0-9a-f])/, (_m, c: string) => `sig=${c === 'a' ? 'b' : 'a'}`));
    expect(tampered.status).toBe(403);

    // Événement outbox créé (une ligne par parent/enfant/élément, idempotente)
    const events = await queryTenant<{ type: string; status: string }>(`SELECT type, status FROM parent_notification_events WHERE item_id = $1`, [entryA]);
    expect(events).toEqual([{ type: 'cahier.publie', status: 'pending' }]);

    // Livraison simulée au créneau de résumé suivant : notification parent, puis rien au second passage
    const nextDigest = new Date(Date.now() + 2 * 86_400_000);
    nextDigest.setUTCHours(12, 31, 0, 0);
    const delivery = await withTenantSchema(TEST_SCHEMA_NAME, (db) => buildParentFeedService(db, () => nextDigest).deliverDue());
    expect(delivery.delivered).toBe(1);
    expect((await withTenantSchema(TEST_SCHEMA_NAME, (db) => buildParentFeedService(db, () => nextDigest).deliverDue())).delivered).toBe(0);
    const parentBell = await request().get('/api/v1/parent/notifications').set(parent);
    expect(parentBell.body.notifications[0]).toMatchObject({ type: 'cahier.publie', message: 'Cahier de textes · Mathématiques', readAt: null });
    expect(parentBell.body.notifications[0].link).toContain(`entry=${entryA}`);
    await request().post('/api/v1/parent/notifications/read-target').set(parent).send({ studentId, target: 'lesson_log' });
    expect((await request().get('/api/v1/parent/notifications').set(parent)).body.unreadCount).toBe(0);

    // Modification après publication : « Modifiée » pour la direction ; échéance changée → « Devoir mis à jour »
    await request().put(`/api/v1/cahier-textes/teacher/entries/${entryA}`).set(teacher).send({
      scheduleId: scheduleA1, sessionDate: yesterday, content: 'Addition de fractions, manuel page 52.', action: 'submit',
      homework: { type: 'exercises', description: 'Exercices 8 et 9 page 53', dueDate: isoDay(6) },
    });
    const modified = await request().get(`/api/v1/cahier-textes/sessions/${scheduleA1}/${yesterday}`).set(director);
    expect(modified.body.entry).toMatchObject({ status: 'published', modifiedAfterPublication: true });
    expect((await queryTenant<{ payload: { homeworkUpdated: boolean }; status: string }>(
      `SELECT payload, status FROM parent_notification_events WHERE item_id = $1`, [entryA],
    ))[0]).toMatchObject({ status: 'pending', payload: { homeworkUpdated: true } });
    expect((await request().post(`/api/v1/cahier-textes/entries/${entryA}/publish`).set(director)).body.published).toBe(1);

    // ── Validation désactivée : publication automatique ──
    expect((await request().put('/api/v1/cahier-textes/settings').set(director).send({ validationRequired: false })).status).toBe(200);
    const auto = await request().post('/api/v1/cahier-textes/teacher/entries').set(teacher)
      .send({ scheduleId: scheduleA2, sessionDate: fourDaysAgo, content: 'Proportionnalité.', action: 'submit' });
    expect(auto.body.entry.status).toBe('published');
    await queryTenant(`UPDATE lesson_log_settings SET validation_required = true`);

    // Archivage (direction) : l'entrée disparaît pour les parents
    expect((await request().post(`/api/v1/cahier-textes/entries/${auto.body.entry.id}/archive`).set(director)).status).toBe(200);
    expect((await request().get(`/api/v1/parent/students/${studentId}/cahier-textes`).set(parent)).body.entries).toHaveLength(1);

    // ── Tableau de bord : carte « Progression pédagogique » ──
    const progression = await request().get(`/api/v1/dashboard/progression?${filters}`).set(director);
    expect(progression.status).toBe(200);
    const levelRow = progression.body.levels.find((level: { levelId: string }) => level.levelId === levelId);
    expect(levelRow.lessonLog).toMatchObject({ held: 3, written: 2, late: 1 });
    expect(progression.body.period).toMatchObject({ id: periodId });

    // ── Isolation entre écoles : une autre école ne voit rien ──
    const otherSchema = `school_ll_iso_${suffix.replace(/[^a-z0-9]/g, '')}`;
    await createTenantSchema(otherSchema);
    try {
      const otherSummary = await withTenantSchema(otherSchema, (db) => buildLessonLogService(db).directionSummary({}));
      expect(otherSummary.held).toBe(0);
      const otherEntry = await withTenantSchema(otherSchema, (db) => buildLessonLogService(db).parentDetail(studentId, entryA).catch((error: { code?: string }) => error.code));
      expect(otherEntry).toBe('ENTRY_NOT_FOUND');
    } finally {
      await queryPublic(`DROP SCHEMA IF EXISTS "${otherSchema}" CASCADE`);
    }
  }, 60_000);
});
