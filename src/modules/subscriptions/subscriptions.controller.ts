import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import { civilMonthSchema, dateValidationProblem } from '../../shared/utils/date-validation.js';

import { withTenantSchema } from '../../shared/database/db.js';
import {
  authenticateRequest,
  requireDirectorOrSecretary,
  requirePermission,
} from '../../shared/middleware/auth.middleware.js';
import type { PdfExportQueueHandle } from '../billing/billing.queue.js';
import type { Queue } from 'bullmq';
import type { NotificationJobData } from '../notifications/notifications.queue.js';
import { ParentAccountsRepository } from '../parents/parent-accounts.repository.js';
import {
  ParentAccountsModuleError,
  ParentAccountsService,
} from '../parents/parent-accounts.service.js';
import { SubscriptionsRepository, SubscriptionWriteConflict } from './subscriptions.repository.js';
import { SubscriptionsModuleError, SubscriptionsService } from './subscriptions.service.js';
import {
  cancelSubscriptionBodySchema,
  cancelSubscriptionParamsSchema,
  createParentSubscriptionBodySchema,
  enrolledParentsQuerySchema,
  listParentsQuerySchema,
  parentIdParamsSchema,
  resetPasswordParamsSchema,
  resetParentAccessBodySchema,
  parentAccessStatusParamsSchema,
  revenuePaymentsQuerySchema,
  revenueHistoryQuerySchema,
  revenueSummaryQuerySchema,
  sendParentAccessBodySchema,
  renewParentSubscriptionBodySchema,
  updateParentContactBodySchema,
  subscriptionClassesQuerySchema,
  subscriptionClassStudentsQuerySchema,
  parentAlertSettingsBodySchema,
  updateSmsPriceBodySchema,
} from './subscriptions.types.js';
import { SENSITIVE_ACTION_RATE_LIMIT } from '../../shared/utils/rate-limit.js';

const handleError = (request: FastifyRequest, reply: FastifyReply, error: unknown): FastifyReply => {
  if (error instanceof ZodError) {
    const dateProblem = dateValidationProblem(error);
    if (dateProblem) return reply.code(400).send(dateProblem);
    return reply.code(400).send({
      error: 'Données invalides : vérifiez les informations saisies.',
      code: 'BAD_REQUEST',
      statusCode: 400,
    });
  }
  if (error instanceof SubscriptionsModuleError) {
    return reply.code(error.statusCode).send({
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    });
  }
  // Audit F-T7-22 / F-T7-24 : renouvellement déjà fait, période déjà couverte.
  if (error instanceof SubscriptionWriteConflict) {
    return reply.code(409).send({
      error: error.message,
      code: error.code,
      statusCode: 409,
    });
  }
  if (error instanceof ParentAccountsModuleError) {
    return reply.code(error.statusCode).send({
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    });
  }
  request.log.error(
    { err: error instanceof Error ? error.message : 'unknown error' },
    '[subscriptions] unhandled error'
  );
  return reply.code(500).send({
    error: 'Erreur interne. Réessayez dans un instant.',
    code: 'INTERNAL_ERROR',
    statusCode: 500,
  });
};

const revenueExportBodySchema = z
  .object({
    periodFrom: civilMonthSchema,
    periodTo: civilMonthSchema,
    /** Option d'export « Ajouter le visa du chef de l'établissement ». */
    includeChiefBox: z.boolean().optional(),
  })
  .refine((value) => value.periodFrom <= value.periodTo, {
    message: 'La date de fin doit être postérieure ou égale à la date de début.',
    path: ['periodFrom'],
  });

const requireParentAccessDispatchPermission = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> => {
  await authenticateRequest(request, reply);
  if (reply.sent) return;

  const permissions = request.permissions;
  if (
    permissions?.has('import.students') ||
    permissions?.has('students.edit') ||
    permissions?.has('subscriptions.password.reset')
  ) {
    return;
  }

  reply.code(403).send({
    error: 'Vous n’avez pas l’autorisation d’envoyer les accès parents.',
    code: 'FORBIDDEN',
    statusCode: 403,
  });
};

