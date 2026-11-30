import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

import { withTenantSchema } from '../../shared/database/db.js';
import { normalizeUploadMime } from '../../shared/files/document-upload.js';
import {
  checkStudentAccess,
  ParentAccessError,
  requireParent,
  requireStaffPermission,
  requireTeacherPermission,
} from '../../shared/middleware/auth.middleware.js';
import { buildLessonLogService } from './lesson-log.service.js';
import { isLocalStorage, readLocalAttachment, verifyLocalSignature } from './lesson-log.storage.js';
import {
  attachmentIdParamsSchema,
  attachmentParamsSchema,
  correctionBodySchema,
  directionFiltersSchema,
  directionListQuerySchema,
  entryIdParamsSchema,
  LessonLogError,
  localFileParamsSchema,
  localFileQuerySchema,
  parentEntryParamsSchema,
  parentListQuerySchema,
  parentStudentParamsSchema,
  publishBulkBodySchema,
  reminderBodySchema,
  reminderHistoryQuerySchema,
  saveEntryBodySchema,
  sessionParamsSchema,
  teacherSessionsQuerySchema,
  updateSettingsBodySchema,
} from './lesson-log.types.js';

/** Cahier de textes : HTTP uniquement (parsing, garde de droits, appel du service, réponse). */

const ABSOLUTE_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

const handleError = (request: FastifyRequest, reply: FastifyReply, error: unknown): FastifyReply => {
  if (error instanceof ZodError) {
    return reply.code(400).send({
      error: error.issues[0]?.message ?? 'Requête invalide',
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      details: error.issues,
    });
  }
  if (error instanceof LessonLogError || error instanceof ParentAccessError) {
    return reply.code(error.statusCode).send({ error: error.message, code: error.code, statusCode: error.statusCode });
  }
  request.log.error({ err: error }, '[lesson-log] Unexpected error');
  return reply.code(500).send({ error: 'Erreur interne', code: 'INTERNAL_ERROR', statusCode: 500 });
};

const actorOf = (request: FastifyRequest) => ({ userId: request.user!.userId, role: request.claims!.role });

const run = <T>(request: FastifyRequest, work: (service: ReturnType<typeof buildLessonLogService>) => Promise<T>): Promise<T> =>
  withTenantSchema(request.claims!.schemaName, (tenantDb) => work(buildLessonLogService(tenantDb)));

const CONSULT = requireStaffPermission('cahier_textes.consulter');
const VALIDATE = requireStaffPermission('cahier_textes.valider');
const REMIND = requireStaffPermission('cahier_textes.relancer');
const CONFIGURE = requireStaffPermission('cahier_textes.parametrer');
const WRITE = requireTeacherPermission('cahier_textes.saisir');

