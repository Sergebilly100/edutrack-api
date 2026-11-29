import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';

import { withTenantSchema } from '../../shared/database/db.js';
import { authenticateRequest } from '../../shared/middleware/auth.middleware.js';
import type { PermissionKey } from '../../shared/types/index.js';
import { ACTION_TYPE_PERMISSIONS, buildDashboardActionsService, DIRECTOR_ONLY_ACTION_TYPES } from './dashboard-actions.service.js';
import { refreshDashboardActionsForSchema } from './dashboard-actions.worker.js';

const forbidden = (reply: FastifyReply, message: string): FastifyReply =>
  reply.code(403).send({ error: message, code: 'FORBIDDEN', statusCode: 403 });

const requireAnyPermission =
  (permissions: readonly PermissionKey[]) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
    await authenticateRequest(request, reply);
    if (reply.sent) return;
    if (!permissions.some((permission) => request.permissions?.has(permission))) {
      // Audit F2-U9-01 : `return` de la réponse pour arrêter la chaîne sous un onSend asynchrone.
      return forbidden(reply, `Autorisation requise : ${permissions.join(' ou ')}.`);
    }
  };

const handleError = (
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply => {
  if (error instanceof ZodError) {
    return reply.code(400).send({
      error: 'Requête invalide : vérifiez les informations saisies.',
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      details: error.issues,
    });
  }
  request.log.error({ err: error }, '[dashboard-actions] Unexpected error');
  return reply.code(500).send({ error: 'Erreur interne. Réessayez dans un instant.', code: 'INTERNAL_ERROR', statusCode: 500 });
};

/** Audit F2-U1-06 : une action n'est servie qu'à un compte ayant un droit de son domaine. */
const canSeeActionType = (type: string, permissions: ReadonlySet<PermissionKey> | undefined): boolean => {
  const required = ACTION_TYPE_PERMISSIONS[type];
  return !required || required.some((permission) => permissions?.has(permission));
};

const freshQuerySchema = z.object({ fresh: z.enum(['1']).optional() });
const resolveParamsSchema = z.object({ id: z.string().uuid() });

export default async function dashboardActionsController(app: FastifyInstance): Promise<void> {
  // Contenu mixte (assiduité, salaires, validations, finances) : l'accès est
  // ouvert aux mêmes permissions que les cartes affichées.
  app.get(
    '/api/v1/dashboard/action-items',
    { preHandler: requireAnyPermission(['attendance.view', 'students.view', 'teachers.view', 'payments.view', 'validations.view']) },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        // Recalcul à la lecture : un échec n'empêche pas de servir la dernière liste connue.
        // `fresh=1` : demandé par l'interface juste après une action de l'utilisateur (pastilles à jour sans attendre).
        const { fresh } = freshQuerySchema.parse(request.query ?? {});
        await refreshDashboardActionsForSchema(claims.schemaName, { force: fresh === '1' }).catch((error) =>
          request.log.warn({ err: error }, '[dashboard-actions] refresh on read failed'));
        const items = await withTenantSchema(claims.schemaName, async (tenantDb) =>
          buildDashboardActionsService(tenantDb).listOpen()
        );
        // Configuration et décisions de conduite : visibles uniquement du directeur.
        const visible = request.claims?.role === 'director'
          ? items
          : items.filter((item) => !DIRECTOR_ONLY_ACTION_TYPES.includes(item.type)
            && canSeeActionType(item.type, request.permissions));
        return reply.send({ items: visible });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/dashboard/action-items/:id/resolve',
    { preHandler: requireAnyPermission(['attendance.view', 'students.view', 'teachers.view', 'payments.view', 'validations.view']) },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = resolveParamsSchema.parse(request.params ?? {});
        const resolved = await withTenantSchema(claims.schemaName, async (tenantDb) =>
          buildDashboardActionsService(tenantDb).resolve(params.id, request.user!.userId, {
            isDirector: claims.role === 'director',
          })
        );
        return reply.send({ resolved });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );
}
