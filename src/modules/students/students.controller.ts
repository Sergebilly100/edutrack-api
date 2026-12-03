import { dateValidationProblem } from '../../shared/utils/date-validation.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { StudentDossierRepository } from './student-dossier.repository.js';
import { StudentDossierError, StudentDossierService, type DossierViewerRole } from './student-dossier.service.js';

import { z } from 'zod';
import type { Queue } from 'bullmq';

import { withTenantSchema } from '../../shared/database/db.js';
import { exportDisabledBody, isDataExportAllowed } from '../../shared/export/data-export-guard.js';
import { XLSX_CONTENT_TYPE } from '../../shared/export/xlsx-safe.js';
import {
  authenticateRequest,
  requirePermission,
} from '../../shared/middleware/auth.middleware.js';
import { isFreeParentPortalEnabled } from '../../shared/auth/parent-eligibility.js';
import {
  ParentAccountsRepository,
} from '../parents/parent-accounts.repository.js';
import {
  ParentAccountsModuleError,
  ParentAccountsService,
} from '../parents/parent-accounts.service.js';

const forbidden = (reply: FastifyReply, message: string, code = 'FORBIDDEN'): FastifyReply =>
  reply.code(403).send({ error: message, code, statusCode: 403 });

/**
 * Garde d'accès à la liste des élèves. Porte la règle qui était auparavant
 * dissimulée dans le handler (donc non testable) :
 *  - un prof DOIT fournir un class_id (son accès est toujours scopé à une classe) ;
 *  - tout autre rôle DOIT détenir la permission students.view.
 * Le scoping fin du prof à SA classe (teacherCanAccessClass) reste dans le
 * handler car il requiert un accès DB tenant.
 */
