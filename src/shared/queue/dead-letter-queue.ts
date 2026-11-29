import { Queue, type Job, type Worker } from 'bullmq';
import type { Redis } from 'ioredis';

import { captureException } from '../observability/sentry.js';

export const DEAD_LETTER_QUEUE_NAME = 'dead-letter';

export type DeadLetterPayload = {
  originalQueue: string;
  originalJobId?: string;
  originalJobName?: string;
  data: unknown;
  failedReason: string;
  attemptsMade: number;
  failedAt: string;
};

export const createDeadLetterQueue = (connection: Redis): Queue<DeadLetterPayload> =>
  new Queue<DeadLetterPayload>(DEAD_LETTER_QUEUE_NAME, {
    connection,
    defaultJobOptions: {
      removeOnComplete: { count: 5_000 },
      removeOnFail: { count: 5_000 },
    },
  });

export type FailedHandlerDeps = {
  deadLetterQueue: Queue<DeadLetterPayload>;
  logger: { error: (obj: object, msg?: string) => void };
};

export const attachFailedHandler = <T = unknown>(
  worker: Worker<T>,
  queueName: string,
  deps: FailedHandlerDeps
): void => {
  worker.on('failed', async (job: Job<T> | undefined, err: Error) => {
    const parentAccess = queueName === 'notifications-sms' &&
      typeof job?.data === 'object' && job.data !== null &&
      'notificationType' in job.data && job.data.notificationType === 'parent_access_credentials';
    const safeError = parentAccess ? new Error('L’envoi des accès parent a échoué.') : err;
    deps.logger.error(
      {
        jobId: job?.id,
        jobName: job?.name,
        queue: queueName,
        attemptsMade: job?.attemptsMade,
        maxAttempts: job?.opts.attempts,
        err: safeError.message,
      },
      'job_failed'
    );
    captureException(safeError, { route: `queue:${queueName}` });

    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 1;
    if (job.attemptsMade < maxAttempts) return;

    try {
      await deps.deadLetterQueue.add('replay', {
        originalQueue: queueName,
        originalJobId: job.id,
        originalJobName: job.name,
        data: parentAccess
          ? { notificationType: 'parent_access_credentials', redacted: true }
          : job.data,
        failedReason: safeError.message,
        attemptsMade: job.attemptsMade,
        failedAt: new Date().toISOString(),
      });
    } catch (dlqError) {
      deps.logger.error(
        {
          jobId: job.id,
          queue: queueName,
          dlqError: parentAccess ? 'Parent access dead letter enqueue failed' : dlqError instanceof Error ? dlqError.message : 'unknown',
        },
        'dlq_enqueue_failed'
      );
    }
  });
};

/** File cible d'un rejeu : seule la méthode `add` est nécessaire. */
export type ReplayTargetQueue = Pick<Queue, 'add'>;

/**
 * Anciennes étiquettes de DLQ → nom réel de la file (la file PDF était
 * étiquetée `billing-pdf` alors qu'elle s'appelle `pdf-exports`).
 */
const LEGACY_QUEUE_ALIASES: Readonly<Record<string, string>> = { 'billing-pdf': 'pdf-exports' };

export class DeadLetterReplayError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'DeadLetterReplayError';
  }
}

/**
 * Remet un job de la DLQ dans sa file d'origine puis le retire de la DLQ
 * (audit F-T3-07 : l'ancienne « relance » se contentait de le supprimer).
 */
export const replayDeadLetterJob = async (
  deadLetterQueue: Pick<Queue<DeadLetterPayload>, 'getJob'>,
  jobId: string,
  targets: Readonly<Record<string, ReplayTargetQueue>>
): Promise<{ replayed: string; originalQueue: string; newJobId: string | undefined }> => {
  const job = await deadLetterQueue.getJob(jobId);
  if (!job) throw new DeadLetterReplayError('Export introuvable.', 404, 'NOT_FOUND');

  const label = job.data.originalQueue;
  const queueName = LEGACY_QUEUE_ALIASES[label] ?? label;
  const target = targets[queueName];
  if (!target) {
    throw new DeadLetterReplayError(`File d’origine inconnue : ${label}`, 409, 'DLQ_QUEUE_UNKNOWN');
  }
  const payload = job.data.data;
  if (typeof payload === 'object' && payload !== null && (payload as { redacted?: unknown }).redacted === true) {
    // Accès parent : identifiants masqués dans la DLQ, le job ne peut pas être reconstruit.
    throw new DeadLetterReplayError('Payload redacted, cannot be replayed', 409, 'DLQ_PAYLOAD_REDACTED');
  }

  const replayed = await target.add(job.data.originalJobName ?? 'replay', payload, {
    attempts: 3,
    backoff: { type: 'exponential', delay: 5_000 },
    removeOnComplete: 100,
    removeOnFail: 500,
  });
  await job.remove();
  return { replayed: jobId, originalQueue: queueName, newJobId: replayed.id };
};
