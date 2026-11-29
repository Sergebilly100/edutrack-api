import { sql, type SQL } from 'drizzle-orm';

import type { ParentFeedPayload } from '../../shared/parent-feed/parent-feed-messages.js';
import { PARENT_FEED_NOTIFICATION_KIND } from '../../shared/parent-feed/parent-feed-outbox.js';
import type { ParentFeedType } from '../../shared/parent-feed/parent-feed-schedule.js';
import { getRowsUntyped } from '../../shared/utils/db-helpers.js';

/** Fil de notifications parents : accès SQL uniquement. */

export type QueryExecutor = {
  execute: (query: SQL) => Promise<unknown>;
  transaction?: <T>(work: (tx: QueryExecutor) => Promise<T>) => Promise<T>;
};

const rows = <T>(result: unknown): T[] => getRowsUntyped<T>(result);

export type DueEventRow = {
  id: string;
  type: ParentFeedType;
  item_id: string;
  parent_id: string;
  student_id: string;
  payload: ParentFeedPayload;
  send_after: string;
};

export type NotificationPreferences = { evaluations: boolean; grades: boolean; lessonLog: boolean };

export class ParentFeedRepository {
  constructor(readonly db: QueryExecutor) {}

  async transaction<T>(work: (repository: ParentFeedRepository) => Promise<T>): Promise<T> {
    if (!this.db.transaction) return work(this);
    return this.db.transaction((tx) => work(new ParentFeedRepository(tx)));
  }

  /**
   * Événements dus, verrouillés (une seule exécution les traite). Les évaluations planifiées encore
   * dans la fenêtre de regroupement d'un événement dû du même parent/enfant sont livrées avec lui.
   */
  async claimDueEvents(now: Date, evaluationWindowMinutes: number): Promise<DueEventRow[]> {
    const nowIso = now.toISOString();
    return rows<DueEventRow>(await this.db.execute(sql`
      SELECT event.id::text, event.type, event.item_id::text, event.parent_id::text, event.student_id::text,
        event.payload, event.send_after::text
      FROM parent_notification_events event
      WHERE event.status = 'pending'
        AND (
          event.send_after <= ${nowIso}::timestamptz
          OR (
            event.type = 'evaluation.planifiee'
            AND event.send_after <= ${nowIso}::timestamptz + make_interval(mins => ${evaluationWindowMinutes})
            AND EXISTS (
              SELECT 1 FROM parent_notification_events due
              WHERE due.status = 'pending' AND due.type = event.type AND due.parent_id = event.parent_id
                AND due.student_id = event.student_id AND due.send_after <= ${nowIso}::timestamptz
            )
          )
        )
      ORDER BY event.send_after ASC, event.created_at ASC
      LIMIT 5000
      FOR UPDATE SKIP LOCKED
    `));
  }

  async cancelEvents(ids: readonly string[], reason: string): Promise<void> {
    if (ids.length === 0) return;
    await this.db.execute(sql`
      UPDATE parent_notification_events SET status = 'cancelled', status_reason = ${reason}, updated_at = now()
      WHERE id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
    `);
  }

  async markDelivered(ids: readonly string[], notificationId: string): Promise<void> {
    if (ids.length === 0) return;
    await this.db.execute(sql`
      UPDATE parent_notification_events
      SET status = 'delivered', notification_id = ${notificationId}::uuid, delivered_at = now(), updated_at = now()
      WHERE id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})
    `);
  }

  /** Notifications du fil déjà envoyées aujourd'hui (jour local) pour un enfant : base du plafond quotidien. */
  async countDeliveredSince(parentId: string, studentId: string, since: Date): Promise<number> {
    return rows<{ count: number }>(await this.db.execute(sql`
      SELECT COUNT(*)::int AS count FROM notifications_log
      WHERE recipient_id = ${parentId}::uuid AND channel = 'in_app' AND type = 'custom'
        AND metadata->>'kind' = ${PARENT_FEED_NOTIFICATION_KIND}
        AND metadata->>'studentId' = ${studentId}
        AND created_at >= ${since.toISOString()}::timestamptz
    `))[0]?.count ?? 0;
  }

  async findDailySummary(parentId: string, studentId: string, since: Date): Promise<string | null> {
    return rows<{ id: string }>(await this.db.execute(sql`
      SELECT id::text FROM notifications_log
      WHERE recipient_id = ${parentId}::uuid AND channel = 'in_app' AND type = 'custom'
        AND metadata->>'kind' = ${PARENT_FEED_NOTIFICATION_KIND} AND metadata->>'feedType' = 'daily_summary'
        AND metadata->>'studentId' = ${studentId} AND created_at >= ${since.toISOString()}::timestamptz
      ORDER BY created_at DESC LIMIT 1
    `))[0]?.id ?? null;
  }

