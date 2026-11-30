import { z } from 'zod';

import { HM_PATTERN, isValidTimeZone } from '../../shared/lesson-log/zoned-time.js';

/** Cahier de textes : schémas d'entrée (Zod) et types partagés du module. */

export const HOMEWORK_TYPES = ['exercises', 'lesson', 'research', 'presentation'] as const;
export type HomeworkType = (typeof HOMEWORK_TYPES)[number];

export const REMINDER_TEMPLATES = ['courteous', 'urgent', 'period_end', 'general'] as const;
export type ReminderTemplate = (typeof REMINDER_TEMPLATES)[number];

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date attendue au format AAAA-MM-JJ');
const uuid = z.string().uuid('Identifiant invalide');

export const sessionKeySchema = z.object({ scheduleId: uuid, sessionDate: isoDate });
export type SessionKey = z.infer<typeof sessionKeySchema>;

export const sessionParamsSchema = z.object({ scheduleId: uuid, sessionDate: isoDate });
export const entryIdParamsSchema = z.object({ id: uuid });
export const attachmentParamsSchema = z.object({ id: uuid, attachmentId: uuid });
export const attachmentIdParamsSchema = z.object({ attachmentId: uuid });

const homeworkSchema = z.object({
  type: z.enum(HOMEWORK_TYPES, { message: 'Type de devoir inconnu' }),
  description: z.string().trim().max(2000, 'Description trop longue (2 000 caractères au plus)').optional().default(''),
  dueDate: isoDate.nullable().optional().default(null),
});

export const saveEntryBodySchema = z.object({
  scheduleId: uuid,
  sessionDate: isoDate,
  content: z.string().max(10_000, 'Contenu trop long (10 000 caractères au plus)').default(''),
  homework: homeworkSchema.nullable().optional().default(null),
  /** draft = brouillon ; submit = envoyer (pour validation, ou publication directe si la validation est désactivée). */
  action: z.enum(['draft', 'submit']),
  /** « Publier aussi pour » : autres séances du professeur, même matière, autres classes. */
  alsoFor: z.array(sessionKeySchema).max(20).optional().default([]),
});
export type SaveEntryBody = z.infer<typeof saveEntryBodySchema>;

/** Mois civil AAAA-MM : restreint la liste aux séances de ce mois (dans l'année scolaire choisie). */
const monthFilter = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Mois attendu au format AAAA-MM');

export const teacherSessionsQuerySchema = z.object({
  gradingPeriodId: uuid.optional(),
  classId: uuid.optional(),
  month: monthFilter.optional(),
});

export const directionFiltersSchema = z.object({
  schoolYearId: uuid.optional(),
  gradingPeriodId: uuid.optional(),
  classId: uuid.optional(),
  month: monthFilter.optional(),
  search: z.string().trim().max(100).optional(),
});
export type DirectionFilters = z.infer<typeof directionFiltersSchema>;

export const directionListQuerySchema = directionFiltersSchema.extend({
  status: z.enum(['late', 'to_write', 'to_validate', 'published']).default('late'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export const publishBulkBodySchema = z.object({
  entryIds: z.array(uuid).min(1, 'Sélectionnez au moins une séance').max(200),
});

export const correctionBodySchema = z.object({
  comment: z.string().trim().min(3, 'Expliquez la correction attendue (3 caractères au moins)').max(1000),
});

export const reminderBodySchema = z.object({
  sessions: z.array(sessionKeySchema).min(1, 'Sélectionnez au moins une séance').max(2000, '2 000 séances au plus par envoi'),
  template: z.enum(REMINDER_TEMPLATES).default('courteous'),
  message: z.string().trim().min(10, 'Message trop court').max(1000, 'Message trop long'),
  sendAt: z.enum(['now', 'tomorrow_morning']).default('now'),
});
export type ReminderBody = z.infer<typeof reminderBodySchema>;

export const reminderHistoryQuerySchema = sessionKeySchema;

const hm = z.string().regex(HM_PATTERN, 'Heure attendue au format HH:MM');
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const;

export const updateSettingsBodySchema = z.object({
  lateThresholdHours: z.number().int().min(1).max(720).optional(),
  validationRequired: z.boolean().optional(),
  autoReminderEnabled: z.boolean().optional(),
  autoReminderTime: hm.optional(),
  trackingStartDate: isoDate.optional(),
  timezone: z.string().refine(isValidTimeZone, 'Fuseau horaire inconnu').optional(),
  allowedMimeTypes: z.array(z.enum(ALLOWED_MIME)).min(1, 'Autorisez au moins un type de fichier').optional(),
  maxFileSizeMb: z.number().int().min(1).max(25).optional(),
  maxFilesPerEntry: z.number().int().min(0).max(20).optional(),
  contentSuggestions: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
  quietHoursStart: hm.optional(),
  quietHoursEnd: hm.optional(),
  digestTimes: z.array(hm).min(1, 'Gardez au moins un créneau de résumé').max(4).optional(),
  dailyCapPerChild: z.number().int().min(1).max(50).optional(),
  evaluationGroupMinutes: z.number().int().min(0).max(1440).optional(),
}).refine((value) => Object.keys(value).length > 0, { message: 'Aucun paramètre à modifier' });
export type UpdateSettingsBody = z.infer<typeof updateSettingsBodySchema>;

export const parentListQuerySchema = z.object({
  filter: z.enum(['all', 'homework', 'attachments']).default('all'),
  /** Période ou mois choisi par le parent (le mois prime). Sans l'un ni l'autre : toutes les séances publiées. */
  gradingPeriodId: uuid.optional(),
  month: monthFilter.optional(),
});
export const parentStudentParamsSchema = z.object({ studentId: uuid });
export const parentEntryParamsSchema = z.object({ studentId: uuid, entryId: uuid });

export const localFileParamsSchema = z.object({
  schema: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
  attachmentId: uuid,
});
export const localFileQuerySchema = z.object({ exp: z.coerce.number().int(), sig: z.string().regex(/^[a-f0-9]{64}$/) });

export class LessonLogError extends Error {
  constructor(message: string, public readonly statusCode: number, public readonly code: string) {
    super(message);
    this.name = 'LessonLogError';
  }
}
