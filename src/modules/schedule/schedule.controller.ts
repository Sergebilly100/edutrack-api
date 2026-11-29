import { dateValidationProblem } from '../../shared/utils/date-validation.js';
import { civilDateSchema } from '../../shared/utils/date-validation.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';

import {
  authenticateRequest,
  requireStaffPermission,
  requireTeacherOrStaffPermission,
} from '../../shared/middleware/auth.middleware.js';
import {
  attachTenantDb,
  releaseTenantDb,
} from '../../shared/middleware/tenant.middleware.js';
import {
  ensureScheduleTemporalColumns,
  findScheduleDisplaySchoolYear,
  findTeacherIdByUserId,
  listActiveSchedulePeriods,
  listSchedulePeriods,

} from './schedule.repository.js';
import {
  createPeriodFromInput,
  updatePeriodFromInput,
  duplicatePeriod,
  getActiveSchedulesForDate,
  getWeeklySchedulesForDate,
  repairHistoricalScheduleSubject,
  ScheduleSchoolYearError,
} from './schedule.service.js';
import {
  periodDuplicatePayloadSchema,
  periodPayloadSchema,
  periodUpdatePayloadSchema,
  schedulePayloadSchema,
} from './schedule.schemas.js';
import {
  createScheduleEntry,
  deleteScheduleEntry,
  getTodayIso,
  updateScheduleEntry,
} from './schedule-write.service.js';

// ─── Helpers ───────────────────────────────────────────────────────────────────

const paramsIdSchema = z.object({
  id: z.string().uuid(),
});
const repairSubjectSchema = z.object({ subject_id: z.string().uuid() });

/**
 * BUG 1 - Schéma de validation du querystring `?date=YYYY-MM-DD`.
 * Sans ce schéma, `request.query` est typé `unknown` et la valeur ignorée.
 */
const dateQuerySchema = z.object({
  date: civilDateSchema.optional(),
});
const effectiveFromQuerySchema = z.object({
  effective_from: civilDateSchema.optional(),
  delete_scope: z.enum(['this', 'this_and_following']).optional(),
});

const periodsListQuerySchema = z.object({
  active: z.enum(['true', 'false']).optional(),
});

const pgErrorCodeSchema = z.object({
  code: z.string(),
});

const ensureTenantDb = (request: FastifyRequest) => {
  if (!request.db) {
    throw new Error('Tenant database not initialized');
  }
  return request.db;
};

const unauthorizedMessages = new Set([
  'Authentification requise. Reconnectez-vous.',
  'En-tête d’authentification invalide. Reconnectez-vous.',
  'Session invalide ou expirée. Reconnectez-vous.',
]);

