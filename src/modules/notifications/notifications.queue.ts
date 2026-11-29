import { Queue, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { sql } from 'drizzle-orm';

import { db, withTenantSchema } from '../../shared/database/db.js';
import type { NotificationType } from '../../shared/types/index.js';
import { processInBatches } from '../../shared/utils/batch-process.js';

const TENANT_BATCH_SIZE = Number(process.env.NOTIF_TENANT_BATCH_SIZE ?? 10);

import type { NotificationsRepository } from './notifications.repository.js';
import {
  buildTeacherDailySummaryEmailText,
  buildTeacherDailySummarySms,
} from './notifications.sms.js';
import { workerRunOptions } from '../../shared/queue/process-role.js';
import { logger, logSwallowed } from '../../shared/observability/logger.js';
import { SubscriptionsRepository } from '../subscriptions/subscriptions.repository.js';

export const NOTIFICATIONS_QUEUE_NAME = 'notifications-sms';

export type SmsResult = {
  /** `skipped` : SMS retenu par le plan de l'école (plan 1), jamais retenté. */
  status: 'sent' | 'failed' | 'skipped';
  providerRef?: string;
  errorMessage?: string;
  /**
   * Échec passager (HTTP 5xx/429/408, délai dépassé, réseau) : le job BullMQ
   * doit être retenté. Absent/false : échec définitif (numéro invalide,
   * configuration manquante, maintenance SMS…) - audit F-T3-04.
   */
  retryable?: boolean;
};

export type SmsSender = (params: {
  to: string;
  message: string;
  type: NotificationType;
  schemaName: string;
}) => Promise<SmsResult>;

export type EmailResult = {
  status: 'sent' | 'failed';
  providerRef?: string;
  errorMessage?: string;
};

export type EmailSender = (params: {
  to: string;
  subject: string;
  text: string;
  type: NotificationType;
  schemaName: string;
}) => Promise<EmailResult>;

export type NotificationSmsJobData = {
  type: 'send-sms';
  to: string;
  message: string;
  notificationType: NotificationType;
  schemaName: string;
  relatedId?: string;
  recipientPhone: string;
  queueRef: string;
  /**
   * Posé sur le job dès que le fournisseur a accepté le SMS : un rejeu (échec
   * de la mise à jour du journal, job « stalled » après un arrêt) ne renvoie
   * jamais le SMS - audit F-T3-06.
   */
  sentProviderRef?: string;
  qrAlertSentUpdate?: {
    teacherId: string;
    scheduleId: string;
    date: string;
  };
  /**
   * Usage mensuel d'un abonné « Alertes Parents » à compter QUAND le SMS est réellement parti (audit F2-U5-06) : avant,
   * il était compté à la mise en file, donc un SMS en échec définitif consommait le plafond de l'abonné.
   */
  usageUpdate?: {
    studentId: string;
    subscriptionId: string;
    month: string;
  };
  parentAccessSentUpdate?: {
    parentId: string;
  };
  parentAccessRotationId?: string;
};

export type NotificationEmailJobData = {
  type: 'send-email';
  to: string;
  subject: string;
  text: string;
  notificationType: NotificationType;
  schemaName: string;
  relatedId?: string;
  recipientPhone: string;
  recipientEmail: string;
  queueRef: string;
  parentAccessSentUpdate?: { parentId: string };
  parentAccessRotationId?: string;
};

export type TeacherDailySummaryJobData = {
  type: 'teacher-daily-summary-all';
  date?: string;
};

export type ValidationDailySummaryJobData = {
  type: 'validation-daily-summary-all';
  date?: string;
};

/** Job différé : émis par attendance.service après l'appel élèves, déclenche l'event student.absent après le délai */
export type DeferredStudentAbsentJobData = {
  type: 'deferred-student-absent';
  schemaName: string;
  tenantId: string;
  studentId: string;
  scheduleId: string;
  studentFirstName: string;
  parentPhone: string;
  parentEmail?: string | null;
  subject: string;
  date: string;
  schoolPhone: string;
};

export type NotificationJobData =
  | NotificationSmsJobData
  | NotificationEmailJobData
  | TeacherDailySummaryJobData
  | ValidationDailySummaryJobData
  | DeferredStudentAbsentJobData;

/** ID déterministe pour les jobs d'absence différée - permet l'annulation/mise à jour */
// IMPORTANT : un jobId custom BullMQ NE PEUT PAS contenir ':' (BullMQ lève
// « Custom Id cannot contain : »). On utilise donc '__' comme séparateur. Avec
// ':', notifQueue.add(...) échouait silencieusement (avalé par Promise.allSettled)
// → aucun job différé créé → aucune notification d'absence envoyée.
export const buildDeferredAbsentJobId = (
  schemaName: string,
  scheduleId: string,
  studentId: string,
  date: string
): string => `deferred-absent__${schemaName}__${scheduleId}__${studentId}__${date}`;

export type NotificationsWorkerDeps = {
  repository: NotificationsRepository;
  smsSender: SmsSender;
  emailSender: EmailSender;
  /** Appelé quand un job deferred-student-absent arrive à maturité */
  onDeferredStudentAbsent?: (payload: DeferredStudentAbsentJobData) => Promise<void> | void;
};

const currentBusinessDate = (): string => new Date().toISOString().slice(0, 10);

const buildQueueRef = (
  schemaName: string,
  notificationType: NotificationType,
  date: string,
  channel: 'sms' | 'email' = 'sms'
): string => {
  return `notif:${schemaName}:${notificationType}:${date}:daily-teacher-summary:${channel}`;
};

const listActiveTenantSchemas = async (): Promise<
  Array<{ id: string; schemaName: string; schoolName: string }>
> => {
  const result = await db.execute<{ id: string; schema_name: string; name: string }>(sql`
    SELECT id::text, schema_name, name
    FROM public.tenants
    WHERE status IN ('trial', 'active')
    ORDER BY created_at ASC
  `);

  return result.rows.map((row) => ({
    id: row.id,
    schemaName: row.schema_name,
    schoolName: row.name,
  }));
};

const processTeacherDailySummaryJob = async (
  data: TeacherDailySummaryJobData,
  deps: NotificationsWorkerDeps
): Promise<void> => {
  const date = data.date ?? currentBusinessDate();
  const tenants = await listActiveTenantSchemas();

  await processInBatches(
    tenants,
    TENANT_BATCH_SIZE,
    async (tenant) => {
      await withTenantSchema(tenant.schemaName, async (tenantDb) => {
      const context = await deps.repository.getTeacherDailySummaryContext(tenantDb, { date });
      if (context.totalCourses === 0 || (!context.directorPhone && !context.directorEmail)) {
        return;
      }

      // 'message' (texte SMS) calculé en référence pour les commentaires SMS désactivés.
      void buildTeacherDailySummarySms({
        date,
        absentCount: context.absentCount,
        lateCount: context.lateCount,
        presentCount: context.presentCount,
        totalCourses: context.totalCourses,
      });
      const tasks: Array<Promise<void>> = [];

      // SMS bilan journalier directeur désactivé (décision produit 2026-05) - email + in-app uniquement.
      // Conservé en commentaire pour rétablissement rapide.
      // if (context.directorPhone) {
      //   const queueRef = buildQueueRef(tenant.schemaName, 'teacher_absent_director', date, 'sms');
      //
      //   await deps.repository.insertNotificationLog(tenantDb, {
      //     type: 'teacher_absent_director',
      //     channel: 'sms',
      //     recipientPhone: context.directorPhone,
      //     message,
      //     status: 'queued',
      //     providerRef: queueRef,
      //   });
      //
      //   tasks.push(
      //     deps
      //       .smsSender({
      //         to: context.directorPhone,
      //         message,
      //         type: 'teacher_absent_director',
      //         schemaName: tenant.schemaName,
      //       })
      //       .then((smsResult) =>
      //         deps.repository.updateNotificationLogStatus(tenantDb, {
      //           queueRef,
      //           status: smsResult.status === 'sent' ? 'sent' : 'failed',
      //           providerRef: smsResult.providerRef,
      //           sentAt: smsResult.status === 'sent' ? new Date() : undefined,
      //         })
      //       )
      //       .catch(() =>
      //         deps.repository.updateNotificationLogStatus(tenantDb, {
      //           queueRef,
      //           status: 'failed',
      //         })
      //       )
      //   );
      // }

      if (context.directorEmail) {
        const emailQueueRef = buildQueueRef(
          tenant.schemaName,
          'teacher_absent_director',
          date,
          'email'
        );
        const emailText = buildTeacherDailySummaryEmailText({
          schoolName: tenant.schoolName,
          date,
          absentCount: context.absentCount,
          lateCount: context.lateCount,
          presentCount: context.presentCount,
          totalCourses: context.totalCourses,
        });

        await deps.repository.insertNotificationLog(tenantDb, {
          type: 'teacher_absent_director',
          channel: 'email',
          recipientPhone: context.directorPhone ?? '',
          recipientEmail: context.directorEmail,
          message: emailText,
          status: 'queued',
          providerRef: emailQueueRef,
        });

        tasks.push(
          deps
            .emailSender({
              to: context.directorEmail,
              subject: `[IvoirEdu] Bilan présences du ${date} - ${tenant.schoolName}`,
              text: emailText,
              type: 'teacher_absent_director',
              schemaName: tenant.schemaName,
            })
            .then((emailResult) =>
              deps.repository.updateNotificationLogStatus(tenantDb, {
                queueRef: emailQueueRef,
                status: emailResult.status === 'sent' ? 'sent' : 'failed',
                providerRef: emailResult.providerRef,
                sentAt: emailResult.status === 'sent' ? new Date() : undefined,
              })
            )
            .catch(() =>
              deps.repository.updateNotificationLogStatus(tenantDb, {
                queueRef: emailQueueRef,
                status: 'failed',
              })
            )
        );
      }

      await Promise.all(tasks);
    });
    },
    (tenant, error) => {
      logger.error({ err: error, schemaName: tenant.schemaName }, '[notifications] teacher daily summary failed');
    }
  );
};

const processValidationDailySummaryJob = async (
  data: ValidationDailySummaryJobData,
  deps: NotificationsWorkerDeps
): Promise<void> => {
  const date = data.date ?? currentBusinessDate();
  const tenants = await listActiveTenantSchemas();

  await processInBatches(
    tenants,
    TENANT_BATCH_SIZE,
    async (tenant) => {
      await withTenantSchema(tenant.schemaName, async (tenantDb) => {
      const result = await tenantDb.execute<{
        director_phone: string | null;
        director_email: string | null;
        pending_count: number;
        pending_details: string | null;
      }>(sql`
        SELECT
          d.phone AS director_phone,
          d.email AS director_email,
          COUNT(at.id)::int AS pending_count,
          STRING_AGG(
            CONCAT(
              '- ',
              u.name,
              ' / ',
              s.subject,
              ' / ',
              at.date::text,
              ' / ',
              CASE
                WHEN at.geo_status = 'suspicious' THEN 'GPS suspect'
                WHEN at.actual_minutes IS NOT NULL THEN CONCAT('Heures courtes: ', at.actual_minutes::int, ' min')
                ELSE 'Validation requise'
              END
            ),
            E'\n'
            ORDER BY at.date DESC, u.name ASC
          ) AS pending_details
        FROM attendances_teacher at
        INNER JOIN teachers t ON t.id = at.teacher_id
        INNER JOIN users u ON u.id = t.user_id
        INNER JOIN schedules s ON s.id = at.schedule_id
        LEFT JOIN LATERAL (
          SELECT u.phone, u.email
          FROM users u
          WHERE u.role = 'director'
            AND u.is_active = true
            AND (u.phone IS NOT NULL OR u.email IS NOT NULL)
          ORDER BY u.created_at ASC
          LIMIT 1
        ) d ON true
        WHERE at.validation_status = 'pending'
        GROUP BY d.phone, d.email
      `);
      const row = result.rows[0];
      const pendingCount = Number(row?.pending_count ?? 0);
      if (pendingCount <= 0 || (!row?.director_phone && !row?.director_email)) {
        return;
      }

      const message = `[IvoirEdu] ${pendingCount} présence(s) en attente de validation. Consultez l'app.`;
      const tasks: Array<Promise<void>> = [];
      // SMS validations horaires en attente désactivé (décision produit 2026-05) - email + in-app uniquement.
      // if (row.director_phone) {
      //   const queueRef = buildQueueRef(tenant.schemaName, 'custom', date, 'sms');
      //
      //   await deps.repository.insertNotificationLog(tenantDb, {
      //     type: 'custom',
      //     channel: 'sms',
      //     recipientPhone: row.director_phone,
      //     message,
      //     status: 'queued',
      //     providerRef: queueRef,
      //   });
      //
      //   tasks.push(
      //     deps
      //       .smsSender({
      //         to: row.director_phone,
      //         message,
      //         type: 'custom',
      //         schemaName: tenant.schemaName,
      //       })
      //       .then((smsResult) =>
      //         deps.repository.updateNotificationLogStatus(tenantDb, {
      //           queueRef,
      //           status: smsResult.status === 'sent' ? 'sent' : 'failed',
      //           providerRef: smsResult.providerRef,
      //           sentAt: smsResult.status === 'sent' ? new Date() : undefined,
      //         })
      //       )
      //       .catch(() =>
      //         deps.repository.updateNotificationLogStatus(tenantDb, {
      //           queueRef,
      //           status: 'failed',
      //         })
      //       )
      //   );
      // }
      void message; // gardé en référence pour le canal in-app
      if (row.director_email) {
        const emailQueueRef = buildQueueRef(tenant.schemaName, 'custom', date, 'email');
        const emailText = `${message}\n\nValidations pendantes :\n${row.pending_details ?? '- Aucun détail disponible'}`;

        await deps.repository.insertNotificationLog(tenantDb, {
          type: 'custom',
          channel: 'email',
          recipientPhone: row.director_phone ?? '',
          recipientEmail: row.director_email,
          message: emailText,
          status: 'queued',
          providerRef: emailQueueRef,
        });

        tasks.push(
          deps
            .emailSender({
              to: row.director_email,
              subject: '[IvoirEdu] Validations horaires en attente',
              text: emailText,
              type: 'custom',
              schemaName: tenant.schemaName,
            })
            .then((emailResult) =>
              deps.repository.updateNotificationLogStatus(tenantDb, {
                queueRef: emailQueueRef,
                status: emailResult.status === 'sent' ? 'sent' : 'failed',
                providerRef: emailResult.providerRef,
                sentAt: emailResult.status === 'sent' ? new Date() : undefined,
              })
            )
            .catch(() =>
              deps.repository.updateNotificationLogStatus(tenantDb, {
                queueRef: emailQueueRef,
                status: 'failed',
              })
            )
        );
      }
      await Promise.all(tasks);
    });
    },
    (tenant, error) => {
      logger.error({ err: error, schemaName: tenant.schemaName }, '[notifications] validation daily summary failed');
    }
  );
};

export type NotificationJobHooks = {
  /** Mémorise sur le job que le SMS a été accepté par le fournisseur. */
  recordSmsSent?: (providerRef: string) => Promise<void>;
};

export class TransientNotificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientNotificationError';
  }
}