  /** Le résumé du jour enrichi redevient non lu (le parent voit qu'il a changé). */
  async markUnread(notificationId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE notifications_log SET metadata = COALESCE(metadata, '{}'::jsonb) - 'read_at', created_at = now()
      WHERE id = ${notificationId}::uuid
    `);
  }

  async findParentContact(parentId: string): Promise<{ phone: string | null } | null> {
    return rows<{ phone: string | null }>(await this.db.execute(sql`
      SELECT phone FROM parents WHERE id = ${parentId}::uuid
    `))[0] ?? null;
  }

  async findStudentFirstName(studentId: string): Promise<string | null> {
    return rows<{ first_name: string }>(await this.db.execute(sql`
      SELECT first_name FROM students WHERE id = ${studentId}::uuid
    `))[0]?.first_name ?? null;
  }

  async insertNotification(input: {
    parentId: string; phone: string; studentId: string; title: string; body: string; link: string;
    feedType: ParentFeedType | 'daily_summary'; studentFirstName: string | null; eventCount: number;
  }): Promise<string> {
    return rows<{ id: string }>(await this.db.execute(sql`
      INSERT INTO notifications_log (type, channel, recipient_id, recipient_phone, message, status, related_id, metadata, sent_at)
      VALUES ('custom', 'in_app', ${input.parentId}::uuid, ${input.phone}, ${input.title}, 'sent', ${input.studentId}::uuid,
        ${JSON.stringify({
          kind: PARENT_FEED_NOTIFICATION_KIND, feedType: input.feedType, studentId: input.studentId,
          studentFirstName: input.studentFirstName, title: input.title, body: input.body, link: input.link,
          eventCount: input.eventCount,
        })}::jsonb, now())
      RETURNING id::text
    `))[0]!.id;
  }

  /** Lecture automatique : le parent a ouvert l'écran cible (types concernés, pour cet enfant). */
  async markReadByTarget(parentId: string, studentId: string, feedTypes: readonly string[]): Promise<number> {
    return rows<{ id: string }>(await this.db.execute(sql`
      UPDATE notifications_log
      SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('read_at', NOW()::text)
      WHERE recipient_id = ${parentId}::uuid AND channel = 'in_app' AND type = 'custom'
        AND metadata->>'kind' = ${PARENT_FEED_NOTIFICATION_KIND}
        AND metadata->>'studentId' = ${studentId}
        AND metadata->>'feedType' IN (${sql.join(feedTypes.map((type) => sql`${type}`), sql`, `)})
        AND metadata->>'read_at' IS NULL
      RETURNING id::text
    `)).length;
  }

  /** Conservation : 30 jours pour les notifications du fil et les événements traités. */
  async purgeOlderThan(days: number): Promise<{ notifications: number; events: number }> {
    const notifications = rows<{ id: string }>(await this.db.execute(sql`
      DELETE FROM notifications_log
      WHERE id IN (
        SELECT id FROM notifications_log
        WHERE channel = 'in_app' AND type = 'custom' AND metadata->>'kind' = ${PARENT_FEED_NOTIFICATION_KIND}
          AND created_at < now() - make_interval(days => ${days})
        LIMIT 5000
      )
      RETURNING id::text
    `)).length;
    const events = rows<{ id: string }>(await this.db.execute(sql`
      DELETE FROM parent_notification_events
      WHERE id IN (
        SELECT id FROM parent_notification_events
        WHERE status IN ('delivered', 'cancelled') AND updated_at < now() - make_interval(days => ${days})
        LIMIT 5000
      )
      RETURNING id::text
    `)).length;
    return { notifications, events };
  }

  async getPreferences(parentId: string): Promise<NotificationPreferences> {
    const row = rows<{ evaluations: boolean; grades: boolean; lesson_log: boolean }>(await this.db.execute(sql`
      SELECT evaluations, grades, lesson_log FROM parent_notification_preferences WHERE parent_id = ${parentId}::uuid
    `))[0];
    return { evaluations: row?.evaluations ?? true, grades: row?.grades ?? true, lessonLog: row?.lesson_log ?? true };
  }

  async upsertPreferences(parentId: string, preferences: NotificationPreferences): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO parent_notification_preferences (parent_id, evaluations, grades, lesson_log, updated_at)
      VALUES (${parentId}::uuid, ${preferences.evaluations}, ${preferences.grades}, ${preferences.lessonLog}, now())
      ON CONFLICT (parent_id) DO UPDATE SET evaluations = EXCLUDED.evaluations, grades = EXCLUDED.grades,
        lesson_log = EXCLUDED.lesson_log, updated_at = now()
    `);
  }

  /** Préférence désactivée : les événements en attente de ce type ne partiront pas. */
  async cancelPendingForParent(parentId: string, types: readonly ParentFeedType[]): Promise<void> {
    if (types.length === 0) return;
    await this.db.execute(sql`
      UPDATE parent_notification_events SET status = 'cancelled', status_reason = 'preference_off', updated_at = now()
      WHERE parent_id = ${parentId}::uuid AND status = 'pending'
        AND type IN (${sql.join(types.map((type) => sql`${type}`), sql`, `)})
    `);
  }
}