export default async function subscriptionsController(
  app: FastifyInstance,
  options: {
    pdfQueue?: PdfExportQueueHandle;
    smsQueue?: Queue<NotificationJobData>;
  } = {}
): Promise<void> {
  app.get(
    '/api/v1/settings/sms-price',
    { preHandler: requireDirectorOrSecretary },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.getSchoolSmsFeatureSettings(claims.schemaName);
        });
        // Audit F2-U1-06 : le taux de commission de la plateforme est un chiffre de revenus ; les autres réglages servent
        // aux écrans de pointage et d'inscription de tout le personnel. Sans droit sur les revenus des abonnements : 0.
        const canSeeRevenue = request.permissions?.has('subscriptions.revenue') === true || request.permissions?.has('subscriptions.view') === true;
        return reply.send(canSeeRevenue ? result : { ...result, commission_pct: 0 });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.patch(
    '/api/v1/settings/sms-price',
    { preHandler: requirePermission('settings.school') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = updateSmsPriceBodySchema.parse(request.body ?? {});
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.updateSchoolSmsUnitPrice({
            schemaName: claims.schemaName,
            smsUnitPriceFcfa: body.sms_unit_price_fcfa,
            actor: { userId: request.user!.userId, role: claims.role },
          });
        });
        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.patch(
    '/api/v1/settings/parent-alerts',
    { preHandler: requirePermission('settings.school') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = parentAlertSettingsBodySchema.parse(request.body ?? {});
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.updateParentAlertSettings({
            schemaName: claims.schemaName,
            smsUnitPriceFcfa: body.sms_unit_price_fcfa,
            mandatoryAtEnrollment: body.mandatory_at_enrollment,
            imposedDurationMonths: body.imposed_duration_months,
            showOnSchoolReceipt: body.show_on_school_receipt,
            actor: { userId: request.user!.userId, role: claims.role },
          });
        });
        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/classes',
    { preHandler: requirePermission('subscriptions.view') },
    async (request, reply) => {
      try {
        const query = subscriptionClassesQuerySchema.parse(request.query ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.listSubscriptionClasses({ search: query.search });
        });
        return reply.send({ data: result });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/creators',
    { preHandler: requirePermission('subscriptions.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.listCreators();
        });
        return reply.send({ data: result });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/students',
    { preHandler: requirePermission('subscriptions.view') },
    async (request, reply) => {
      try {
        const query = subscriptionClassStudentsQuerySchema.parse(request.query ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.listSubscriptionStudentsByClass({
            classId: query.class_id,
            page: query.page,
            limit: query.limit,
            search: query.search,
          });
        });
        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/availability',
    { preHandler: requirePermission('subscriptions.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) =>
          new SubscriptionsService(new SubscriptionsRepository(tenantDb)).getAvailability());
        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/enrolled-parents',
    { preHandler: requirePermission('subscriptions.view') },
    async (request, reply) => {
      try {
        const query = enrolledParentsQuerySchema.parse(request.query ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) =>
          new SubscriptionsService(new SubscriptionsRepository(tenantDb)).listEnrolledParents(query));
        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/parents',
    { preHandler: requirePermission('subscriptions.view') },
    async (request, reply) => {
      try {
        const query = listParentsQuerySchema.parse(request.query ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.listParents(claims.schemaName, query);
        });
        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/subscriptions/parents',
    { preHandler: requirePermission('subscriptions.create') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = createParentSubscriptionBodySchema.parse(request.body ?? {});
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.createParentSubscription({
            schemaName: claims.schemaName,
            actorUserId: claims.sub,
            payload: body,
          });
        });
        return reply.code(201).send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/subscriptions/parents/access/send',
    { preHandler: requireParentAccessDispatchPermission, config: { rateLimit: SENSITIVE_ACTION_RATE_LIMIT } },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = sendParentAccessBodySchema.parse(request.body ?? {});
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new ParentAccountsService(
            new ParentAccountsRepository(tenantDb),
            { smsQueue: options.smsQueue }
          );
          return service.sendPendingAccess({
            schemaName: claims.schemaName,
            parentIds: body.parent_ids,
            actorUserId: claims.sub,
          });
        });
        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/parents/:parentId',
    { preHandler: requirePermission('subscriptions.view') },
    async (request, reply) => {
      try {
        const { parentId } = parentIdParamsSchema.parse(request.params ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.getParentDetails(parentId);
        });
        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/subscriptions/parents/:parentId/renew',
    { preHandler: requirePermission('subscriptions.renew') },
    async (request, reply) => {
      try {
        const { parentId } = parentIdParamsSchema.parse(request.params ?? {});
        const body = renewParentSubscriptionBodySchema.parse(request.body ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.renewParentSubscription({
            parentId,
            actorUserId: claims.sub,
            payload: body,
            schemaName: claims.schemaName,
          });
        });
        return reply.code(201).send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.patch(
    '/api/v1/subscriptions/parents/:parentId/contact',
    { preHandler: requirePermission('subscriptions.edit') },
    async (request, reply) => {
      try {
        const { parentId } = parentIdParamsSchema.parse(request.params ?? {});
        const body = updateParentContactBodySchema.parse(request.body ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.updateParentContact({
            parentId,
            actorUserId: claims.sub,
            actorRole: claims.role,
            schemaName: claims.schemaName,
            payload: body,
          });
        });
        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.patch(
    '/api/v1/subscriptions/parents/:parentId/subscription/:subscriptionId/cancel',
    { preHandler: requirePermission('subscriptions.cancel') },
    async (request, reply) => {
      try {
        const { parentId, subscriptionId } = cancelSubscriptionParamsSchema.parse(request.params ?? {});
        const body = cancelSubscriptionBodySchema.parse(request.body ?? {});
        const claims = request.claims!;
        await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          await service.cancelSubscription({
            subscriptionId,
            parentId,
            actorUserId: claims.sub,
            actorRole: claims.role,
            schemaName: claims.schemaName,
            reason: body.reason,
          });
        });
        return reply.send({ success: true });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/subscriptions/parents/:parentId/reset-password',
    { preHandler: requirePermission('subscriptions.password.reset'), config: { rateLimit: SENSITIVE_ACTION_RATE_LIMIT } },
    async (request, reply) => {
      try {
        const { parentId } = resetPasswordParamsSchema.parse(request.params ?? {});
        const body = resetParentAccessBodySchema.parse(request.body ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new ParentAccountsService(new ParentAccountsRepository(tenantDb), { smsQueue: options.smsQueue });
          return service.resetAccess({
            schemaName: claims.schemaName, parentId, actorUserId: claims.sub,
            channels: body.channels, manualOnly: body.manual_only,
          });
        });
        return reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache').send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/parents/:parentId/access/:rotationId/status',
    { preHandler: requirePermission('subscriptions.password.reset') },
    async (request, reply) => {
      try {
        const { parentId, rotationId } = parentAccessStatusParamsSchema.parse(request.params ?? {});
        const claims = request.claims!;
        const channels = await withTenantSchema(claims.schemaName, (tenantDb) =>
          new ParentAccountsService(new ParentAccountsRepository(tenantDb)).getRotationStatuses(parentId, rotationId)
        );
        return reply.send({ channels });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/revenue/summary',
    { preHandler: requirePermission('subscriptions.revenue') },
    async (request, reply) => {
      try {
        const query = revenueSummaryQuerySchema.parse(request.query ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.revenueSummary(claims.schemaName, query.month);
        });
        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/revenue/history',
    { preHandler: requirePermission('subscriptions.revenue') },
    async (request, reply) => {
      try {
        const query = revenueHistoryQuerySchema.parse(request.query ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.revenueHistory(claims.schemaName, query.months);
        });
        return reply.send({ months: result });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/revenue/payments',
    { preHandler: requirePermission('subscriptions.revenue') },
    async (request, reply) => {
      try {
        const query = revenuePaymentsQuerySchema.parse(request.query ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.revenuePayments(claims.schemaName, query.month);
        });
        return reply.send({ data: result });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/revenue/subscriptions',
    { preHandler: requirePermission('subscriptions.revenue') },
    async (request, reply) => {
      try {
        const query = revenuePaymentsQuerySchema.parse(request.query ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.revenueSubscriptionDetails(claims.schemaName, query.month);
        });
        return reply.send({ data: result });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/subscriptions/revenue/commission/overdue-alerts',
    { preHandler: requirePermission('subscriptions.revenue') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = new SubscriptionsService(new SubscriptionsRepository(tenantDb));
          return service.commissionOverdueAlerts(claims.schemaName);
        });
        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  // Bilan des reversements (PDF asynchrone via la queue d'export).
  // Remplace l'ancienne impression HTML navigateur.
  app.post(
    '/api/v1/subscriptions/revenue/export',
    { preHandler: requirePermission('subscriptions.revenue') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = revenueExportBodySchema.parse(request.body ?? {});

        if (!options.pdfQueue) {
          return reply.code(503).send({
            error: 'Le service d’export est indisponible. Réessayez plus tard.',
            code: 'EXPORT_QUEUE_UNAVAILABLE',
            statusCode: 503,
          });
        }

        const job = await options.pdfQueue.add(
          'revenue-export',
          {
            type: 'revenue-export',
            schemaName: claims.schemaName,
            periodFrom: body.periodFrom,
            periodTo: body.periodTo,
            includeChiefBox: body.includeChiefBox,
          },
          { removeOnComplete: 100, removeOnFail: 100 }
        );

        return reply.send({ jobId: job.id });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

}
