import { formatPersonName } from '../../utils/person-name.js';

/**
 * Formats communs à tous les documents PDF (fr-FR). Fonctions pures, aucune donnée recalculée.
 * Dates en français (jamais AAAA-MM-JJ), montants « 100 000 FCFA » avec espaces insécables,
 * valeur absente affichée « — » (jamais vide, « null » ou « undefined »).
 */

export const EMPTY_VALUE = '—';
const NBSP = ' ';
const BUSINESS_TIMEZONE = 'Africa/Abidjan';

/** Valeur d'affichage : « — » pour absent, vide, « null » ou « undefined ». */
export const display = (value: string | number | null | undefined): string => {
  if (value === null || value === undefined) return EMPTY_VALUE;
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (text === '' || text === 'null' || text === 'undefined' || text === 'NaN') return EMPTY_VALUE;
  return text;
};

/** « NOM Prénoms » (utilitaire de nommage de l'application). */
export const formatName = (person: { lastName?: string | null; firstName?: string | null }): string =>
  display(formatPersonName(person));

// ── Montants ────────────────────────────────────────────────────────────────

const groupDigits = (digits: string): string => digits.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);

/** `100000` → « 100 000 » (espace insécable). */
export const formatNumber = (value: number | null | undefined): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) return EMPTY_VALUE;
  const rounded = Math.round(value);
  return `${rounded < 0 ? '-' : ''}${groupDigits(String(Math.abs(rounded)))}`;
};

/** `100000` → « 100 000 FCFA ». */
export const formatAmount = (value: number | null | undefined): string => {
  const number = formatNumber(value);
  return number === EMPTY_VALUE ? EMPTY_VALUE : `${number}${NBSP}FCFA`;
};

// ── Dates ───────────────────────────────────────────────────────────────────

const MONTHS_LONG = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'] as const;
const MONTHS_SHORT = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'] as const;
const WEEKDAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'] as const;

export type CivilDate = { year: number; month: number; day: number };

const BUSINESS_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: BUSINESS_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const BUSINESS_TIME = new Intl.DateTimeFormat('fr-FR', { timeZone: BUSINESS_TIMEZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

const isValidCivil = ({ year, month, day }: CivilDate): boolean => {
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
};

/**
 * Date civile depuis `AAAA-MM-JJ` (ou ISO datetime : seule la partie date compte, sans fuseau)
 * ou depuis un instant (`Date`, lu dans le fuseau de l'école).
 */
export const parseCivilDate = (value: string | Date | null | undefined): CivilDate | null => {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return parseCivilDate(BUSINESS_DAY.format(value));
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!match) return null;
  const civil = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  return isValidCivil(civil) ? civil : null;
};

const dayLabel = (day: number): string => (day === 1 ? '1er' : String(day));

/** « 5 novembre 2026 ». */
export const formatLongDate = (value: string | Date | null | undefined): string => {
  const d = parseCivilDate(value);
  return d ? `${dayLabel(d.day)}${NBSP}${MONTHS_LONG[d.month - 1]}${NBSP}${d.year}` : EMPTY_VALUE;
};

/** « 5 nov. 2026 ». */
export const formatShortDate = (value: string | Date | null | undefined): string => {
  const d = parseCivilDate(value);
  return d ? `${dayLabel(d.day)}${NBSP}${MONTHS_SHORT[d.month - 1]}${NBSP}${d.year}` : EMPTY_VALUE;
};

/** « Jeudi 5 novembre 2026 » (ligne de groupe par jour). */
export const formatLongDateWithWeekday = (value: string | Date | null | undefined): string => {
  const d = parseCivilDate(value);
  if (!d) return EMPTY_VALUE;
  const weekday = WEEKDAYS[new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay()]!;
  return `${weekday.charAt(0).toUpperCase()}${weekday.slice(1)} ${formatLongDate(value)}`;
};

/** « 6 nov., 09:14 » (instant réel, fuseau de l'école). */
export const formatShortDayTime = (value: Date | string | null | undefined): string => {
  if (value === null || value === undefined || value === '') return EMPTY_VALUE;
  const instant = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(instant.getTime())) return EMPTY_VALUE;
  const d = parseCivilDate(instant)!;
  return `${dayLabel(d.day)}${NBSP}${MONTHS_SHORT[d.month - 1]}, ${BUSINESS_TIME.format(instant)}`;
};