// Audit F2-U9-01 : une garde qui répond doit `return` la réponse (sinon la chaîne continue sous un onSend asynchrone).
const requireStudentsListAccess = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> => {
  await authenticateRequest(request, reply);
  if (reply.sent) {
    return;
  }

  const claims = request.auth;
  if (!claims) {
    return forbidden(reply, 'Authentification requise. Reconnectez-vous.', 'UNAUTHORIZED');
  }

  if (claims.role === 'teacher') {
    const classId = (request.query as { class_id?: string } | undefined)?.class_id;
    if (!classId) {
      return forbidden(reply, 'Choisissez une classe.');
    }
    return;
  }

  if (!request.permissions?.has('students.view')) {
    return forbidden(reply, 'Vous n’avez pas l’autorisation de consulter les élèves.');
  }
};
const requireFinancialProfilesAccess = async (request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | void> => {
  await requirePermission('students.view')(request, reply);
  if (reply.sent) return;
  if (!request.permissions?.has('payments.view') && !request.permissions?.has('payments.record') && !request.permissions?.has('tuition.edit')) {
    return forbidden(reply, 'Vous n’avez pas l’autorisation d’accéder aux finances.');
  }
};

import type { PdfExportQueueHandle } from '../billing/billing.queue.js';
import type { NotificationJobData } from '../notifications/notifications.queue.js';

import { StudentsModuleError, buildStudentsService } from './students.service.js';
import {
  absenceStatsQuerySchema,
  attendanceHistoryQuerySchema,
  createStudentBodySchema,
  excuseAbsenceBodySchema,
  excuseAbsenceParamsSchema,
  studentAbsencesParamsSchema,
  studentAbsencesQuerySchema,
  studentsExportQuerySchema,
  studentsListQuerySchema,
  updateStudentBodySchema,
  updateStudentParamsSchema,
} from './students.types.js';
import { SENSITIVE_ACTION_RATE_LIMIT } from '../../shared/utils/rate-limit.js';

const handleError = (reply: FastifyReply, error: unknown): FastifyReply => {
  if (error instanceof ZodError) {
    const dateProblem = dateValidationProblem(error);
    if (dateProblem) return reply.code(400).send(dateProblem);
    return reply.code(400).send({
      error: 'Données invalides : vérifiez les informations saisies.',
      code: 'BAD_REQUEST',
      statusCode: 400,
    });
  }

  if (error instanceof StudentsModuleError) {
    return reply.code(error.statusCode).send({
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    });
  }

  if (error instanceof StudentDossierError) {
    return reply.code(error.statusCode).send({
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    });
  }

  if (error instanceof ParentAccountsModuleError) {
    return reply.code(error.statusCode).send({
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    });
  }

  // Une erreur Drizzle contient la requête et ses paramètres (identité/contact).
  // Conserver uniquement le code technique, le logger porte déjà le requestId.
  const databaseError = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = databaseError?.cause?.code ?? databaseError?.code;
  reply.log.error({ code: typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : 'INTERNAL_SERVER_ERROR' }, '[students] unexpected error');
  return reply.code(500).send({
    error: 'Erreur inattendue. Réessayez dans un instant.',
    code: 'INTERNAL_SERVER_ERROR',
    statusCode: 500,
  });
};

const absenceExportQuerySchema = absenceStatsQuerySchema.extend({
  student_label: z.string().trim().min(1).max(40).default('Élève'),
});

const studentParentAccessParamsSchema = z.object({ studentId: z.uuid() });
const studentParentAccessResetParamsSchema = z.object({
  studentId: z.uuid(),
  parentId: z.uuid(),
});
const studentParentAccessStatusParamsSchema = studentParentAccessResetParamsSchema.extend({
  rotationId: z.uuid(),
});
const studentParentAccessResetBodySchema = z.object({
  channels: z.array(z.enum(['sms', 'email'])).max(2),
  manual_only: z.boolean().optional(),
}).refine((value) => value.channels.length > 0 || value.manual_only === true, {
  message: 'Choisissez un canal d’envoi ou la remise en main propre.',
});

export default async function studentsController(
  app: FastifyInstance,
  options: {
    pdfQueue?: PdfExportQueueHandle;
    smsQueue?: Queue<NotificationJobData>;
  } = {}
): Promise<void> {
  app.get(
    '/api/v1/students/parent-access/mode',
    { preHandler: requirePermission('students.edit') },
    async (request, reply) => {
      try {
        const available = await withTenantSchema(request.claims!.schemaName, async (tenantDb) =>
          isFreeParentPortalEnabled(
            await new ParentAccountsRepository(tenantDb).getParentPortalMode()
          )
        );
        return reply.send({ available });
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.post(
    '/api/v1/students/parents/access/send',
    { preHandler: requirePermission('students.edit'), config: { rateLimit: SENSITIVE_ACTION_RATE_LIMIT } },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) =>
          new ParentAccountsService(
            new ParentAccountsRepository(tenantDb),
            { smsQueue: options.smsQueue }
          ).sendPendingStudentAccess({
            schemaName: claims.schemaName,
            actorUserId: claims.sub,
          })
        );
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.get(
    '/api/v1/students/:studentId/parent-access',
    { preHandler: requirePermission('students.edit') },
    async (request, reply) => {
      try {
        const { studentId } = studentParentAccessParamsSchema.parse(request.params ?? {});
        const result = await withTenantSchema(request.claims!.schemaName, async (tenantDb) =>
          new ParentAccountsService(new ParentAccountsRepository(tenantDb)).getStudentAccess({
            studentId,
          })
        );
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.post(
    '/api/v1/students/:studentId/parents/:parentId/access/reset',
    { preHandler: requirePermission('students.edit'), config: { rateLimit: SENSITIVE_ACTION_RATE_LIMIT } },
    async (request, reply) => {
      try {
        const { studentId, parentId } =
          studentParentAccessResetParamsSchema.parse(request.params ?? {});
        const body = studentParentAccessResetBodySchema.parse(request.body ?? {});
        const claims = request.claims!;
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) =>
          new ParentAccountsService(
            new ParentAccountsRepository(tenantDb),
            { smsQueue: options.smsQueue }
          ).resetStudentAccess({
            schemaName: claims.schemaName,
            studentId,
            parentId,
            actorUserId: claims.sub,
            channels: body.channels,
            manualOnly: body.manual_only,
          })
        );
        return reply
          .header('Cache-Control', 'no-store')
          .header('Pragma', 'no-cache')
          .send(result);
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.get(
    '/api/v1/students/:studentId/parents/:parentId/access/:rotationId/status',
    { preHandler: requirePermission('students.edit') },
    async (request, reply) => {
      try {
        const { studentId, parentId, rotationId } =
          studentParentAccessStatusParamsSchema.parse(request.params ?? {});
        const channels = await withTenantSchema(request.claims!.schemaName, async (tenantDb) =>
          new ParentAccountsService(new ParentAccountsRepository(tenantDb))
            .getStudentAccessStatuses({ studentId, parentId, rotationId })
        );
        return reply.send({ channels });
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  // ─── Students CRUD ──────────────────────────────────────────────────────────

  app.get(
    '/api/v1/students',
    { preHandler: requireStudentsListAccess },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const query = studentsListQuerySchema.parse(request.query ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          const service = buildStudentsService(tenantDb);

          if (claims.role === 'teacher') {
            const canAccess = await service.teacherCanAccessClass({
              teacherUserId: claims.sub,
              classId: query.class_id as string,
            });
            if (!canAccess) throw new StudentsModuleError('Accès refusé.', 403, 'FORBIDDEN');
          }

          return service.listStudents(query);
        });

        return reply.send(result);
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  // Export Excel : permission students.view (jamais un professeur) ET réglage de l'école can_export_data.
  app.get(
    '/api/v1/students/export',
    { preHandler: requirePermission('students.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        if (claims.role === 'teacher') return forbidden(reply, 'Vous n’avez pas l’autorisation de consulter les élèves.');
        const query = studentsExportQuerySchema.parse(request.query ?? {});
        if (!(await isDataExportAllowed(claims.schemaName))) {
          return reply.code(403).send(exportDisabledBody);
        }
        const file = await withTenantSchema(claims.schemaName, async (tenantDb) =>
          buildStudentsService(tenantDb).exportStudents(query));
        reply.header('Content-Type', XLSX_CONTENT_TYPE);
        reply.header('Content-Disposition', `attachment; filename="${file.fileName}"`);
        return reply.send(file.buffer);
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.get(
    '/api/v1/students/history-directory',
    { preHandler: requirePermission('students.view') },
    async (request, reply) => {
      try {
        const query = studentsListQuerySchema.parse(request.query ?? {});
        return reply.send(await withTenantSchema(request.claims!.schemaName, (tenantDb) =>
          buildStudentsService(tenantDb).listHistoryProfiles(query)));
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.get(
    '/api/v1/students/financial-profiles',
    { preHandler: requireFinancialProfilesAccess },
    async (request, reply) => {
      try {
        const query = studentsListQuerySchema.parse(request.query ?? {});
        const result = await withTenantSchema(request.claims!.schemaName, async (tenantDb) =>
          buildStudentsService(tenantDb).listFinancialProfiles(query)
        );
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.get(
    '/api/v1/students/cashier-candidates',
    { preHandler: requirePermission('payments.record') },
    async (request, reply) => {
      try {
        const query = studentsListQuerySchema.parse(request.query ?? {});
        if (!query.school_year_id) return reply.code(400).send({ error: 'L’année scolaire est obligatoire.' });
        if (!query.search || query.search.length < 2) return reply.code(400).send({ error: 'Saisissez au moins 2 caractères pour rechercher.' });
        const result = await withTenantSchema(request.claims!.schemaName, async (tenantDb) =>
          buildStudentsService(tenantDb).listFinancialProfiles({ ...query, limit: Math.min(query.limit, 20), include_blocked_reenrollments: true })
        );
        return reply.send({
          ...result,
          data: result.data.map((student) => ({
            id: student.id,
            classId: student.classId,
            className: student.className,
            firstName: student.firstName,
            lastName: student.lastName,
            matricule: student.matricule,
            birthDate: null,
            parentPhone: null,
            parentPhone2: null,
            isActive: student.isActive,
            createdAt: student.createdAt,
            paymentSchoolYearId: student.paymentSchoolYearId,
            paymentSchoolYearLabel: student.paymentSchoolYearLabel,
            blockedReEnrollment: student.blockedReEnrollment,
          })),
        });
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.post(
    '/api/v1/students',
    { preHandler: requirePermission('students.create') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const body = createStudentBodySchema.parse(request.body ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildStudentsService(tenantDb, undefined, {
            schemaName: claims.schemaName,
            smsQueue: options.smsQueue,
          }).createStudent(body);
        });

        return reply.code(201).send({ data: result });
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  // Static route must be registered before /:id
  app.get(
    '/api/v1/students/absence-stats',
    { preHandler: requirePermission('attendance.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const query = absenceStatsQuerySchema.parse(request.query ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildStudentsService(tenantDb).getAbsenceStats(query);
        });

        return reply.send(result);
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  // Bilan des absences élèves (PDF asynchrone via la queue d'export).
  // Remplace l'ancien export CSV navigateur.
  app.get(
    '/api/v1/students/absence-stats/export',
    { preHandler: requirePermission('attendance.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const query = absenceExportQuerySchema.parse(request.query ?? {});

        if (!options.pdfQueue) {
          return reply.code(503).send({
            error: 'Le service d’export est indisponible. Réessayez plus tard.',
            code: 'EXPORT_QUEUE_UNAVAILABLE',
            statusCode: 503,
          });
        }

        const job = await options.pdfQueue.add(
          'student-absences-export',
          {
            type: 'student-absences-export',
            schemaName: claims.schemaName,
            studentLabel: query.student_label,
            classId: query.class_id,
            levelId: query.level_id,
            subject: query.subject,
            from: query.from,
            to: query.to,
            minAbsences: query.min_absences,
            smsStatus: query.sms_status,
          },
          { removeOnComplete: 100, removeOnFail: 100 }
        );

        return reply.send({ jobId: job.id });
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.get(
    '/api/v1/students/:studentId/absences',
    { preHandler: requirePermission('attendance.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = studentAbsencesParamsSchema.parse(request.params ?? {});
        const query = studentAbsencesQuerySchema.parse(request.query ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildStudentsService(tenantDb).getStudentAbsences(params.studentId, query);
        });

        return reply.send(result);
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.get(
    '/api/v1/students/:id/historical-profile',
    { preHandler: requirePermission('students.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = updateStudentParamsSchema.parse(request.params ?? {});
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildStudentsService(tenantDb).getHistoricalStudentProfile(params.id, {
            attendance: Boolean(request.permissions?.has('attendance.view')),
            documents: Boolean(request.permissions?.has('students.documents')),
          });
        });
        return reply.send({ data: result });
      } catch (error) {
        if (error instanceof StudentsModuleError && error.statusCode === 404) {
          request.log.warn({ code: error.code, studentId: (request.params as { id?: string }).id }, '[students] Historical profile unavailable');
        }
        return handleError(reply, error);
      }
    }
  );

  app.get(
    '/api/v1/students/:id/school-profile',
    { preHandler: requirePermission('students.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = updateStudentParamsSchema.parse(request.params ?? {});
        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildStudentsService(tenantDb).getCurrentStudentProfile(params.id, {
            attendance: Boolean(request.permissions?.has('attendance.view')),
            documents: Boolean(request.permissions?.has('students.documents')),
          });
        });
        return reply.send({ data: result });
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.get(
    '/api/v1/students/:id',
    { preHandler: requirePermission('students.view') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = updateStudentParamsSchema.parse(request.params ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildStudentsService(tenantDb).getStudentDetail(params.id, {
            attendance: Boolean(request.permissions?.has('attendance.view')),
            documents: Boolean(request.permissions?.has('students.documents')),
          });
        });

        return reply.send({ data: result });
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.put(
    '/api/v1/students/:id',
    { preHandler: requirePermission('students.edit') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = updateStudentParamsSchema.parse(request.params ?? {});
        const body = updateStudentBodySchema.parse(request.body ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildStudentsService(tenantDb, undefined, {
            schemaName: claims.schemaName,
            smsQueue: options.smsQueue,
          }).updateStudent(params.id, body);
        });

        return reply.send({ data: result });
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.delete(
    '/api/v1/students/:id',
    { preHandler: requirePermission('students.edit') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = updateStudentParamsSchema.parse(request.params ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildStudentsService(tenantDb).softDeleteStudent(params.id);
        });

        return reply.send({ data: result });
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  // ─── Absence excuse ─────────────────────────────────────────────────────────

  app.patch(
    '/api/v1/students/absences/:attendanceId/excuse',
    { preHandler: requirePermission('students.excuse') },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const params = excuseAbsenceParamsSchema.parse(request.params ?? {});
        const body = excuseAbsenceBodySchema.parse(request.body ?? {});

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
          return buildStudentsService(tenantDb).excuseAbsence(
            params.attendanceId,
            body,
            claims.sub
          );
        });

        return reply.send({ data: result });
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  // ─── Attendance routes (guard against duplicate registration) ───────────────

  // Audit F-T10-04 (F-T7-29) : l'appel des élèves est servi par le module pointage
  // (`attendance.controller.ts`), seule version active en production (enregistrée avant).
  // L'ancienne version dupliquée ici envoyait les SMS sans délai et avalait les échecs.

  if (!app.hasRoute({ method: 'GET', url: '/api/v1/attendance/students' })) {
    app.get(
      '/api/v1/attendance/students',
      { preHandler: requirePermission('attendance.view') },
      async (request, reply) => {
        try {
          const claims = request.claims!;
          const query = attendanceHistoryQuerySchema.parse(request.query ?? {});

          const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
            return buildStudentsService(tenantDb).listAttendanceHistory(query);
          });

          return reply.send(result);
        } catch (error) {
          return handleError(reply, error);
        }
      }
    );
  }

  // FIX B6: guard this route exactly like the two above
  if (!app.hasRoute({ method: 'GET', url: '/api/v1/attendance/students/today' })) {
    app.get(
      '/api/v1/attendance/students/today',
      { preHandler: requirePermission('attendance.view') },
      async (request, reply) => {
        try {
          const claims = request.claims!;

          const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
            return buildStudentsService(tenantDb).listTodayAbsences();
          });

          return reply.send({ data: result });
        } catch (error) {
          return handleError(reply, error);
        }
      }
    );
  }

  // ── Dossier élève (Tâche 7c) : timeline agrégée avec scoping par rôle ──────
  app.get(
    '/api/v1/students/:studentId/dossier',
    { preHandler: authenticateRequest },
    async (request, reply) => {
      try {
        const claims = request.claims!;
        const studentId = String((request.params as Record<string, unknown>).studentId ?? '');
        // F2-U8-16 : un identifiant mal formé est un 400, pas une erreur SQL en 500.
        if (!z.string().uuid().safeParse(studentId).success) {
          return reply.code(400).send({ error: 'Identifiant élève invalide', code: 'VALIDATION_ERROR', statusCode: 400 });
        }
        const role = claims.role;

        // Parent : explicitement exclu du PRD pour cette vue.
        if (role === 'parent' || role === 'super_admin') {
          if (role === 'parent') return forbidden(reply, 'Accès non autorisé.');
        }
        if (role !== 'director' && role !== 'staff' && role !== 'teacher' && role !== 'super_admin') {
          return forbidden(reply, 'Accès refusé.');
        }
        if (role !== 'teacher' && !request.permissions?.has('students.view')) {
          return forbidden(reply, 'Vous n’avez pas l’autorisation de consulter les élèves.');
        }

        const result = await withTenantSchema(claims.schemaName, async (tenantDb) =>
          new StudentDossierService(new StudentDossierRepository(tenantDb)).getDossier({
            studentId,
            role: role as DossierViewerRole,
            userId: request.user!.userId,
            date: new Date().toISOString().slice(0, 10),
            visibility: {
              enrollments: Boolean(request.permissions?.has('enrollments.view')),
              payments: Boolean(request.permissions?.has('payments.view') || request.permissions?.has('payments.record') || request.permissions?.has('tuition.view')),
              reportCards: Boolean(request.permissions?.has('report_cards.view')),
              enrollmentDocuments: Boolean(request.permissions?.has('enrollments.view')),
              profileDocuments: Boolean(request.permissions?.has('students.documents')),
            },
          })
        );
        return reply.send(result);
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );
}
