import { dateValidationProblem } from '../../shared/utils/date-validation.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

import { withTenantSchema } from '../../shared/database/db.js';
import { requireDirectorOrSecretary, requireStaffPermission } from '../../shared/middleware/auth.middleware.js';

import { redactPilotageByPermissions, redactStatsByPermissions } from './dashboard.permissions.js';
import { buildDashboardService } from './dashboard.service.js';
import { dashboardPilotageQuerySchema, dashboardStatsQuerySchema } from './dashboard.types.js';

const handleError = (
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply => {
  if (error instanceof ZodError) {
    const dateProblem = dateValidationProblem(error);
    if (dateProblem) return reply.code(400).send(dateProblem);
    return reply.code(400).send({
      error: 'Données invalides : vérifiez les informations saisies.',
      code: 'BAD_REQUEST',
      statusCode: 400,
    });
  }

  request.log.error(
    { err: error instanceof Error ? error.message : 'unknown error' },
    '[dashboard] unhandled error'
  );

  return reply.code(500).send({
    error: 'Erreur interne. Réessayez dans un instant.',
    code: 'INTERNAL_ERROR',
    statusCode: 500,
  });
};

export default async function dashboardController(app: FastifyInstance): Promise<void> {
  /**
   * GET /api/v1/dashboard/stats
   * Retourne les 4 KPI cards du dashboard : présence profs, présence élèves, salaires, abonnements.
   * Accessible au directeur ET au staff ; chaque bloc n'est renvoyé que si le compte a la permission de son domaine
   * (salaires, abonnements, présences) : voir `redactStatsByPermissions`.
   */
  app.get(
    '/api/v1/dashboard/stats',
    { preHandler: requireDirectorOrSecretary },
    async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = dashboardStatsQuerySchema.parse(request.query ?? {});

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildDashboardService(tenantDb);
        return service.getStats(query.date, query.month);
      });

      // Aucun chiffre sans la permission du domaine (audit F2-U1-01) ; le directeur a toutes les permissions effectives.
      const permissions = request.permissions;
      return reply.code(200).send(redactStatsByPermissions(result, (permission) => permissions?.has(permission) === true));
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.get(
    '/api/v1/dashboard/pilotage',
    { preHandler: requireDirectorOrSecretary },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const query = dashboardPilotageQuerySchema.parse(request.query ?? {});
        const result = await withTenantSchema(claims.schemaName, (tenantDb) =>
          buildDashboardService(tenantDb).getPilotageOverview(query.schoolYearId, query.gradingPeriodId)
        );
        const permissions = request.permissions;
        return reply
          .code(200)
          .send(redactPilotageByPermissions(result, (permission) => permissions?.has(permission) ?? false));
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/dashboard/progression',
    { preHandler: requireStaffPermission('dashboard.progression.consulter') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const query = dashboardPilotageQuerySchema.parse(request.query ?? {});
        const result = await withTenantSchema(claims.schemaName, (tenantDb) =>
          buildDashboardService(tenantDb).getProgression(claims.schemaName, query.schoolYearId, query.gradingPeriodId)
        );
        return reply.code(200).send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );
}
