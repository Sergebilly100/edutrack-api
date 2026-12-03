import { dateValidationProblem } from '../../shared/utils/date-validation.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

import { withTenantSchema } from '../../shared/database/db.js';
import { exportDisabledBody, isDataExportAllowed } from '../../shared/export/data-export-guard.js';
import { XLSX_CONTENT_TYPE } from '../../shared/export/xlsx-safe.js';
import { authenticateRequest, requirePermission } from '../../shared/middleware/auth.middleware.js';
import type { PermissionKey } from '../../shared/types/index.js';
import type { PdfExportQueueHandle } from '../billing/billing.queue.js';

import { buildTeachersService, TeachersModuleError } from './teachers.service.js';
import {
  createTeacherBodySchema,
  teacherAttendanceStatsQuerySchema,
  teacherParamsSchema,
  teacherStatsQuerySchema,
  teacherTeachingOptionsQuerySchema,
  teachersExportQuerySchema,
  teachersListQuerySchema,
  updateTeacherBodySchema,
  type CreateTeacherInput,
} from './teachers.types.js';
import { SENSITIVE_ACTION_RATE_LIMIT } from '../../shared/utils/rate-limit.js';

const handleError = (request: { log: { error: (obj: Record<string, unknown>, msg?: string) => void } }, reply: FastifyReply, error: unknown): FastifyReply => {
  if (error instanceof ZodError) {
    const dateProblem = dateValidationProblem(error);
    if (dateProblem) return reply.code(400).send(dateProblem);
    return reply.code(400).send({
      error: 'Données invalides : vérifiez les informations saisies.',
      code: 'BAD_REQUEST',
      statusCode: 400,
    });
  }

  if (error instanceof TeachersModuleError) {
    if (error.statusCode >= 500) {
      request.log.error({ err: error, code: error.code }, error.message);
    }
    return reply.code(error.statusCode).send({
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    });
  }

  request.log.error({ err: error }, 'Unexpected error in teachers module');
  return reply.code(500).send({
    error: 'Erreur inattendue. Réessayez dans un instant.',
    code: 'INTERNAL_SERVER_ERROR',
    statusCode: 500,
  });
};

const toCreateInput = (payload: unknown): CreateTeacherInput => {
  const parsed = createTeacherBodySchema.parse(payload);

  if ('name' in parsed) {
    const chunks = parsed.name.trim().split(/\s+/);
    const firstName = chunks[0] ?? 'Prof';
    const lastName = chunks.slice(1).join(' ') || 'Sans nom';

    return {
      name: parsed.name.trim(),
      first_name: firstName,
      last_name: lastName,
      matricule: null,
      birth_date: null,
      sex: null,
      nationality: null,
      birth_place: null,
      phone: null,
      email: null,
      type: parsed.type,
      subjects: parsed.subjects,
      hourly_rate: null,
      monthly_salary: null,
    };
  }

  return {
    ...parsed,
    name: `${parsed.first_name} ${parsed.last_name}`.trim(),
  };
};

const requireAnyPermission = (permissions: readonly PermissionKey[]) => async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
  await authenticateRequest(request, reply);
  if (reply.sent) {
    return;
  }

  if (permissions.some((permission) => request.permissions?.has(permission))) {
    return;
  }

  return reply.code(403).send({
    error: `Autorisation requise : ${permissions.join(' ou ')}.`,
    code: 'FORBIDDEN',
    statusCode: 403,
  });
};

const requireTeacherPasswordReset = requireAnyPermission(['teachers.password.reset', 'teachers.edit']);
const requireTeacherAttendanceAnalysis = requireAnyPermission(['teachers.attendance.view', 'attendance.view']);

