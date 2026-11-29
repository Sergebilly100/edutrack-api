import { formatShortFrDate } from '../../shared/parent-feed/parent-feed-messages.js';

/** Textes des rappels de rédaction (fonctions pures). Les modèles de message sont proposés par l'écran. */

export type ReminderSession = { subjectName: string; className: string; sessionDate: string };

const joinFr = (values: readonly string[]): string => {
  const unique = [...new Set(values)];
  if (unique.length <= 1) return unique[0] ?? '';
  return `${unique.slice(0, -1).join(', ')} et ${unique[unique.length - 1]}`;
};

/**
 * Remplit {nombre}, {matière}, {classe}, {date} pour UN professeur. Au-delà de 3 dates, {date} est une période. Plusieurs séances : chaque variable
 * liste ses valeurs distinctes (« Mathématiques », « 4ème A et 6ème A », « lun. 23 nov. et mar. 24 nov. »).
 */
/** Au-delà de 3 dates distinctes, {date} devient une période : « du lun. 21 sept. au mar. 29 sept. ». */
const MAX_LISTED_DATES = 3;

const renderDates = (sessions: readonly ReminderSession[]): string => {
  const dates = [...new Set(sessions.map((session) => session.sessionDate))].sort();
  if (dates.length <= MAX_LISTED_DATES) return joinFr(dates.map(formatShortFrDate));
  return `du ${formatShortFrDate(dates[0]!)} au ${formatShortFrDate(dates[dates.length - 1]!)}`;
};

export const renderReminderMessage = (template: string, sessions: readonly ReminderSession[]): string => {
  const ordered = [...sessions].sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
  const count = ordered.length;
  return template
    .replaceAll('{nombre}', `${count} séance${count > 1 ? 's' : ''}`)
    .replaceAll('{matière}', joinFr(ordered.map((session) => session.subjectName)))
    .replaceAll('{classe}', joinFr(ordered.map((session) => session.className)))
    .replaceAll('{date}', renderDates(ordered));
};

export const renderAutomaticReminder = (sessions: readonly ReminderSession[]): string => {
  const list = [...sessions]
    .sort((a, b) => a.sessionDate.localeCompare(b.sessionDate))
    .slice(0, 5)
    .map((session) => `${session.subjectName} · ${session.className} (${formatShortFrDate(session.sessionDate)})`)
    .join(', ');
  const more = sessions.length > 5 ? `, et ${sessions.length - 5} autre${sessions.length - 5 > 1 ? 's' : ''}` : '';
  const count = sessions.length;
  return `Rappel automatique : ${count} séance${count > 1 ? 's' : ''} à renseigner au cahier de textes : ${list}${more}.`;
};

export const renderCorrectionMessage = (input: ReminderSession & { comment: string }): string =>
  `Correction demandée · ${input.subjectName} · ${input.className} du ${formatShortFrDate(input.sessionDate)} : ${input.comment}`;