export const processNotificationJob = async (
  data: NotificationJobData,
  deps: NotificationsWorkerDeps,
  attempt = 1,
  maxAttempts = 1,
  hooks: NotificationJobHooks = {}
): Promise<void> => {
  if (data.type === 'teacher-daily-summary-all') {
    await processTeacherDailySummaryJob(data, deps);
    return;
  }

  if (data.type === 'validation-daily-summary-all') {
    await processValidationDailySummaryJob(data, deps);
    return;
  }

  if (data.type === 'deferred-student-absent') {
    // Audit F-T2-06 : attendu, pour qu'une erreur d'envoi soit retentée par BullMQ (attempts: 3).
    await deps.onDeferredStudentAbsent?.(data);
    return;
  }

  if (data.parentAccessSentUpdate) {
    try {
      const failed = await withTenantSchema(data.schemaName, (tenantDb) =>
        tenantDb.transaction(async (tx) => {
          // Le verrou sérialise la livraison et toute nouvelle rotation du même parent.
          const parent = await tx.execute<{ id: string; phone: string; email: string | null }>(sql`
            SELECT id::text AS id, phone, email FROM parents
            WHERE id = ${data.parentAccessSentUpdate!.parentId}::uuid FOR UPDATE
          `);
          if (!parent.rows[0]) return false;
          const addressStillCurrent = data.type === 'send-sms'
            ? parent.rows[0].phone === data.to
            : parent.rows[0].email === data.to;
          if (!addressStillCurrent) {
            await deps.repository.updateNotificationLogStatus(tx, { queueRef: data.queueRef, status: 'failed' });
            return false;
          }

          if (data.parentAccessRotationId) {
            const current = await tx.execute<{ rotation_id: string }>(sql`
              SELECT metadata->>'rotationId' AS rotation_id FROM notifications_log
              WHERE type = 'parent_access_credentials' AND channel = 'in_app'
                AND related_id = ${data.parentAccessSentUpdate!.parentId}::uuid
              ORDER BY created_at DESC, id DESC LIMIT 1
            `);
            if (current.rows[0]?.rotation_id !== data.parentAccessRotationId) {
              await deps.repository.updateNotificationLogStatus(tx, { queueRef: data.queueRef, status: 'failed' });
              return false;
            }
          }

          let result: SmsResult | EmailResult;
          try {
            result = data.type === 'send-sms'
              ? await deps.smsSender({ to: data.to, message: data.message, type: data.notificationType, schemaName: data.schemaName })
              : await deps.emailSender({ to: data.to, subject: data.subject, text: data.text, type: data.notificationType, schemaName: data.schemaName });
          } catch (error) {
            logSwallowed('notifications.send', error);
            result = { status: 'failed' };
          }
          if (result.status === 'skipped') {
            await deps.repository.updateNotificationLogStatus(tx, { queueRef: data.queueRef, status: 'skipped_feature_disabled' });
            return false;
          }
          if (result.status !== 'sent') {
            if (attempt >= maxAttempts) {
              await deps.repository.updateNotificationLogStatus(tx, { queueRef: data.queueRef, status: 'failed' });
            }
            return true;
          }

          await deps.repository.updateNotificationLogStatus(tx, {
            queueRef: data.queueRef, status: 'sent', providerRef: result.providerRef, sentAt: new Date(),
          });
          await tx.execute(sql`
            UPDATE parents SET access_sent_at = NOW()
            WHERE id = ${data.parentAccessSentUpdate!.parentId}::uuid
          `);
          return false;
        })
      );
      if (failed) throw new Error('L’envoi des accès parent a échoué.');
    } catch {
      throw new Error('L’envoi des accès parent a échoué.');
    }
    return;
  }

  await withTenantSchema(data.schemaName, async (tenantDb) => {
    try {
      if (data.type === 'send-sms') {
        const smsResult: SmsResult = data.sentProviderRef
          ? { status: 'sent', providerRef: data.sentProviderRef }
          : await deps.smsSender({
              to: data.to,
              message: data.message,
              type: data.notificationType,
              schemaName: data.schemaName,
            });

        if (smsResult.status === 'skipped') {
          await deps.repository.updateNotificationLogStatus(tenantDb, { queueRef: data.queueRef, status: 'skipped_feature_disabled' });
          return;
        }
        if (smsResult.status !== 'sent') {
          await deps.repository.updateNotificationLogStatus(tenantDb, { queueRef: data.queueRef, status: 'failed' });
          if (smsResult.retryable && attempt < maxAttempts) {
            // BullMQ réessaiera (backoff) ; le journal repassera à `sent` si l'essai suivant réussit.
            throw new TransientNotificationError(smsResult.errorMessage ?? 'SMS provider transient failure');
          }
          return;
        }
        if (!data.sentProviderRef && smsResult.providerRef) {
          await hooks.recordSmsSent?.(smsResult.providerRef);
        }

        await deps.repository.updateNotificationLogStatus(tenantDb, {
          queueRef: data.queueRef,
          status: 'sent',
          providerRef: smsResult.providerRef,
          sentAt: new Date(),
        });

        if (data.qrAlertSentUpdate) {
          await deps.repository.markQrAlertSent(tenantDb, data.qrAlertSentUpdate);
        }
        if (data.usageUpdate) {
          await new SubscriptionsRepository(tenantDb as never).incrementUsage({ ...data.usageUpdate, type: 'sms' });
        }
        return;
      }

      const emailResult = await deps.emailSender({
        to: data.to,
        subject: data.subject,
        text: data.text,
        type: data.notificationType,
        schemaName: data.schemaName,
      });
      if (emailResult.status !== 'sent') {
        await deps.repository.updateNotificationLogStatus(tenantDb, { queueRef: data.queueRef, status: 'failed' });
        return;
      }

      await deps.repository.updateNotificationLogStatus(tenantDb, {
        queueRef: data.queueRef,
        status: 'sent',
        providerRef: emailResult.providerRef,
        sentAt: new Date(),
      });
    } catch (error) {
      await deps.repository.updateNotificationLogStatus(tenantDb, { queueRef: data.queueRef, status: 'failed' });
      throw error;
    }
  });
};