export default async function teachersController(
  app: FastifyInstance,
  options: { pdfQueue?: PdfExportQueueHandle } = {}
): Promise<void> {
  // ─── GET /api/v1/teachers ─────────────────────────────────────────────────
  app.get('/api/v1/teachers', { preHandler: requirePermission('teachers.view') }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = teachersListQuerySchema.parse(request.query ?? {});
      const rawQuery = (request.query ?? {}) as Record<string, unknown>;
      const returnArrayOnly = rawQuery.page === undefined && rawQuery.limit === undefined;

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildTeachersService(tenantDb);
        return service.listTeachers(query);
      });

      if (returnArrayOnly && !Array.isArray(result)) {
        return reply.send(result.data);
      }

      return reply.send(result);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // ─── GET /api/v1/teachers/export ──────────────────────────────────────────
  // Export Excel : permission teachers.view ET réglage de l'école can_export_data.
  app.get('/api/v1/teachers/export', { preHandler: requirePermission('teachers.view') }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = teachersExportQuerySchema.parse(request.query ?? {});
      if (!(await isDataExportAllowed(claims.schemaName))) {
        return reply.code(403).send(exportDisabledBody);
      }
      const file = await withTenantSchema(claims.schemaName, async (tenantDb) =>
        buildTeachersService(tenantDb).exportTeachers(query));
      reply.header('Content-Type', XLSX_CONTENT_TYPE);
      reply.header('Content-Disposition', `attachment; filename="${file.fileName}"`);
      return reply.send(file.buffer);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // ─── GET /api/v1/teachers/attendance-stats ───────────────────────────────
  app.get('/api/v1/teachers/attendance-stats', { preHandler: requireTeacherAttendanceAnalysis }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = teacherAttendanceStatsQuerySchema.parse(request.query ?? {});

      const stats = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildTeachersService(tenantDb);
        return service.getAttendanceStats(query);
      });

      return reply.send(stats);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // ─── GET /api/v1/teachers/teaching-options ────────────────────────────────
  // Options fiables pour les filtres d'analyse : matières/classes réellement
  // couvertes par l'emploi du temps sur la plage sélectionnée.
  app.get('/api/v1/teachers/teaching-options', { preHandler: requireTeacherAttendanceAnalysis }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = teacherTeachingOptionsQuerySchema.parse(request.query ?? {});

      const options = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildTeachersService(tenantDb);
        return service.getTeachingOptions(query);
      });

      return reply.send(options);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // ─── GET /api/v1/teachers/attendance-stats/export ─────────────────────────
  // Bilan de présence des professeurs (PDF asynchrone via la queue d'export).
  // Remplace l'ancien export CSV navigateur.
  app.get(
    '/api/v1/teachers/attendance-stats/export',
    { preHandler: requireTeacherAttendanceAnalysis },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const query = teacherAttendanceStatsQuerySchema.parse(request.query ?? {});

        if (!options.pdfQueue) {
          return reply.code(503).send({
            error: 'Le service d’export est indisponible. Réessayez plus tard.',
            code: 'EXPORT_QUEUE_UNAVAILABLE',
            statusCode: 503,
          });
        }

        const job = await options.pdfQueue.add(
          'teacher-attendance-export',
          {
            type: 'teacher-attendance-export',
            schemaName: claims.schemaName,
            from: query.from,
            to: query.to,
            subject: query.subject,
            classId: query.class_id,
            teacherId: query.teacher_id,
            statusFilter: query.status_filter,
          },
          { removeOnComplete: 100, removeOnFail: 100 }
        );

        return reply.send({ jobId: job.id });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  // ─── GET /api/v1/teachers/:id ─────────────────────────────────────────────
  // Route dédiée - retourne le prof même s'il est bloqué ou inactif.
  // Évite le pagination-scan côté frontend et le TEACHER_NOT_FOUND spurieux
  // qui déclenchait le toast d'erreur après un blocage réussi.
  app.get('/api/v1/teachers/:id', { preHandler: requirePermission('teachers.view') }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const params = teacherParamsSchema.parse(request.params ?? {});

      const teacher = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildTeachersService(tenantDb);
        return service.getTeacherById(params.id);
      });

      return reply.send(teacher);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // ─── POST /api/v1/teachers ────────────────────────────────────────────────
  app.post('/api/v1/teachers', { preHandler: requirePermission('teachers.create') }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const input = toCreateInput(request.body ?? {});

      const created = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildTeachersService(tenantDb);
        return service.createTeacher(input, { schemaName: claims.schemaName });
      });

      return reply.code(201).send(created);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // ─── PUT /api/v1/teachers/:id ─────────────────────────────────────────────
  // Audit F2-U1-03 : l'écran propose Bloquer/Débloquer avec `teachers.block` mais l'API n'exigeait que `teachers.edit`
  // (un poste « bloquer seul » recevait 403, un poste « modifier » sans `teachers.block` bloquait par l'API). Le blocage
  // (`is_blocked`, `blocked_reason`) exige `teachers.block` ; tout autre champ exige `teachers.edit`.
  app.put('/api/v1/teachers/:id', { preHandler: requireAnyPermission(['teachers.edit', 'teachers.block']) }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const params = teacherParamsSchema.parse(request.params ?? {});
      // Droits contrôlés sur le corps BRUT, avant la validation : une requête invalide ne doit pas révéler son erreur de
      // forme à un compte qui n'a pas le droit. Un corps vide ou sans champ de blocage exige `teachers.edit`.
      const rawKeys = Object.keys((request.body ?? {}) as Record<string, unknown>);
      const touchesBlock = rawKeys.some((key) => key === 'is_blocked' || key === 'blocked_reason');
      const touchesProfile = rawKeys.length === 0 || rawKeys.some((key) => key !== 'is_blocked' && key !== 'blocked_reason');
      const missing: PermissionKey | null =
        touchesBlock && !request.permissions?.has('teachers.block') ? 'teachers.block'
          : touchesProfile && !request.permissions?.has('teachers.edit') ? 'teachers.edit'
            : null;
      if (missing) {
        return reply.code(403).send({ error: `Autorisation requise : ${missing}.`, code: 'FORBIDDEN', statusCode: 403 });
      }
      const payload = updateTeacherBodySchema.parse(request.body ?? {});
   
      const updated = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildTeachersService(tenantDb);
        return service.updateTeacher(params.id, payload, claims.sub);
      });

      return reply.send(updated);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // ─── DELETE /api/v1/teachers/:id ──────────────────────────────────────────
  app.delete('/api/v1/teachers/:id', { preHandler: requirePermission('teachers.edit') }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const params = teacherParamsSchema.parse(request.params ?? {});

      const deleted = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildTeachersService(tenantDb);
        return service.softDeleteTeacher(params.id);
      });

      return reply.send(deleted);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // ─── GET /api/v1/teachers/:id/stats ──────────────────────────────────────
  app.get(
    '/api/v1/teachers/:id/stats',
    { preHandler: requirePermission('teachers.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = teacherParamsSchema.parse(request.params ?? {});
        const query = teacherStatsQuerySchema.parse(request.query ?? {});

        const stats = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = buildTeachersService(tenantDb);
          return service.getTeacherStats(params.id, query.date_from, query.date_to);
        });

        return reply.send(stats);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  // ─── POST /api/v1/teachers/:id/reset-password ─────────────────────────────
  // Réinitialise le mot de passe du prof et envoie les credentials par email si possible.
  app.post(
    '/api/v1/teachers/:id/reset-password',
    { preHandler: requireTeacherPasswordReset, config: { rateLimit: SENSITIVE_ACTION_RATE_LIMIT } },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = teacherParamsSchema.parse(request.params ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = buildTeachersService(tenantDb);
          return service.resetTeacherPassword(params.id, claims.schemaName);
        });

        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  // ─── POST /api/v1/teachers/send-credentials ───────────────────────────────
  // Envoie les credentials aux profs sans credentials_sent_at.
  // Body optionnel : { teacher_ids?: string[] } pour restreindre à un sous-ensemble.
  app.post(
    '/api/v1/teachers/send-credentials',
    { preHandler: requireTeacherPasswordReset, config: { rateLimit: SENSITIVE_ACTION_RATE_LIMIT } },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = (request.body ?? {}) as { teacher_ids?: unknown };
        const teacherIds = Array.isArray(body.teacher_ids)
          ? body.teacher_ids.filter((v): v is string => typeof v === 'string')
          : undefined;

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = buildTeachersService(tenantDb);
          return service.sendCredentialsToTeachers(teacherIds, claims.schemaName);
        });

        return reply.send(result);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );
}