/** « 2 juin 2026, 09:14 » : date et heure réelles d'un instant (fuseau de l'école) ; « — » si illisible. */
export const formatShortDateTime = (value: Date | string | null | undefined): string => {
  if (value === null || value === undefined || value === '') return EMPTY_VALUE;
  const instant = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(instant.getTime())) return EMPTY_VALUE;
  return `${formatShortDate(instant)}, ${BUSINESS_TIME.format(instant)}`;
};

/**
 * Plage de dates :
 * même jour « 5 nov. 2026 » · même mois « Du 1er au 16 nov. 2026 »
 * · mois différents « Du 1er sept. au 16 nov. 2026 » · années différentes « Du 20 déc. 2025 au 5 janv. 2026 ».
 * Une borne absente : « Jusqu'au … » / « À partir du … » ; les deux absentes : « Toutes les dates ».
 */
export const formatDateRange = (from: string | null | undefined, to: string | null | undefined): string => {
  const a = parseCivilDate(from);
  const b = parseCivilDate(to);
  if (!a && !b) return 'Toutes les dates';
  if (a && !b) return `À partir du ${formatShortDate(from)}`;
  if (!a && b) return `Jusqu'au ${formatShortDate(to)}`;
  if (!a || !b) return 'Toutes les dates';
  if (a.year === b.year && a.month === b.month && a.day === b.day) return formatShortDate(from);
  const monthShort = (d: CivilDate): string => MONTHS_SHORT[d.month - 1]!;
  if (a.year === b.year && a.month === b.month) {
    return `Du ${dayLabel(a.day)} au ${dayLabel(b.day)}${NBSP}${monthShort(b)}${NBSP}${b.year}`;
  }
  if (a.year === b.year) {
    return `Du ${dayLabel(a.day)}${NBSP}${monthShort(a)} au ${dayLabel(b.day)}${NBSP}${monthShort(b)}${NBSP}${b.year}`;
  }
  return `Du ${formatShortDate(from)} au ${formatShortDate(to)}`;
};

const capitalize = (value: string): string => (value.length ? value.charAt(0).toUpperCase() + value.slice(1) : value);

const parseMonth = (month: string): { year: number; month: number } | null => {
  const match = /^(\d{4})-(\d{2})$/.exec(month.trim());
  if (!match) return null;
  const parsed = { year: Number(match[1]), month: Number(match[2]) };
  return parsed.month >= 1 && parsed.month <= 12 ? parsed : null;
};

/** `2026-09` → « Septembre 2026 ». */
export const formatMonthLong = (month: string | null | undefined): string => {
  const m = month ? parseMonth(month) : null;
  return m ? `${capitalize(MONTHS_LONG[m.month - 1]!)}${NBSP}${m.year}` : EMPTY_VALUE;
};

/** « Sept. – nov. 2026 » ; même mois « Septembre 2026 » ; années différentes « Déc. 2025 – mars 2026 ». */
export const formatMonthSpan = (from: string | null | undefined, to: string | null | undefined): string => {
  const a = from ? parseMonth(from) : null;
  const b = to ? parseMonth(to) : null;
  if (!a || !b) return EMPTY_VALUE;
  if (a.year === b.year && a.month === b.month) return formatMonthLong(from);
  const short = (m: { month: number }): string => MONTHS_SHORT[m.month - 1]!;
  if (a.year === b.year) return `${capitalize(short(a))} – ${short(b)}${NBSP}${b.year}`;
  return `${capitalize(short(a))}${NBSP}${a.year} – ${short(b)}${NBSP}${b.year}`;
};
