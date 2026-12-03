import { sql } from 'drizzle-orm';

import { confirmedSchoolStudent } from '../database/confirmed-school-membership.js';
import { studentInGradingPeriod } from '../database/period-membership.js';
import { getParentPortalMode, isParentStudentEligible } from '../auth/parent-eligibility.js';
import { readLessonLogSettings } from '../lesson-log/lesson-log-settings.js';
import { getRowsUntyped } from '../utils/db-helpers.js';
import { todayInBusinessTimezone } from '../utils/business-time.js';
import {
  renderDailySummary,
  renderParentFeedNotification,
  type ParentFeedPayload,
} from './parent-feed-messages.js';
import { computeSendAfter, type ParentFeedType } from './parent-feed-schedule.js';

/**
 * Outbox des notifications parents (table `parent_notification_events`).
 *
 * Les modules métier (évaluations, cahier de textes) appellent `enqueueParentFeed` /
 * `cancelParentFeedItem` DANS leur transaction : l'événement existe si et seulement si l'action
 * a réussi. La tâche périodique `parent-feed` (toutes les 5 min) transforme ensuite les lignes dues
 * en notifications in-app regroupées (`notifications_log`, kind = 'parent_feed').
 *
 * Idempotence : une ligne par (type, élément, parent, enfant) — `dedup_key` unique.
 * Remplacement : un élément modifié (date d'évaluation, échéance) repasse « en attente » avec le
 * nouveau contenu ; s'il avait déjà été notifié et que la notification n'est pas lue, celle-ci est
 * réécrite sans lui (ou supprimée si elle devient vide).
 */

type QueryExecutor = { execute: (query: ReturnType<typeof sql>) => Promise<unknown> };

export const PARENT_FEED_NOTIFICATION_KIND = 'parent_feed';

const PREFERENCE_COLUMN: Record<ParentFeedType, 'evaluations' | 'grades' | 'lesson_log'> = {
  'evaluation.planifiee': 'evaluations',
  'notes.disponibles': 'grades',
  'cahier.publie': 'lesson_log',
};

export const parentFeedDedupKey = (type: ParentFeedType, itemId: string, parentId: string, studentId: string): string =>
  `${type}:${itemId}:${parentId}:${studentId}`;

type RecipientRow = {
  parent_id: string;
  student_id: string;
  subscription_status: string | null;
  subscription_starts_at: string | null;
  subscription_ends_at: string | null;
  is_primary_contact: boolean;
  enabled: boolean;
};

/**
 * Parents à notifier pour ces élèves : même règle d'accès que le portail (portail activé, contact
 * principal en mode gratuit, abonnement actif en mode payant) ET préférence du type activée.
 */
