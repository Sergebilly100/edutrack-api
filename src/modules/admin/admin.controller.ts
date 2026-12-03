import { dateValidationProblem } from '../../shared/utils/date-validation.js';
import { civilDateSchema, orderedDateRange } from '../../shared/utils/date-validation.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';

import { loadSchoolForExport, streamSchoolExport } from './admin.export.js';
import { updateSchoolPlan } from './admin.school-plan.js';
import { getSchoolBillingYear, getSchoolBillingYears, listConsoleSchoolYears } from './admin.billing-history.js';
import {
  AdminModuleError,
  createSchoolBodySchema,
  listSchoolsQuerySchema,
  listTenantsQuerySchema,
  maintenanceConfigSchema,
  openSchoolYearBodySchema,
  smsFeatureCommissionPaymentBodySchema,
  smsFeatureConfigBodySchema,
  smsFeatureMonthQuerySchema,
  smsGlobalStatsQuerySchema,
  consoleSchoolYearQuerySchema,
  schoolBillingYearQuerySchema,
  schoolPlanConfigSchema,
  schoolTenantIdParamsSchema,
  schoolUserParamsSchema,
  smsPlatformAuditQuerySchema,
  smsTemplateTypeSchema,
  tenantParamsSchema,
  updateSmsPlatformConfigBodySchema,
  updateSmsTemplateBodySchema,
  updateSchoolConfigBodySchema,
  updateSchoolDirectorBodySchema,
} from './admin.types.js';
import {
  addManualPayment,
  clearAdminCache,
  createSchool,
  deleteTenantSmsTemplate,
  getAdminMetrics,
  getMaintenanceConfig,
  getRevenueMetrics,
  getRevenueSummary,
  getSchoolSmsFeatureStats,
  getSmsFeatureGlobalStats,
  getSmsFeatureGlobalYearStats,
  getSchoolDetails,
  setMidYearFlag,
  getSchoolYearStatus,
  listSchoolCommissionPayments,
  sendSchoolPaymentReminder,
  syncSchoolSmsCommission,
  getSchoolUsers,
  getSmsDashboard,
  getSmsPlatformConfig,
  getTenantStats,
  listAllRecentPayments,
  listSmsPlatformAudit,
  listSchoolPayments,
  listSmsTemplates,
  listSchools,
  listTenants,
  openSchoolYear,
  updateMaintenanceConfig,
  recordSchoolCommissionReceived,
  updateSmsPlatformConfig,
  upsertSmsTemplate,
  updateSchoolConfig,
  updateSchoolDirector,
  updateSchoolSmsFeatureConfig,
} from './admin.service.js';
import { MidyearImportError, type MidyearImportFactory } from '../../shared/import-mapping/midyear.types.js';
import { getRecoveryTenantSchema } from './midyear-target.repository.js';
import { adminAuditOnSend } from '../../shared/middleware/admin-audit.middleware.js';
import { withTenantSchema } from '../../shared/database/db.js';
import {
  authenticateRequest,
  requireRole,
} from '../../shared/middleware/auth.middleware.js';
import {
  attachPublicDb,
  releaseTenantDb,
} from '../../shared/middleware/tenant.middleware.js';
import { getPoolStats } from '../../shared/database/db.js';
import type { Queue } from 'bullmq';
import {
  DeadLetterReplayError,
  replayDeadLetterJob,
  type DeadLetterPayload,
  type ReplayTargetQueue,
} from '../../shared/queue/dead-letter-queue.js';
import { SENSITIVE_ACTION_RATE_LIMIT } from '../../shared/utils/rate-limit.js';

type AdminControllerOptions = {
  deadLetterQueue?: Queue<DeadLetterPayload>;
  /** Files dans lesquelles un job de la DLQ peut être rejoué, par nom réel. */
  replayQueues?: Readonly<Record<string, ReplayTargetQueue>>;
  midyearImportFactory?: MidyearImportFactory;
};

