import { randomUUID } from 'node:crypto';

import { verifyDocumentUpload } from '../../shared/files/document-upload.js';
import {
  hoursSinceSessionEnd,
  lessonLogLateCutoff,
  type HeldSessionFilters,
  type LessonLogEntryStatus,
  type LessonLogSessionStatus,
} from '../../shared/lesson-log/lesson-log-status.js';
import { readLessonLogSettings, type LessonLogSettings } from '../../shared/lesson-log/lesson-log-settings.js';
import { addDaysToIsoDate, instantAt, isoWeekdayOf, localParts, parseHm } from '../../shared/lesson-log/zoned-time.js';
import { cancelParentFeedItem, enqueueParentFeed, listClassStudentIdsForFeed } from '../../shared/parent-feed/parent-feed-outbox.js';
import { isHomeworkUrgent } from '../../shared/parent-feed/parent-feed-schedule.js';
import {
  renderAutomaticReminder,
  renderCorrectionMessage,
  renderReminderMessage,
  type ReminderSession,
} from './lesson-log.messages.js';
import { LessonLogRepository, type AttachmentRow, type EntryRow, type HeldSessionRow, type QueryExecutor } from './lesson-log.repository.js';
import {
  buildAttachmentKey,
  removeStoredAttachment,
  sanitizeFileName,
  signedDownloadUrl,
  storeAttachment,
} from './lesson-log.storage.js';
import {
  LessonLogError,
  type DirectionFilters,
  type ReminderBody,
  type SaveEntryBody,
  type SessionKey,
  type UpdateSettingsBody,
} from './lesson-log.types.js';

/**
 * Cahier de textes : règles métier (aucun accès HTTP ni SQL ici).
 * Circuit : le professeur rédige → (validation de la direction si `validation_required`) → publiée
 * → visible et notifiée aux parents. Les statuts de séance viennent de shared/lesson-log.
 */

export type Actor = { userId: string; role: string };

const TEACHER_NOTIFICATION_LINK = '/cahier-de-textes';

export type SessionDto = {
  scheduleId: string;
  sessionDate: string;
  teacherId: string;
  teacherName: string;
  classId: string;
  className: string;
  levelId: string | null;
  subjectId: string | null;
  subjectName: string;
  startTime: string;
  endTime: string;
  roomName: string | null;
  checkedInAt: string | null;
  status: LessonLogSessionStatus;
  daysSinceSession: number;
  lastReminderAt: string | null;
  entry: null | {
    id: string;
    status: LessonLogEntryStatus;
    content: string;
    homework: null | { type: string; description: string | null; dueDate: string | null };
    attachmentCount: number;
    correctionRequested: boolean;
    correctionComment: string | null;
    modifiedAfterPublication: boolean;
    publishedAt: string | null;
    submittedAt: string | null;
  };
};

export type AttachmentDto = { id: string; fileName: string; mimeType: string; sizeBytes: number; createdAt: string };

const hhmm = (time: string): string => time.slice(0, 5);

const toAttachmentDto = (row: AttachmentRow): AttachmentDto => ({
  id: row.id, fileName: row.file_name, mimeType: row.mime_type, sizeBytes: row.size_bytes, createdAt: row.created_at,
});

export const toSessionDto = (row: HeldSessionRow, now: Date): SessionDto => ({
  scheduleId: row.schedule_id,
  sessionDate: row.session_date,
  teacherId: row.teacher_id,
  teacherName: row.teacher_name,
  classId: row.class_id,
  className: row.class_name,
  levelId: row.level_id,
  subjectId: row.subject_id,
  subjectName: row.subject_name,
  startTime: hhmm(row.start_time),
  endTime: hhmm(row.end_time),
  roomName: row.room_name,
  checkedInAt: row.checked_in_at,
  status: row.status,
  daysSinceSession: Math.floor(hoursSinceSessionEnd(new Date(row.held_end_at), now) / 24),
  lastReminderAt: row.last_reminder_at,
  entry: row.entry_id ? {
    id: row.entry_id,
    status: row.entry_status!,
    content: row.content ?? '',
    homework: row.homework_type ? { type: row.homework_type, description: row.homework_description, dueDate: row.homework_due_date } : null,
    attachmentCount: row.attachment_count,
    correctionRequested: row.correction_requested_at !== null,
    correctionComment: row.correction_comment,
    modifiedAfterPublication: row.modified_after_publication === true,
    publishedAt: row.published_at,
    submittedAt: row.submitted_at,
  } : null,
});

const toEntryDto = (entry: EntryRow, attachments: AttachmentRow[]) => ({
  id: entry.id,
  scheduleId: entry.schedule_id,
  sessionDate: entry.session_date,
  classId: entry.class_id,
  className: entry.class_name,
  subjectId: entry.subject_id,
  subjectName: entry.subject_name,
  teacherId: entry.teacher_id,
  teacherName: entry.teacher_name,
  startTime: hhmm(entry.start_time),
  endTime: hhmm(entry.end_time),
  roomName: entry.room_name,
  content: entry.content,
  homework: entry.homework_type
    ? { type: entry.homework_type, description: entry.homework_description, dueDate: entry.homework_due_date }
    : null,
  status: entry.status,
  groupId: entry.group_id,
  submittedAt: entry.submitted_at,
  publishedAt: entry.published_at,
  validatedAt: entry.validated_at,
  validatedByName: entry.validated_by_name,
  correctionRequested: entry.correction_requested_at !== null,
  correctionRequestedAt: entry.correction_requested_at,
  correctionComment: entry.correction_comment,
  modifiedAfterPublication: entry.modified_after_publication,
  createdAt: entry.created_at,
  updatedAt: entry.updated_at,
  attachments: attachments.filter((attachment) => attachment.entry_id === entry.id).map(toAttachmentDto),
});

export type EntryDto = ReturnType<typeof toEntryDto>;

/** Prochaine date de cours (jour de la semaine de l'EDT) strictement après `afterDate`, sur 3 semaines. */
export const nextCourseDate = (afterDate: string, weekdays: readonly number[]): string | null => {
  if (weekdays.length === 0) return null;
  for (let offset = 1; offset <= 21; offset += 1) {
    const candidate = addDaysToIsoDate(afterDate, offset);
    if (weekdays.includes(isoWeekdayOf(candidate))) return candidate;
  }
  return null;
};