export const listParentFeedRecipients = async (
  db: QueryExecutor,
  studentIds: readonly string[],
  type: ParentFeedType,
  today = todayInBusinessTimezone(),
): Promise<Array<{ parentId: string; studentId: string }>> => {
  if (studentIds.length === 0) return [];
  const mode = await getParentPortalMode(db);
  if (!mode.isEnabled) return [];
  const column = PREFERENCE_COLUMN[type] === 'evaluations' ? sql`pref.evaluations`
    : PREFERENCE_COLUMN[type] === 'grades' ? sql`pref.grades` : sql`pref.lesson_log`;
  const rows = getRowsUntyped<RecipientRow>(await db.execute(sql`
    SELECT p.id::text AS parent_id, s.id::text AS student_id,
      ps.status::text AS subscription_status, ps.starts_at::text AS subscription_starts_at,
      ps.ends_at::text AS subscription_ends_at, (p.phone = s.parent_phone) AS is_primary_contact,
      COALESCE(${column}, true) AS enabled
    FROM parent_student_links psl
    INNER JOIN parents p ON p.id = psl.parent_id AND p.is_active = true
    INNER JOIN students s ON s.id = psl.student_id AND s.is_active = true AND s.lifecycle_status = 'active'
    LEFT JOIN parent_subscriptions ps ON ps.id = psl.subscription_id AND ps.parent_id = p.id
    LEFT JOIN parent_notification_preferences pref ON pref.parent_id = p.id
    WHERE s.id IN (${sql.join(studentIds.map((id) => sql`${id}::uuid`), sql`, `)})
  `));
  const seen = new Set<string>();
  return rows
    .filter((row) => row.enabled)
    .filter((row) => mode.monetizeParentAlerts || row.is_primary_contact)
    .filter((row) => isParentStudentEligible(mode, {
      status: row.subscription_status, startsAt: row.subscription_starts_at, endsAt: row.subscription_ends_at,
    }, today))
    .filter((row) => {
      const key = `${row.parent_id}:${row.student_id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((row) => ({ parentId: row.parent_id, studentId: row.student_id }));
};

/** Réécrit une notification parent non lue à partir de ses événements livrés (ou la supprime si vide). */
export const rerenderParentFeedNotification = async (db: QueryExecutor, notificationId: string): Promise<void> => {
  const notification = getRowsUntyped<{ metadata: Record<string, unknown> | null }>(await db.execute(sql`
    SELECT metadata FROM notifications_log
    WHERE id = ${notificationId}::uuid AND channel = 'in_app' AND type = 'custom'
      AND metadata->>'kind' = ${PARENT_FEED_NOTIFICATION_KIND}
    FOR UPDATE
  `))[0];
  if (!notification || notification.metadata?.read_at) return;
  const events = getRowsUntyped<{ type: ParentFeedType; payload: ParentFeedPayload }>(await db.execute(sql`
    SELECT type, payload FROM parent_notification_events
    WHERE notification_id = ${notificationId}::uuid AND status = 'delivered'
    ORDER BY created_at ASC
  `));
  if (events.length === 0) {
    await db.execute(sql`DELETE FROM notifications_log WHERE id = ${notificationId}::uuid`);
    return;
  }
  const feedType = notification.metadata?.feedType;
  const rendered = feedType === 'daily_summary'
    ? renderDailySummary(events.reduce<Partial<Record<ParentFeedType, number>>>((counts, event) => {
        counts[event.type] = (counts[event.type] ?? 0) + 1;
        return counts;
      }, {}))
    : renderParentFeedNotification(events[0]!.type, events.map((event) => event.payload));
  await db.execute(sql`
    UPDATE notifications_log
    SET message = ${rendered.title},
        metadata = COALESCE(metadata, '{}'::jsonb) || ${JSON.stringify({ title: rendered.title, body: rendered.body, link: rendered.link, eventCount: events.length })}::jsonb
    WHERE id = ${notificationId}::uuid
  `);
};

const rerenderAll = async (db: QueryExecutor, notificationIds: Iterable<string>): Promise<void> => {
  for (const id of new Set(notificationIds)) await rerenderParentFeedNotification(db, id);
};

export type EnqueueParentFeedInput = {
  type: ParentFeedType;
  itemId: string;
  studentIds: readonly string[];
  payload: ParentFeedPayload;
  /** Envoi immédiat (hors plage silencieuse), ex. devoir pour le prochain jour de cours. */
  immediate?: boolean;
  /** Ne rien faire pour un (parent, enfant) déjà connu (ex. « notes disponibles » déjà annoncées). */
  onlyIfNew?: boolean;
  now?: Date;
};

export const enqueueParentFeed = async (db: QueryExecutor, input: EnqueueParentFeedInput): Promise<{ queued: number }> => {
  const recipients = await listParentFeedRecipients(db, input.studentIds, input.type);
  if (recipients.length === 0) return { queued: 0 };
  const now = input.now ?? new Date();
  const settings = await readLessonLogSettings(db);
  const sendAfter = computeSendAfter({ type: input.type, now, immediate: input.immediate === true, settings });
  const keys = recipients.map((recipient) => parentFeedDedupKey(input.type, input.itemId, recipient.parentId, recipient.studentId));

  const existing = getRowsUntyped<{ dedup_key: string; status: string; notification_id: string | null }>(await db.execute(sql`
    SELECT dedup_key, status, notification_id::text
    FROM parent_notification_events
    WHERE dedup_key IN (${sql.join(keys.map((key) => sql`${key}`), sql`, `)})
    FOR UPDATE
  `));
  const existingKeys = new Set(existing.map((row) => row.dedup_key));
  const targets = recipients
    .map((recipient, index) => ({ ...recipient, key: keys[index]! }))
    .filter((recipient) => !(input.onlyIfNew && existingKeys.has(recipient.key)));
  if (targets.length === 0) return { queued: 0 };

  await db.execute(sql`
    INSERT INTO parent_notification_events (type, item_id, parent_id, student_id, dedup_key, payload, send_after, immediate)
    VALUES ${sql.join(targets.map((target) => sql`(
      ${input.type}, ${input.itemId}::uuid, ${target.parentId}::uuid, ${target.studentId}::uuid, ${target.key},
      ${JSON.stringify(input.payload)}::jsonb, ${sendAfter.toISOString()}::timestamptz, ${input.immediate === true}
    )`), sql`, `)}
    ON CONFLICT (dedup_key) DO UPDATE SET
      payload = EXCLUDED.payload,
      send_after = EXCLUDED.send_after,
      immediate = EXCLUDED.immediate,
      status = 'pending',
      status_reason = NULL,
      notification_id = NULL,
      delivered_at = NULL,
      updated_at = now()
  `);
  const targetKeys = new Set(targets.map((target) => target.key));
  await rerenderAll(db, existing
    .filter((row) => targetKeys.has(row.dedup_key) && row.status === 'delivered' && row.notification_id)
    .map((row) => row.notification_id!));
  return { queued: targets.length };
};

/** Élément annulé (évaluation supprimée, entrée archivée) : plus aucune notification ne le cite. */
export const cancelParentFeedItem = async (db: QueryExecutor, input: { type: ParentFeedType; itemId: string }): Promise<void> => {
  const rows = getRowsUntyped<{ notification_id: string | null; previous: string }>(await db.execute(sql`
    WITH previous AS (
      SELECT id, status FROM parent_notification_events
      WHERE type = ${input.type} AND item_id = ${input.itemId}::uuid AND status IN ('pending', 'delivered')
      FOR UPDATE
    )
    UPDATE parent_notification_events event
    SET status = 'cancelled', status_reason = 'item_cancelled', updated_at = now()
    FROM previous
    WHERE event.id = previous.id
    RETURNING event.notification_id::text, previous.status AS previous
  `));
  // L'événement annulé n'est plus « livré » : la notification non lue est réécrite sans lui.
  await rerenderAll(db, rows.filter((row) => row.previous === 'delivered' && row.notification_id).map((row) => row.notification_id!));
};

/** Élèves inscrits (confirmés) d'une classe, pour cibler les parents d'une évaluation ou d'une séance. */
export const listClassStudentIdsForFeed = async (db: QueryExecutor, classId: string, gradingPeriodId?: string): Promise<string[]> => {
  const rows = getRowsUntyped<{ id: string }>(await db.execute(sql`
    SELECT s.id::text AS id
    FROM students s
    INNER JOIN classes c ON c.id = ${classId}::uuid
    WHERE s.is_active = true AND s.lifecycle_status = 'active'
      AND ${confirmedSchoolStudent(sql`s.id`, sql`c.school_year_id`, sql`c.id`)}
      ${gradingPeriodId ? sql`AND ${studentInGradingPeriod(sql`s.id`, sql`c.id`, sql`${gradingPeriodId}::uuid`)}` : sql``}
  `));
  return rows.map((row) => row.id);
};