const handleError = (
  request: FastifyRequest,
  reply: FastifyReply,
  error: unknown
): FastifyReply => {
  if (error instanceof ZodError) {
    const dateProblem = dateValidationProblem(error);
    if (dateProblem) return reply.code(400).send(dateProblem);
    return reply.code(400).send({
      error: error.issues[0]?.message ?? 'Données invalides : vérifiez les informations saisies.',
      code: 'BAD_REQUEST',
      statusCode: 400,
    });
  }
  if (error instanceof ScheduleSchoolYearError) {
    return reply.code(409).send({ error: error.message, code: error.code, statusCode: 409 });
  }

  let dbError: unknown = error;
  for (let depth = 0; depth < 5; depth += 1) {
    if (pgErrorCodeSchema.safeParse(dbError).success) break;
    dbError = typeof dbError === 'object' && dbError !== null && 'cause' in dbError
      ? (dbError as { cause?: unknown }).cause : undefined;
  }
  const parsedPgError = pgErrorCodeSchema.safeParse(dbError);
  if (parsedPgError.success) {
    const code = parsedPgError.data.code;
    if (code === '23505') {
      return reply.code(409).send({
        error: 'Ces données entrent en conflit avec des données existantes.',
        code: 'CONFLICT',
        statusCode: 409,
      });
    }
    if (code === '23503') {
      return reply.code(400).send({
        error: 'Un élément lié n’existe pas ou a été supprimé.',
        code: 'BAD_REQUEST',
        statusCode: 400,
      });
    }
    if (code === '23514') {
      return reply.code(409).send({
        error: 'Le créneau doit garder une matière officielle cohérente avec la classe et l’affectation du professeur.',
        code: 'SCHEDULE_SUBJECT_SCOPE_CONFLICT',
        statusCode: 409,
      });
    }
  }

  const message = error instanceof Error ? error.message : 'Erreur inattendue. Réessayez dans un instant.';

  if (unauthorizedMessages.has(message)) {
    return reply.code(401).send({ error: message, code: 'UNAUTHORIZED', statusCode: 401 });
  }
  if (message === 'Période d’emploi du temps d’origine introuvable.') {
    return reply.code(404).send({ error: message, code: 'NOT_FOUND', statusCode: 404 });
  }
  if (message === 'Profil professeur introuvable.') {
    return reply.code(404).send({ error: message, code: 'NOT_FOUND', statusCode: 404 });
  }
  if (
    message === 'Choisissez un créneau, ou indiquez une heure de début et une heure de fin.' ||
    message === 'L’heure de début doit précéder l’heure de fin.'
  ) {
    return reply.code(400).send({ error: message, code: 'BAD_REQUEST', statusCode: 400 });
  }
  if (message === 'École non identifiée : en-tête d’école manquant ou invalide.') {
    return reply.code(400).send({ error: message, code: 'BAD_REQUEST', statusCode: 400 });
  }
  if (message === 'Période d’emploi du temps introuvable.' || message === 'Créneau introuvable.') {
    return reply.code(404).send({ error: message, code: 'NOT_FOUND', statusCode: 404 });
  }
  if (message === 'Le cours doit être programmé à une date et une heure futures.') {
    return reply.code(400).send({ error: message, code: 'BAD_REQUEST', statusCode: 400 });
  }
  if (message === 'La date est en dehors de la période d’emploi du temps choisie.') {
    return reply.code(400).send({
      error: message,
      code: 'SCHEDULE_DATE_OUTSIDE_PERIOD',
      statusCode: 400,
    });
  }
  if (message === 'Impossible de modifier l’emploi du temps à une date passée.') {
    return reply.code(409).send({
      error: message,
      code: 'SCHEDULE_PAST_LOCKED',
      statusCode: 409,
    });
  }
  if (message === 'Ce cours a déjà un pointage.') {
    return reply.code(409).send({
      error: 'Ce cours a déjà été pointé par le professeur : le supprimer ou le déplacer retirerait ses heures de la paie. Corrigez-le par une validation de la direction.',
      code: 'OCCURRENCE_ALREADY_ATTENDED',
      statusCode: 409,
    });
  }
  if (message === 'Ce cours a déjà eu lieu : il ne peut plus être modifié ni supprimé.') {
    return reply.code(409).send({
      error: message,
      code: 'SCHEDULE_PAST_LOCKED',
      statusCode: 409,
    });
  }
  if (message === 'Ce professeur a déjà un cours sur ce créneau.') {
    return reply.code(409).send({
      error: message,
      code: 'TEACHER_SCHEDULE_CONFLICT',
      statusCode: 409,
    });
  }
  if (message === 'Ce professeur est bloqué : impossible de lui attribuer un cours.') {
    return reply.code(409).send({
      error: message,
      code: 'TEACHER_BLOCKED',
      statusCode: 409,
    });
  }
  if (message === 'Affectez d’abord ce professeur à cette matière et à cette classe.') {
    return reply.code(400).send({
      error: 'Affectez ce professeur actif à cette matière et cette classe avant de créer un créneau.',
      code: 'TEACHER_ASSIGNMENT_REQUIRED',
      statusCode: 400,
    });
  }
  if (message === 'Associez d’abord une matière officielle à ce cours avant de le copier.') {
    return reply.code(409).send({
      error: 'Corrigez la matière officielle des créneaux historiques avant la copie.',
      code: 'SCHEDULE_SUBJECT_REPAIR_REQUIRED',
      statusCode: 409,
    });
  }
  if (message === 'La matière de ce cours est déjà renseignée.') {
    return reply.code(409).send({
      error: 'La matière de ce créneau est déjà renseignée.',
      code: 'SCHEDULE_SUBJECT_ALREADY_RESOLVED', statusCode: 409,
    });
  }
  if (message === 'Cette salle est déjà occupée sur ce créneau.') {
    return reply.code(409).send({
      error: message,
      code: 'ROOM_SCHEDULE_CONFLICT',
      statusCode: 409,
    });
  }
  if (message === 'Cette classe a déjà un cours sur ce créneau.') {
    return reply.code(409).send({
      error: message,
      code: 'CLASS_SCHEDULE_CONFLICT',
      statusCode: 409,
    });
  }

  request.log.error({ error }, '[schedule] unhandled error');
  return reply.code(500).send({
    error: 'Erreur interne. Réessayez dans un instant.',
    code: 'INTERNAL_ERROR',
    statusCode: 500,
  });
};

/**
 * BUG 1 - Résout la date à utiliser pour les requêtes de planning.
 *
 * Priorité : querystring `?date=YYYY-MM-DD` > date du jour.
 * Le frontend envoie toujours le lundi de la semaine sélectionnée,
 * ce qui permet au service de résoudre la période active correcte.
 */
