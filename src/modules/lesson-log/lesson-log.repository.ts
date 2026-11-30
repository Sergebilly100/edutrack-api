import { sql, type SQL } from 'drizzle-orm';

import { confirmedSchoolStudent } from '../../shared/database/confirmed-school-membership.js';
import {
  heldSessionsSql,
  liveEntryJoinSql,
  sessionStatusSql,
  type HeldSessionFilters,
  type LessonLogEntryStatus,
  type LessonLogSessionStatus,
} from '../../shared/lesson-log/lesson-log-status.js';
import { getRowsUntyped } from '../../shared/utils/db-helpers.js';
import type { HomeworkType } from './lesson-log.types.js';

/** Cahier de textes : accès SQL uniquement (aucune règle métier ici). */

export type QueryExecutor = {
  execute: (query: SQL) => Promise<unknown>;
  transaction?: <T>(work: (tx: QueryExecutor) => Promise<T>) => Promise<T>;
};

const rows = <T>(result: unknown): T[] => getRowsUntyped<T>(result);

export type HeldSessionRow = {
  schedule_id: string;
  session_date: string;
  teacher_id: string;
  teacher_name: string;
  checked_in_at: string | null;
  class_id: string;
  class_name: string;
  level_id: string | null;
  school_year_id: string | null;
  subject_id: string | null;
  subject_name: string;
  start_time: string;
  end_time: string;
  room_name: string | null;
  held_end_at: string;
  status: LessonLogSessionStatus;
  entry_id: string | null;
  entry_status: LessonLogEntryStatus | null;
  content: string | null;
  homework_type: HomeworkType | null;
  homework_description: string | null;
  homework_due_date: string | null;
  attachment_count: number;
  correction_requested_at: string | null;
  correction_comment: string | null;
  modified_after_publication: boolean | null;
  published_at: string | null;
  submitted_at: string | null;
  last_reminder_at: string | null;
};

export type EntryRow = {
  id: string;
  school_year_id: string;
  grading_period_id: string | null;
  class_id: string;
  class_name: string;
  subject_id: string | null;
  subject_name: string;
  teacher_id: string;
  teacher_name: string;
  teacher_user_id: string;
  schedule_id: string;
  session_date: string;
  start_time: string;
  end_time: string;
  room_name: string | null;
  content: string;
  homework_type: HomeworkType | null;
  homework_description: string | null;
  homework_due_date: string | null;
  status: LessonLogEntryStatus;
  group_id: string | null;
  submitted_at: string | null;
  published_at: string | null;
  validated_by: string | null;
  validated_by_name: string | null;
  validated_at: string | null;
  correction_requested_at: string | null;
  correction_comment: string | null;
  modified_after_publication: boolean;
  archived_at: string | null;
  deleted_at: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
};

export type AttachmentRow = {
  id: string;
  entry_id: string;
  storage_key: string;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
};

export type ScheduleScopeRow = {
  schedule_id: string;
  class_id: string;
  class_name: string;
  school_year_id: string | null;
  subject_id: string | null;
  subject_name: string;
  start_time: string;
  end_time: string;
  room_name: string | null;
  day_of_week: number;
};

const sessionColumns = (lateCutoff: Date): SQL => sql`
  h.schedule_id::text, h.session_date::text, h.teacher_id::text, tu.name AS teacher_name, h.checked_in_at::text,
  h.class_id::text, h.class_name, h.level_id::text, h.school_year_id::text, h.subject_id::text, h.subject_name,
  h.start_time::text, h.end_time::text, room.name AS room_name, h.held_end_at::text,
  ${sessionStatusSql(lateCutoff)} AS status,
  e.id::text AS entry_id, e.status AS entry_status, e.content, e.homework_type, e.homework_description,
  e.homework_due_date::text, COALESCE(att.count, 0)::int AS attachment_count,
  e.correction_requested_at::text, e.correction_comment, e.modified_after_publication,
  e.published_at::text, e.submitted_at::text,
  reminder.last_at::text AS last_reminder_at`;

const sessionJoins = sql`
  INNER JOIN teachers t ON t.id = h.teacher_id
  INNER JOIN users tu ON tu.id = t.user_id
  LEFT JOIN rooms room ON room.id = h.room_id
  ${liveEntryJoinSql}
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS count FROM lesson_log_attachments a WHERE a.entry_id = e.id AND a.deleted_at IS NULL
  ) att ON true
  LEFT JOIN LATERAL (
    SELECT MAX(COALESCE(r.sent_at, r.created_at)) AS last_at FROM lesson_log_reminders r
    WHERE r.schedule_id = h.schedule_id AND r.session_date = h.session_date AND r.status = 'sent'
  ) reminder ON true`;

