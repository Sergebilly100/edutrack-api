import { dateValidationProblem } from '../../shared/utils/date-validation.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import path from 'node:path';
import { ZodError } from 'zod';

import { withTenantSchema } from '../../shared/database/db.js';
import { ReportCardCurrentRepository } from '../../shared/database/report-card-current.repository.js';
import { authenticateRequest, requirePermission } from '../../shared/middleware/auth.middleware.js';
import { presignDownload, readR2Buffer } from '../../shared/storage/r2.js';
import type { PermissionKey } from '../../shared/types/index.js';
import { buildDashboardRepository } from '../dashboard/dashboard.repository.js';

import {
  BILLING_EXPORT_DIR,
  type BillingPdfJobData,
} from './billing.queue.js';
import { BillingModuleError, buildBillingService } from './billing.service.js';
import { canReadReportCardJob, mapJobStatus, resolveJobFileResult } from './billing.helpers.js';
import {
  jobParamsSchema,
  jobDownloadQuerySchema,
  monthQuerySchema,
  recordParamsSchema,
  salaryHistoryQuerySchema,
  paymentHistoryExportBodySchema,
  salaryBulkExportBodySchema,
  salarySingleExportBodySchema,
  teacherParamsSchema,
  updateSalaryStatusBodySchema,
  recalculateSalaryBodySchema,
  bulkMarkPaidBodySchema,
} from './billing.types.js';
import { SalariesModuleError, buildSalariesService } from '../salaries/salaries.service.js';
import { describePdfJobFailure } from '../../shared/queue/pdf-job-failure.js';

// const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
const EXPORT_SIGNING_WINDOW_MS = 15 * 60 * 1000;
const exportDirRoot = path.resolve(BILLING_EXPORT_DIR);

/**
 * Secret HMAC des liens de téléchargement signés. Audit T9 : la variable n'est plus bloquante ;
 * absente (ou trop courte), le secret est dérivé de la clé JWT privée (HKDF-SHA256, contexte
 * dédié) : aussi imprévisible, propre à l'installation, sans variable supplémentaire.
 */
const buildSigningSecret = (): string => {
  const configured = process.env.SALARY_EXPORT_SIGNING_SECRET?.trim();
  if (configured && configured.length >= 32) return configured;
  const jwtPrivateKey = process.env.JWT_PRIVATE_KEY?.trim();
  if (!jwtPrivateKey) {
    // Développement sans clé : secret aléatoire propre au processus (liens valables jusqu'au redémarrage).
    return randomBytes(32).toString('hex');
  }
  return Buffer.from(hkdfSync('sha256', jwtPrivateKey, 'ivoiredu', 'salary-export-signing', 32)).toString('hex');
};

const SIGNING_SECRET = buildSigningSecret();

// export const billingPdfQueue = new Queue<BillingPdfJobData, BillingPdfJobResult>(
//   BILLING_PDF_QUEUE_NAME,
//   {
//     connection: {
//       url: redisUrl,
//     },
//   }
// );

const resolveBaseUrl = (request: FastifyRequest): string => {
  const configured = process.env.APP_BASE_URL?.trim();
  if (configured) {
    return configured.replace(/\/$/, '');
  }

  const host = request.headers.host;
  if (!host) {
    return 'http://localhost:3000';
  }

  return `${request.protocol}://${host}`;
};

const signDownload = (jobId: string, expires: number, userId: string): string => {
  return createHmac('sha256', SIGNING_SECRET)
    .update(`${jobId}.${expires}.${userId}`)
    .digest('hex');
};

const verifyDownloadSignature = (
  jobId: string,
  expires: number,
  userId: string,
  signature: string
): boolean => {
  const expected = signDownload(jobId, expires, userId);
  const expectedBuffer = Buffer.from(expected, 'hex');
  const signatureBuffer = Buffer.from(signature, 'hex');
  if (expectedBuffer.length !== signatureBuffer.length) {
    return false;
  }

  return timingSafeEqual(expectedBuffer, signatureBuffer);
};

const buildSignedDownloadUrl = (
  request: FastifyRequest,
  jobId: string,
  userId: string
): string => {
  const expires = Date.now() + EXPORT_SIGNING_WINDOW_MS;
  const signature = signDownload(jobId, expires, userId);
  const query = new URLSearchParams({
    expires: String(expires),
    signature,
    uid: userId,
  });
  return `${resolveBaseUrl(request)}/api/v1/jobs/${encodeURIComponent(jobId)}/download?${query.toString()}`;
};