export const createNotificationsQueue = (connection: Redis): Queue<NotificationJobData> => {
  return new Queue<NotificationJobData>(NOTIFICATIONS_QUEUE_NAME, {
    connection,
  });
};

export const createNotificationsWorker = (
  connection: Redis,
  deps: NotificationsWorkerDeps
): Worker<NotificationJobData> => {
  const concurrency = Number(process.env.NOTIF_WORKER_CONCURRENCY ?? 10);
  // Audit F-T8-02 : le limiteur BullMQ (10/s) ne délivrait en réalité que ~1,2 SMS/s pendant
  // chaque vague de fin de cours (1 200 SMS en 4 min, contre 21 s sans limiteur). Il n'est
  // plus actif par défaut : les refus du fournisseur (429) sont déjà retentés avec délai.
  // À réactiver seulement si le contrat du fournisseur impose un débit (NOTIF_WORKER_LIMITER_MAX).
  const limiterMax = Number(process.env.NOTIF_WORKER_LIMITER_MAX ?? 0);
  const limiterDuration = Number(process.env.NOTIF_WORKER_LIMITER_DURATION_MS ?? 1_000);
  return new Worker<NotificationJobData>(
    NOTIFICATIONS_QUEUE_NAME,
    async (job: Job<NotificationJobData>) => {
      await processNotificationJob(job.data, deps, job.attemptsMade + 1, job.opts.attempts ?? 1, {
        recordSmsSent: async (providerRef) => {
          if (job.data.type === 'send-sms') {
            await job.updateData({ ...job.data, sentProviderRef: providerRef });
          }
        },
      });
    },
    {
      connection,
      concurrency,
      ...(limiterMax > 0 ? { limiter: { max: limiterMax, duration: limiterDuration } } : {}),
      ...workerRunOptions,
    }
  );
};