const searchSql = (search: string | undefined): SQL => {
  if (!search) return sql`true`;
  const pattern = `%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
  return sql`(tu.name ILIKE ${pattern} OR h.subject_name ILIKE ${pattern} OR h.class_name ILIKE ${pattern})`;
};

const ENTRY_SELECT = sql`
  SELECT e.id::text, e.school_year_id::text, e.grading_period_id::text, e.class_id::text, c.name AS class_name,
    e.subject_id::text, e.subject_name, e.teacher_id::text, tu.name AS teacher_name, t.user_id::text AS teacher_user_id,
    e.schedule_id::text, e.session_date::text, e.start_time::text, e.end_time::text, room.name AS room_name,
    e.content, e.homework_type, e.homework_description, e.homework_due_date::text, e.status, e.group_id::text,
    e.submitted_at::text, e.published_at::text, e.validated_by::text, vu.name AS validated_by_name, e.validated_at::text,
    e.correction_requested_at::text, e.correction_comment, e.modified_after_publication,
    e.archived_at::text, e.deleted_at::text, e.created_by::text, e.created_at::text, e.updated_at::text
  FROM lesson_log_entries e
  INNER JOIN classes c ON c.id = e.class_id
  INNER JOIN teachers t ON t.id = e.teacher_id
  INNER JOIN users tu ON tu.id = t.user_id
  INNER JOIN schedules s ON s.id = e.schedule_id
  LEFT JOIN rooms room ON room.id = s.room_id
  LEFT JOIN users vu ON vu.id = e.validated_by`;

export class LessonLogRepository {
  constructor(readonly db: QueryExecutor) {}

  async transaction<T>(work: (repository: LessonLogRepository) => Promise<T>): Promise<T> {
    if (!this.db.transaction) return work(this);
    return this.db.transaction((tx) => work(new LessonLogRepository(tx)));
  }

  // ── Contexte ──────────────────────────────────────────────────────────────

  async findTeacherIdByUser(userId: string): Promise<string | null> {
    return rows<{ id: string }>(await this.db.execute(sql`
      SELECT id::text FROM teachers WHERE user_id = ${userId}::uuid LIMIT 1
    `))[0]?.id ?? null;
  }

  async activeSchoolYearId(): Promise<string | null> {
    return rows<{ id: string }>(await this.db.execute(sql`
      SELECT id::text FROM school_years WHERE status = 'active' LIMIT 1
    `))[0]?.id ?? null;
  }

  async findSchoolYearBounds(schoolYearId: string): Promise<{ start_date: string; end_date: string } | null> {
    return rows<{ start_date: string; end_date: string }>(await this.db.execute(sql`
      SELECT start_date::text, end_date::text FROM school_years WHERE id = ${schoolYearId}::uuid
    `))[0] ?? null;
  }

  async listGradingPeriods(schoolYearId: string): Promise<Array<{ id: string; label: string; start_date: string; end_date: string; order_index: number }>> {
    return rows(await this.db.execute(sql`
      SELECT id::text, label, start_date::text, end_date::text, order_index
      FROM grading_periods WHERE school_year_id = ${schoolYearId}::uuid ORDER BY order_index
    `));
  }

  async findGradingPeriodForDate(schoolYearId: string, date: string): Promise<string | null> {
    return rows<{ id: string }>(await this.db.execute(sql`
      SELECT id::text FROM grading_periods
      WHERE school_year_id = ${schoolYearId}::uuid AND ${date}::date BETWEEN start_date AND end_date
      ORDER BY order_index LIMIT 1
    `))[0]?.id ?? null;
  }

  /** Classes où le professeur a un créneau actif dans l'année (pour le filtre « Classe »). */
  async listTeacherClasses(teacherId: string, schoolYearId: string): Promise<Array<{ id: string; name: string }>> {
    return rows(await this.db.execute(sql`
      SELECT DISTINCT c.id::text, c.name
      FROM schedules s INNER JOIN classes c ON c.id = s.class_id
      WHERE s.teacher_id = ${teacherId}::uuid AND c.school_year_id = ${schoolYearId}::uuid AND c.is_active = true
      ORDER BY c.name
    `));
  }

  async findScheduleScope(scheduleId: string): Promise<ScheduleScopeRow | null> {
    return rows<ScheduleScopeRow>(await this.db.execute(sql`
      SELECT s.id::text AS schedule_id, s.class_id::text, c.name AS class_name, c.school_year_id::text,
        s.subject_id::text, COALESCE(subject.name, s.subject) AS subject_name,
        ts.start_time::text, ts.end_time::text, room.name AS room_name, s.day_of_week
      FROM schedules s
      INNER JOIN classes c ON c.id = s.class_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      LEFT JOIN subjects subject ON subject.id = s.subject_id
      LEFT JOIN rooms room ON room.id = s.room_id
      WHERE s.id = ${scheduleId}::uuid
    `))[0] ?? null;
  }

  // ── Séances tenues ────────────────────────────────────────────────────────

  async listSessions(input: {
    filters: HeldSessionFilters;
    lateCutoff: Date;
    statuses?: readonly LessonLogSessionStatus[];
    search?: string;
    limit?: number;
    offset?: number;
    order?: 'oldest' | 'newest';
  }): Promise<HeldSessionRow[]> {
    const statusFilter = input.statuses && input.statuses.length > 0
      ? sql`status IN (${sql.join(input.statuses.map((status) => sql`${status}`), sql`, `)})`
      : sql`true`;
    const order = input.order === 'oldest' ? sql`session_date ASC, start_time ASC` : sql`session_date DESC, start_time DESC`;
    return rows<HeldSessionRow>(await this.db.execute(sql`
      WITH h AS (${heldSessionsSql(input.filters)}),
      sessions AS (
        SELECT ${sessionColumns(input.lateCutoff)}
        FROM h ${sessionJoins}
        WHERE ${searchSql(input.search)}
      )
      SELECT * FROM sessions
      WHERE ${statusFilter}
      ORDER BY ${order}, class_name ASC
      LIMIT ${input.limit ?? 500} OFFSET ${input.offset ?? 0}
    `));
  }

  /** Compteurs agrégés côté base (indicateurs du suivi et pastille du menu). */
  async countSessions(input: { filters: HeldSessionFilters; lateCutoff: Date; search?: string }): Promise<Record<LessonLogSessionStatus, number> & { held: number; correction: number; modified: number }> {
    const row = rows<{ held: number; late: number; to_write: number; to_validate: number; published: number; correction: number; modified: number }>(await this.db.execute(sql`
      WITH h AS (${heldSessionsSql(input.filters)}),
      sessions AS (
        SELECT ${sessionStatusSql(input.lateCutoff)} AS status, e.correction_requested_at, e.modified_after_publication
        FROM h
        INNER JOIN teachers t ON t.id = h.teacher_id
        INNER JOIN users tu ON tu.id = t.user_id
        ${liveEntryJoinSql}
        WHERE ${searchSql(input.search)}
      )
      SELECT COUNT(*)::int AS held,
        COUNT(*) FILTER (WHERE status = 'late')::int AS late,
        COUNT(*) FILTER (WHERE status = 'to_write')::int AS to_write,
        COUNT(*) FILTER (WHERE status = 'to_validate')::int AS to_validate,
        COUNT(*) FILTER (WHERE status = 'published')::int AS published,
        COUNT(*) FILTER (WHERE status = 'to_validate' AND correction_requested_at IS NOT NULL)::int AS correction,
        COUNT(*) FILTER (WHERE status = 'published' AND modified_after_publication)::int AS modified
      FROM sessions
    `))[0];
    return {
      held: row?.held ?? 0, late: row?.late ?? 0, to_write: row?.to_write ?? 0,
      to_validate: row?.to_validate ?? 0, published: row?.published ?? 0,
      correction: row?.correction ?? 0, modified: row?.modified ?? 0,
    };
  }

  /** Nombre de professeurs distincts ayant au moins une séance non rédigée (bouton « Relancer »). */
  async countTeachersToRemind(input: { filters: HeldSessionFilters; lateCutoff: Date }): Promise<number> {
    return rows<{ count: number }>(await this.db.execute(sql`
      WITH h AS (${heldSessionsSql(input.filters)})
      SELECT COUNT(DISTINCT h.teacher_id)::int AS count
      FROM h ${liveEntryJoinSql}
      WHERE ${sessionStatusSql(input.lateCutoff)} IN ('late', 'to_write')
    `))[0]?.count ?? 0;
  }

  // ── Entrées ───────────────────────────────────────────────────────────────

  async findEntry(id: string, options: { includeDeleted?: boolean } = {}): Promise<EntryRow | null> {
    return rows<EntryRow>(await this.db.execute(sql`
      ${ENTRY_SELECT}
      WHERE e.id = ${id}::uuid ${options.includeDeleted ? sql`` : sql`AND e.deleted_at IS NULL`}
    `))[0] ?? null;
  }

  async lockEntry(id: string): Promise<void> {
    await this.db.execute(sql`SELECT id FROM lesson_log_entries WHERE id = ${id}::uuid FOR UPDATE`);
  }

  async findLiveEntryForSession(scheduleId: string, sessionDate: string): Promise<EntryRow | null> {
    return rows<EntryRow>(await this.db.execute(sql`
      ${ENTRY_SELECT}
      WHERE e.schedule_id = ${scheduleId}::uuid AND e.session_date = ${sessionDate}::date
        AND e.deleted_at IS NULL AND e.archived_at IS NULL
    `))[0] ?? null;
  }

  /** Verrou transactionnel d'une séance : deux enregistrements simultanés se suivent. */
  async lockSession(scheduleId: string, sessionDate: string): Promise<void> {
    await this.db.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`lesson-log:${scheduleId}:${sessionDate}`}))`);
  }

  async insertEntry(input: {
    schoolYearId: string; gradingPeriodId: string | null; classId: string; subjectId: string | null; subjectName: string;
    teacherId: string; scheduleId: string; sessionDate: string; startTime: string; endTime: string; content: string;
    homeworkType: HomeworkType | null; homeworkDescription: string | null; homeworkDueDate: string | null;
    status: LessonLogEntryStatus; groupId: string | null; createdBy: string;
  }): Promise<string> {
    const submitted = input.status !== 'draft';
    const published = input.status === 'published';
    return rows<{ id: string }>(await this.db.execute(sql`
      INSERT INTO lesson_log_entries (
        school_year_id, grading_period_id, class_id, subject_id, subject_name, teacher_id, schedule_id, session_date,
        start_time, end_time, content, homework_type, homework_description, homework_due_date, status, group_id,
        submitted_at, published_at, created_by
      ) VALUES (
        ${input.schoolYearId}::uuid, ${input.gradingPeriodId}::uuid, ${input.classId}::uuid, ${input.subjectId}::uuid,
        ${input.subjectName}, ${input.teacherId}::uuid, ${input.scheduleId}::uuid, ${input.sessionDate}::date,
        ${input.startTime}::time, ${input.endTime}::time, ${input.content}, ${input.homeworkType}, ${input.homeworkDescription},
        ${input.homeworkDueDate}::date, ${input.status}, ${input.groupId}::uuid,
        ${submitted ? sql`now()` : sql`NULL`}, ${published ? sql`now()` : sql`NULL`}, ${input.createdBy}::uuid
      ) RETURNING id::text
    `))[0]!.id;
  }

  async updateEntryContent(id: string, input: {
    content: string; homeworkType: HomeworkType | null; homeworkDescription: string | null; homeworkDueDate: string | null;
    status: LessonLogEntryStatus; groupId: string | null; modifiedAfterPublication: boolean; clearCorrection: boolean;
  }): Promise<void> {
    await this.db.execute(sql`
      UPDATE lesson_log_entries SET
        content = ${input.content},
        homework_type = ${input.homeworkType},
        homework_description = ${input.homeworkDescription},
        homework_due_date = ${input.homeworkDueDate}::date,
        status = ${input.status},
        group_id = COALESCE(group_id, ${input.groupId}::uuid),
        submitted_at = CASE WHEN ${input.status} = 'draft' THEN NULL WHEN submitted_at IS NULL OR status = 'draft' THEN now() ELSE submitted_at END,
        published_at = CASE WHEN ${input.status} = 'published' THEN COALESCE(published_at, now()) ELSE NULL END,
        modified_after_publication = ${input.modifiedAfterPublication},
        correction_requested_at = CASE WHEN ${input.clearCorrection} THEN NULL ELSE correction_requested_at END,
        correction_requested_by = CASE WHEN ${input.clearCorrection} THEN NULL ELSE correction_requested_by END,
        correction_comment = CASE WHEN ${input.clearCorrection} THEN NULL ELSE correction_comment END,
        updated_at = now()
      WHERE id = ${id}::uuid
    `);
  }

  async publishEntry(id: string, actorId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE lesson_log_entries SET
        status = 'published', published_at = COALESCE(published_at, now()), validated_by = ${actorId}::uuid,
        validated_at = now(), modified_after_publication = false,
        correction_requested_at = NULL, correction_requested_by = NULL, correction_comment = NULL, updated_at = now()
      WHERE id = ${id}::uuid
    `);
  }

  async requestCorrection(id: string, actorId: string, comment: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE lesson_log_entries SET correction_requested_at = now(), correction_requested_by = ${actorId}::uuid,
        correction_comment = ${comment}, updated_at = now()
      WHERE id = ${id}::uuid
    `);
  }

  async archiveEntry(id: string, actorId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE lesson_log_entries SET archived_at = now(), archived_by = ${actorId}::uuid, updated_at = now()
      WHERE id = ${id}::uuid
    `);
  }

  async softDeleteEntry(id: string, actorId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE lesson_log_entries SET deleted_at = now(), deleted_by = ${actorId}::uuid, updated_at = now()
      WHERE id = ${id}::uuid
    `);
  }

  async appendAudit(input: { entryId: string; action: string; actorId: string; actorRole: string; details?: unknown }): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO lesson_log_audit (entry_id, action, actor_id, actor_role, details)
      VALUES (${input.entryId}::uuid, ${input.action}, ${input.actorId}::uuid, ${input.actorRole},
        ${input.details === undefined ? null : JSON.stringify(input.details)}::jsonb)
    `);
  }

  async listAudit(entryId: string): Promise<Array<{ action: string; actor_name: string | null; created_at: string; details: unknown }>> {
    return rows(await this.db.execute(sql`
      SELECT a.action, u.name AS actor_name, a.created_at::text, a.details
      FROM lesson_log_audit a
      LEFT JOIN users u ON u.id = a.actor_id
      WHERE a.entry_id = ${entryId}::uuid
      ORDER BY a.created_at ASC
    `));
  }

  /** Dernière entrée envoyée/publiée du même couple classe/matière avant cette date (« Continuer »). */
  async findPreviousEntry(input: { classId: string; subjectName: string; beforeDate: string; excludeEntryId?: string | null }): Promise<{ id: string; session_date: string; content: string } | null> {
    return rows<{ id: string; session_date: string; content: string }>(await this.db.execute(sql`
      SELECT id::text, session_date::text, content FROM lesson_log_entries
      WHERE class_id = ${input.classId}::uuid AND lower(subject_name) = lower(${input.subjectName})
        AND session_date <= ${input.beforeDate}::date AND deleted_at IS NULL AND archived_at IS NULL
        AND status IN ('submitted', 'published') AND btrim(content) <> ''
        ${input.excludeEntryId ? sql`AND id <> ${input.excludeEntryId}::uuid` : sql``}
      ORDER BY session_date DESC, start_time DESC LIMIT 1
    `))[0] ?? null;
  }

  /** Jours de la semaine du couple classe/matière dans l'EDT en vigueur (calcul du « prochain cours »). */
  async listCourseWeekdays(input: { classId: string; subjectName: string; fromDate: string }): Promise<number[]> {
    return rows<{ day_of_week: number }>(await this.db.execute(sql`
      SELECT DISTINCT s.day_of_week
      FROM schedules s
      INNER JOIN schedule_periods sp ON sp.id = s.schedule_period_id AND sp.is_active = true
      LEFT JOIN subjects subject ON subject.id = s.subject_id
      WHERE s.class_id = ${input.classId}::uuid AND s.is_active = true
        AND lower(COALESCE(subject.name, s.subject)) = lower(${input.subjectName})
        AND sp.valid_to >= ${input.fromDate}::date
        AND (s.end_date IS NULL OR s.end_date >= ${input.fromDate}::date)
    `)).map((row) => row.day_of_week);
  }

  async listTeacherRecentEntries(teacherId: string, limit: number): Promise<Array<{ id: string; class_name: string; subject_name: string; session_date: string; content: string }>> {
    return rows(await this.db.execute(sql`
      SELECT e.id::text, c.name AS class_name, e.subject_name, e.session_date::text, e.content
      FROM lesson_log_entries e INNER JOIN classes c ON c.id = e.class_id
      WHERE e.teacher_id = ${teacherId}::uuid AND e.deleted_at IS NULL AND e.archived_at IS NULL
        AND e.status IN ('submitted', 'published')
      ORDER BY e.session_date DESC, e.start_time DESC LIMIT ${limit}
    `));
  }

  // ── Pièces jointes ────────────────────────────────────────────────────────

  async listAttachments(entryIds: readonly string[]): Promise<AttachmentRow[]> {
    if (entryIds.length === 0) return [];
    return rows<AttachmentRow>(await this.db.execute(sql`
      SELECT id::text, entry_id::text, storage_key, file_name, mime_type, size_bytes, created_at::text
      FROM lesson_log_attachments
      WHERE entry_id IN (${sql.join(entryIds.map((id) => sql`${id}::uuid`), sql`, `)}) AND deleted_at IS NULL
      ORDER BY created_at ASC
    `));
  }

  async findAttachment(id: string): Promise<(AttachmentRow & { entry_status: LessonLogEntryStatus; class_id: string; teacher_id: string; entry_live: boolean }) | null> {
    return rows<AttachmentRow & { entry_status: LessonLogEntryStatus; class_id: string; teacher_id: string; entry_live: boolean }>(await this.db.execute(sql`
      SELECT a.id::text, a.entry_id::text, a.storage_key, a.file_name, a.mime_type, a.size_bytes, a.created_at::text,
        e.status AS entry_status, e.class_id::text, e.teacher_id::text,
        (e.deleted_at IS NULL AND e.archived_at IS NULL) AS entry_live
      FROM lesson_log_attachments a INNER JOIN lesson_log_entries e ON e.id = a.entry_id
      WHERE a.id = ${id}::uuid AND a.deleted_at IS NULL
    `))[0] ?? null;
  }

  async countLiveAttachments(entryId: string): Promise<number> {
    return rows<{ count: number }>(await this.db.execute(sql`
      SELECT COUNT(*)::int AS count FROM lesson_log_attachments WHERE entry_id = ${entryId}::uuid AND deleted_at IS NULL
    `))[0]?.count ?? 0;
  }

  async insertAttachment(input: { entryId: string; storageKey: string; fileName: string; mimeType: string; sizeBytes: number; uploadedBy: string }): Promise<AttachmentRow> {
    return rows<AttachmentRow>(await this.db.execute(sql`
      INSERT INTO lesson_log_attachments (entry_id, storage_key, file_name, mime_type, size_bytes, uploaded_by)
      VALUES (${input.entryId}::uuid, ${input.storageKey}, ${input.fileName}, ${input.mimeType}, ${input.sizeBytes}, ${input.uploadedBy}::uuid)
      RETURNING id::text, entry_id::text, storage_key, file_name, mime_type, size_bytes, created_at::text
    `))[0]!;
  }

  /** Partage par référence (« publier aussi pour ») : copie les lignes, pas les objets R2. */
  async copyAttachments(fromEntryId: string, toEntryId: string, uploadedBy: string): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO lesson_log_attachments (entry_id, storage_key, file_name, mime_type, size_bytes, uploaded_by)
      SELECT ${toEntryId}::uuid, a.storage_key, a.file_name, a.mime_type, a.size_bytes, ${uploadedBy}::uuid
      FROM lesson_log_attachments a
      WHERE a.entry_id = ${fromEntryId}::uuid AND a.deleted_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM lesson_log_attachments existing
          WHERE existing.entry_id = ${toEntryId}::uuid AND existing.storage_key = a.storage_key AND existing.deleted_at IS NULL
        )
    `);
  }

  async softDeleteAttachment(id: string): Promise<void> {
    await this.db.execute(sql`UPDATE lesson_log_attachments SET deleted_at = now() WHERE id = ${id}::uuid`);
  }

  async countLiveReferences(storageKey: string): Promise<number> {
    return rows<{ count: number }>(await this.db.execute(sql`
      SELECT COUNT(*)::int AS count FROM lesson_log_attachments WHERE storage_key = ${storageKey} AND deleted_at IS NULL
    `))[0]?.count ?? 0;
  }

  // ── Rappels ───────────────────────────────────────────────────────────────

  async insertReminder(input: {
    scheduleId: string; sessionDate: string; teacherId: string; template: string; message: string;
    status: 'scheduled' | 'sent'; isAutomatic: boolean; scheduledFor: Date | null; sentBy: string | null;
    batchId: string; notificationId: string | null;
  }): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO lesson_log_reminders (schedule_id, session_date, teacher_id, template, message, status, is_automatic,
        scheduled_for, sent_at, sent_by, batch_id, notification_id)
      VALUES (${input.scheduleId}::uuid, ${input.sessionDate}::date, ${input.teacherId}::uuid, ${input.template}, ${input.message},
        ${input.status}, ${input.isAutomatic}, ${input.scheduledFor ? input.scheduledFor.toISOString() : null}::timestamptz,
        ${input.status === 'sent' ? sql`now()` : sql`NULL`}, ${input.sentBy}::uuid, ${input.batchId}::uuid, ${input.notificationId}::uuid)
    `);
  }

  async listReminderHistory(scheduleId: string, sessionDate: string): Promise<Array<{ id: string; message: string; template: string; status: string; is_automatic: boolean; scheduled_for: string | null; sent_at: string | null; sent_by_name: string | null; created_at: string }>> {
    return rows(await this.db.execute(sql`
      SELECT r.id::text, r.message, r.template, r.status, r.is_automatic, r.scheduled_for::text, r.sent_at::text,
        u.name AS sent_by_name, r.created_at::text
      FROM lesson_log_reminders r LEFT JOIN users u ON u.id = r.sent_by
      WHERE r.schedule_id = ${scheduleId}::uuid AND r.session_date = ${sessionDate}::date
      ORDER BY r.created_at DESC LIMIT 50
    `));
  }

  /** Rappels programmés arrivés à échéance, regroupés ensuite par lot et professeur. */
  async claimDueReminders(now: Date): Promise<Array<{ id: string; batch_id: string; teacher_id: string; message: string }>> {
    return rows(await this.db.execute(sql`
      UPDATE lesson_log_reminders SET status = 'sent', sent_at = now()
      WHERE id IN (
        SELECT id FROM lesson_log_reminders
        WHERE status = 'scheduled' AND scheduled_for <= ${now.toISOString()}::timestamptz
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id::text, batch_id::text, teacher_id::text, message
    `));
  }

  async setReminderNotification(reminderIds: readonly string[], notificationId: string): Promise<void> {
    if (reminderIds.length === 0) return;
    await this.db.execute(sql`
      UPDATE lesson_log_reminders SET notification_id = ${notificationId}::uuid
      WHERE id IN (${sql.join(reminderIds.map((id) => sql`${id}::uuid`), sql`, `)})
    `);
  }

  async markAutoReminderRun(date: string): Promise<boolean> {
    return rows<{ id: number }>(await this.db.execute(sql`
      UPDATE lesson_log_settings SET auto_reminder_last_run_on = ${date}::date
      WHERE id = 1 AND (auto_reminder_last_run_on IS NULL OR auto_reminder_last_run_on < ${date}::date)
      RETURNING id
    `)).length > 0;
  }

  async findTeacherUser(teacherId: string): Promise<{ user_id: string; phone: string | null; email: string | null } | null> {
    return rows<{ user_id: string; phone: string | null; email: string | null }>(await this.db.execute(sql`
      SELECT u.id::text AS user_id, u.phone, u.email FROM teachers t INNER JOIN users u ON u.id = t.user_id
      WHERE t.id = ${teacherId}::uuid
    `))[0] ?? null;
  }

  /** Notification in-app d'un professeur (cloche) : type « custom », canal in_app, aucun SMS/e-mail. */
  async insertTeacherNotification(input: { userId: string; message: string; kind: string; relatedId: string | null; metadata: Record<string, unknown> }): Promise<string> {
    return rows<{ id: string }>(await this.db.execute(sql`
      INSERT INTO notifications_log (type, channel, recipient_id, recipient_phone, message, status, related_id, metadata, sent_at)
      VALUES ('custom', 'in_app', ${input.userId}::uuid, '', ${input.message}, 'sent', ${input.relatedId}::uuid,
        ${JSON.stringify({ kind: input.kind, ...input.metadata })}::jsonb, now())
      RETURNING id::text
    `))[0]!.id;
  }

  // ── Paramètres ────────────────────────────────────────────────────────────

  async updateSettings(values: Partial<{
    lateThresholdHours: number; validationRequired: boolean; autoReminderEnabled: boolean; autoReminderTime: string;
    trackingStartDate: string; timezone: string; allowedMimeTypes: string[]; maxFileSizeMb: number; maxFilesPerEntry: number;
    contentSuggestions: string[]; quietHoursStart: string; quietHoursEnd: string; digestTimes: string[];
    dailyCapPerChild: number; evaluationGroupMinutes: number;
  }>, actorId: string): Promise<void> {
    const v = values;
    const assignments: SQL[] = [];
    if (v.lateThresholdHours !== undefined) assignments.push(sql`late_threshold_hours = ${v.lateThresholdHours}`);
    if (v.validationRequired !== undefined) assignments.push(sql`validation_required = ${v.validationRequired}`);
    if (v.autoReminderEnabled !== undefined) assignments.push(sql`auto_reminder_enabled = ${v.autoReminderEnabled}`);
    if (v.autoReminderTime !== undefined) assignments.push(sql`auto_reminder_time = ${v.autoReminderTime}`);
    if (v.trackingStartDate !== undefined) assignments.push(sql`tracking_start_date = ${v.trackingStartDate}::date`);
    if (v.timezone !== undefined) assignments.push(sql`timezone = ${v.timezone}`);
    if (v.allowedMimeTypes !== undefined) assignments.push(sql`allowed_mime_types = ${JSON.stringify(v.allowedMimeTypes)}::jsonb`);
    if (v.maxFileSizeMb !== undefined) assignments.push(sql`max_file_size_mb = ${v.maxFileSizeMb}`);
    if (v.maxFilesPerEntry !== undefined) assignments.push(sql`max_files_per_entry = ${v.maxFilesPerEntry}`);
    if (v.contentSuggestions !== undefined) assignments.push(sql`content_suggestions = ${JSON.stringify(v.contentSuggestions)}::jsonb`);
    if (v.quietHoursStart !== undefined) assignments.push(sql`quiet_hours_start = ${v.quietHoursStart}`);
    if (v.quietHoursEnd !== undefined) assignments.push(sql`quiet_hours_end = ${v.quietHoursEnd}`);
    if (v.digestTimes !== undefined) assignments.push(sql`digest_times = ${JSON.stringify(v.digestTimes)}::jsonb`);
    if (v.dailyCapPerChild !== undefined) assignments.push(sql`daily_cap_per_child = ${v.dailyCapPerChild}`);
    if (v.evaluationGroupMinutes !== undefined) assignments.push(sql`evaluation_group_minutes = ${v.evaluationGroupMinutes}`);
    await this.db.execute(sql`INSERT INTO lesson_log_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
    await this.db.execute(sql`
      UPDATE lesson_log_settings SET ${sql.join([...assignments, sql`updated_by = ${actorId}::uuid`, sql`updated_at = now()`], sql`, `)}
      WHERE id = 1
    `);
  }

  // ── Parents ───────────────────────────────────────────────────────────────

  /** Classe(s) de l'année active où l'élève est inscrit (confirmé). */
  async listStudentActiveClassIds(studentId: string): Promise<string[]> {
    return rows<{ id: string }>(await this.db.execute(sql`
      SELECT c.id::text FROM classes c
      INNER JOIN school_years sy ON sy.id = c.school_year_id AND sy.status = 'active'
      WHERE ${confirmedSchoolStudent(sql`${studentId}::uuid`, sql`c.school_year_id`, sql`c.id`)}
    `)).map((row) => row.id);
  }

  async findStudentSummary(studentId: string): Promise<{ first_name: string; last_name: string; class_name: string | null } | null> {
    return rows<{ first_name: string; last_name: string; class_name: string | null }>(await this.db.execute(sql`
      SELECT s.first_name, s.last_name, c.name AS class_name
      FROM students s
      LEFT JOIN LATERAL (
        SELECT c.name FROM classes c INNER JOIN school_years sy ON sy.id = c.school_year_id AND sy.status = 'active'
        WHERE ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)} LIMIT 1
      ) c ON true
      WHERE s.id = ${studentId}::uuid
    `))[0] ?? null;
  }

  async listPublishedEntries(input: { classIds: readonly string[]; filter: 'all' | 'homework' | 'attachments'; limit: number; fromDate?: string; toDate?: string }): Promise<Array<EntryRow & { attachment_count: number }>> {
    if (input.classIds.length === 0) return [];
    const filter = input.filter === 'homework'
      ? sql`AND e.homework_type IS NOT NULL`
      : input.filter === 'attachments'
        ? sql`AND EXISTS (SELECT 1 FROM lesson_log_attachments a WHERE a.entry_id = e.id AND a.deleted_at IS NULL)`
        : sql``;
    const range = input.fromDate && input.toDate ? sql`AND e.session_date BETWEEN ${input.fromDate}::date AND ${input.toDate}::date` : sql``;
    return rows(await this.db.execute(sql`
      SELECT entry.*, (SELECT COUNT(*)::int FROM lesson_log_attachments a WHERE a.entry_id = entry.id::uuid AND a.deleted_at IS NULL) AS attachment_count
      FROM (
        ${ENTRY_SELECT}
        WHERE e.class_id IN (${sql.join(input.classIds.map((id) => sql`${id}::uuid`), sql`, `)})
          AND e.status = 'published' AND e.deleted_at IS NULL AND e.archived_at IS NULL ${filter} ${range}
        ORDER BY e.session_date DESC, e.start_time DESC
        LIMIT ${input.limit}
      ) entry
    `));
  }

  async homeworkStats(input: { classIds: readonly string[]; fromDate: string; toDate: string }): Promise<{ count: number; next_due_date: string | null }> {
    if (input.classIds.length === 0) return { count: 0, next_due_date: null };
    return rows<{ count: number; next_due_date: string | null }>(await this.db.execute(sql`
      SELECT COUNT(*)::int AS count, MIN(homework_due_date)::text AS next_due_date
      FROM lesson_log_entries
      WHERE class_id IN (${sql.join(input.classIds.map((id) => sql`${id}::uuid`), sql`, `)})
        AND status = 'published' AND deleted_at IS NULL AND archived_at IS NULL
        AND homework_due_date BETWEEN ${input.fromDate}::date AND ${input.toDate}::date
    `))[0] ?? { count: 0, next_due_date: null };
  }
}