type BillingPdfJobHandle = {
  id?: string | number;
  data?: BillingPdfJobData;
  returnvalue?: unknown;
  failedReason?: string | null;
  getState: () => Promise<string>;
};

type BillingPdfQueueHandle = {
  add: (
    name: string,
    data: BillingPdfJobData,
    options?: { removeOnComplete?: number; removeOnFail?: number }
  ) => Promise<BillingPdfJobHandle>;
  getJob: (jobId: string) => Promise<BillingPdfJobHandle | null>;
};

const isCurrentReportCardJob = async (job: BillingPdfJobHandle): Promise<boolean> => {
  const data = job.data;
  if (data?.type !== 'report-card') return true;
  return withTenantSchema(data.schemaName, db => new ReportCardCurrentRepository(db).exists(data.reportCardId));
};

const getExportContentType = (fileName: string): 'application/pdf' | 'application/zip' => {
  return path.extname(fileName).toLowerCase() === '.zip' ? 'application/zip' : 'application/pdf';
};

/**
 * Construit l'URL de téléchargement pendant que le job est encore disponible.
 *
 * Pour R2, l'URL présignée est autonome : un clic ultérieur ne dépend plus de
 * BullMQ et ne peut donc pas échouer si la politique de rétention a entretemps
 * supprimé le job terminé. Le fallback disque garde l'URL API signée existante.
 */
const buildCompletedJobDownloadUrl = async (
  request: FastifyRequest,
  job: BillingPdfJobHandle,
  result: NonNullable<ReturnType<typeof resolveJobFileResult>>
): Promise<string> => {
  if (job.data?.type === 'report-card') {
    return buildSignedDownloadUrl(request, String(job.id), request.claims!.sub);
  }
  if (result.r2Key) {
    return presignDownload(result.r2Key, 300, {
      filename: result.fileName,
      contentType: getExportContentType(result.fileName),
    });
  }

  return buildSignedDownloadUrl(request, String(job.id), request.claims!.sub);
};

const createInMemoryBillingPdfQueue = (): BillingPdfQueueHandle => {
  let sequence = 0;
  const jobs = new Map<string, BillingPdfJobHandle>();

  return {
    add: async (_name, data) => {
      sequence += 1;
      const id = `memory-${sequence}`;
      const job: BillingPdfJobHandle = {
        id,
        data,
        getState: async () => 'waiting',
      };
      jobs.set(id, job);
      return job;
    },
    getJob: async (jobId: string) => jobs.get(jobId) ?? null,
  };
};

const SALARY_EXPORT_JOB_TYPES = new Set<BillingPdfJobData['type']>([
  'salary-export-teacher',
  'salary-export-school',
  'salary-export-bulk',
  'salary-export-payment-history',
]);

const ATTENDANCE_EXPORT_JOB_TYPES = new Set<BillingPdfJobData['type']>([
  'student-absences-export',
  'teacher-attendance-export',
]);

const hasAnyPermission = (
  permissions: ReadonlySet<PermissionKey> | undefined,
  allowed: readonly PermissionKey[]
): boolean => allowed.some((permission) => permissions?.has(permission));

const canReadPdfJob = (
  job: BillingPdfJobHandle,
  request: FastifyRequest
): boolean => {
  const jobType = job.data?.type;

  if (!jobType) {
    return request.permissions?.has('salary.export') === true;
  }

  if (job.data?.schemaName !== request.claims?.schemaName) {
    return false;
  }

  if (SALARY_EXPORT_JOB_TYPES.has(jobType)) {
    return request.permissions?.has('salary.export') === true;
  }

  if (ATTENDANCE_EXPORT_JOB_TYPES.has(jobType)) {
    return hasAnyPermission(request.permissions, ['attendance.view', 'teachers.attendance.view']);
  }

  if (jobType === 'report-card') {
    return canReadReportCardJob(job.data, {
      schemaName: request.claims?.schemaName,
      role: request.claims?.role,
      userId: request.claims?.sub,
      permissions: request.permissions,
    });
  }

  if (jobType === 'attendance-hours-export') {
    return request.claims?.role === 'director';
  }

  if (jobType === 'revenue-export') {
    return request.permissions?.has('subscriptions.revenue') === true;
  }

  if (jobType === 'tuition-receipt') {
    if (request.claims?.role === 'parent') {
      return job.data?.parentId === request.claims.sub;
    }
    return request.permissions?.has('payments.view') === true;
  }

  if (jobType === 'cash-journal') {
    return request.permissions?.has('payments.view') === true;
  }

  return false;
};

