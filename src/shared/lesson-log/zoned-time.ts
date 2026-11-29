/**
 * Heures locales d'une école (fuseau du paramètre `lesson_log_settings.timezone`, défaut Africa/Abidjan).
 * Fonctions pures, sans dépendance : utilisées par les statuts du cahier de textes, les rappels
 * programmés et la planification des notifications parents. Tout instant reste un `Date` (UTC).
 */

export type LocalParts = {
  /** Date locale `YYYY-MM-DD`. */
  date: string;
  /** Minutes écoulées depuis minuit, heure locale. */
  minutes: number;
  /** Jour ISO de la semaine : 1 = lundi … 7 = dimanche. */
  isoWeekday: number;
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

const formatterFor = (timeZone: string): Intl.DateTimeFormat => {
  let formatter = formatterCache.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      weekday: 'short', hourCycle: 'h23',
    });
    formatterCache.set(timeZone, formatter);
  }
  return formatter;
};

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

const partsOf = (instant: Date, timeZone: string) => {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? '0';
  return {
    year: Number(get('year')), month: Number(get('month')), day: Number(get('day')),
    hour: Number(get('hour')), minute: Number(get('minute')), second: Number(get('second')),
    weekday: WEEKDAYS[get('weekday')] ?? 1,
  };
};

export const isValidTimeZone = (timeZone: string): boolean => {
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
};

/** « HH:MM » → minutes depuis minuit. Lève une erreur si le format est invalide. */
export const parseHm = (value: string): number => {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) throw new Error(`Heure invalide : « ${value} » (attendu HH:MM)`);
  return Number(match[1]) * 60 + Number(match[2]);
};

export const HM_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

export const localParts = (instant: Date, timeZone: string): LocalParts => {
  const p = partsOf(instant, timeZone);
  const date = `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  return { date, minutes: p.hour * 60 + p.minute, isoWeekday: p.weekday };
};

/** Décalage (ms) du fuseau à cet instant : heure locale − heure UTC. */
const offsetAt = (instant: Date, timeZone: string): number => {
  const p = partsOf(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - (instant.getTime() - instant.getUTCMilliseconds());
};

/** Instant correspondant à la date locale `YYYY-MM-DD` et à l'heure locale « HH:MM » (ou minutes). */
export const instantAt = (isoDate: string, time: string | number, timeZone: string): Date => {
  const [year, month, day] = isoDate.split('-').map(Number) as [number, number, number];
  const minutes = typeof time === 'number' ? time : parseHm(time.slice(0, 5));
  const guess = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60, 0);
  // Deux passes : suffisant pour les changements d'heure (aucun en Côte d'Ivoire, UTC+0).
  const first = guess - offsetAt(new Date(guess), timeZone);
  return new Date(guess - offsetAt(new Date(first), timeZone));
};

export const addDaysToIsoDate = (isoDate: string, days: number): string => {
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

/** Jour ISO de la semaine d'une date `YYYY-MM-DD` (1 = lundi … 7 = dimanche). */
export const isoWeekdayOf = (isoDate: string): number => {
  const day = new Date(`${isoDate}T00:00:00.000Z`).getUTCDay();
  return day === 0 ? 7 : day;
};

/** Nombre de jours calendaires entre deux dates `YYYY-MM-DD` (b − a). */
export const daysBetween = (a: string, b: string): number =>
  Math.round((Date.parse(`${b}T00:00:00.000Z`) - Date.parse(`${a}T00:00:00.000Z`)) / 86_400_000);
