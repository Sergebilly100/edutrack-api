import type { Queue, Worker } from 'bullmq';
import { Queue as BullQueue, Worker as BullWorker } from 'bullmq';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';

import { db, withTenantSchema } from '../../shared/database/db.js';
import type { NotificationJobData } from '../notifications/notifications.queue.js';
import { SubscriptionsRepository, subscriptionExpiryQueueRef } from './subscriptions.repository.js';
import { SubscriptionsService } from './subscriptions.service.js';
import { logger } from '../../shared/observability/logger.js';
import { listOperationalTenantSchemas } from '../../shared/queue/tenant-dispatch.js';
import { processInBatches } from '../../shared/utils/batch-process.js';
import { workerRunOptions } from '../../shared/queue/process-role.js';
import { billingCycleMonthsSql } from '../../shared/utils/school-plan.js';

const MAINTENANCE_TENANT_BATCH_SIZE = Number(process.env.SUBSCRIPTION_MAINTENANCE_BATCH_SIZE ?? 5);

export const SUBSCRIPTION_MAINTENANCE_QUEUE = 'subscription-maintenance';

type MaintenanceJobData = {
  schemaName?: string;
};

export const createSubscriptionMaintenanceQueue = (connection: Redis): Queue<MaintenanceJobData> =>
  new BullQueue<MaintenanceJobData>(SUBSCRIPTION_MAINTENANCE_QUEUE, { connection });

export const createSubscriptionMaintenanceWorker = (
  connection: Redis,
  notificationsQueue: Queue<NotificationJobData>
): Worker<MaintenanceJobData> =>
  new BullWorker<MaintenanceJobData>(
    SUBSCRIPTION_MAINTENANCE_QUEUE,
    async () => {
      await db.execute(sql`
        WITH expired_trials AS (
          UPDATE public.tenants
          SET
            status = 'active',
            updated_at = NOW()
          WHERE status = 'trial'
            AND trial_ends_at <= NOW()
          RETURNING id, trial_ends_at
        )
        UPDATE public.subscriptions s
        SET
          current_period_start = CASE
            WHEN s.current_period_start < expired_trials.trial_ends_at
              THEN expired_trials.trial_ends_at
            ELSE s.current_period_start
          END,
          current_period_end = CASE
            WHEN s.current_period_end <= expired_trials.trial_ends_at
              -- Une période du plan (mois, trimestre, semestre ou année).
              THEN expired_trials.trial_ends_at
                + make_interval(months => ${billingCycleMonthsSql(sql`s.billing_cycle`)})
            ELSE s.current_period_end
          END
        FROM expired_trials
        WHERE s.tenant_id = expired_trials.id
      `);

      // Audit F-T3-03 : seulement les écoles trial/active provisionnées, et une
      // école en erreur n'empêche plus le traitement des suivantes.
      const schemas = await listOperationalTenantSchemas();
      const failures: Array<{ schemaName: string; error: string }> = [];
      await processInBatches(schemas, MAINTENANCE_TENANT_BATCH_SIZE, async (schemaName) => {
        const maintenance = await withTenantSchema(schemaName, async (tenantDb) =>
          new SubscriptionsService(new SubscriptionsRepository(tenantDb)).runDailyMaintenance()
        );
        for (const reminder of maintenance.reminders) {
          await notificationsQueue.add('send-sms', {
            type: 'send-sms',
            to: reminder.parentPhone,
            recipientPhone: reminder.parentPhone,
            message: reminder.message,
            notificationType: 'subscription_expiry_alert',
            schemaName,
            relatedId: reminder.subscriptionId,
            queueRef: subscriptionExpiryQueueRef(reminder.subscriptionId),
          }, {
            jobId: `subscription-expiry-${schemaName}-${reminder.subscriptionId}`,
            removeOnComplete: 100,
            removeOnFail: 100,
          });
        }
      }, (schemaName, error) => {
        const message = error instanceof Error ? error.message : String(error);
        failures.push({ schemaName, error: message });
        logger.error({ schemaName, err: message }, '[subscription-maintenance] tenant failed');
      });
      if (failures.length > 0) {
        // Toutes les écoles ont été traitées ; l'échec du job rend les erreurs visibles (DLQ, Sentry).
        throw new Error(`Subscription maintenance failed for ${failures.length}/${schemas.length} tenant(s): ${failures.map((f) => f.schemaName).join(', ')}`);
      }
    },
    { connection, ...workerRunOptions }
  );
