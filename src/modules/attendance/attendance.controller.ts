import { civilDateSchema, civilMonthSchema, dateValidationProblem } from '../../shared/utils/date-validation.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import type { Queue } from 'bullmq';

import { withTenantSchema } from '../../shared/database/db.js';
import {
  authenticateRequest,
  requireDirector,
  requirePermission,
  requireTeacher,
} from '../../shared/middleware/auth.middleware.js';
import type { PdfExportQueueHandle } from '../billing/billing.queue.js';
import { buildBillingService, BillingModuleError } from '../billing/billing.service.js';
import { SENSITIVE_ACTION_RATE_LIMIT } from '../../shared/utils/rate-limit.js';
import type { NotificationJobData } from '../notifications/notifications.queue.js';

import { AttendanceModuleError, buildAttendanceService } from './attendance.service.js';
import {
  bulkStudentsBodySchema,
  checkInBodySchema,
  checkOutBodySchema,
  qrSkipBodySchema,
  qrScanBodySchema,
  teacherAttendanceDateQuerySchema,
} from './attendance.types.js';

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

  if (error instanceof AttendanceModuleError) {
    return reply.code(error.statusCode).send({
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    });
  }

  if (error instanceof BillingModuleError) {
    return reply.code(error.statusCode).send({
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    });
  }

  // On log le détail PG (code, detail, hint, position, query) pour diagnostiquer
  // les 500 sans devoir attacher un debugger - utile sur le 500 récurrent du
  // pointage élève (cast enum / search_path / FK manquante / search_path KO).
  const pgError = error as {
    code?: string;
    detail?: string;
    hint?: string;
    position?: string;
    table?: string;
    column?: string;
    constraint?: string;
    routine?: string;
    where?: string;
  };
  request.log.error(
    {
      err: error instanceof Error ? error.message : 'unknown error',
      stack: error instanceof Error ? error.stack : undefined,
      pgCode: pgError?.code,
      pgDetail: pgError?.detail,
      pgHint: pgError?.hint,
      pgTable: pgError?.table,
      pgColumn: pgError?.column,
      pgConstraint: pgError?.constraint,
      pgRoutine: pgError?.routine,
      pgWhere: pgError?.where,
      url: request.url,
      method: request.method,
    },
    '[attendance] unhandled error'
  );

  return reply.code(500).send({
    error: 'Erreur interne. Réessayez dans un instant.',
    code: 'INTERNAL_ERROR',
    statusCode: 500,
  });
};

const requireTeacherOrAttendanceView = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> => {
  await authenticateRequest(request, reply);
  if (reply.sent) {
    return;
  }

  if (
    request.claims?.role === 'teacher' ||
    request.permissions?.has('teachers.ranking.view') ||
    request.permissions?.has('attendance.view')
  ) {
    return;
  }

  reply.code(403).send({
    error: 'Vous n’avez pas l’autorisation de consulter les pointages.',
    code: 'FORBIDDEN',
    statusCode: 403,
  });
};

const requireTeacherAttendanceAnalysisView = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> => {
  await authenticateRequest(request, reply);
  if (reply.sent) {
    return;
  }

  if (
    request.permissions?.has('teachers.attendance.view') ||
    request.permissions?.has('attendance.view')
  ) {
    return;
  }

  reply.code(403).send({
    error: 'Vous n’avez pas l’autorisation de consulter le pointage des professeurs.',
    code: 'FORBIDDEN',
    statusCode: 403,
  });
};

const attendanceHistoryQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(30).default(7),
});

const HISTORY_DETAIL_MAX_DAYS = 92;
const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

const historyDetailQuerySchema = z.object({
  from: civilDateSchema,
  to: civilDateSchema,
}).refine((value) => value.to >= value.from, {
  message: 'La date de fin doit être postérieure ou égale à la date de début.',
  path: ['to'],
}).refine((value) => daysBetween(value.from, value.to) <= HISTORY_DETAIL_MAX_DAYS, {
  // F2-U8-04 : sans plafond, un an d'historique d'une grande école pèse plusieurs Mo (2,6 Mo mesurés).
  message: `La période demandée ne peut pas dépasser ${HISTORY_DETAIL_MAX_DAYS} jours : réduisez-la ou utilisez l’export.`,
  path: ['to'],
});