export default async function lessonLogController(app: FastifyInstance): Promise<void> {
  // ── Professeur ────────────────────────────────────────────────────────────

  app.get('/api/v1/cahier-textes/teacher/summary', { preHandler: WRITE }, async (request, reply) => {
    try {
      return reply.send(await run(request, (service) => service.teacherSummary(request.user!.userId)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/cahier-textes/teacher/sessions', { preHandler: WRITE }, async (request, reply) => {
    try {
      const query = teacherSessionsQuerySchema.parse(request.query ?? {});
      return reply.send(await run(request, (service) => service.teacherList(request.user!.userId, query)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/cahier-textes/teacher/sessions/:scheduleId/:sessionDate', { preHandler: WRITE }, async (request, reply) => {
    try {
      const key = sessionParamsSchema.parse(request.params ?? {});
      return reply.send(await run(request, (service) => service.teacherSessionContext(request.user!.userId, key)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.post('/api/v1/cahier-textes/teacher/entries', { preHandler: WRITE }, async (request, reply) => {
    try {
      const body = saveEntryBodySchema.parse(request.body ?? {});
      return reply.code(201).send(await run(request, (service) => service.saveEntry(request.user!.userId, body)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.put('/api/v1/cahier-textes/teacher/entries/:id', { preHandler: WRITE }, async (request, reply) => {
    try {
      const { id } = entryIdParamsSchema.parse(request.params ?? {});
      const body = saveEntryBodySchema.parse(request.body ?? {});
      return reply.send(await run(request, (service) => service.saveEntry(request.user!.userId, body, id)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.delete('/api/v1/cahier-textes/teacher/entries/:id', { preHandler: WRITE }, async (request, reply) => {
    try {
      const { id } = entryIdParamsSchema.parse(request.params ?? {});
      await run(request, (service) => service.deleteDraft(request.user!.userId, id));
      return reply.send({ deleted: true });
    } catch (error) { return handleError(request, reply, error); }
  });

  app.post('/api/v1/cahier-textes/teacher/entries/:id/attachments', { preHandler: WRITE }, async (request, reply) => {
    try {
      const { id } = entryIdParamsSchema.parse(request.params ?? {});
      const file = await request.file({ limits: { fileSize: ABSOLUTE_MAX_UPLOAD_BYTES, files: 1 } });
      if (!file) throw new LessonLogError('Fichier requis.', 400, 'ATTACHMENT_REQUIRED');
      const buffer = await file.toBuffer();
      if (file.file.truncated) throw new LessonLogError('Fichier trop lourd.', 413, 'ATTACHMENT_TOO_LARGE');
      const schemaName = request.claims!.schemaName;
      const attachment = await run(request, (service) => service.uploadAttachment(request.user!.userId, schemaName, id, {
        buffer, fileName: file.filename, mimeType: normalizeUploadMime(file.mimetype),
      }));
      return reply.code(201).send({ attachment });
    } catch (error) { return handleError(request, reply, error); }
  });

  app.delete('/api/v1/cahier-textes/teacher/entries/:id/attachments/:attachmentId', { preHandler: WRITE }, async (request, reply) => {
    try {
      const { id, attachmentId } = attachmentParamsSchema.parse(request.params ?? {});
      await run(request, (service) => service.deleteAttachment(request.user!.userId, id, attachmentId));
      return reply.send({ deleted: true });
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/cahier-textes/teacher/attachments/:attachmentId/download', { preHandler: WRITE }, async (request, reply) => {
    try {
      const { attachmentId } = attachmentIdParamsSchema.parse(request.params ?? {});
      const schemaName = request.claims!.schemaName;
      return reply.send(await run(request, (service) => service.downloadForTeacher(request.user!.userId, schemaName, attachmentId)));
    } catch (error) { return handleError(request, reply, error); }
  });

  // ── Direction ─────────────────────────────────────────────────────────────

  app.get('/api/v1/cahier-textes/summary', { preHandler: CONSULT }, async (request, reply) => {
    try {
      const filters = directionFiltersSchema.parse(request.query ?? {});
      return reply.send(await run(request, (service) => service.directionSummary(filters)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/cahier-textes/late-badge', { preHandler: CONSULT }, async (request, reply) => {
    try {
      return reply.send(await run(request, (service) => service.lateBadge()));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/cahier-textes/sessions', { preHandler: CONSULT }, async (request, reply) => {
    try {
      const query = directionListQuerySchema.parse(request.query ?? {});
      return reply.send(await run(request, (service) => service.directionList(query)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/cahier-textes/sessions/:scheduleId/:sessionDate', { preHandler: CONSULT }, async (request, reply) => {
    try {
      const key = sessionParamsSchema.parse(request.params ?? {});
      return reply.send(await run(request, (service) => service.directionDetail(key)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/cahier-textes/attachments/:attachmentId/download', { preHandler: CONSULT }, async (request, reply) => {
    try {
      const { attachmentId } = attachmentIdParamsSchema.parse(request.params ?? {});
      const schemaName = request.claims!.schemaName;
      return reply.send(await run(request, (service) => service.downloadForStaff(schemaName, attachmentId)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.post('/api/v1/cahier-textes/entries/:id/publish', { preHandler: VALIDATE }, async (request, reply) => {
    try {
      const { id } = entryIdParamsSchema.parse(request.params ?? {});
      return reply.send(await run(request, (service) => service.publish(actorOf(request), [id])));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.post('/api/v1/cahier-textes/entries/publish', { preHandler: VALIDATE }, async (request, reply) => {
    try {
      const { entryIds } = publishBulkBodySchema.parse(request.body ?? {});
      return reply.send(await run(request, (service) => service.publish(actorOf(request), entryIds)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.post('/api/v1/cahier-textes/entries/:id/request-correction', { preHandler: VALIDATE }, async (request, reply) => {
    try {
      const { id } = entryIdParamsSchema.parse(request.params ?? {});
      const { comment } = correctionBodySchema.parse(request.body ?? {});
      return reply.send(await run(request, (service) => service.requestCorrection(actorOf(request), id, comment)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.post('/api/v1/cahier-textes/entries/:id/archive', { preHandler: VALIDATE }, async (request, reply) => {
    try {
      const { id } = entryIdParamsSchema.parse(request.params ?? {});
      return reply.send(await run(request, (service) => service.archive(actorOf(request), id)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.post('/api/v1/cahier-textes/reminders', { preHandler: REMIND }, async (request, reply) => {
    try {
      const body = reminderBodySchema.parse(request.body ?? {});
      return reply.code(201).send(await run(request, (service) => service.sendReminders(actorOf(request), body)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/cahier-textes/reminders', { preHandler: REMIND }, async (request, reply) => {
    try {
      const key = reminderHistoryQuerySchema.parse(request.query ?? {});
      return reply.send({ items: await run(request, (service) => service.reminderHistory(key)) });
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/cahier-textes/settings', { preHandler: CONSULT }, async (request, reply) => {
    try {
      return reply.send(await run(request, (service) => service.getSettings()));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.put('/api/v1/cahier-textes/settings', { preHandler: CONFIGURE }, async (request, reply) => {
    try {
      const body = updateSettingsBodySchema.parse(request.body ?? {});
      return reply.send(await run(request, (service) => service.updateSettings(actorOf(request), body)));
    } catch (error) { return handleError(request, reply, error); }
  });

  // ── Parent (lecture limitée à ses enfants, entrées publiées seulement) ───

  app.get('/api/v1/parent/students/:studentId/cahier-textes', { preHandler: requireParent }, async (request, reply) => {
    try {
      const { studentId } = parentStudentParamsSchema.parse(request.params ?? {});
      checkStudentAccess(request, studentId);
      const { filter, gradingPeriodId, month } = parentListQuerySchema.parse(request.query ?? {});
      return reply.send(await run(request, (service) => service.parentList(studentId, filter, { gradingPeriodId, month })));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/parent/students/:studentId/cahier-textes/:entryId', { preHandler: requireParent }, async (request, reply) => {
    try {
      const { studentId, entryId } = parentEntryParamsSchema.parse(request.params ?? {});
      checkStudentAccess(request, studentId);
      return reply.send(await run(request, (service) => service.parentDetail(studentId, entryId)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/parent/students/:studentId/cahier-textes/attachments/:attachmentId/download', { preHandler: requireParent }, async (request, reply) => {
    try {
      const { studentId } = parentStudentParamsSchema.parse(request.params ?? {});
      const { attachmentId } = attachmentIdParamsSchema.parse(request.params ?? {});
      checkStudentAccess(request, studentId);
      const schemaName = request.claims!.schemaName;
      return reply.send(await run(request, (service) => service.downloadForParent(schemaName, studentId, attachmentId)));
    } catch (error) { return handleError(request, reply, error); }
  });

  // ── Téléchargement local signé (développement / tests, sans R2) ──────────
  // La signature HMAC (5 min) vaut autorisation : elle n'est délivrée qu'après le contrôle des droits.
  app.get('/api/v1/cahier-textes/files/:schema/:attachmentId', async (request, reply) => {
    try {
      if (!isLocalStorage()) return reply.code(404).send({ error: 'Introuvable', code: 'NOT_FOUND', statusCode: 404 });
      const { schema, attachmentId } = localFileParamsSchema.parse(request.params ?? {});
      const { exp, sig } = localFileQuerySchema.parse(request.query ?? {});
      if (!verifyLocalSignature(schema, attachmentId, exp, sig)) {
        return reply.code(403).send({ error: 'Lien expiré ou invalide', code: 'SIGNED_URL_INVALID', statusCode: 403 });
      }
      const attachment = await withTenantSchema(schema, (tenantDb) => buildLessonLogService(tenantDb).findAttachmentForLocalDownload(attachmentId));
      if (!attachment) return reply.code(404).send({ error: 'Introuvable', code: 'NOT_FOUND', statusCode: 404 });
      const buffer = await readLocalAttachment(attachment.storage_key);
      return reply
        .header('content-type', attachment.mime_type)
        .header('content-disposition', `attachment; filename="${attachment.file_name.replace(/"/g, '')}"`)
        .header('cache-control', 'private, no-store')
        .send(buffer);
    } catch (error) { return handleError(request, reply, error); }
  });
}
