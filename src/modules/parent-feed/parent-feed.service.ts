import { readLessonLogSettings, type LessonLogSettings } from '../../shared/lesson-log/lesson-log-settings.js';
import { instantAt, localParts } from '../../shared/lesson-log/zoned-time.js';
import { renderParentFeedNotification, renderDailySummary } from '../../shared/parent-feed/parent-feed-messages.js';
import {
  listParentFeedRecipients,
  rerenderParentFeedNotification,
} from '../../shared/parent-feed/parent-feed-outbox.js';
import { isQuietTime, PARENT_FEED_TYPES, type ParentFeedType } from '../../shared/parent-feed/parent-feed-schedule.js';
import { ParentFeedRepository, type DueEventRow, type NotificationPreferences, type QueryExecutor } from './parent-feed.repository.js';

/**
 * Livraison des notifications parents (tâche toutes les 5 min, par école, idempotente).
 * Règles anti-surcharge : plage silencieuse, regroupement par parent/enfant/type, plafond quotidien
 * par enfant avec « Résumé du jour », éligibilité (abonnement, préférences) revérifiée à l'envoi.
 */

export const RETENTION_DAYS = 30;

export type DeliveryGroup = { parentId: string; studentId: string; type: ParentFeedType; events: DueEventRow[] };

export type DeliveryPlan = {
  /** Une notification par groupe. */
  individual: DeliveryGroup[];
  /** Groupes au-delà du plafond, fondus dans le « Résumé du jour » de l'enfant. */
  summary: DeliveryGroup[];
};

/** Regroupe les événements dus par (parent, enfant, type), dans l'ordre d'échéance. */
export const groupDueEvents = (events: readonly DueEventRow[]): DeliveryGroup[] => {
  const groups = new Map<string, DeliveryGroup>();
  for (const event of events) {
    const key = `${event.parent_id}:${event.student_id}:${event.type}`;
    const group = groups.get(key) ?? { parentId: event.parent_id, studentId: event.student_id, type: event.type, events: [] };
    group.events.push(event);
    groups.set(key, group);
  }
  return [...groups.values()];
};

/**
 * Plafond quotidien par enfant : `remaining` notifications encore possibles aujourd'hui. Si tous les
 * groupes tiennent, chacun a sa notification ; sinon les premiers prennent `remaining - 1` places et
 * le reste est fondu dans un seul « Résumé du jour ».
 */
export const planChildDeliveries = (groups: readonly DeliveryGroup[], remaining: number): DeliveryPlan => {
  if (groups.length <= remaining) return { individual: [...groups], summary: [] };
  const individualCount = Math.max(0, remaining - 1);
  return { individual: groups.slice(0, individualCount), summary: groups.slice(individualCount) };
};

const withStudent = (link: string, studentId: string): string =>
  `${link}${link.includes('?') ? '&' : '?'}student=${studentId}`;