const requirePdfJobAccess =
  (billingPdfQueue: BillingPdfQueueHandle) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    await authenticateRequest(request, reply);
    if (reply.sent) {
      return;
    }

    const params = jobParamsSchema.safeParse(request.params ?? {});
    if (!params.success) {
      reply.code(400).send({
        error: 'Validation error',
        code: 'BAD_REQUEST',
        statusCode: 400,
      });
      return;
    }

    const job = await billingPdfQueue.getJob(params.data.jobId);
    if (!job) {
      reply.code(404).send({
        error: 'Job not found',
        code: 'JOB_NOT_FOUND',
        statusCode: 404,
      });
      return;
    }

    if (!canReadPdfJob(job, request)) {
      reply.code(403).send({
        error: 'Forbidden',
        code: 'FORBIDDEN',
        statusCode: 403,
      });
      return;
    }
    if (!(await isCurrentReportCardJob(job))) {
      reply.code(410).send({ error: 'Ce PDF est obsolète', code: 'REPORT_CARD_PDF_OBSOLETE', statusCode: 410 });
    }
  };

const handleError = (
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply => {
  if (error instanceof ZodError) {
    const dateProblem = dateValidationProblem(error);
    if (dateProblem) return reply.code(400).send(dateProblem);
    return reply.code(400).send({
      error: 'Validation error',
      code: 'BAD_REQUEST',
      statusCode: 400,
    });
  }

  if (error instanceof BillingModuleError) {
    return reply.code(error.statusCode).send({
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    });
  }

  request.log.error(
    { err: error instanceof Error ? error.message : 'unknown error' },
    '[billing] unhandled error'
  );
  return reply.code(500).send({
    error: 'Internal server error',
    code: 'INTERNAL_ERROR',
    statusCode: 500,
  });
};

export default async function billingController(
  app: FastifyInstance,
  // La queue est injectée depuis server.ts - testable, pas de doublon Redis
  options: { billingPdfQueue?: BillingPdfQueueHandle } = {}
): Promise<void> {
  // Toutes les références à billingPdfQueue dans le corps utilisent options.billingPdfQueue
  const billingPdfQueue = options.billingPdfQueue ?? createInMemoryBillingPdfQueue();

  app.get(
    '/api/v1/billing/salary/summary',
    { preHandler: requirePermission('salary.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const query = monthQuerySchema.parse(request.query ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildBillingService(tenantDb).getSalarySummary(query.month);
        });

        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/salaries/summary',
    { preHandler: requirePermission('salary.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const query = monthQuerySchema.parse(request.query ?? {});
        const currentDate = new Date().toISOString().slice(0, 10);

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const repository = buildDashboardRepository(tenantDb);
          const billingService = buildBillingService(tenantDb);
          const [salaryStats, salarySummary, teacherAttendance] = await Promise.all([
            repository.getSalaryStatsForMonth(query.month, currentDate),
            billingService.getSalarySummary(query.month),
            repository.getTeacherAttendanceForMonth(query.month, currentDate),
          ]);
          const totalPayroll = salarySummary.items.reduce((sum, item) => sum + (item.totalFcfa ?? 0), 0);
          const totalPaid = salarySummary.items.reduce((sum, item) => sum + item.amountAlreadyPaid, 0);
          const totalToPay = salarySummary.items.reduce((sum, item) => {
            if (item.status === 'paid' || item.status === 'nothing_to_pay') {
              return sum;
            }
            return sum + Math.max(0, (item.totalFcfa ?? 0) - item.amountAlreadyPaid);
          }, 0);

          return {
            totalToPay,
            totalPaid,
            totalPayroll,
            economy: salaryStats.economy,
            teacherAttendance,
          };
        });

        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/billing/salary/unpaid-alerts',
    { preHandler: requirePermission('salary.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const query = monthQuerySchema.parse(request.query ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildBillingService(tenantDb).getPastUnpaidSalaryAlerts(query.month);
        });

        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/billing/salary/:teacherId',
    { preHandler: requirePermission('salary.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = teacherParamsSchema.parse(request.params ?? {});
        const query = monthQuerySchema.parse(request.query ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildBillingService(tenantDb).getTeacherSalaryDetails(params.teacherId, query.month);
        });

        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/billing/salary/:teacherId/payments',
    { preHandler: requirePermission('salary.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = teacherParamsSchema.parse(request.params ?? {});
        const query = salaryHistoryQuerySchema.parse(request.query ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildBillingService(tenantDb).getTeacherPaymentHistory(
            params.teacherId,
            query.limit,
            query.offset
          );
        });

        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/billing/salary/compute',
    { preHandler: requirePermission('salary.compute') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const query = monthQuerySchema.parse(request.query ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildBillingService(tenantDb).computeSalaryRecords(query.month);
        });

        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.patch(
    '/api/v1/billing/salary/:recordId/status',
    { preHandler: requirePermission('salary.mark_paid') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = recordParamsSchema.parse(request.params ?? {});
        const body = updateSalaryStatusBodySchema.parse(request.body ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildBillingService(tenantDb).updateSalaryRecordStatus({
            recordId: params.recordId,
            status: body.status,
            notes: body.notes,
            hoursToPay: body.hoursToPay,
            requestId: body.requestId,
            actor: {
              userId: claims.sub,
              role: claims.role as 'director' | 'staff' | 'teacher' | 'super_admin',
              schemaName: claims.schemaName,
              tenantId: claims.tenantId,
            },
          });
        });

        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/billing/salary/bulk-mark-paid',
    { preHandler: requirePermission('salary.mark_paid') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = bulkMarkPaidBodySchema.parse(request.body ?? {});
        const actor = {
          userId: claims.sub,
          role: claims.role as 'director' | 'staff' | 'teacher' | 'super_admin',
          schemaName: claims.schemaName,
          tenantId: claims.tenantId,
        };

        const results = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = buildBillingService(tenantDb);
          const outcomes: { recordId: string; status: 'ok' | 'skipped'; reason?: string }[] = [];

          for (const item of body.items) {
            try {
              await service.updateSalaryRecordStatus({
                recordId: item.recordId,
                status: 'paid',
                notes: body.notes,
                hoursToPay: item.hoursToPay,
                actor,
              });
              outcomes.push({ recordId: item.recordId, status: 'ok' });
            } catch (err) {
              const code = err instanceof BillingModuleError ? err.code : 'UNKNOWN';
              outcomes.push({ recordId: item.recordId, status: 'skipped', reason: code });
            }
          }

          return outcomes;
        });

        const paid = results.filter((r) => r.status === 'ok').length;
        const skipped = results.filter((r) => r.status === 'skipped').length;
        return reply.send({ paid, skipped, results });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/billing/salary/export/:teacherId',
    { preHandler: requirePermission('salary.export') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = teacherParamsSchema.parse(request.params ?? {});
        const query = monthQuerySchema.parse(request.query ?? {});

        const job = await billingPdfQueue.add(
          'salary-export-teacher',
          {
            type: 'salary-export-teacher',
            schemaName: claims.schemaName,
            month: query.month,
            teacherId: params.teacherId,
          },
          {
            removeOnComplete: 100,
            removeOnFail: 100,
          }
        );

        return reply.send({ jobId: job.id });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/billing/salary/export',
    { preHandler: requirePermission('salary.export') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = salarySingleExportBodySchema.parse(request.body ?? {});

        const job = await billingPdfQueue.add(
          'salary-export-single',
          {
            type: 'salary-export-teacher',
            schemaName: claims.schemaName,
            month: body.periodMonth,
            teacherId: body.teacherId,
          },
          {
            removeOnComplete: 100,
            removeOnFail: 100,
          }
        );

        return reply.send({ jobId: job.id });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/billing/salary/export/school',
    { preHandler: requirePermission('salary.export') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const query = monthQuerySchema.parse(request.query ?? {});

        const job = await billingPdfQueue.add(
          'salary-export-school',
          {
            type: 'salary-export-school',
            schemaName: claims.schemaName,
            month: query.month,
          },
          {
            removeOnComplete: 100,
            removeOnFail: 100,
          }
        );

        return reply.send({ jobId: job.id });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/billing/salary/export/bulk',
    { preHandler: requirePermission('salary.export') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = salaryBulkExportBodySchema.parse(request.body ?? {});

        const job = await billingPdfQueue.add(
          'salary-export-bulk',
          {
            type: 'salary-export-bulk',
            schemaName: claims.schemaName,
            periodFrom: body.periodFrom,
            periodTo: body.periodTo,
            teacherId: body.teacherId ?? null,
          },
          {
            removeOnComplete: 100,
            removeOnFail: 100,
          }
        );

        return reply.send({ jobId: job.id });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/billing/salary/export/payment-history',
    { preHandler: requirePermission('salary.export') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = paymentHistoryExportBodySchema.parse(request.body ?? {});

        const job = await billingPdfQueue.add(
          'salary-export-payment-history',
          {
            type: 'salary-export-payment-history',
            schemaName: claims.schemaName,
            teacherId: body.teacherId,
            periodFrom: body.periodFrom,
            periodTo: body.periodTo,
          },
          {
            removeOnComplete: 100,
            removeOnFail: 100,
          }
        );

        return reply.send({ jobId: job.id });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get('/api/v1/jobs/:jobId', { preHandler: requirePdfJobAccess(billingPdfQueue) }, async (request, reply) => {
    try {
      const params = jobParamsSchema.parse(request.params ?? {});
      const job = await billingPdfQueue.getJob(params.jobId);
      if (!job) {
        return reply.code(404).send({
          error: 'Job not found',
          code: 'JOB_NOT_FOUND',
          statusCode: 404,
        });
      }

      if (!(await isCurrentReportCardJob(job))) {
        return reply.code(410).send({ error: 'Ce PDF est obsolète', code: 'REPORT_CARD_PDF_OBSOLETE', statusCode: 410 });
      }

      const state = await job.getState();
      const response: {
        jobId: string;
        state: string;
        status: 'pending' | 'processing' | 'done' | 'failed';
        resultUrl?: string;
        result?: unknown;
        failedReason?: string;
      } = {
        jobId: String(job.id),
        state,
        status: mapJobStatus(state),
      };

      if (state === 'completed') {
        const jobResult = resolveJobFileResult(job.returnvalue);
        const resultUrl = jobResult
          ? await buildCompletedJobDownloadUrl(request, job, jobResult)
          : null;
        if (resultUrl) {
          response.resultUrl = resultUrl;
        }
        response.result = {
          ...(job.returnvalue && typeof job.returnvalue === 'object' ? job.returnvalue : {}),
          ...(jobResult ? { downloadUrl: resultUrl, resultUrl } : {}),
        };
      }

      if (state === 'failed') {
        // Audit F-T8-07 : le détail technique reste dans les journaux, l'utilisateur lit un message clair.
        request.log.warn({ jobId: String(job.id), failedReason: job.failedReason }, '[pdf-exports] job failed');
        response.failedReason = describePdfJobFailure(job.failedReason);
      }

      return reply.send(response);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.get('/api/v1/jobs/:jobId/status', { preHandler: requirePdfJobAccess(billingPdfQueue) }, async (request, reply) => {
    try {
      const params = jobParamsSchema.parse(request.params ?? {});
      const job = await billingPdfQueue.getJob(params.jobId);
      if (!job) {
        return reply.code(404).send({
          error: 'Job not found',
          code: 'JOB_NOT_FOUND',
          statusCode: 404,
        });
      }

      const state = await job.getState();
      const status = mapJobStatus(state);
      const response: {
        jobId: string;
        status: 'pending' | 'processing' | 'done' | 'failed';
        resultUrl?: string;
        failedReason?: string;
      } = {
        jobId: String(job.id),
        status,
      };

      if (status === 'done') {
        const jobResult = resolveJobFileResult(job.returnvalue);
        if (jobResult) {
          response.resultUrl = await buildCompletedJobDownloadUrl(request, job, jobResult);
        }
      }

      if (status === 'failed') {
        // Audit F-T8-07 : le détail technique reste dans les journaux, l'utilisateur lit un message clair.
        request.log.warn({ jobId: String(job.id), failedReason: job.failedReason }, '[pdf-exports] job failed');
        response.failedReason = describePdfJobFailure(job.failedReason);
      }

      return reply.send(response);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.get('/api/v1/jobs/:jobId/download', async (request, reply) => {
    try {
      const params = jobParamsSchema.parse(request.params ?? {});
      const query = jobDownloadQuerySchema.parse(request.query ?? {});

      if (Date.now() > query.expires) {
        return reply.code(401).send({
          error: 'Download URL expired',
          code: 'DOWNLOAD_URL_EXPIRED',
          statusCode: 401,
        });
      }

      if (!verifyDownloadSignature(params.jobId, query.expires, query.uid, query.signature)) {
        return reply.code(401).send({
          error: 'Invalid download signature',
          code: 'INVALID_DOWNLOAD_SIGNATURE',
          statusCode: 401,
        });
      }

      const job = await billingPdfQueue.getJob(params.jobId);
      if (!job) {
        return reply.code(404).send({
          error: 'Job not found',
          code: 'JOB_NOT_FOUND',
          statusCode: 404,
        });
      }

      if (!(await isCurrentReportCardJob(job))) {
        return reply.code(410).send({ error: 'Ce PDF est obsolète', code: 'REPORT_CARD_PDF_OBSOLETE', statusCode: 410 });
      }

      const state = await job.getState();
      if (state !== 'completed') {
        return reply.code(409).send({
          error: 'Export not ready',
          code: 'JOB_NOT_COMPLETED',
          statusCode: 409,
        });
      }

      const result = resolveJobFileResult(job.returnvalue);
      if (!result) {
        return reply.code(500).send({
          error: 'Missing job export file',
          code: 'JOB_RESULT_INVALID',
          statusCode: 500,
        });
      }

      // R2 path: redirect to a short-lived presigned URL. The signed URL stays
      // valid for 5 min - long enough for the browser to follow the redirect but
      // short enough that leaked Referer/log entries decay quickly.
      if (result.r2Key) {
        if (job.data?.type === 'report-card') {
          const bytes = await readR2Buffer(result.r2Key);
          // The job may have been invalidated while R2 returned the object.
          if (!(await isCurrentReportCardJob(job))) {
            return reply.code(410).send({ error: 'Ce PDF est obsolète', code: 'REPORT_CARD_PDF_OBSOLETE', statusCode: 410 });
          }
          reply.header('Content-Type', 'application/pdf');
          reply.header('Content-Disposition', `attachment; filename="${result.fileName}"`);
          return reply.send(bytes);
        }
        const presignedUrl = await presignDownload(result.r2Key, 300, {
          filename: result.fileName,
          contentType: getExportContentType(result.fileName),
        });
        return reply.redirect(presignedUrl, 302);
      }

      const absoluteFilePath = path.resolve(result.filePath);

      // Sécurité: utiliser realpath pour résoudre les liens symboliques et prévenir path traversal
      let resolvedFilePath: string;
      let resolvedExportRoot: string;
      try {
        resolvedFilePath = await realpath(absoluteFilePath);
        resolvedExportRoot = await realpath(exportDirRoot);
      } catch {
        return reply.code(400).send({
          error: 'Invalid file path or export directory',
          code: 'INVALID_EXPORT_PATH',
          statusCode: 400,
        });
      }

      // Vérifier que le fichier résolu est bien dans le répertoire d'export
      if (!resolvedFilePath.startsWith(`${resolvedExportRoot}${path.sep}`)) {
        request.log.warn(
          { requestedPath: absoluteFilePath, resolvedPath: resolvedFilePath },
          '[billing] Path traversal attempt detected'
        );
        return reply.code(400).send({
          error: 'Invalid file path',
          code: 'INVALID_EXPORT_PATH',
          statusCode: 400,
        });
      }

      await access(resolvedFilePath);

      reply.header('Content-Type', getExportContentType(result.fileName));
      reply.header('Content-Disposition', `attachment; filename="${result.fileName}"`);
      return reply.send(createReadStream(resolvedFilePath));
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  /**
   * POST /api/v1/salaries/recalculate
   *
   * Recalcule le(s) salary_record(s) en lisant l'état courant des pointages,
   * y compris les annulations de sanctions (end_scan_action_cancelled_at).
   *
   * - body.teacher_id présent → recalcul pour un seul prof/mois
   * - body.teacher_id absent  → recalcul pour tous les profs du mois
   */
  app.post(
    '/api/v1/salaries/recalculate',
    { preHandler: requirePermission('salary.compute') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = recalculateSalaryBodySchema.parse(request.body ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = buildSalariesService(tenantDb);
          if (body.teacher_id) {
            return service.recalculateForTeacherMonth({
              teacherId: body.teacher_id,
              month: body.month,
            });
          }
          return service.recalculateAllForMonth({ month: body.month });
        });

        return reply.code(200).send(result);
      } catch (error) {
        if (error instanceof SalariesModuleError) {
          return reply.code(error.statusCode).send({
            error: error.message,
            code: error.code,
            statusCode: error.statusCode,
          });
        }
        return handleError(request, reply, error);
      }
    }
  );
}
