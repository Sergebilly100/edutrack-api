import { addDaysToIsoDate, instantAt, isoWeekdayOf, localParts, parseHm } from '../lesson-log/zoned-time.js';

/**
 * Notifications parents : QUAND envoyer (fonctions pures, testées avec un temps simulé).
 *
 * - Plage silencieuse (défaut 20:00 → 07:00, fuseau de l'école) : rien n'est envoyé ; les
 *   notifications sont retenues jusqu'à la fin de la plage, puis regroupées.
 * - `evaluation.planifiee` : fenêtre de regroupement (défaut 60 min) après la planification.
 * - `notes.disponibles` et `cahier.publie` : résumés aux créneaux (défaut 12:30 et 18:00).
 * - Exception : un devoir pour le prochain jour de cours part tout de suite (hors plage silencieuse).
 */

export type ParentFeedType = 'evaluation.planifiee' | 'notes.disponibles' | 'cahier.publie';

export const PARENT_FEED_TYPES: readonly ParentFeedType[] = ['evaluation.planifiee', 'notes.disponibles', 'cahier.publie'];

export type ParentFeedScheduleSettings = {
  timezone: string;
  quietHoursStart: string;
  quietHoursEnd: string;
  digestTimes: readonly string[];
  evaluationGroupMinutes: number;
};

const MINUTE_MS = 60_000;

/** Vrai si l'instant tombe dans la plage silencieuse (bornes : début inclus, fin exclue). */
export const isQuietTime = (instant: Date, settings: ParentFeedScheduleSettings): boolean => {
  const start = parseHm(settings.quietHoursStart);
  const end = parseHm(settings.quietHoursEnd);
  if (start === end) return false;
  const { minutes } = localParts(instant, settings.timezone);
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
};

/** Instant reporté à la fin de la plage silencieuse s'il y tombe, sinon inchangé. */
export const deferQuietHours = (instant: Date, settings: ParentFeedScheduleSettings): Date => {
  if (!isQuietTime(instant, settings)) return instant;
  const end = parseHm(settings.quietHoursEnd);
  const { date, minutes } = localParts(instant, settings.timezone);
  const endDate = minutes < end ? date : addDaysToIsoDate(date, 1);
  return instantAt(endDate, end, settings.timezone);
};

/** Prochain créneau de résumé à partir de l'instant (inclus), hors plage silencieuse. */
export const nextDigestSlot = (instant: Date, settings: ParentFeedScheduleSettings): Date => {
  const slots = [...settings.digestTimes].map(parseHm).sort((a, b) => a - b);
  if (slots.length === 0) return deferQuietHours(instant, settings);
  const { date, minutes } = localParts(instant, settings.timezone);
  const today = slots.find((slot) => slot >= minutes);
  const candidate = today !== undefined
    ? instantAt(date, today, settings.timezone)
    : instantAt(addDaysToIsoDate(date, 1), slots[0]!, settings.timezone);
  return deferQuietHours(candidate, settings);
};

/** Prochain jour de cours après une date (lundi → samedi : l'EDT n'a pas de dimanche). */
export const nextSchoolDay = (isoDate: string): string => {
  let next = addDaysToIsoDate(isoDate, 1);
  while (isoWeekdayOf(next) === 7) next = addDaysToIsoDate(next, 1);
  return next;
};

/** Devoir urgent : échéance au plus tard le prochain jour de cours (date locale de l'école). */
export const isHomeworkUrgent = (dueDate: string | null | undefined, now: Date, timezone: string): boolean => {
  if (!dueDate) return false;
  const today = localParts(now, timezone).date;
  return dueDate >= today && dueDate <= nextSchoolDay(today);
};

export const computeSendAfter = (input: {
  type: ParentFeedType;
  now: Date;
  immediate: boolean;
  settings: ParentFeedScheduleSettings;
}): Date => {
  const { type, now, immediate, settings } = input;
  if (immediate) return deferQuietHours(now, settings);
  if (type === 'evaluation.planifiee') {
    return deferQuietHours(new Date(now.getTime() + settings.evaluationGroupMinutes * MINUTE_MS), settings);
  }
  return nextDigestSlot(now, settings);
};