/** Premier et dernier jour (AAAA-MM-JJ) d'un mois AAAA-MM. */
export const monthBounds = (month: string): { fromDate: string; toDate: string } => {
  const [year, monthNumber] = month.split('-').map(Number) as [number, number];
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  return { fromDate: `${month}-01`, toDate: `${month}-${String(lastDay).padStart(2, '0')}` };
};

/**
 * Mois (AAAA-MM) proposés au filtre : de l'ouverture de l'année scolaire à sa fin, sans dépasser le mois
 * courant (aucune séance tenue dans le futur), du plus récent au plus ancien.
 */
export const schoolYearMonths = (startDate: string, endDate: string, today: string): string[] => {
  const last = (endDate < today ? endDate : today).slice(0, 7);
  const months: string[] = [];
  let cursor = startDate.slice(0, 7);
  while (cursor <= last && months.length < 24) {
    months.push(cursor);
    const [year, monthNumber] = cursor.split('-').map(Number) as [number, number];
    cursor = monthNumber === 12 ? `${year + 1}-01` : `${year}-${String(monthNumber + 1).padStart(2, '0')}`;
  }
  return months.reverse();
};

type SaveDecision = { status: LessonLogEntryStatus; modifiedAfterPublication: boolean };

/** Statut d'une entrée après un enregistrement du professeur (règle de validation avant publication). */
export const decideEntryStatus = (input: {
  action: 'draft' | 'submit';
  previous: LessonLogEntryStatus | null;
  validationRequired: boolean;
  previousModified: boolean;
}): SaveDecision => {
  if (input.previous === 'published') {
    if (input.action === 'draft') {
      throw new LessonLogError('Une séance publiée ne repasse pas en brouillon : enregistrez la modification.', 409, 'ENTRY_ALREADY_PUBLISHED');
    }
    // Reste visible des parents ; la direction voit « Modifiée » et peut re-valider.
    return { status: 'published', modifiedAfterPublication: input.validationRequired ? true : input.previousModified };
  }
  if (input.action === 'draft') return { status: 'draft', modifiedAfterPublication: false };
  return { status: input.validationRequired ? 'submitted' : 'published', modifiedAfterPublication: false };
};

