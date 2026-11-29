import { Queue, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

import { withTenantSchema } from '../../shared/database/db.js';
import { logger } from '../../shared/observability/logger.js';
import { workerRunOptions } from '../../shared/queue/process-role.js';
import {
  dispatchToOperationalTenants,
  isTenantDispatchJob,
  isTenantJobBlocked,
  TENANT_DISPATCH_DATA,
  type TenantDispatchJobData,
} from '../../shared/queue/tenant-dispatch.js';
import { buildLessonLogService } from './lesson-log.service.js';

/**
 * File `lesson-log-reminders` : toutes les 5 minutes, par école active, envoie les rappels de
 * rédaction programmés (« Demain à 07:00 ») et, à l'heure choisie, le rappel automatique quotidien.
 * Notifications in-app uniquement (cloche du professeur), aucun SMS ni e-mail.
 */
export const LESSON_LOG_REMINDERS_QUEUE_NAME = 'lesson-log-reminders';

type LessonLogJobData = TenantDispatchJobData | { schemaName: string };

export const runLessonLogRemindersForSchema = async (schemaName: string) =>
  withTenantSchema(schemaName, async (tenantDb) => {
    const service = buildLessonLogService(tenantDb);
    const scheduled = await service.processDueReminders();
    const automatic = await service.runAutoReminders();
    return { scheduled: scheduled.sent, automatic: automatic.teachers };
  });

export const createLessonLogRemindersQueue = (connection: Redis) =>
  new Queue<LessonLogJobData>(LESSON_LOG_REMINDERS_QUEUE_NAME, { connection });

export const createLessonLogRemindersWorker = (connection: Redis, queue: Queue<LessonLogJobData>) =>
  new Worker<LessonLogJobData>(
    LESSON_LOG_REMINDERS_QUEUE_NAME,
    async (job: Job<LessonLogJobData>) => {
      if (isTenantDispatchJob(job.data)) {
        return dispatchToOperationalTenants(queue, 'send-lesson-log-reminders', String(job.id));
      }
      const { schemaName } = job.data;
      if (await isTenantJobBlocked(schemaName)) return { skipped: true };
      const result = await runLessonLogRemindersForSchema(schemaName);
      if (result.scheduled > 0 || result.automatic > 0) {
        logger.info({ schemaName, ...result }, '[lesson-log-reminders] sent');
      }
      return result;
    },
    { connection, concurrency: Number(process.env.LESSON_LOG_WORKER_CONCURRENCY ?? 2), ...workerRunOptions },
  );

export const scheduleLessonLogReminders = async (queue: Queue<LessonLogJobData>): Promise<void> => {
  await queue.upsertJobScheduler(
    'lesson-log-reminders-all',
    { pattern: '*/5 * * * *', tz: 'Africa/Abidjan' },
    { name: 'dispatch-lesson-log-reminders', data: TENANT_DISPATCH_DATA },
  );
};