const handleError = (reply: FastifyReply, error: unknown, request?: FastifyRequest): FastifyReply => {
  if (error instanceof AdminModuleError) {
    return reply.code(error.statusCode).send({ error: error.message, code: error.code, statusCode: error.statusCode });
  }
  if (error instanceof ZodError) {
    const dateProblem = dateValidationProblem(error);
    if (dateProblem) return reply.code(400).send(dateProblem);
    return reply.code(400).send({
      error: 'Données invalides : vérifiez les informations saisies.',
      code: 'BAD_REQUEST',
      statusCode: 400,
    });
  }

  const maybePgError = error as {
    code?: string;
    message?: string;
    cause?: { code?: string; message?: string; constraint?: string };
  };
  const pgCode = maybePgError?.code ?? maybePgError?.cause?.code;
  const pgConstraint = maybePgError?.cause?.constraint;

  // Toujours logger côté serveur, avec la cause complète, pour ne plus jamais
  // être aveugle sur une erreur SQL comme celle-ci.
  request?.log.error({ err: error, cause: maybePgError?.cause }, 'Admin request failed');

  if (pgCode === '23505') {
    const fieldLabel =
      pgConstraint === 'users_phone_unique' ? 'Ce numéro de téléphone'
      : pgConstraint === 'users_email_unique' ? 'Cette adresse email'
      : 'Cette valeur';

    return reply.code(409).send({
      error: `${fieldLabel} est déjà utilisé(e) par un autre compte de cette école.`,
      code: 'CONFLICT',
      statusCode: 409,
    });
  }

  const message = error instanceof Error ? error.message : 'Erreur inattendue. Réessayez dans un instant.';

  // Audit F-T4-08 : une erreur SQL (Drizzle « Failed query: … » ou code
  // PostgreSQL) ne doit jamais renvoyer la requête, les noms de schémas ou la
  // structure au client. Le détail reste dans le log serveur ci-dessus.
  if (pgCode || message.startsWith('Failed query')) {
    return reply.code(500).send({
      error: 'Erreur interne. Réessayez dans un instant.',
      code: 'INTERNAL',
      statusCode: 500,
    });
  }

  if (message === 'École introuvable.') {
    return reply.code(404).send({
      error: message,
      code: 'NOT_FOUND',
      statusCode: 404,
    });
  }

  if (
    message === 'Session invalide ou expirée. Reconnectez-vous.' ||
    message === 'Authentification requise. Reconnectez-vous.' ||
    message === 'Authentification requise. Reconnectez-vous.' ||
    message === 'En-tête d’authentification invalide. Reconnectez-vous.'
  ) {
    return reply.code(401).send({
      error: message,
      code: 'UNAUTHORIZED',
      statusCode: 401,
    });
  }

  if (message.includes('Role')) {
    return reply.code(403).send({
      error: message,
      code: 'FORBIDDEN',
      statusCode: 403,
    });
  }

  return reply.code(400).send({
    error: message,
    code: 'BAD_REQUEST',
    statusCode: 400,
  });
};