export class LessonLogService {
  constructor(
    private readonly repository: LessonLogRepository,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private async settings(): Promise<LessonLogSettings> {
    return readLessonLogSettings(this.repository.db);
  }

  private baseFilters(settings: LessonLogSettings, now: Date, extra: Partial<HeldSessionFilters> = {}): HeldSessionFilters {
    return { timeZone: settings.timezone, trackingStartDate: settings.trackingStartDate, now, ...extra };
  }

  private async teacherIdOrThrow(userId: string): Promise<string> {
    const teacherId = await this.repository.findTeacherIdByUser(userId);
    if (!teacherId) throw new LessonLogError('Profil professeur introuvable.', 403, 'TEACHER_PROFILE_REQUIRED');
    return teacherId;
  }

  private async currentPeriodId(schoolYearId: string, settings: LessonLogSettings, now: Date): Promise<string | null> {
    return this.repository.findGradingPeriodForDate(schoolYearId, localParts(now, settings.timezone).date);
  }

  // ── Professeur ────────────────────────────────────────────────────────────

  async teacherSummary(userId: string) {
    const settings = await this.settings();
    const now = this.clock();
    const teacherId = await this.teacherIdOrThrow(userId);
    const counts = await this.repository.countSessions({
      filters: this.baseFilters(settings, now, { teacherId }), lateCutoff: lessonLogLateCutoff(now, settings.lateThresholdHours),
    });
    const pending = await this.repository.listSessions({
      filters: this.baseFilters(settings, now, { teacherId }),
      lateCutoff: lessonLogLateCutoff(now, settings.lateThresholdHours),
      statuses: ['to_write', 'late'],
      limit: 200,
    });
    return {
      // Séances tenues depuis le début du suivi : à zéro, l'accueil n'a rien à dire du cahier de textes.
      held: counts.held,
      toWrite: counts.to_write + counts.late,
      late: counts.late,
      // Séances à rédiger : icône mise en évidence sur les cartes de cours.
      pendingSessions: pending.map((row) => ({ scheduleId: row.schedule_id, sessionDate: row.session_date })),
    };
  }

  private async schoolYearMonthOptions(schoolYearId: string | null, settings: LessonLogSettings, now: Date): Promise<string[]> {
    if (!schoolYearId) return [];
    const bounds = await this.repository.findSchoolYearBounds(schoolYearId);
    return bounds ? schoolYearMonths(bounds.start_date, bounds.end_date, localParts(now, settings.timezone).date) : [];
  }

  async teacherList(userId: string, query: { gradingPeriodId?: string; classId?: string; month?: string }) {
    const settings = await this.settings();
    const now = this.clock();
    const teacherId = await this.teacherIdOrThrow(userId);
    const schoolYearId = await this.repository.activeSchoolYearId();
    if (!schoolYearId) {
      return { schoolYearId: null, periods: [], months: [], classes: [], gradingPeriodId: null, classId: null, pending: [], entries: [], validationRequired: settings.validationRequired };
    }
    const periods = await this.repository.listGradingPeriods(schoolYearId);
    const gradingPeriodId = query.gradingPeriodId ?? await this.currentPeriodId(schoolYearId, settings, now) ?? periods[periods.length - 1]?.id ?? null;
    // Un mois choisi prime sur la période : le mois est déjà borné à l'année scolaire.
    const heldPeriodId = query.month ? null : gradingPeriodId;
    const classes = await this.repository.listTeacherClasses(teacherId, schoolYearId);
    const sessions = await this.repository.listSessions({
      filters: this.baseFilters(settings, now, { teacherId, schoolYearId, gradingPeriodId: heldPeriodId, classId: query.classId ?? null, ...(query.month ? monthBounds(query.month) : {}) }),
      lateCutoff: lessonLogLateCutoff(now, settings.lateThresholdHours),
      limit: 500,
    }).then((rows) => rows.map((row) => toSessionDto(row, now)));
    return {
      schoolYearId,
      periods: periods.map((period) => ({ id: period.id, label: period.label, startDate: period.start_date, endDate: period.end_date })),
      months: await this.schoolYearMonthOptions(schoolYearId, settings, now),
      classes,
      gradingPeriodId,
      classId: query.classId ?? null,
      pending: sessions.filter((session) => session.status === 'to_write' || session.status === 'late')
        .sort((a, b) => b.sessionDate.localeCompare(a.sessionDate) || b.startTime.localeCompare(a.startTime)),
      entries: sessions.filter((session) => session.status === 'to_validate' || session.status === 'published'),
      validationRequired: settings.validationRequired,
    };
  }

  private async heldSessionForTeacher(teacherId: string, key: SessionKey, settings: LessonLogSettings, now: Date): Promise<HeldSessionRow> {
    const [row] = await this.repository.listSessions({
      filters: this.baseFilters(settings, now, { teacherId, scheduleId: key.scheduleId, fromDate: key.sessionDate, toDate: key.sessionDate }),
      lateCutoff: lessonLogLateCutoff(now, settings.lateThresholdHours),
      limit: 1,
    });
    if (!row) {
      throw new LessonLogError('Cette séance n’a pas été assurée par vous (aucun pointage) ou n’est pas suivie au cahier de textes.', 404, 'SESSION_NOT_HELD');
    }
    return row;
  }

  /** Autres séances à rédiger du professeur, même matière, autres classes (« Publier aussi pour »). */
  private async otherClassSessions(teacherId: string, session: HeldSessionRow, settings: LessonLogSettings, now: Date) {
    const rows = await this.repository.listSessions({
      filters: this.baseFilters(settings, now, { teacherId, schoolYearId: session.school_year_id }),
      lateCutoff: lessonLogLateCutoff(now, settings.lateThresholdHours),
      statuses: ['to_write', 'late'],
      limit: 200,
    });
    const byClass = new Map<string, HeldSessionRow>();
    for (const row of rows) {
      if (row.class_id === session.class_id) continue;
      if (row.subject_name.toLocaleLowerCase('fr') !== session.subject_name.toLocaleLowerCase('fr')) continue;
      const current = byClass.get(row.class_id);
      if (!current || row.session_date > current.session_date) byClass.set(row.class_id, row);
    }
    return [...byClass.values()]
      .sort((a, b) => a.class_name.localeCompare(b.class_name, 'fr'))
      .map((row) => ({ classId: row.class_id, className: row.class_name, scheduleId: row.schedule_id, sessionDate: row.session_date, startTime: hhmm(row.start_time) }));
  }

  async teacherSessionContext(userId: string, key: SessionKey) {
    const settings = await this.settings();
    const now = this.clock();
    const teacherId = await this.teacherIdOrThrow(userId);
    const session = await this.heldSessionForTeacher(teacherId, key, settings, now);
    const entry = await this.repository.findLiveEntryForSession(key.scheduleId, key.sessionDate);
    const ownEntry = entry && entry.teacher_id === teacherId ? entry : null;
    const attachments = ownEntry ? await this.repository.listAttachments([ownEntry.id]) : [];
    const previous = await this.repository.findPreviousEntry({
      classId: session.class_id, subjectName: session.subject_name, beforeDate: key.sessionDate, excludeEntryId: ownEntry?.id ?? null,
    });
    const today = localParts(now, settings.timezone).date;
    const weekdays = await this.repository.listCourseWeekdays({ classId: session.class_id, subjectName: session.subject_name, fromDate: today });
    return {
      session: toSessionDto(session, now),
      entry: ownEntry ? toEntryDto(ownEntry, attachments) : null,
      previousEntry: previous ? { id: previous.id, sessionDate: previous.session_date, content: previous.content } : null,
      nextCourseDate: nextCourseDate(key.sessionDate > today ? key.sessionDate : today, weekdays),
      otherClasses: await this.otherClassSessions(teacherId, session, settings, now),
      settings: {
        validationRequired: settings.validationRequired,
        contentSuggestions: settings.contentSuggestions,
        maxFileSizeMb: settings.maxFileSizeMb,
        maxFilesPerEntry: settings.maxFilesPerEntry,
        allowedMimeTypes: settings.allowedMimeTypes,
      },
    };
  }

  private validateEntryBody(body: SaveEntryBody): void {
    if (body.action === 'submit' && body.content.trim().length === 0) {
      throw new LessonLogError('Décrivez le contenu du cours avant d’envoyer la séance.', 400, 'CONTENT_REQUIRED');
    }
    if (body.homework) {
      if (body.action === 'submit' && !body.homework.description?.trim()) {
        throw new LessonLogError('Décrivez le travail à faire, ou retirez le devoir.', 400, 'HOMEWORK_DESCRIPTION_REQUIRED');
      }
      if (body.homework.dueDate && body.homework.dueDate < body.sessionDate) {
        throw new LessonLogError('L’échéance du devoir ne peut pas précéder la séance.', 400, 'HOMEWORK_DUE_BEFORE_SESSION');
      }
    }
  }

  private async notifyParentsPublished(repository: LessonLogRepository, entryId: string, settings: LessonLogSettings, now: Date, homeworkUpdated = false): Promise<void> {
    const entry = await repository.findEntry(entryId);
    if (!entry || entry.status !== 'published') return;
    const studentIds = await listClassStudentIdsForFeed(repository.db, entry.class_id);
    await enqueueParentFeed(repository.db, {
      type: 'cahier.publie',
      itemId: entry.id,
      studentIds,
      payload: {
        subjectName: entry.subject_name,
        date: entry.session_date,
        homeworkDueDate: entry.homework_due_date,
        homeworkUpdated,
        link: `/parent/cahier-de-textes?entry=${entry.id}`,
      },
      immediate: isHomeworkUrgent(entry.homework_due_date, now, settings.timezone),
      now,
    });
  }

  /** Enregistre (brouillon ou envoi) une séance et, si demandé, ses copies pour d'autres classes. */
  async saveEntry(userId: string, body: SaveEntryBody, entryId?: string) {
    this.validateEntryBody(body);
    const settings = await this.settings();
    const now = this.clock();
    const teacherId = await this.teacherIdOrThrow(userId);
    return this.repository.transaction(async (repository) => {
      const service = new LessonLogService(repository, this.clock);
      const main = await service.writeOne({
        teacherId, userId, body, key: body, entryId, groupId: body.alsoFor.length > 0 ? randomUUID() : null, settings, now,
      });
      const duplicated: Array<{ entryId: string; className: string }> = [];
      const skipped: Array<{ scheduleId: string; sessionDate: string; reason: string }> = [];
      const groupId = main.groupId;
      if (groupId && body.alsoFor.length > 0) {
        for (const target of body.alsoFor) {
          if (target.scheduleId === body.scheduleId && target.sessionDate === body.sessionDate) continue;
          try {
            const targetSession = await service.heldSessionForTeacher(teacherId, target, settings, now);
            if (targetSession.subject_name.toLocaleLowerCase('fr') !== main.subjectName.toLocaleLowerCase('fr')) {
              throw new LessonLogError('Matière différente', 400, 'SUBJECT_MISMATCH');
            }
            const copy = await service.writeOne({ teacherId, userId, body, key: target, groupId, settings, now, duplicate: true });
            await repository.copyAttachments(main.id, copy.id, userId);
            duplicated.push({ entryId: copy.id, className: targetSession.class_name });
          } catch (error) {
            if (!(error instanceof LessonLogError)) throw error;
            skipped.push({ scheduleId: target.scheduleId, sessionDate: target.sessionDate, reason: error.code });
          }
        }
      }
      const entry = await repository.findEntry(main.id);
      return {
        entry: toEntryDto(entry!, await repository.listAttachments([main.id])),
        duplicated,
        skipped,
      };
    });
  }

  private async writeOne(input: {
    teacherId: string; userId: string; body: SaveEntryBody; key: SessionKey; entryId?: string | undefined;
    groupId: string | null; settings: LessonLogSettings; now: Date; duplicate?: boolean;
  }) {
    const { repository } = this;
    await repository.lockSession(input.key.scheduleId, input.key.sessionDate);
    const session = await this.heldSessionForTeacher(input.teacherId, input.key, input.settings, input.now);
    let existing = input.entryId ? await repository.findEntry(input.entryId) : await repository.findLiveEntryForSession(input.key.scheduleId, input.key.sessionDate);
    if (input.entryId) {
      if (!existing || existing.archived_at) throw new LessonLogError('Séance introuvable.', 404, 'ENTRY_NOT_FOUND');
      if (existing.schedule_id !== input.key.scheduleId || existing.session_date !== input.key.sessionDate) {
        throw new LessonLogError('L’entrée ne correspond pas à cette séance.', 400, 'ENTRY_SESSION_MISMATCH');
      }
    }
    if (existing && existing.teacher_id !== input.teacherId) {
      throw new LessonLogError('Cette séance a déjà été rédigée par un autre professeur.', 409, 'ENTRY_OWNED_BY_OTHER_TEACHER');
    }
    if (existing && input.duplicate && existing.status !== 'draft') {
      throw new LessonLogError('Séance déjà envoyée', 409, 'ENTRY_ALREADY_SENT');
    }
    if (existing) await repository.lockEntry(existing.id);
    existing = existing ? await repository.findEntry(existing.id) : null;

    const decision = decideEntryStatus({
      action: input.body.action,
      previous: existing?.status ?? null,
      validationRequired: input.settings.validationRequired,
      previousModified: existing?.modified_after_publication ?? false,
    });
    const homework = input.body.homework;
    const write = {
      content: input.body.content.trim(),
      homeworkType: homework?.type ?? null,
      homeworkDescription: homework ? (homework.description?.trim() || null) : null,
      homeworkDueDate: homework?.dueDate ?? null,
      status: decision.status,
      groupId: input.groupId,
      modifiedAfterPublication: decision.modifiedAfterPublication,
      clearCorrection: input.body.action === 'submit',
    };

    let id: string;
    if (existing) {
      id = existing.id;
      await repository.updateEntryContent(id, write);
    } else {
      const schoolYearId = session.school_year_id;
      if (!schoolYearId) throw new LessonLogError('La classe n’est rattachée à aucune année scolaire.', 409, 'CLASS_WITHOUT_SCHOOL_YEAR');
      id = await repository.insertEntry({
        schoolYearId,
        gradingPeriodId: await repository.findGradingPeriodForDate(schoolYearId, input.key.sessionDate),
        classId: session.class_id, subjectId: session.subject_id, subjectName: session.subject_name,
        teacherId: input.teacherId, scheduleId: input.key.scheduleId, sessionDate: input.key.sessionDate,
        startTime: session.start_time, endTime: session.end_time,
        content: write.content, homeworkType: write.homeworkType, homeworkDescription: write.homeworkDescription,
        homeworkDueDate: write.homeworkDueDate, status: write.status, groupId: input.groupId, createdBy: input.userId,
      });
    }
    await repository.appendAudit({
      entryId: id,
      actorId: input.userId,
      actorRole: 'teacher',
      action: decision.status === 'draft' ? 'draft_saved'
        : existing?.status === 'published' ? 'modified_after_publication'
          : decision.status === 'published' ? 'published_automatically' : 'submitted',
      details: input.duplicate ? { duplicatedFrom: input.body.scheduleId } : undefined,
    });

    // Notifications parents : publication (automatique) ou changement d'échéance d'un devoir déjà publié.
    if (decision.status === 'published' && existing?.status !== 'published') {
      await this.notifyParentsPublished(repository, id, input.settings, input.now);
    } else if (existing?.status === 'published' && write.homeworkDueDate && write.homeworkDueDate !== existing.homework_due_date) {
      await this.notifyParentsPublished(repository, id, input.settings, input.now, true);
    }
    return { id, groupId: existing?.group_id ?? input.groupId, subjectName: session.subject_name };
  }

  async deleteDraft(userId: string, entryId: string): Promise<void> {
    const teacherId = await this.teacherIdOrThrow(userId);
    await this.repository.transaction(async (repository) => {
      await repository.lockEntry(entryId);
      const entry = await repository.findEntry(entryId);
      if (!entry || entry.archived_at) throw new LessonLogError('Séance introuvable.', 404, 'ENTRY_NOT_FOUND');
      if (entry.teacher_id !== teacherId) throw new LessonLogError('Vous ne pouvez supprimer que vos propres brouillons.', 403, 'ENTRY_SCOPE_FORBIDDEN');
      if (entry.status !== 'draft') throw new LessonLogError('Seul un brouillon peut être supprimé.', 409, 'ENTRY_NOT_DRAFT');
      await repository.softDeleteEntry(entryId, userId);
      await repository.appendAudit({ entryId, actorId: userId, actorRole: 'teacher', action: 'draft_deleted' });
    });
  }

  // ── Pièces jointes ────────────────────────────────────────────────────────

  async uploadAttachment(userId: string, schemaName: string, entryId: string, file: { buffer: Buffer; fileName: string; mimeType: string }) {
    const settings = await this.settings();
    const teacherId = await this.teacherIdOrThrow(userId);
    const entry = await this.repository.findEntry(entryId);
    if (!entry || entry.archived_at) throw new LessonLogError('Séance introuvable.', 404, 'ENTRY_NOT_FOUND');
    if (entry.teacher_id !== teacherId) throw new LessonLogError('Cette séance n’est pas la vôtre.', 403, 'ENTRY_SCOPE_FORBIDDEN');
    if (file.buffer.length > settings.maxFileSizeMb * 1024 * 1024) {
      throw new LessonLogError(`Fichier trop lourd : ${settings.maxFileSizeMb} Mo au plus.`, 413, 'ATTACHMENT_TOO_LARGE');
    }
    const verdict = verifyDocumentUpload(file.buffer, file.mimeType);
    if (!verdict.ok || !settings.allowedMimeTypes.includes(verdict.mime)) {
      throw new LessonLogError('Type de fichier non autorisé : images JPEG, PNG, WebP ou PDF uniquement.', 415, 'ATTACHMENT_TYPE_NOT_ALLOWED');
    }
    if (await this.repository.countLiveAttachments(entryId) >= settings.maxFilesPerEntry) {
      throw new LessonLogError(`${settings.maxFilesPerEntry} pièces jointes au plus par séance.`, 409, 'ATTACHMENT_LIMIT_REACHED');
    }
    const cleanName = sanitizeFileName(file.fileName, verdict.extension);
    const key = buildAttachmentKey(schemaName, entryId, cleanName);
    await storeAttachment(key, file.buffer, verdict.mime);
    const row = await this.repository.insertAttachment({
      entryId, storageKey: key, fileName: cleanName, mimeType: verdict.mime, sizeBytes: file.buffer.length, uploadedBy: userId,
    });
    await this.repository.appendAudit({ entryId, actorId: userId, actorRole: 'teacher', action: 'attachment_added', details: { attachmentId: row.id } });
    return toAttachmentDto(row);
  }

  async deleteAttachment(userId: string, entryId: string, attachmentId: string): Promise<void> {
    const teacherId = await this.teacherIdOrThrow(userId);
    const attachment = await this.repository.findAttachment(attachmentId);
    if (!attachment || attachment.entry_id !== entryId) throw new LessonLogError('Pièce jointe introuvable.', 404, 'ATTACHMENT_NOT_FOUND');
    if (attachment.teacher_id !== teacherId) throw new LessonLogError('Cette pièce jointe n’est pas la vôtre.', 403, 'ENTRY_SCOPE_FORBIDDEN');
    await this.repository.softDeleteAttachment(attachmentId);
    await this.repository.appendAudit({ entryId, actorId: userId, actorRole: 'teacher', action: 'attachment_removed', details: { attachmentId } });
    // L'objet n'est supprimé que si plus aucune entrée vivante ne le référence (copies multi-classes).
    if (await this.repository.countLiveReferences(attachment.storage_key) === 0) {
      await removeStoredAttachment(attachment.storage_key).catch(() => undefined);
    }
  }

  async downloadForTeacher(userId: string, schemaName: string, attachmentId: string) {
    const teacherId = await this.teacherIdOrThrow(userId);
    const attachment = await this.repository.findAttachment(attachmentId);
    if (!attachment || attachment.teacher_id !== teacherId) throw new LessonLogError('Pièce jointe introuvable.', 404, 'ATTACHMENT_NOT_FOUND');
    return this.signedUrl(schemaName, attachment);
  }

  async downloadForStaff(schemaName: string, attachmentId: string) {
    const attachment = await this.repository.findAttachment(attachmentId);
    if (!attachment) throw new LessonLogError('Pièce jointe introuvable.', 404, 'ATTACHMENT_NOT_FOUND');
    return this.signedUrl(schemaName, attachment);
  }

  async downloadForParent(schemaName: string, studentId: string, attachmentId: string) {
    const attachment = await this.repository.findAttachment(attachmentId);
    const classIds = await this.repository.listStudentActiveClassIds(studentId);
    if (!attachment || !attachment.entry_live || attachment.entry_status !== 'published' || !classIds.includes(attachment.class_id)) {
      throw new LessonLogError('Pièce jointe introuvable.', 404, 'ATTACHMENT_NOT_FOUND');
    }
    return this.signedUrl(schemaName, attachment);
  }

  private async signedUrl(schemaName: string, attachment: AttachmentRow) {
    const signed = await signedDownloadUrl({
      schemaName, attachmentId: attachment.id, storageKey: attachment.storage_key, fileName: attachment.file_name, mimeType: attachment.mime_type,
    });
    return { ...signed, fileName: attachment.file_name, mimeType: attachment.mime_type };
  }

  async findAttachmentForLocalDownload(attachmentId: string) {
    return this.repository.findAttachment(attachmentId);
  }

  // ── Direction ─────────────────────────────────────────────────────────────

  private async directionFilters(filters: DirectionFilters, settings: LessonLogSettings, now: Date): Promise<HeldSessionFilters> {
    const schoolYearId = filters.schoolYearId ?? await this.repository.activeSchoolYearId();
    // Un mois choisi prime sur la période : le mois est déjà borné à l'année scolaire.
    const gradingPeriodId = filters.month
      ? null
      : filters.gradingPeriodId === undefined && schoolYearId
        ? await this.currentPeriodId(schoolYearId, settings, now)
        : filters.gradingPeriodId ?? null;
    return this.baseFilters(settings, now, { schoolYearId, gradingPeriodId, classId: filters.classId ?? null, ...(filters.month ? monthBounds(filters.month) : {}) });
  }

  async directionSummary(filters: DirectionFilters) {
    const settings = await this.settings();
    const now = this.clock();
    const held = await this.directionFilters(filters, settings, now);
    const lateCutoff = lessonLogLateCutoff(now, settings.lateThresholdHours);
    const counts = await this.repository.countSessions({ filters: held, lateCutoff, search: filters.search });
    const written = counts.to_validate + counts.published;
    return {
      schoolYearId: held.schoolYearId ?? null,
      gradingPeriodId: held.gradingPeriodId ?? null,
      months: await this.schoolYearMonthOptions(held.schoolYearId ?? null, settings, now),
      held: counts.held,
      written,
      writtenRate: counts.held > 0 ? Math.round((written / counts.held) * 100) : null,
      toWrite: counts.to_write,
      late: counts.late,
      toValidate: counts.to_validate,
      published: counts.published,
      correctionRequested: counts.correction,
      modifiedAfterPublication: counts.modified,
      teachersToRemind: await this.repository.countTeachersToRemind({ filters: held, lateCutoff }),
      lateThresholdHours: settings.lateThresholdHours,
      validationRequired: settings.validationRequired,
      autoReminderEnabled: settings.autoReminderEnabled,
      autoReminderTime: settings.autoReminderTime,
    };
  }

  /** Pastille du menu : séances en retard de l'année active (toutes périodes). */
  async lateBadge() {
    const settings = await this.settings();
    const now = this.clock();
    const schoolYearId = await this.repository.activeSchoolYearId();
    if (!schoolYearId) return { late: 0 };
    const counts = await this.repository.countSessions({
      filters: this.baseFilters(settings, now, { schoolYearId }), lateCutoff: lessonLogLateCutoff(now, settings.lateThresholdHours),
    });
    return { late: counts.late };
  }

  async directionList(query: DirectionFilters & { status: LessonLogSessionStatus; page: number; limit: number }) {
    const settings = await this.settings();
    const now = this.clock();
    const held = await this.directionFilters(query, settings, now);
    const lateCutoff = lessonLogLateCutoff(now, settings.lateThresholdHours);
    const rows = await this.repository.listSessions({
      filters: held, lateCutoff, statuses: [query.status], search: query.search,
      limit: query.limit + 1, offset: (query.page - 1) * query.limit,
      order: 'newest',
    });
    return {
      items: rows.slice(0, query.limit).map((row) => toSessionDto(row, now)),
      page: query.page,
      limit: query.limit,
      hasMore: rows.length > query.limit,
    };
  }

  async directionDetail(key: SessionKey) {
    const settings = await this.settings();
    const now = this.clock();
    const [row] = await this.repository.listSessions({
      filters: this.baseFilters(settings, now, { scheduleId: key.scheduleId, fromDate: key.sessionDate, toDate: key.sessionDate }),
      lateCutoff: lessonLogLateCutoff(now, settings.lateThresholdHours),
      limit: 1,
    });
    if (!row) throw new LessonLogError('Séance introuvable ou non tenue.', 404, 'SESSION_NOT_FOUND');
    const entry = row.entry_id ? await this.repository.findEntry(row.entry_id) : null;
    const attachments = entry ? await this.repository.listAttachments([entry.id]) : [];
    const reminders = await this.repository.listReminderHistory(key.scheduleId, key.sessionDate);
    const sent = reminders.filter((reminder) => reminder.status === 'sent');
    return {
      session: toSessionDto(row, now),
      entry: entry ? toEntryDto(entry, attachments) : null,
      history: entry ? (await this.repository.listAudit(entry.id)).map((item) => ({ action: item.action, actorName: item.actor_name, createdAt: item.created_at })) : [],
      steps: {
        held: true,
        reminderSent: sent.length > 0,
        written: row.entry_status === 'submitted' || row.entry_status === 'published',
        published: row.entry_status === 'published',
      },
      lastReminder: sent[0] ? { sentAt: sent[0].sent_at, sentByName: sent[0].sent_by_name, isAutomatic: sent[0].is_automatic, message: sent[0].message } : null,
      reminderCount: sent.length,
      teacherRecentEntries: (await this.repository.listTeacherRecentEntries(row.teacher_id, 3)).map((item) => ({
        id: item.id, className: item.class_name, subjectName: item.subject_name, sessionDate: item.session_date, content: item.content,
      })),
      validationRequired: settings.validationRequired,
    };
  }

  async publish(actor: Actor, entryIds: readonly string[]) {
    const settings = await this.settings();
    const now = this.clock();
    return this.repository.transaction(async (repository) => {
      const service = new LessonLogService(repository, this.clock);
      const published: string[] = [];
      const skipped: Array<{ entryId: string; reason: string }> = [];
      for (const entryId of entryIds) {
        await repository.lockEntry(entryId);
        const entry = await repository.findEntry(entryId);
        if (!entry || entry.archived_at) { skipped.push({ entryId, reason: 'ENTRY_NOT_FOUND' }); continue; }
        const revalidation = entry.status === 'published' && entry.modified_after_publication;
        if (entry.status !== 'submitted' && !revalidation) { skipped.push({ entryId, reason: 'ENTRY_NOT_TO_VALIDATE' }); continue; }
        await repository.publishEntry(entryId, actor.userId);
        await repository.appendAudit({ entryId, actorId: actor.userId, actorRole: actor.role, action: revalidation ? 'revalidated' : 'validated_and_published' });
        if (!revalidation) await service.notifyParentsPublished(repository, entryId, settings, now);
        published.push(entryId);
      }
      if (entryIds.length === 1 && published.length === 0) {
        throw new LessonLogError('Cette séance n’est pas en attente de validation.', 409, skipped[0]?.reason ?? 'ENTRY_NOT_TO_VALIDATE');
      }
      return { published: published.length, skipped };
    });
  }

  async requestCorrection(actor: Actor, entryId: string, comment: string) {
    return this.repository.transaction(async (repository) => {
      await repository.lockEntry(entryId);
      const entry = await repository.findEntry(entryId);
      if (!entry || entry.archived_at) throw new LessonLogError('Séance introuvable.', 404, 'ENTRY_NOT_FOUND');
      if (entry.status === 'draft') throw new LessonLogError('La séance n’a pas encore été envoyée par le professeur.', 409, 'ENTRY_NOT_SENT');
      await repository.requestCorrection(entryId, actor.userId, comment);
      await repository.appendAudit({ entryId, actorId: actor.userId, actorRole: actor.role, action: 'correction_requested', details: { comment } });
      await repository.insertTeacherNotification({
        userId: entry.teacher_user_id,
        message: renderCorrectionMessage({ subjectName: entry.subject_name, className: entry.class_name, sessionDate: entry.session_date, comment }),
        kind: 'lesson_log_correction',
        relatedId: entry.id,
        metadata: { scheduleId: entry.schedule_id, sessionDate: entry.session_date, link: `${TEACHER_NOTIFICATION_LINK}/${entry.schedule_id}/${entry.session_date}` },
      });
      return { correctionRequested: true };
    });
  }

  async archive(actor: Actor, entryId: string) {
    return this.repository.transaction(async (repository) => {
      await repository.lockEntry(entryId);
      const entry = await repository.findEntry(entryId);
      if (!entry || entry.archived_at) throw new LessonLogError('Séance introuvable.', 404, 'ENTRY_NOT_FOUND');
      if (entry.status !== 'published') throw new LessonLogError('Seule une séance publiée peut être archivée.', 409, 'ENTRY_NOT_PUBLISHED');
      await repository.archiveEntry(entryId, actor.userId);
      await repository.appendAudit({ entryId, actorId: actor.userId, actorRole: actor.role, action: 'archived' });
      await cancelParentFeedItem(repository.db, { type: 'cahier.publie', itemId: entryId });
      return { archived: true };
    });
  }

  // ── Rappels ───────────────────────────────────────────────────────────────

  async sendReminders(actor: Actor, body: ReminderBody) {
    const settings = await this.settings();
    const now = this.clock();
    const lateCutoff = lessonLogLateCutoff(now, settings.lateThresholdHours);
    // Une seule requête : les séances à rédiger de la plage demandée, filtrées sur la sélection.
    const dates = body.sessions.map((key) => key.sessionDate).sort();
    const candidates = await this.repository.listSessions({
      filters: this.baseFilters(settings, now, { fromDate: dates[0], toDate: dates[dates.length - 1] }),
      lateCutoff, statuses: ['late', 'to_write'], limit: 20_000,
    });
    const bySession = new Map(candidates.map((row) => [`${row.schedule_id}:${row.session_date}`, row]));
    const byTeacher = new Map<string, HeldSessionRow[]>();
    const skipped: SessionKey[] = [];
    for (const key of body.sessions) {
      const row = bySession.get(`${key.scheduleId}:${key.sessionDate}`);
      if (!row) { skipped.push(key); continue; }
      byTeacher.set(row.teacher_id, [...(byTeacher.get(row.teacher_id) ?? []), row]);
    }
    if (byTeacher.size === 0) {
      throw new LessonLogError('Aucune des séances sélectionnées n’est à rédiger.', 409, 'NOTHING_TO_REMIND');
    }
    const scheduledFor = body.sendAt === 'tomorrow_morning'
      ? instantAt(addDaysToIsoDate(localParts(now, settings.timezone).date, 1), '07:00', settings.timezone)
      : null;
    await this.repository.transaction(async (repository) => {
      for (const [teacherId, sessions] of byTeacher) {
        const message = renderReminderMessage(body.message, sessions.map(toReminderSession));
        await this.deliverReminder(repository, { teacherId, sessions, message, template: body.template, isAutomatic: false, scheduledFor, sentBy: actor.userId });
      }
    });
    return {
      teachers: byTeacher.size,
      sessions: [...byTeacher.values()].reduce((sum, sessions) => sum + sessions.length, 0),
      scheduledFor: scheduledFor?.toISOString() ?? null,
      skipped,
    };
  }

  private async deliverReminder(repository: LessonLogRepository, input: {
    teacherId: string; sessions: HeldSessionRow[]; message: string; template: string; isAutomatic: boolean;
    scheduledFor: Date | null; sentBy: string | null;
  }): Promise<void> {
    const batchId = randomUUID();
    let notificationId: string | null = null;
    if (!input.scheduledFor) {
      const teacher = await repository.findTeacherUser(input.teacherId);
      if (teacher) {
        notificationId = await repository.insertTeacherNotification({
          userId: teacher.user_id, message: input.message, kind: 'lesson_log_reminder', relatedId: null,
          metadata: { sessions: input.sessions.map((session) => ({ scheduleId: session.schedule_id, sessionDate: session.session_date })), link: TEACHER_NOTIFICATION_LINK, automatic: input.isAutomatic },
        });
      }
    }
    for (const session of input.sessions) {
      await repository.insertReminder({
        scheduleId: session.schedule_id, sessionDate: session.session_date, teacherId: input.teacherId,
        template: input.template, message: input.message, status: input.scheduledFor ? 'scheduled' : 'sent',
        isAutomatic: input.isAutomatic, scheduledFor: input.scheduledFor, sentBy: input.sentBy, batchId, notificationId,
      });
    }
  }

  async reminderHistory(key: SessionKey) {
    return (await this.repository.listReminderHistory(key.scheduleId, key.sessionDate)).map((row) => ({
      id: row.id, message: row.message, template: row.template, status: row.status, isAutomatic: row.is_automatic,
      scheduledFor: row.scheduled_for, sentAt: row.sent_at, sentByName: row.sent_by_name, createdAt: row.created_at,
    }));
  }

  /** Tâche périodique : envoie les rappels programmés arrivés à échéance (un par lot et professeur). */
  async processDueReminders(): Promise<{ sent: number }> {
    const now = this.clock();
    return this.repository.transaction(async (repository) => {
      const due = await repository.claimDueReminders(now);
      const groups = new Map<string, typeof due>();
      for (const reminder of due) {
        const key = `${reminder.batch_id}:${reminder.teacher_id}`;
        groups.set(key, [...(groups.get(key) ?? []), reminder]);
      }
      for (const reminders of groups.values()) {
        const teacher = await repository.findTeacherUser(reminders[0]!.teacher_id);
        if (!teacher) continue;
        const notificationId = await repository.insertTeacherNotification({
          userId: teacher.user_id, message: reminders[0]!.message, kind: 'lesson_log_reminder', relatedId: null,
          metadata: { link: TEACHER_NOTIFICATION_LINK, scheduled: true },
        });
        await repository.setReminderNotification(reminders.map((reminder) => reminder.id), notificationId);
      }
      return { sent: groups.size };
    });
  }

  /** Tâche périodique : rappel automatique quotidien (paramètre de l'école, désactivé par défaut). */
  async runAutoReminders(): Promise<{ teachers: number }> {
    const settings = await this.settings();
    const now = this.clock();
    if (!settings.autoReminderEnabled) return { teachers: 0 };
    const local = localParts(now, settings.timezone);
    if (local.minutes < parseHm(settings.autoReminderTime)) return { teachers: 0 };
    return this.repository.transaction(async (repository) => {
      if (!(await repository.markAutoReminderRun(local.date))) return { teachers: 0 };
      const rows = await repository.listSessions({
        filters: this.baseFilters(settings, now, { schoolYearId: await repository.activeSchoolYearId() }),
        lateCutoff: lessonLogLateCutoff(now, settings.lateThresholdHours),
        statuses: ['late', 'to_write'],
        limit: 5000,
        order: 'oldest',
      });
      const byTeacher = new Map<string, HeldSessionRow[]>();
      for (const row of rows) byTeacher.set(row.teacher_id, [...(byTeacher.get(row.teacher_id) ?? []), row]);
      for (const [teacherId, sessions] of byTeacher) {
        await this.deliverReminder(repository, {
          teacherId, sessions, message: renderAutomaticReminder(sessions.map(toReminderSession)),
          template: 'automatic', isAutomatic: true, scheduledFor: null, sentBy: null,
        });
      }
      return { teachers: byTeacher.size };
    });
  }

  // ── Paramètres ────────────────────────────────────────────────────────────

  async getSettings() {
    return this.settings();
  }

  async updateSettings(actor: Actor, body: UpdateSettingsBody) {
    await this.repository.updateSettings(body, actor.userId);
    return this.settings();
  }

  // ── Parents ───────────────────────────────────────────────────────────────

  async parentList(studentId: string, filter: 'all' | 'homework' | 'attachments', range: { gradingPeriodId?: string; month?: string } = {}) {
    const settings = await this.settings();
    const now = this.clock();
    const schoolYearId = await this.repository.activeSchoolYearId();
    const periods = schoolYearId ? await this.repository.listGradingPeriods(schoolYearId) : [];
    // Un mois choisi prime sur la période. Sans choix : toutes les séances publiées (comportement historique).
    const period = !range.month && range.gradingPeriodId ? periods.find((item) => item.id === range.gradingPeriodId) : undefined;
    if (!range.month && range.gradingPeriodId && !period) {
      throw new LessonLogError('Période introuvable.', 404, 'PERIOD_NOT_FOUND');
    }
    const bounds = range.month ? monthBounds(range.month) : period ? { fromDate: period.start_date, toDate: period.end_date } : {};
    const classIds = await this.repository.listStudentActiveClassIds(studentId);
    const student = await this.repository.findStudentSummary(studentId);
    const today = localParts(now, settings.timezone).date;
    const [entries, allEntries, stats] = await Promise.all([
      this.repository.listPublishedEntries({ classIds, filter, limit: 100, ...bounds }),
      filter === 'all' ? Promise.resolve(null) : this.repository.listPublishedEntries({ classIds, filter: 'all', limit: 100, ...bounds }),
      this.repository.homeworkStats({ classIds, fromDate: today, toDate: addDaysToIsoDate(today, 7) }),
    ]);
    const reference = allEntries ?? entries;
    return {
      student: student ? { id: studentId, firstName: student.first_name, lastName: student.last_name, className: student.class_name } : null,
      periods: periods.map((item) => ({ id: item.id, label: item.label, startDate: item.start_date, endDate: item.end_date })),
      months: await this.schoolYearMonthOptions(schoolYearId, settings, now),
      gradingPeriodId: period?.id ?? null,
      month: range.month ?? null,
      weekHomeworkCount: stats.count,
      nextDueDate: stats.next_due_date,
      counts: {
        all: reference.length,
        homework: reference.filter((entry) => entry.homework_type).length,
        attachments: reference.filter((entry) => entry.attachment_count > 0).length,
      },
      entries: entries.map((entry) => ({
        id: entry.id,
        sessionDate: entry.session_date,
        startTime: hhmm(entry.start_time),
        endTime: hhmm(entry.end_time),
        subjectName: entry.subject_name,
        teacherName: entry.teacher_name,
        content: entry.content,
        homework: entry.homework_type ? { type: entry.homework_type, description: entry.homework_description, dueDate: entry.homework_due_date } : null,
        attachmentCount: entry.attachment_count,
      })),
    };
  }

  async parentDetail(studentId: string, entryId: string) {
    const classIds = await this.repository.listStudentActiveClassIds(studentId);
    const entry = await this.repository.findEntry(entryId);
    if (!entry || entry.archived_at || entry.status !== 'published' || !classIds.includes(entry.class_id)) {
      throw new LessonLogError('Séance introuvable.', 404, 'ENTRY_NOT_FOUND');
    }
    const dto = toEntryDto(entry, await this.repository.listAttachments([entry.id]));
    return {
      id: dto.id, sessionDate: dto.sessionDate, startTime: dto.startTime, endTime: dto.endTime, subjectName: dto.subjectName,
      teacherName: dto.teacherName, content: dto.content, homework: dto.homework, attachments: dto.attachments,
    };
  }
}

const toReminderSession = (row: HeldSessionRow): ReminderSession => ({
  subjectName: row.subject_name, className: row.class_name, sessionDate: row.session_date,
});

export const buildLessonLogService = (db: QueryExecutor, clock?: () => Date) =>
  new LessonLogService(new LessonLogRepository(db), clock);
