import type { ParentFeedType } from './parent-feed-schedule.js';

/**
 * Textes des notifications parents (fonctions pures). Confidentialité : jamais de valeur de note ni
 * de donnée sensible, seulement la matière et la date.
 */

export type ParentFeedPayload = {
  subjectName: string;
  /** evaluation.planifiee : date de l'évaluation ; cahier.publie : date de la séance. */
  date?: string | null;
  /** evaluation.planifiee : la date a changé depuis l'annonce. */
  moved?: boolean;
  /** cahier.publie : échéance du devoir, s'il y en a un. */
  homeworkDueDate?: string | null;
  /** cahier.publie : republication après modification de l'échéance. */
  homeworkUpdated?: boolean;
  /** Lien relatif du portail parent (sans l'identifiant de l'enfant). */
  link?: string;
};

export type ParentFeedNotificationKind = ParentFeedType | 'daily_summary';

export type RenderedParentFeed = { title: string; body: string; link: string };

const dateFormatter = new Intl.DateTimeFormat('fr-FR', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/** « lun. 30 nov. » à partir d'une date `YYYY-MM-DD`. */
export const formatShortFrDate = (isoDate: string): string => dateFormatter.format(new Date(`${isoDate}T00:00:00.000Z`));

const plural = (count: number, singular: string, pluralForm: string): string => `${count} ${count > 1 ? pluralForm : singular}`;

const uniqueSubjects = (payloads: readonly ParentFeedPayload[]): string =>
  [...new Set(payloads.map((payload) => payload.subjectName))].join(', ');

export const FEED_LINKS: Record<ParentFeedNotificationKind, string> = {
  // Les évaluations planifiées n'apparaissent dans aucune page parent avant d'être notées : la page
  // Notes est celle qui les affichera (choix signalé dans le rapport).
  'evaluation.planifiee': '/parent/grades',
  'notes.disponibles': '/parent/grades',
  'cahier.publie': '/parent/cahier-de-textes',
  daily_summary: '/parent/dashboard',
};

export const renderParentFeedNotification = (
  type: ParentFeedType,
  payloads: readonly ParentFeedPayload[],
): RenderedParentFeed => {
  const count = payloads.length;
  const first = payloads[0];
  if (!first) return { title: '', body: '', link: FEED_LINKS[type] };

  if (type === 'evaluation.planifiee') {
    if (count === 1) {
      const prefix = first.moved ? 'Évaluation déplacée' : 'Évaluation prévue';
      return {
        title: `${prefix} · ${first.subjectName}${first.date ? ` · ${formatShortFrDate(first.date)}` : ''}`,
        body: first.moved ? 'La date de l’évaluation a changé.' : 'Une évaluation a été planifiée.',
        link: first.link ?? FEED_LINKS[type],
      };
    }
    return { title: plural(count, 'évaluation prévue', 'évaluations prévues'), body: uniqueSubjects(payloads), link: FEED_LINKS[type] };
  }

  if (type === 'notes.disponibles') {
    if (count === 1) {
      return { title: `Nouvelle note disponible · ${first.subjectName}`, body: 'La note est consultable dans l’espace Notes.', link: first.link ?? FEED_LINKS[type] };
    }
    return { title: plural(count, 'nouvelle note disponible', 'nouvelles notes disponibles'), body: uniqueSubjects(payloads), link: FEED_LINKS[type] };
  }

  const homeworks = payloads.filter((payload) => payload.homeworkDueDate);
  if (count === 1) {
    return {
      title: `${first.homeworkUpdated ? 'Devoir mis à jour' : 'Cahier de textes'} · ${first.subjectName}`,
      body: first.homeworkDueDate ? `Devoir pour ${formatShortFrDate(first.homeworkDueDate)}.` : 'Ce qui a été vu en classe est disponible.',
      link: first.link ?? FEED_LINKS[type],
    };
  }
  const homeworkText = homeworks.length > 0 ? ` · ${plural(homeworks.length, 'devoir à faire', 'devoirs à faire')}` : '';
  return { title: `${plural(count, 'séance publiée', 'séances publiées')}${homeworkText}`, body: uniqueSubjects(payloads), link: FEED_LINKS[type] };
};

/** « Résumé du jour » : plafond quotidien atteint, tout le reste de la journée en une notification. */
export const renderDailySummary = (countsByType: Partial<Record<ParentFeedType, number>>): RenderedParentFeed => {
  const parts: string[] = [];
  const evaluations = countsByType['evaluation.planifiee'] ?? 0;
  const grades = countsByType['notes.disponibles'] ?? 0;
  const sessions = countsByType['cahier.publie'] ?? 0;
  if (evaluations > 0) parts.push(plural(evaluations, 'évaluation prévue', 'évaluations prévues'));
  if (grades > 0) parts.push(plural(grades, 'nouvelle note', 'nouvelles notes'));
  if (sessions > 0) parts.push(plural(sessions, 'séance publiée', 'séances publiées'));
  return { title: 'Résumé du jour', body: parts.join(' · '), link: FEED_LINKS.daily_summary };
};