export default async function adminController(
  app: FastifyInstance,
  options: AdminControllerOptions = {}
): Promise<void> {
  const { deadLetterQueue, replayQueues = {} } = options;
  const buildMidyearImportService: MidyearImportFactory = (db) => {
    if (!options.midyearImportFactory) throw new MidyearImportError('Service de reprise indisponible', 503, 'RECOVERY_UNAVAILABLE');
    return options.midyearImportFactory(db);
  };
  app.addHook('onSend', adminAuditOnSend);
  app.addHook('onResponse', async (request) => {
    await releaseTenantDb(request);
  });

  const preHandlers = [authenticateRequest, requireRole('super_admin'), attachPublicDb];

  const ensurePublicDb = (request: FastifyRequest) => {
    if (!request.db) {
      throw new Error('Public database not initialized');
    }

    return request.db;
  };

  const manualPaymentBodySchema = z.object({
    date: civilDateSchema,
    amount_fcfa: z.coerce.number().int().min(1),
    provider: z.enum(['manual', 'mtn_momo', 'orange_money']).default('manual'),
    reference: z.string().optional(),
    // Audit F2-U5-04b (Q2-U5-2) : la période est OBLIGATOIRE côté API (le web l'exigeait déjà) : un versement sans période
    // comptait dans « encaissé » sans solder aucun mois.
    period_from: civilDateSchema,
    period_to: civilDateSchema,
  }).superRefine(orderedDateRange('period_from', 'period_to'));

  const recentPaymentsQuerySchema = z.object({
    tenantId: z.string().uuid().optional(),
  });

  app.get('/api/v1/admin/tenants', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const query = listTenantsQuerySchema.parse(request.query);
      const result = await listTenants(ensurePublicDb(request), query);
      return reply.send(result);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.get(
    '/api/v1/admin/internal/pool-stats',
    { preHandler: preHandlers },
    async (_request, reply) => {
      return reply.send(getPoolStats());
    }
  );

  app.get(
    '/api/v1/admin/internal/dlq',
    { preHandler: preHandlers },
    async (_request, reply) => {
      if (!deadLetterQueue) {
        return reply.send({ jobs: [], counts: {} });
      }
      const [counts, jobs] = await Promise.all([
        deadLetterQueue.getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed'),
        deadLetterQueue.getJobs(['waiting', 'delayed', 'active', 'failed'], 0, 49, false),
      ]);
      return reply.send({
        counts,
        jobs: jobs.map((j) => ({
          id: j.id,
          name: j.name,
          data: j.data,
          attemptsMade: j.attemptsMade,
          timestamp: j.timestamp,
          failedReason: j.failedReason,
        })),
      });
    }
  );

  app.post(
    '/api/v1/admin/internal/dlq/:jobId/replay',
    { preHandler: preHandlers },
    async (request, reply) => {
      if (!deadLetterQueue) {
        return reply.code(503).send({ error: 'La file des échecs est indisponible.', code: 'DLQ_UNAVAILABLE' });
      }
      const { jobId } = z.object({ jobId: z.string().min(1) }).parse(request.params);
      try {
        const result = await replayDeadLetterJob(deadLetterQueue, jobId, replayQueues);
        return reply.send({ success: true, ...result });
      } catch (error) {
        if (error instanceof DeadLetterReplayError) {
          return reply.code(error.statusCode).send({ error: error.message, code: error.code, statusCode: error.statusCode });
        }
        throw error;
      }
    }
  );

  app.post('/api/v1/admin/schools', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const payload = createSchoolBodySchema.parse(request.body);
      const result = await createSchool(ensurePublicDb(request), payload);
      return reply.code(201).send(result);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.get('/api/v1/admin/schools', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const query = listSchoolsQuerySchema.parse(request.query);
      const result = await listSchools(ensurePublicDb(request), query);
      return reply.send(result);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.get('/api/v1/admin/schools/:tenantId', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
      const result = await getSchoolDetails(ensurePublicDb(request), tenantId);
      return reply.send(result);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  // Audit F-T7-38 : export complet des données d'une école (ZIP de CSV, en flux).
  app.get('/api/v1/admin/schools/:tenantId/export', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
      const { schemaName, subdomain, school } = await loadSchoolForExport(ensurePublicDb(request), tenantId);
      const abort = new AbortController();
      request.raw.on('close', () => {
        if (!reply.raw.writableFinished) abort.abort();
      });
      const archive = streamSchoolExport(school, schemaName, abort.signal);
      const day = new Date().toISOString().slice(0, 10);
      return reply
        .header('content-type', 'application/zip')
        .header('content-disposition', `attachment; filename="ivoiredu-${subdomain}-${day}.zip"`)
        .send(archive);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.get('/api/v1/admin/schools/:tenantId/users', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
      const result = await getSchoolUsers(ensurePublicDb(request), tenantId);
      return reply.send(result);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.patch(
    '/api/v1/admin/schools/:tenantId/users/:userId/director',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId, userId } = schoolUserParamsSchema.parse(request.params);
        const payload = updateSchoolDirectorBodySchema.parse(request.body);
        const director = await updateSchoolDirector(ensurePublicDb(request), tenantId, userId, payload);
        return reply.send({ director });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.patch(
    '/api/v1/admin/schools/:tenantId/config',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const payload = updateSchoolConfigBodySchema.parse(request.body);
        await updateSchoolConfig(ensurePublicDb(request), tenantId, payload);
        return reply.send({ success: true });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  // Plan personnalisé de l'école : montant négocié, périodicité, quotas, mode SMS, commission.
  app.put(
    '/api/v1/admin/schools/:tenantId/plan',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const payload = schoolPlanConfigSchema.parse(request.body);
        const plan = await updateSchoolPlan(ensurePublicDb(request), tenantId, payload, request.user?.userId ?? null);
        return reply.send({ plan });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  // ── Import « prise en main » (Tâche 8b) : moteur générique par mapping ────
  const midyearMappingProfileBodySchema = z.object({
    label: z.string().trim().min(1).max(255).optional(),
    fields: z.array(z.object({
      sourceColumnLabel: z.string().trim().min(1).max(255),
      targetField: z.string().trim().min(1).max(255),
      translations: z.array(z.object({
        sourceValue: z.string().trim().min(1).max(255),
        targetValue: z.string().trim().min(1).max(255),
      }).strict()).default([]),
    }).strict()).min(1),
  }).strict();
  const handleMidyearError = (reply: FastifyReply, error: unknown, request: FastifyRequest) => {
    if (error instanceof MidyearImportError) {
      return reply.code(error.statusCode).send({ error: error.message, code: error.code, statusCode: error.statusCode });
    }
    if (error instanceof ZodError) return handleError(reply, error, request);
    // Mapping writes can contain personal labels or values in PostgreSQL errors.
    request.log.error({ actorUserId: request.user?.userId, code: 'RECOVERY_REQUEST_FAILED' }, 'Recovery request failed');
    return reply.code(500).send({ error: 'La reprise est indisponible. Réessayez après avoir vérifié le fichier.', code: 'RECOVERY_REQUEST_FAILED', statusCode: 500 });
  };
  const midyearFile = async (
    request: FastifyRequest,
    reply: FastifyReply,
    action: 'analyze' | 'preview' | 'confirm',
    routeImportType: string,
  ): Promise<FastifyReply> => {
    try {
      const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
      const importType = z
        .enum(['levels', 'subjects', 'rooms', 'classes', 'students', 'teacher_assignments', 'payments'])
        .parse(routeImportType);
      const query = z.object({
        school_year_id: z.uuid(),
        preview_token: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      }).strict().parse(request.query);
      if (action === 'confirm' && !query.preview_token) {
        throw new MidyearImportError('Prévisualisez avant de confirmer la reprise', 400, 'RECOVERY_PREVIEW_REQUIRED');
      }
      const data = await request.file();
      if (!data) return reply.code(400).send({ error: 'Fichier manquant', code: 'BAD_REQUEST', statusCode: 400 });
      const fileBuffer = await data.toBuffer();

      const targetSchema = await getRecoveryTenantSchema(ensurePublicDb(request), tenantId);

      const result = await withTenantSchema(targetSchema, async (tenantDb) => {
        const service = buildMidyearImportService(tenantDb);
        if (action === 'analyze') return service.analyze(importType, fileBuffer, query.school_year_id);
        if (action === 'preview') return service.preview(importType, fileBuffer, query.school_year_id);
        return service.confirm(importType, fileBuffer, query.school_year_id, query.preview_token!, request.user!.userId);
      });
      return reply.send(result);
    } catch (error) {
      return handleMidyearError(reply, error, request);
    }
  };

  for (const importType of ['levels', 'subjects', 'rooms', 'classes', 'students', 'teacher_assignments', 'payments'] as const) {
    app.get(
      `/api/v1/admin/schools/:tenantId/midyear-import/${importType}/profile`,
      { preHandler: preHandlers },
      async (request, reply) => {
        try {
          const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
          const targetSchema = await getRecoveryTenantSchema(ensurePublicDb(request), tenantId);
          const profile = await withTenantSchema(targetSchema, (tenantDb) =>
            buildMidyearImportService(tenantDb).getProfile(importType)
          );
          return reply.send({ profile });
        } catch (error) {
          return handleMidyearError(reply, error, request);
        }
      },
    );
    app.put(
      `/api/v1/admin/schools/:tenantId/midyear-import/${importType}/profile`,
      { preHandler: preHandlers },
      async (request, reply) => {
        try {
          const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
          const body = midyearMappingProfileBodySchema.parse(request.body);
          const targetSchema = await getRecoveryTenantSchema(ensurePublicDb(request), tenantId);
          const profile = await withTenantSchema(targetSchema, (tenantDb) =>
            buildMidyearImportService(tenantDb).saveProfile({
              importType,
              label: body.label,
              actorUserId: request.user!.userId,
              fields: body.fields.map((field) => ({ ...field, isRequired: true })),
            })
          );
          return reply.send({ profile });
        } catch (error) {
          return handleMidyearError(reply, error, request);
        }
      },
    );
    app.post(
      `/api/v1/admin/schools/:tenantId/midyear-import/${importType}/analyze`,
      { preHandler: preHandlers },
      async (request, reply) => midyearFile(request, reply, 'analyze', importType),
    );
    app.post(
      `/api/v1/admin/schools/:tenantId/midyear-import/${importType}/preview`,
      { preHandler: preHandlers },
      async (request, reply) => midyearFile(request, reply, 'preview', importType),
    );
    app.post(
      `/api/v1/admin/schools/:tenantId/midyear-import/${importType}/confirm`,
      { preHandler: preHandlers },
      async (request, reply) => midyearFile(request, reply, 'confirm', importType),
    );
  }

  app.patch(
    '/api/v1/admin/schools/:tenantId/mid-year-flag',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const body = z.object({ enabled: z.boolean() }).parse(request.body);
        await setMidYearFlag(ensurePublicDb(request), tenantId, body.enabled);
        return reply.send({ success: true });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.get(
    '/api/v1/admin/schools/:tenantId/school-year',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const result = await getSchoolYearStatus(ensurePublicDb(request), tenantId);
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.post(
    '/api/v1/admin/schools/:tenantId/school-year/open',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const payload = openSchoolYearBodySchema.parse(request.body);
        const result = await openSchoolYear(ensurePublicDb(request), tenantId, payload);
        return reply.code(201).send(result);
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.get(
    '/api/v1/admin/payments/recent',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const query = recentPaymentsQuerySchema.parse(request.query ?? {});
        const data = await listAllRecentPayments(ensurePublicDb(request), query.tenantId);
        return reply.send(data);
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.get(
    '/api/v1/admin/schools/:tenantId/payments',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const data = await listSchoolPayments(ensurePublicDb(request), tenantId);
        return reply.send({ items: data });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.post(
    '/api/v1/admin/schools/:tenantId/payments',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const payload = manualPaymentBodySchema.parse(request.body);
        const result = await addManualPayment(ensurePublicDb(request), tenantId, payload, { userId: request.user?.userId ?? null });
        // Rejeu (double clic, relance réseau) : aucun second versement, réponse 200 plutôt que 201.
        return reply.code(result.replayed ? 200 : 201).send({
          success: true,
          replayed: result.replayed,
          ...(result.surplusFcfa > 0 ? { warning: { code: 'PAYMENT_EXCEEDS_PERIOD', surplusFcfa: result.surplusFcfa } } : {}),
        });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.get(
    '/api/v1/admin/schools/:tenantId/sms-feature/payments',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const query = smsFeatureMonthQuerySchema.parse(request.query ?? {});
        const result = await listSchoolCommissionPayments(ensurePublicDb(request), tenantId, query.month);
        return reply.send({ items: result });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.post(
    '/api/v1/admin/schools/:tenantId/payments/reminder',
    { preHandler: preHandlers, config: { rateLimit: SENSITIVE_ACTION_RATE_LIMIT } },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const result = await sendSchoolPaymentReminder(ensurePublicDb(request), tenantId);
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.patch(
    '/api/v1/admin/schools/:tenantId/sms-feature/config',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const body = smsFeatureConfigBodySchema.parse(request.body);
        const result = await updateSchoolSmsFeatureConfig(ensurePublicDb(request), tenantId, body, {
          actorId: request.auth?.sub,
          actorRole: request.auth?.role,
        });
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.patch(
    '/api/v1/admin/schools/:tenantId/sms-features',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const body = smsFeatureConfigBodySchema.parse(request.body);
        const result = await updateSchoolSmsFeatureConfig(ensurePublicDb(request), tenantId, body, {
          actorId: request.auth?.sub,
          actorRole: request.auth?.role,
        });
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.patch(
    '/api/v1/admin/schools/:tenantId/features',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const body = smsFeatureConfigBodySchema.parse(request.body);
        const result = await updateSchoolSmsFeatureConfig(ensurePublicDb(request), tenantId, body, {
          actorId: request.auth?.sub,
          actorRole: request.auth?.role,
        });
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.post(
    '/api/v1/admin/schools/:tenantId/sms-feature/sync-commission',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const query = smsFeatureMonthQuerySchema.parse(request.query ?? {});
        const month = query.month ?? new Date().toISOString().slice(0, 7);
        const result = await syncSchoolSmsCommission(ensurePublicDb(request), tenantId, month, {
          actorId: request.auth?.sub ?? null,
          actorRole: request.auth?.role ?? 'super_admin',
        });
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.post(
    '/api/v1/admin/schools/:tenantId/sms-feature/record-commission-received',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const body = smsFeatureCommissionPaymentBodySchema.parse(request.body ?? {});
        const result = await recordSchoolCommissionReceived(ensurePublicDb(request), tenantId, body, {
          actorId: request.auth?.sub ?? null,
          actorRole: request.auth?.role ?? 'super_admin',
        });
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.get(
    '/api/v1/admin/schools/:tenantId/sms-feature/stats',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const result = await getSchoolSmsFeatureStats(ensurePublicDb(request), tenantId);
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.get(
    '/api/v1/admin/sms-feature/global-stats',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const query = smsGlobalStatsQuerySchema.parse(request.query ?? {});
        if (query.school_year) {
          return reply.send(await getSmsFeatureGlobalYearStats(ensurePublicDb(request), {
            month: query.month,
            schoolYear: query.school_year,
          }));
        }
        const result = await getSmsFeatureGlobalStats(ensurePublicDb(request), query.month);
        return reply.send({ items: result });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.get('/api/v1/admin/metrics', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const query = consoleSchoolYearQuerySchema.parse(request.query ?? {});
      const result = await getAdminMetrics(ensurePublicDb(request), { schoolYear: query.school_year });
      return reply.send(result);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.get('/api/v1/admin/metrics/revenue', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const result = await getRevenueMetrics(ensurePublicDb(request));
      return reply.send(result);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });



  app.get('/api/v1/admin/sms/dashboard', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const result = await getSmsDashboard(ensurePublicDb(request));
      return reply.send(result);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.get('/api/v1/admin/sms/platform-config', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const result = await getSmsPlatformConfig(ensurePublicDb(request));
      return reply.send(result);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.patch('/api/v1/admin/sms/platform-config', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const payload = updateSmsPlatformConfigBodySchema.parse(request.body);
      await updateSmsPlatformConfig(ensurePublicDb(request), payload, request.auth?.sub);
      return reply.send({ success: true });
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.get('/api/v1/admin/sms/platform-audit', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const query = smsPlatformAuditQuerySchema.parse(request.query);
      const items = await listSmsPlatformAudit(ensurePublicDb(request), query.limit);
      return reply.send({ items });
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.get('/api/v1/admin/sms/templates', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const templates = await listSmsTemplates(ensurePublicDb(request));
      return reply.send({ items: templates });
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.put(
    '/api/v1/admin/sms/templates/:type',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const type = smsTemplateTypeSchema.parse((request.params as { type?: string })?.type);
        const body = updateSmsTemplateBodySchema.parse(request.body);
        await upsertSmsTemplate(ensurePublicDb(request), {
          tenantId: null,
          type,
          body,
          adminId: request.auth?.sub,
        });
        return reply.send({ success: true });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.get(
    '/api/v1/admin/sms/templates/:tenantId',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
        const templates = await listSmsTemplates(ensurePublicDb(request), tenantId);
        return reply.send({ items: templates });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.put(
    '/api/v1/admin/sms/templates/:tenantId/:type',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse({ tenantId: (request.params as { tenantId?: string }).tenantId });
        const type = smsTemplateTypeSchema.parse((request.params as { type?: string }).type);
        const body = updateSmsTemplateBodySchema.parse(request.body);
        await upsertSmsTemplate(ensurePublicDb(request), {
          tenantId,
          type,
          body,
          adminId: request.auth?.sub,
        });
        return reply.send({ success: true });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.delete(
    '/api/v1/admin/sms/templates/:tenantId/:type',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { tenantId } = schoolTenantIdParamsSchema.parse({ tenantId: (request.params as { tenantId?: string }).tenantId });
        const type = smsTemplateTypeSchema.parse((request.params as { type?: string }).type);
        await deleteTenantSmsTemplate(ensurePublicDb(request), tenantId, type);
        return reply.send({ success: true });
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );

  app.get('/api/v1/admin/maintenance', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const config = await getMaintenanceConfig(ensurePublicDb(request));
      return reply.send(config);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.patch('/api/v1/admin/maintenance', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const payload = maintenanceConfigSchema.parse(request.body);
      await updateMaintenanceConfig(ensurePublicDb(request), payload);
      return reply.send({ success: true });
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.delete('/api/v1/admin/cache', { preHandler: preHandlers }, async (request, reply) => {
    try {
      await clearAdminCache();
      return reply.send({ success: true });
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.get('/api/v1/admin/revenue/summary', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const query = consoleSchoolYearQuerySchema.parse(request.query ?? {});
      const result = await getRevenueSummary(ensurePublicDb(request), { schoolYear: query.school_year });
      return reply.send(result);
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  // Années plateforme proposées par la console (Revenus écoles, Revenus SMS, tableau de bord).
  app.get('/api/v1/admin/school-years', { preHandler: preHandlers }, async (request, reply) => {
    try {
      return reply.send(await listConsoleSchoolYears(ensurePublicDb(request)));
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  // Fiche école > Facturation : années de l'école et récapitulatif d'une année.
  app.get('/api/v1/admin/schools/:tenantId/billing/years', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
      return reply.send(await getSchoolBillingYears(ensurePublicDb(request), tenantId));
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.get('/api/v1/admin/schools/:tenantId/billing', { preHandler: preHandlers }, async (request, reply) => {
    try {
      const { tenantId } = schoolTenantIdParamsSchema.parse(request.params);
      const query = schoolBillingYearQuerySchema.parse(request.query ?? {});
      return reply.send(await getSchoolBillingYear(ensurePublicDb(request), tenantId, query.year));
    } catch (error) {
      return handleError(reply, error, request);
    }
  });

  app.get(
    '/api/v1/admin/tenants/:id/stats',
    { preHandler: preHandlers },
    async (request, reply) => {
      try {
        const { id } = tenantParamsSchema.parse(request.params);
        const result = await getTenantStats(ensurePublicDb(request), id);
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error, request);
      }
    }
  );
}
