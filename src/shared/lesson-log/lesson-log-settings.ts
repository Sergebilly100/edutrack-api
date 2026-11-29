import { sql } from 'drizzle-orm';

import { getRowsUntyped } from '../utils/db-helpers.js';

/**
 * Paramètres du cahier de textes et des notifications parents (table `lesson_log_settings`, une
 * ligne par école). Lus par le module cahier de textes, le fil de notifications parents et la carte
 * « Progression pédagogique ». Valeurs par défaut = défauts de la migration 0125.
 */
export type LessonLogSettings = {
  lateThresholdHours: number;
  validationRequired: boolean;
  autoReminderEnabled: boolean;
  autoReminderTime: string;
  autoReminderLastRunOn: string | null;
  trackingStartDate: string;
  timezone: string;
  allowedMimeTypes: string[];
  maxFileSizeMb: number;
  maxFilesPerEntry: number;
  contentSuggestions: string[];
  quietHoursStart: string;
  quietHoursEnd: string;
  digestTimes: string[];
  dailyCapPerChild: number;
  evaluationGroupMinutes: number;
  updatedAt: string | null;
};

export const DEFAULT_LESSON_LOG_SETTINGS: LessonLogSettings = {
  lateThresholdHours: 48,
  validationRequired: true,
  autoReminderEnabled: false,
  autoReminderTime: '18:00',
  autoReminderLastRunOn: null,
  trackingStartDate: '1970-01-01',
  timezone: 'Africa/Abidjan',
  allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
  maxFileSizeMb: 10,
  maxFilesPerEntry: 5,
  contentSuggestions: ['Correction des exercices', 'Cours et exemples', 'Exercices d’application', 'Évaluation', 'Révisions'],
  quietHoursStart: '20:00',
  quietHoursEnd: '07:00',
  digestTimes: ['12:30', '18:00'],
  dailyCapPerChild: 6,
  evaluationGroupMinutes: 60,
  updatedAt: null,
};

type QueryExecutor = { execute: (query: ReturnType<typeof sql>) => Promise<unknown> };

type SettingsRow = {
  late_threshold_hours: number;
  validation_required: boolean;
  auto_reminder_enabled: boolean;
  auto_reminder_time: string;
  auto_reminder_last_run_on: string | null;
  tracking_start_date: string;
  timezone: string;
  allowed_mime_types: string[];
  max_file_size_mb: number;
  max_files_per_entry: number;
  content_suggestions: string[];
  quiet_hours_start: string;
  quiet_hours_end: string;
  digest_times: string[];
  daily_cap_per_child: number;
  evaluation_group_minutes: number;
  updated_at: string | null;
};

const toArray = (value: unknown, fallback: string[]): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : fallback;

export const readLessonLogSettings = async (db: QueryExecutor): Promise<LessonLogSettings> => {
  const result = await db.execute(sql`
    SELECT late_threshold_hours, validation_required, auto_reminder_enabled, auto_reminder_time,
      auto_reminder_last_run_on::text, tracking_start_date::text, timezone, allowed_mime_types,
      max_file_size_mb, max_files_per_entry, content_suggestions, quiet_hours_start, quiet_hours_end,
      digest_times, daily_cap_per_child, evaluation_group_minutes, updated_at::text
    FROM lesson_log_settings
    WHERE id = 1
  `);
  const row = getRowsUntyped<SettingsRow>(result)[0];
  if (!row) return { ...DEFAULT_LESSON_LOG_SETTINGS };
  return {
    lateThresholdHours: row.late_threshold_hours,
    validationRequired: row.validation_required,
    autoReminderEnabled: row.auto_reminder_enabled,
    autoReminderTime: row.auto_reminder_time,
    autoReminderLastRunOn: row.auto_reminder_last_run_on,
    trackingStartDate: row.tracking_start_date,
    timezone: row.timezone,
    allowedMimeTypes: toArray(row.allowed_mime_types, DEFAULT_LESSON_LOG_SETTINGS.allowedMimeTypes),
    maxFileSizeMb: row.max_file_size_mb,
    maxFilesPerEntry: row.max_files_per_entry,
    contentSuggestions: toArray(row.content_suggestions, DEFAULT_LESSON_LOG_SETTINGS.contentSuggestions),
    quietHoursStart: row.quiet_hours_start,
    quietHoursEnd: row.quiet_hours_end,
    digestTimes: toArray(row.digest_times, DEFAULT_LESSON_LOG_SETTINGS.digestTimes),
    dailyCapPerChild: row.daily_cap_per_child,
    evaluationGroupMinutes: row.evaluation_group_minutes,
    updatedAt: row.updated_at,
  };
};