const resolveDateParam = (query: unknown): Date => {
  const parsed = dateQuerySchema.safeParse(query);
  if (parsed.success && parsed.data.date) {
    // Forcer UTC pour éviter les décalages de fuseau horaire
    const d = new Date(`${parsed.data.date}T00:00:00.000Z`);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
};

// ─── Controller ────────────────────────────────────────────────────────────────

/**
 * Lectures `weekly` / `active` (audit F2-U1-02) : le professeur reste admis (Q2-U1-1 : inchangé) ; le personnel doit avoir
 * `schedule.view`, ou l'un des droits des écrans voisins qui lisent la même donnée (liste des classes de l'analyse des
 * professeurs, présences) : sans cela leur écran répondrait 403.
 */
const SCHEDULE_READ_PERMISSIONS = ['schedule.view', 'teachers.view', 'teachers.attendance.view', 'attendance.view'] as const;

export default async function scheduleController(app: FastifyInstance): Promise<void> {
  app.addHook('onResponse', async (request) => {
    await releaseTenantDb(request);
  });

  app.get(
    '/api/v1/schedule/periods',
    { preHandler: [requireStaffPermission('schedule.view'), attachTenantDb] },
    async (request, reply) => {
      try {
        const db = ensureTenantDb(request);
        await ensureScheduleTemporalColumns(db);
        const query = periodsListQuerySchema.parse(request.query ?? {});
        const periods = query.active === 'true'
          ? await listActiveSchedulePeriods(db, getTodayIso())
          : await listSchedulePeriods(db);
        return reply.send({ periods });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/schedule/periods',
    { preHandler: [requireStaffPermission('schedule.edit'), attachTenantDb] },
    async (request, reply) => {
      try {
        await ensureScheduleTemporalColumns(ensureTenantDb(request));
        const body = periodPayloadSchema.parse(request.body);
        const period = await createPeriodFromInput(ensureTenantDb(request), {
          name: body.name,
          validFrom: body.valid_from,
          validTo: body.valid_to,
          createdBy: request.user?.userId ?? null,
        });
        return reply.code(201).send({ period });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.put(
    '/api/v1/schedule/periods/:id',
    { preHandler: [requireStaffPermission('schedule.edit'), attachTenantDb] },
    async (request, reply) => {
      try {
        await ensureScheduleTemporalColumns(ensureTenantDb(request));
        const { id } = paramsIdSchema.parse(request.params);
        const body = periodUpdatePayloadSchema.parse(request.body);
        const period = await updatePeriodFromInput(ensureTenantDb(request), id, {
          name: body.name,
          validFrom: body.valid_from,
          validTo: body.valid_to,
          isActive: body.is_active,
        });
        if (!period) {
          return reply.code(404).send({
            error: 'Période d’emploi du temps introuvable.',
            code: 'NOT_FOUND',
            statusCode: 404,
          });
        }
        return reply.send({ period });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.post(
    '/api/v1/schedule/periods/:id/duplicate',
    { preHandler: [requireStaffPermission('schedule.edit'), attachTenantDb] },
    async (request, reply) => {
      try {
        await ensureScheduleTemporalColumns(ensureTenantDb(request));
        const { id } = paramsIdSchema.parse(request.params);
        const body = periodDuplicatePayloadSchema.parse(request.body);
        const duplicated = await duplicatePeriod(ensureTenantDb(request), id, {
          newName: body.new_name,
          newValidFrom: body.new_valid_from,
          newValidTo: body.new_valid_to,
          createdBy: request.user?.userId ?? null,
        });
        return reply.code(201).send({
          period: duplicated.period,
          copied_schedules_count: duplicated.copiedCount,
        });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/schedule/active',
    { preHandler: [requireTeacherOrStaffPermission(SCHEDULE_READ_PERMISSIONS), attachTenantDb] },
    async (request, reply) => {
      try {
        await ensureScheduleTemporalColumns(ensureTenantDb(request));
        // BUG 1 - Utiliser la date du querystring si fournie
        const date = resolveDateParam(request.query);
        const active = await getActiveSchedulesForDate(ensureTenantDb(request), date);
        return reply.send(active);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/schedule/weekly',
    { preHandler: [requireTeacherOrStaffPermission(SCHEDULE_READ_PERMISSIONS), attachTenantDb] },
    async (request, reply) => {
      try {
        await ensureScheduleTemporalColumns(ensureTenantDb(request));
        // BUG 1 - La clé du bug : `new Date()` ignorait le `?date=` du frontend.
        // Le frontend envoie le lundi de la semaine sélectionnée.
        // Le service résout ensuite la période active pour CETTE date,
        // pas pour aujourd'hui. Sans ça, naviguer sur n'importe quelle semaine
        // retournait toujours les créneaux de la période active aujourd'hui.
        const date = resolveDateParam(request.query);
        const tenantDb = ensureTenantDb(request);
        const [weekly, schoolYear] = await Promise.all([
          getWeeklySchedulesForDate(tenantDb, date),
          findScheduleDisplaySchoolYear(tenantDb),
        ]);
        return reply.send({
          date: weekly.date,
          schoolYear,
          period: weekly.period,
          schedules: weekly.schedules,
          teachers: weekly.teachers,
          classes: weekly.classes,
          rooms: weekly.rooms,
          time_slots: weekly.timeSlots,
        });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.get(
    '/api/v1/schedule/teacher/me',
    { preHandler: [authenticateRequest, attachTenantDb] },
    async (request, reply) => {
      try {
        const userId = request.user?.userId;
        if (!userId) {
          return reply.code(401).send({
            error: 'Authentification requise. Reconnectez-vous.',
            code: 'UNAUTHORIZED',
            statusCode: 401,
          });
        }
        const tenantDb = ensureTenantDb(request);
        await ensureScheduleTemporalColumns(tenantDb);
        const teacherId = await findTeacherIdByUserId(tenantDb, userId);
        if (!teacherId) {
          throw new Error('Profil professeur introuvable.');
        }
        // /teacher/me retourne toujours les cours du jour - pas de ?date= ici
        const payload = await getActiveSchedulesForDate(tenantDb, new Date(), teacherId);
        return reply.send(payload);
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.patch('/api/v1/schedule/:id/subject', {
    preHandler: [requireStaffPermission('schedule.edit'), attachTenantDb],
  }, async (request, reply) => {
    try {
      const { id } = paramsIdSchema.parse(request.params);
      const { subject_id: subjectId } = repairSubjectSchema.parse(request.body);
      const repaired = await repairHistoricalScheduleSubject(ensureTenantDb(request), id, subjectId);
      if (!repaired) return reply.code(404).send({
        error: 'Cours introuvable.', code: 'NOT_FOUND', statusCode: 404,
      });
      return reply.send({ id, subjectId });
    } catch (error) {
      return handleError(request, reply, error);
    }
  });

  app.post(
    '/api/v1/schedule',
    { preHandler: [requireStaffPermission('schedule.edit'), attachTenantDb] },
    async (request, reply) => {
      try {
        const body = schedulePayloadSchema.parse(request.body);
        const created = await createScheduleEntry(ensureTenantDb(request), body);
        return reply.code(201).send({ schedule: created });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.put( // c'est ici que la logique de portée (updateScope) est appliquée - mise à jour d'un créneau existant avec différentes options de portée (cette occurrence, toutes les occurrences, cette et suivantes)
    '/api/v1/schedule/:id',
    { preHandler: [requireStaffPermission('schedule.edit'), attachTenantDb] },
    async (request, reply) => {
      try {
        const { id } = paramsIdSchema.parse(request.params);
        const body = schedulePayloadSchema.parse(request.body);
        const outcome = await updateScheduleEntry(ensureTenantDb(request), id, body);
        const effectiveFrom = outcome.effectiveFrom;

        if (outcome.kind === 'occurrence') {
          return reply.send({
            schedule: outcome.created,
            original_schedule_id: id,
            occurrence_date: effectiveFrom,
          });
        }
        if (outcome.kind === 'versioned') {
          return reply.send({
            schedule: outcome.created,
            replaced_schedule_id: id,
            change_effective_from: effectiveFrom,
          });
        }
        if (!outcome.updated) {
          return reply.code(404).send({
            error: 'Cours introuvable.',
            code: 'NOT_FOUND',
            statusCode: 404,
          });
        }
        return reply.send({ schedule: outcome.updated });
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );

  app.delete(
    '/api/v1/schedule/:id',
    { preHandler: [requireStaffPermission('schedule.edit'), attachTenantDb] },
    async (request, reply) => {
      try {
        const { id } = paramsIdSchema.parse(request.params);
        const query = effectiveFromQuerySchema.parse(request.query ?? {});
        const found = await deleteScheduleEntry(ensureTenantDb(request), id, {
          effectiveFrom: query.effective_from,
          deleteScope: query.delete_scope,
        });
        if (!found) {
          return reply.code(404).send({
            error: 'Cours introuvable.',
            code: 'NOT_FOUND',
            statusCode: 404,
          });
        }
        return reply.code(204).send();
      } catch (error) {
        return handleError(request, reply, error);
      }
    }
  );
}
