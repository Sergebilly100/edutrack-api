import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';

import { withTenantSchema } from '../../shared/database/db.js';
import { checkStudentAccess, ParentAccessError, requireParent } from '../../shared/middleware/auth.middleware.js';
import { buildParentFeedService } from './parent-feed.service.js';

/** Notifications parents : préférences (Compte) et lecture automatique à l'ouverture d'un écran. */

const preferencesBodySchema = z.object({
  evaluations: z.boolean(),
  grades: z.boolean(),
  lessonLog: z.boolean(),
});

const readTargetBodySchema = z.object({
  studentId: z.string().uuid(),
  target: z.enum(['grades', 'lesson_log']),
});

const handleError = (request: FastifyRequest, reply: FastifyReply, error: unknown): FastifyReply => {
  if (error instanceof ZodError) {
    return reply.code(400).send({ error: 'Requête invalide', code: 'VALIDATION_ERROR', statusCode: 400, details: error.issues });
  }
  if (error instanceof ParentAccessError) {
    return reply.code(error.statusCode).send({ error: error.message, code: error.code, statusCode: error.statusCode });
  }
  request.log.error({ err: error }, '[parent-feed] Unexpected error');
  return reply.code(500).send({ error: 'Erreur interne', code: 'INTERNAL_ERROR', statusCode: 500 });
};

export default async function parentFeedController(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/parent/notification-preferences', { preHandler: requireParent }, async (request, reply) => {
    try {
      const preferences = await withTenantSchema(request.claims!.schemaName, (tenantDb) =>
        buildParentFeedService(tenantDb).getPreferences(request.parentId!));
      return reply.send(preferences);
    } catch (error) { return handleError(request, reply, error); }
  });

  app.put('/api/v1/parent/notification-preferences', { preHandler: requireParent }, async (request, reply) => {
    try {
      const body = preferencesBodySchema.parse(request.body ?? {});
      const preferences = await withTenantSchema(request.claims!.schemaName, (tenantDb) =>
        buildParentFeedService(tenantDb).updatePreferences(request.parentId!, body));
      return reply.send(preferences);
    } catch (error) { return handleError(request, reply, error); }
  });

  app.post('/api/v1/parent/notifications/read-target', { preHandler: requireParent }, async (request, reply) => {
    try {
      const body = readTargetBodySchema.parse(request.body ?? {});
      checkStudentAccess(request, body.studentId);
      const result = await withTenantSchema(request.claims!.schemaName, (tenantDb) =>
        buildParentFeedService(tenantDb).markReadByTarget(request.parentId!, body.studentId, body.target));
      return reply.send(result);
    } catch (error) { return handleError(request, reply, error); }
  });
}