const historyExportQuerySchema = z.object({
  teacherId: z.string().uuid(),
  date_from: civilDateSchema,
  date_to: civilDateSchema,
  format: z.enum(['xlsx', 'csv']).default('xlsx').optional(),
}).refine((value) => value.date_to >= value.date_from, {
  message: 'La date de fin doit être postérieure ou égale à la date de début.',
  path: ['date_to'],
});

const weekScheduleQuerySchema = z.object({
  date: civilDateSchema
    .default(() => new Date().toISOString().slice(0, 10)),
})

const monthQuerySchema = z.object({
  month: civilMonthSchema
    .default(() => new Date().toISOString().slice(0, 7)),
});

const teacherComplianceQuerySchema = monthQuerySchema.extend({
  subject: z.string().trim().min(1).max(100).optional(),
});

const rollCallQuerySchema = z.object({
  schedule_id: z.string().uuid(),
  date: civilDateSchema,
});

const teacherMonthlyParamsSchema = z.object({
  teacherId: z.string().uuid(),
});

const geoReviewParamsSchema = z.object({
  attendanceId: z.string().uuid(),
});

const geoReviewBodySchema = z.object({
  decision: z.enum(['validated', 'rejected']),
});


export default async function attendanceController(
  app: FastifyInstance,
  options: { pdfQueue?: PdfExportQueueHandle; notifQueue?: Queue<NotificationJobData> } = {}
): Promise<void> {
  app.post('/api/v1/attendance/check-in', {
    preHandler: requireTeacher,
    schema: {
      tags: ['attendance'],
      summary: 'Teacher check-in for a scheduled course',
      description: 'Records the teacher arrival time for the given schedule_id. Returns the computed status (present / late / absent) and the late minutes.',
    },
  }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const body = checkInBodySchema.parse(request.body ?? {});

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb);
        return service.checkIn(
          {
            scheduleId: body.schedule_id,
            date: body.date,
            latitude: body.latitude,
            longitude: body.longitude,
            accuracy: body.accuracy,
            clientTimestamp: body.client_timestamp,
          },
          {
            schemaName: claims.schemaName,
            userId: claims.sub,
          }
        );
      });

      return reply.send({ data: result });
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.post('/api/v1/attendance/check-out', {
    preHandler: requireTeacher,
    schema: {
      tags: ['attendance'],
      summary: 'Teacher check-out (end of course)',
    },
  }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const body = checkOutBodySchema.parse(request.body ?? {});

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb);
        return service.checkOut(
          {
            scheduleId: body.schedule_id,
            date: body.date,
            latitude: body.latitude,
            longitude: body.longitude,
            accuracy: body.accuracy,
            clientTimestamp: body.client_timestamp,
          },
          {
            schemaName: claims.schemaName,
            userId: claims.sub,
          }
        );
      });

      return reply.send({ data: result });
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.post('/api/v1/attendance/qr-scan', {
    preHandler: requireTeacher,
    schema: {
      tags: ['attendance'],
      summary: 'Validate a room QR scan (start or end)',
    },
  }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const body = qrScanBodySchema.parse(request.body ?? {});

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb, options.notifQueue);
        return service.qrScan(
          {
            qrToken: body.qr_token,
            scanType: body.scan_type,
            scheduleId: body.schedule_id,
            date: body.date,
            clientTimestamp: body.client_timestamp,
          },
          {
            schemaName: claims.schemaName,
            userId: claims.sub,
          }
        );
      });

      return reply.send({ data: result });
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.post('/api/v1/attendance/qr-skip', {
    preHandler: requireTeacher,
    schema: {
      tags: ['attendance'],
      summary: 'Skip the QR step (camera unavailable)',
    },
  }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const body = qrSkipBodySchema.parse(request.body ?? {});

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb);
        return service.skipQrStep(
          {
            scanType: body.scan_type,
            scheduleId: body.schedule_id,
            date: body.date,
            clientTimestamp: body.client_timestamp,
          },
          {
            schemaName: claims.schemaName,
            userId: claims.sub,
          }
        );
      });

      return reply.send({ data: result });
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.get('/api/v1/attendance/active', {
    preHandler: requireTeacher,
    schema: {
      tags: ['attendance'],
      summary: 'List the currently active courses for the teacher',
    },
  }, async (request, reply) => {
    try {
      const claims = request.claims!;

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb);
        return service.getActive({
          schemaName: claims.schemaName,
          userId: claims.sub,
        });
      });

      return reply.send(result);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // ── NOUVEAU - statuts de pointage du prof pour une date ───────────────────
  // Utilisé par TeacherSchedulePage pour afficher les badges de présence
  // GET /api/v1/attendance/teacher/me?date=YYYY-MM-DD
  app.get('/api/v1/attendance/teacher/me', { preHandler: requireTeacher }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = teacherAttendanceDateQuerySchema.parse(request.query ?? {});

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb);
        return service.getTeacherAttendanceByDate(
          { date: query.date },
          { schemaName: claims.schemaName, userId: claims.sub }
        );
      });

      return reply.send(result);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // ── NOUVEAU - appel élèves par le prof ────────────────────────────────────
  // POST /api/v1/attendance/students/bulk
  // body: { schedule_id, date, absent_student_ids[] }
  app.post('/api/v1/attendance/students/bulk', {
    // Déclenche des SMS parents en masse (coût réel) → rate-limit dédié.
    config: { rateLimit: SENSITIVE_ACTION_RATE_LIMIT },
    preHandler: requireTeacher,
  }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const body = bulkStudentsBodySchema.parse(request.body ?? {});

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        // la logique de soumission de l'appel est la même que pour le pointage individuel côté mobile, mais en version bulk : on met à jour les statuts de tous les élèves d'un coup, et on déclenche les notifications parents en masse via la queue (avec un job par élève absent pour permettre des retries individuels en cas d'erreur d'envoi SMS/email) - d'où le besoin de passer la notifQueue au service pour ce cas spécifique.
        // si l'appel est déjà soumis (même schedule_id + date), on le met à jour avec les nouveaux absent_student_ids (idempotence) et on remet à jour les notifications parents en conséquence (envoi de notifications pour les nouveaux absents, annulation des notifications pour les élèves qui ne sont plus marqués absents) - c'est géré dans la méthode du service, pas besoin de gérer l'idempotence côté controller.
        // si cet endpointe retourne une erreur 400 ou 500, le pointage côté frontend n'est pas marqué comme soumis, et le prof peut réessayer (après correction du problème si besoin) - d'où l'importance de gérer les erreurs de manière robuste côté service pour éviter les échecs de soumission (ex: si la queue de notifications est indisponible, on peut quand même enregistrer les statuts d'absence des élèves et enchaîner les notifications à la prochaine synchronisation online du client).
        // en cas de soumission par sync offline, les notifications parents ne seront pas envoyées immédiatement (car la queue n'est pas disponible offline) mais seront enfilées dans la queue de notifications à la prochaine synchronisation online du client - d'où le besoin de passer la notifQueue au service pour gérer ce cas.
  
        const service = buildAttendanceService(tenantDb, options.notifQueue);
        return service.submitStudentAttendance(
          {
            scheduleId: body.schedule_id,
            date: body.date,
            absentStudentIds: body.absent_student_ids,
            clientTimestamp: body.client_timestamp, 
          },
          { schemaName: claims.schemaName, userId: claims.sub }
        );
      });

      return reply.send({ data: result });
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // ── Statuts de présence des élèves d'un cours (pré-remplir l'appel rouvert) ──
  // GET /api/v1/attendance/students/roll-call?schedule_id=…&date=YYYY-MM-DD
  app.get('/api/v1/attendance/students/roll-call', { preHandler: requireTeacher }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = rollCallQuerySchema.parse(request.query ?? {});

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb);
        return service.getStudentRollCall(
          { scheduleId: query.schedule_id, date: query.date },
          { schemaName: claims.schemaName, userId: claims.sub }
        );
      });

      return reply.send({ data: result });
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.get('/api/v1/attendance/today', { preHandler: requirePermission('attendance.view') }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb);
        return service.getTodayForDirector();
      });
      return reply.send(result);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // conformité des profs pour un mois donné, avec filtres de rôle et ID, utilisé par le classement de TeacherCompliancePage (taux de conformité prof)
  app.get('/api/v1/attendance/teacher-compliance', { preHandler: requireTeacherOrAttendanceView }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = teacherComplianceQuerySchema.parse(request.query ?? {});
      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb); // on réutilise la même logique que pour le classement global de TeacherCompliancePage, mais avec des filtres appliqués côté service pour retourner uniquement les données pertinentes pour le rôle et l'ID du user connecté (ex: un prof ne voit que sa propre conformité, un directeur voit tous les profs)
        return service.getTeacherCompliance({
          month: query.month,
          subject: query.subject,
          role: claims.role,
          userId: claims.sub,
        });
      });
      return reply.send(result);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.get('/api/v1/attendance/teachers/:teacherId/monthly', { preHandler: requireTeacherAttendanceAnalysisView }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const params = teacherMonthlyParamsSchema.parse(request.params ?? {});
      const query = monthQuerySchema.parse(request.query ?? {});

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        // ici getTeacherMonthlyAttendance retourne les statuts de pointage du prof pour chaque cours de chaque jour du mois, avec les horaires et les données de localisation (pour les pointages géolocalisés) - utilisé par TeacherAttendanceAnalysisPage pour afficher le détail des pointages d'un prof sur le mois, 
        // avec une timeline jour par jour et cours par cours, et des filtres de statut (présent
        return buildBillingService(tenantDb).getTeacherMonthlyAttendance(params.teacherId, query.month);
      });

      return reply.send(result);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.get('/api/v1/attendance/suspicious', { preHandler: requireDirector }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = monthQuerySchema.parse(request.query ?? {});
      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb);
        return service.getSuspiciousAttendances({ month: query.month });
      });
      return reply.send(result);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.patch('/api/v1/attendance/:attendanceId/geo-review', { preHandler: requireDirector }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const params = geoReviewParamsSchema.parse(request.params ?? {});
      const body = geoReviewBodySchema.parse(request.body ?? {});
      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb);
        return service.reviewGeoAttendance({
          attendanceId: params.attendanceId,
          decision: body.decision,
        });
      });
      return reply.send(result);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.get('/api/v1/attendance/history', { preHandler: requirePermission('attendance.view') }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = attendanceHistoryQuerySchema.parse(request.query ?? {});
      const rows = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb);
        return service.getHistoryForDirector(query.days);
      });
      return reply.send(rows);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.get('/api/v1/attendance/history/detail', { preHandler: requireDirector }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = historyDetailQuerySchema.parse(request.query ?? {});
      const rows = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildAttendanceService(tenantDb);
        return service.getHistoryDetailForDirector({
          from: query.from,
          to: query.to,
        });
      });
      return reply.send(rows);
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  // Bilan des heures d'un professeur (PDF asynchrone via la queue d'export).
  // Remplace l'ancien export Excel synchrone : on enfile un job et le frontend
  // récupère le PDF brandé via /api/v1/jobs/:jobId. Le nom du prof est résolu
  // côté worker à partir des lignes (placeholder ici).
  app.get('/api/v1/attendance/history/export', { preHandler: requireDirector }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const query = historyExportQuerySchema.parse(request.query ?? {});

      if (!options.pdfQueue) {
        return reply.code(503).send({
          error: 'Le service d’export est indisponible. Réessayez plus tard.',
          code: 'EXPORT_QUEUE_UNAVAILABLE',
          statusCode: 503,
        });
      }

      const job = await options.pdfQueue.add(
        'attendance-hours-export',
        {
          type: 'attendance-hours-export',
          schemaName: claims.schemaName,
          teacherId: query.teacherId,
          teacherName: 'professeur',
          from: query.date_from,
          to: query.date_to,
        },
        { removeOnComplete: 100, removeOnFail: 100 }
      );

      return reply.send({ jobId: job.id });
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.get(
    '/api/v1/schedule/teacher/me/week',
    { preHandler: requireTeacher },
    async (request, reply) => {
      try {
          const claims = request.claims!
          const userId = claims.sub; 

          // date = n'importe quel jour de la semaine affichée côté frontend
          // (on utilise typiquement le lundi de la semaine, mais n'importe quel
          //  jour de cette semaine convient - le backend retourne tous les day_of_week)
          const query = weekScheduleQuerySchema.parse(request.query ?? {})

          const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
            // Réutilise la même logique que /me mais sans filtre day_of_week
            // La query ci-dessous retourne tous les créneaux de la période active
          const service = buildAttendanceService(tenantDb);
          // pour ce prof (tous les jours lundi→samedi)
          const rows = await service.getWeekScheduleForTeacher(userId, query.date);
          return rows;
        })

        return reply.send(result)
      } catch (error) {
        return handleError(request, reply, error)
      }
    }
  )
}