export class ParentFeedService {
  constructor(
    private readonly repository: ParentFeedRepository,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  private startOfLocalDay(now: Date, settings: LessonLogSettings): Date {
    return instantAt(localParts(now, settings.timezone).date, 0, settings.timezone);
  }

  async deliverDue(): Promise<{ delivered: number; cancelled: number }> {
    const now = this.clock();
    const settings = await readLessonLogSettings(this.repository.db);
    // Paramètres modifiés entre-temps : rien ne part pendant la plage silencieuse.
    if (isQuietTime(now, settings)) return { delivered: 0, cancelled: 0 };
    return this.repository.transaction(async (repository) => {
      const due = await repository.claimDueEvents(now, settings.evaluationGroupMinutes);
      if (due.length === 0) return { delivered: 0, cancelled: 0 };

      // Éligibilité et préférences à l'envoi : un abonnement expiré entre-temps ne reçoit rien.
      const eligible = new Set<string>();
      for (const type of PARENT_FEED_TYPES) {
        const studentIds = [...new Set(due.filter((event) => event.type === type).map((event) => event.student_id))];
        for (const recipient of await listParentFeedRecipients(repository.db, studentIds, type)) {
          eligible.add(`${type}:${recipient.parentId}:${recipient.studentId}`);
        }
      }
      const ineligible = due.filter((event) => !eligible.has(`${event.type}:${event.parent_id}:${event.student_id}`));
      await repository.cancelEvents(ineligible.map((event) => event.id), 'ineligible');
      const deliverable = due.filter((event) => eligible.has(`${event.type}:${event.parent_id}:${event.student_id}`));

      const since = this.startOfLocalDay(now, settings);
      const byChild = new Map<string, DeliveryGroup[]>();
      for (const group of groupDueEvents(deliverable)) {
        const key = `${group.parentId}:${group.studentId}`;
        byChild.set(key, [...(byChild.get(key) ?? []), group]);
      }
      let delivered = 0;
      for (const groups of byChild.values()) {
        const { parentId, studentId } = groups[0]!;
        const sent = await repository.countDeliveredSince(parentId, studentId, since);
        const plan = planChildDeliveries(groups, settings.dailyCapPerChild - sent);
        const phone = (await repository.findParentContact(parentId))?.phone ?? '';
        const firstName = await repository.findStudentFirstName(studentId);
        for (const group of plan.individual) {
          const rendered = renderParentFeedNotification(group.type, group.events.map((event) => event.payload));
          const notificationId = await repository.insertNotification({
            parentId, phone, studentId, title: rendered.title, body: rendered.body,
            link: withStudent(rendered.link, studentId), feedType: group.type, studentFirstName: firstName,
            eventCount: group.events.length,
          });
          await repository.markDelivered(group.events.map((event) => event.id), notificationId);
          delivered += 1;
        }
        if (plan.summary.length > 0) {
          const events = plan.summary.flatMap((group) => group.events);
          const existing = await repository.findDailySummary(parentId, studentId, since);
          if (existing) {
            await repository.markDelivered(events.map((event) => event.id), existing);
            await repository.markUnread(existing);
            await rerenderParentFeedNotification(repository.db, existing);
          } else {
            const counts = events.reduce<Partial<Record<ParentFeedType, number>>>((acc, event) => {
              acc[event.type] = (acc[event.type] ?? 0) + 1;
              return acc;
            }, {});
            const rendered = renderDailySummary(counts);
            const notificationId = await repository.insertNotification({
              parentId, phone, studentId, title: rendered.title, body: rendered.body,
              link: withStudent(rendered.link, studentId), feedType: 'daily_summary', studentFirstName: firstName,
              eventCount: events.length,
            });
            await repository.markDelivered(events.map((event) => event.id), notificationId);
          }
          delivered += 1;
        }
      }
      return { delivered, cancelled: ineligible.length };
    });
  }

  async purge() {
    return this.repository.purgeOlderThan(RETENTION_DAYS);
  }

  async getPreferences(parentId: string): Promise<NotificationPreferences> {
    return this.repository.getPreferences(parentId);
  }

  async updatePreferences(parentId: string, preferences: NotificationPreferences): Promise<NotificationPreferences> {
    return this.repository.transaction(async (repository) => {
      await repository.upsertPreferences(parentId, preferences);
      const disabled: ParentFeedType[] = [];
      if (!preferences.evaluations) disabled.push('evaluation.planifiee');
      if (!preferences.grades) disabled.push('notes.disponibles');
      if (!preferences.lessonLog) disabled.push('cahier.publie');
      await repository.cancelPendingForParent(parentId, disabled);
      return repository.getPreferences(parentId);
    });
  }

  async markReadByTarget(parentId: string, studentId: string, target: 'grades' | 'lesson_log'): Promise<{ marked: number }> {
    const types = target === 'grades' ? ['evaluation.planifiee', 'notes.disponibles'] : ['cahier.publie'];
    return { marked: await this.repository.markReadByTarget(parentId, studentId, types) };
  }
}

export const buildParentFeedService = (db: QueryExecutor, clock?: () => Date) =>
  new ParentFeedService(new ParentFeedRepository(db), clock);
