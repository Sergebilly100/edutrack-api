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
import { buildParentFeedService } from './parent-feed.service.js';

/**
 * File `parent-feed` : toutes les 5 minutes, un répartiteur crée un job par école active ; chaque job
 * livre les notifications parents dues (outbox) et applique la rétention de 30 jours. Idempotent :
 * les événements sont verrouillés (SKIP LOCKED) puis marqués livrés dans la même transaction.
 */
export const PARENT_FEED_QUEUE_NAME = 'parent-feed';

type ParentFeedJobData = TenantDispatchJobData | { schemaName: string };

export const runParentFeedForSchema = async (schemaName: string) =>
  withTenantSchema(schemaName, async (tenantDb) => {
    const service = buildParentFeedService(tenantDb);
    const delivery = await service.deliverDue();
    const purge = await service.purge();
    return { ...delivery, purged: purge };
  });

export const createParentFeedQueue = (connection: Redis) =>
  new Queue<ParentFeedJobData>(PARENT_FEED_QUEUE_NAME, { connection });

export const createParentFeedWorker = (connection: Redis, queue: Queue<ParentFeedJobData>) =>
  new Worker<ParentFeedJobData>(
    PARENT_FEED_QUEUE_NAME,
    async (job: Job<ParentFeedJobData>) => {
      if (isTenantDispatchJob(job.data)) {
        return dispatchToOperationalTenants(queue, 'deliver-parent-feed', String(job.id));
      }
      const { schemaName } = job.data;
      if (await isTenantJobBlocked(schemaName)) return { skipped: true };
      const result = await runParentFeedForSchema(schemaName);
      if (result.delivered > 0 || result.cancelled > 0) {
        logger.info({ schemaName, delivered: result.delivered, cancelled: result.cancelled }, '[parent-feed] delivered');
      }
      return result;
    },
    { connection, concurrency: Number(process.env.PARENT_FEED_WORKER_CONCURRENCY ?? 2), ...workerRunOptions },
  );

export const scheduleParentFeed = async (queue: Queue<ParentFeedJobData>): Promise<void> => {
  await queue.upsertJobScheduler(
    'parent-feed-all',
    { pattern: '*/5 * * * *', tz: 'Africa/Abidjan' },
    { name: 'dispatch-parent-feed', data: TENANT_DISPATCH_DATA },
  );
};
