import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';
import type { Queue } from 'bullmq';

import { withTenantSchema } from '../../shared/database/db.js';
import { requirePermission } from '../../shared/middleware/auth.middleware.js';
import { deleteFromR2, isR2Configured, presignDownload, uploadBuffer } from '../../shared/storage/r2.js';
import {
  ALLOWED_DOCUMENT_MIME,
  GENERIC_BINARY_MIME,
  normalizeUploadMime,
  verifyDocumentUpload,
} from '../../shared/files/document-upload.js';
import {
  buildEnrollmentsService,
  buildStudentDocumentStorageKey,
  EnrollmentsModuleError,
  isStudentDocumentStorageKey,
} from './enrollments.service.js';
import type { PdfExportQueueHandle } from '../billing/billing.queue.js';
import { FinanceModuleError } from '../finance/finance.service.js';
import type { NotificationJobData } from '../notifications/notifications.queue.js';
import { SubscriptionsModuleError } from '../subscriptions/subscriptions.service.js';
import { emitEnrollmentDocumentsMissing } from './enrollments.events.js';
import {
  createEnrollmentBodySchema,
  confirmEnrollmentPaymentBodySchema,
  createRequiredDocumentTypeBodySchema,
  createRequiredDocumentTypesBodySchema,
  enrollmentListQuerySchema,
  reEnrollmentCandidatesQuerySchema,
  requiredDocumentListQuerySchema,
  syncRequiredDocumentTypesBodySchema,
  studentParamsSchema,
  updateEnrollmentBodySchema,
  updateRequiredDocumentTypeBodySchema,
  updateStudentDocumentBodySchema,
  upsertStudentDocumentBodySchema,
  uuidParamsSchema,
} from './enrollments.types.js';

const handleError = (request: FastifyRequest, reply: FastifyReply, error: unknown) => {
  if (error instanceof ZodError) return reply.code(400).send({ error: 'Requête invalide : vérifiez les informations saisies.', code: 'VALIDATION_ERROR', statusCode: 400, details: error.issues });
  if (error instanceof EnrollmentsModuleError) return reply.code(error.statusCode).send({ error: error.message, code: error.code, statusCode: error.statusCode });
  if (error instanceof FinanceModuleError) return reply.code(error.statusCode).send({ error: error.message, code: error.code, statusCode: error.statusCode, ...(error.context ? { context: error.context } : {}) });
  if (error instanceof SubscriptionsModuleError) return reply.code(error.statusCode).send({ error: error.message, code: error.code, statusCode: error.statusCode });
  request.log.error({ err: error }, '[enrollments] Unexpected error');
  return reply.code(500).send({ error: 'Erreur interne. Réessayez dans un instant.', code: 'INTERNAL_ERROR', statusCode: 500 });
};

const withService = <T>(request: FastifyRequest, run: (service: ReturnType<typeof buildEnrollmentsService>) => Promise<T>) =>
  withTenantSchema(request.claims!.schemaName, (db) => run(buildEnrollmentsService(db, request.claims!.schemaName)));

export default async function enrollmentsController(
  app: FastifyInstance,
  options: { pdfQueue?: PdfExportQueueHandle; smsQueue?: Queue<NotificationJobData> } = {}
): Promise<void> {
  app.get('/api/v1/enrollments', { preHandler: requirePermission('enrollments.view') }, async (request, reply) => {
    try {
      const query = enrollmentListQuerySchema.parse(request.query ?? {});
      return reply.send(await withService(request, (service) => service.listEnrollments({
        ...(query.school_year_id ? { schoolYearId: query.school_year_id } : {}),
        ...(query.level_id ? { levelId: query.level_id } : {}),
        ...(query.class_id ? { classId: query.class_id } : {}),
        ...(query.status ? { status: query.status } : {}),
        ...(query.type ? { type: query.type } : {}),
        ...(query.documents ? { documents: query.documents } : {}),
        ...(query.search ? { search: query.search } : {}),
        page: query.page,
        limit: query.limit,
      })));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/enrollments/re-enrollment/candidates', { preHandler: requirePermission('enrollments.view') }, async (request, reply) => {
    try {
      const query = reEnrollmentCandidatesQuerySchema.parse(request.query ?? {});
      return reply.send(await withService(request, (service) => service.listReEnrollmentCandidates({
        ...(query.school_year_id ? { schoolYearId: query.school_year_id } : {}),
        campaignStatus: query.campaign_status,
        ...(query.source_school_year_id ? { sourceSchoolYearId: query.source_school_year_id } : {}),
        ...(query.source_school_year_label ? { sourceSchoolYearLabel: query.source_school_year_label } : {}),
        ...(query.level_id ? { levelId: query.level_id } : {}),
        ...(query.class_id ? { classId: query.class_id } : {}),
        ...(query.search ? { search: query.search } : {}),
        page: query.page,
        limit: query.limit,
      })));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/enrollments/re-enrollment/historical-sources', { preHandler: requirePermission('enrollments.view') }, async (request, reply) => {
    try {
      return reply.send({ schoolYearLabels: await withService(request, (service) => service.listHistoricalSourceYears()) });
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/enrollments/re-enrollment/students/:studentId/summary', { preHandler: requirePermission('enrollments.view') }, async (request, reply) => {
    try {
      const { studentId } = studentParamsSchema.parse(request.params);
      const canViewFinance = Boolean(request.permissions?.has('tuition.view') || request.permissions?.has('payments.view') || request.permissions?.has('payments.record'));
      return reply.send(await withService(request, (service) => service.getStudentAcademicSummary(studentId, canViewFinance)));
    } catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/students/:studentId/academic-history', { preHandler: requirePermission('students.view') }, async (request, reply) => {
    try {
      const { studentId } = studentParamsSchema.parse(request.params);
      const canViewFinance = Boolean(request.permissions?.has('tuition.view') || request.permissions?.has('payments.view') || request.permissions?.has('payments.record'));
      return reply.send(await withService(request, (service) => service.getStudentAcademicSummary(studentId, canViewFinance)));
    } catch (error) {
      if (error instanceof EnrollmentsModuleError && error.statusCode === 404) {
        request.log.warn({ code: error.code, studentId: (request.params as { studentId?: string }).studentId }, '[students] Academic history unavailable');
      }
      return handleError(request, reply, error);
    }
  });

  app.get('/api/v1/students/:studentId/academic-years/:schoolYearId/results', { preHandler: requirePermission('evaluations.view') }, async (request, reply) => {
    if (!request.permissions?.has('students.view')) {
      return reply.code(403).send({ error: 'Vous n’avez pas accès au dossier de cet élève.', code: 'FORBIDDEN', statusCode: 403 });
    }
    try {
      const { studentId, schoolYearId } = z.object({ studentId: z.uuid(), schoolYearId: z.uuid() }).parse(request.params);
      return reply.send(await withService(request, (service) => service.getStudentYearResults(studentId, schoolYearId)));
    } catch (error) {
      if (error instanceof EnrollmentsModuleError && error.statusCode === 404) {
        request.log.warn({ code: error.code, studentId: (request.params as { studentId?: string }).studentId, schoolYearId: (request.params as { schoolYearId?: string }).schoolYearId }, '[students] Student year results unavailable');
      }
      return handleError(request, reply, error);
    }
  });

  app.get('/api/v1/enrollments/:id', { preHandler: requirePermission('enrollments.view') }, async (request, reply) => {
    try { const { id } = uuidParamsSchema.parse(request.params); return reply.send({ enrollment: await withService(request, (service) => service.getEnrollment(id)) }); }
    catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/enrollments/:id/payment-summary', { preHandler: requirePermission('enrollments.confirm_payment') }, async (request, reply) => {
    try { const { id } = uuidParamsSchema.parse(request.params); return reply.send(await withService(request, (service) => service.getPaymentSummary(id))); }
    catch (error) { return handleError(request, reply, error); }
  });

  app.post('/api/v1/enrollments', { preHandler: requirePermission('enrollments.create') }, async (request, reply) => {
    try { const body = createEnrollmentBodySchema.parse(request.body); return reply.code(201).send(await withService(request, (service) => service.createEnrollment(body))); }
    catch (error) { return handleError(request, reply, error); }
  });

  app.patch('/api/v1/enrollments/:id', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try { const { id } = uuidParamsSchema.parse(request.params); const body = updateEnrollmentBodySchema.parse(request.body); return reply.send({ enrollment: await withService(request, (service) => service.updateEnrollment(id, body)) }); }
    catch (error) { return handleError(request, reply, error); }
  });

  // F2-U2-03 : élève sans rien à payer (bourse à 100 %, scolarité soldée) : confirmation sans paiement ni reçu.
  app.post('/api/v1/enrollments/:id/confirm-without-payment', { preHandler: requirePermission('enrollments.confirm_payment') }, async (request, reply) => {
    try {
      const { id } = uuidParamsSchema.parse(request.params);
      const result = await withService(request, (service) =>
        service.confirmWithoutPayment(id, { userId: request.user!.userId, role: request.claims!.role }));
      return reply.send(result);
    } catch (error) { return handleError(request, reply, error); }
  });

  app.post('/api/v1/enrollments/:id/confirm-payment', { preHandler: requirePermission('enrollments.confirm_payment') }, async (request, reply) => {
    try {
      const { id } = uuidParamsSchema.parse(request.params);
      const body = confirmEnrollmentPaymentBodySchema.parse(request.body);
      const result = await withService(request, (service) => service.confirmPayment(id, request.user!.userId, { ...body, actorRole: request.claims!.role }));
      const job = options.pdfQueue && result.payment
        ? await options.pdfQueue.add('tuition-receipt', {
            type: 'tuition-receipt',
            schemaName: request.claims!.schemaName,
            paymentId: result.payment.id,
          }, { removeOnComplete: 100, removeOnFail: 100 })
        : null;
      let subscriptionNotificationJobId: string | null = null;
      if (result.subscription && result.subscription.parentPhone && options.smsQueue) {
        try {
          const studentName = `${result.enrollment.studentFirstName} ${result.enrollment.studentLastName}`.trim();
          const notificationJob = await options.smsQueue.add('send-sms', {
            type: 'send-sms',
            to: result.subscription.parentPhone,
            recipientPhone: result.subscription.parentPhone,
            message: `Alertes Parents est actif pour ${studentName} pendant ${result.subscription.durationMonths} mois, du ${result.subscription.startsAt} au ${result.subscription.endsAt}. Montant encaissé : ${result.subscription.amountFcfa} FCFA.`,
            notificationType: 'custom',
            schemaName: request.claims!.schemaName,
            relatedId: result.subscription.id,
            queueRef: `enrollment-subscription-${result.subscription.id}`,
          }, { removeOnComplete: 100, removeOnFail: 100 });
          subscriptionNotificationJobId = String(notificationJob.id ?? '');
        } catch (error) {
          request.log.error({ err: error, subscriptionId: result.subscription.id }, '[enrollments] Failed to queue parent alerts confirmation');
        }
      }
      return reply.send({
        ...result,
        receiptJobId: job?.id,
        subscriptionNotificationJobId,
        subscriptionNotificationQueued: !result.subscription || !result.subscription.parentPhone
          ? null
          : Boolean(subscriptionNotificationJobId),
      });
    }
    catch (error) { return handleError(request, reply, error); }
  });

  app.delete('/api/v1/enrollments/:id', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try { const { id } = uuidParamsSchema.parse(request.params); return reply.send(await withService(request, (service) => service.deleteEnrollment(id))); }
    catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/required-document-types', { preHandler: requirePermission('enrollments.view') }, async (request, reply) => {
    try { const query = requiredDocumentListQuerySchema.parse(request.query ?? {}); return reply.send({ documentTypes: await withService(request, (service) => service.listRequiredDocumentTypes(query.level_id)) }); }
    catch (error) { return handleError(request, reply, error); }
  });
  app.get('/api/v1/required-document-levels', { preHandler: requirePermission('enrollments.view') }, async (request, reply) => {
    try { return reply.send({ levels: await withService(request, (service) => service.listRequiredDocumentLevels()) }); }
    catch (error) { return handleError(request, reply, error); }
  });
  app.post('/api/v1/required-document-types', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try { const body = createRequiredDocumentTypeBodySchema.parse(request.body); return reply.code(201).send({ documentType: await withService(request, (service) => service.createRequiredDocumentType(body)) }); }
    catch (error) { return handleError(request, reply, error); }
  });
  app.post('/api/v1/required-document-types/bulk', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try {
      const body = createRequiredDocumentTypesBodySchema.parse(request.body);
      return reply.code(201).send({ documentTypes: await withService(request, (service) => service.createRequiredDocumentTypes(body)) });
    } catch (error) { return handleError(request, reply, error); }
  });
  app.put('/api/v1/required-document-types/bulk', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try {
      const body = syncRequiredDocumentTypesBodySchema.parse(request.body);
      return reply.send({ documentTypes: await withService(request, (service) => service.syncRequiredDocumentTypes(body)) });
    } catch (error) { return handleError(request, reply, error); }
  });
  app.patch('/api/v1/required-document-types/:id', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try { const { id } = uuidParamsSchema.parse(request.params); const body = updateRequiredDocumentTypeBodySchema.parse(request.body); return reply.send({ documentType: await withService(request, (service) => service.updateRequiredDocumentType(id, body)) }); }
    catch (error) { return handleError(request, reply, error); }
  });
  app.delete('/api/v1/required-document-types/:id', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try { const { id } = uuidParamsSchema.parse(request.params); return reply.send(await withService(request, (service) => service.deleteRequiredDocumentType(id))); }
    catch (error) { return handleError(request, reply, error); }
  });

  app.get('/api/v1/students/:studentId/enrollment-documents', { preHandler: requirePermission('enrollments.view') }, async (request, reply) => {
    try { const { studentId } = studentParamsSchema.parse(request.params); return reply.send(await withService(request, async (service) => ({ documents: await service.listStudentDocuments(studentId), student: await service.getStudentDocumentsOwner(studentId) }))); }
    catch (error) { return handleError(request, reply, error); }
  });
  app.post('/api/v1/students/:studentId/enrollment-documents/verify', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try {
      const { studentId } = studentParamsSchema.parse(request.params);
      const result = await withService(request, (service) => service.verifyStudentDocuments(studentId));
      if (result.notification) {
        emitEnrollmentDocumentsMissing({
          tenantId: request.claims!.tenantId ?? request.claims!.schemaName,
          schemaName: request.claims!.schemaName,
          studentId,
          ...result.notification,
        });
      }
      return reply.send({
        documents: result.documents,
        missingMandatoryDocuments: result.missingMandatoryDocuments,
        dossierComplete: result.dossierComplete,
        notificationQueued: result.notification !== null,
      });
    } catch (error) { return handleError(request, reply, error); }
  });
  app.post('/api/v1/students/:studentId/enrollment-documents', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try { const { studentId } = studentParamsSchema.parse(request.params); const body = upsertStudentDocumentBodySchema.parse(request.body); return reply.code(201).send({ document: await withService(request, (service) => service.upsertStudentDocument({ studentId, ...body })) }); }
    catch (error) { return handleError(request, reply, error); }
  });
  app.patch('/api/v1/student-documents/:id', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try { const { id } = uuidParamsSchema.parse(request.params); const body = updateStudentDocumentBodySchema.parse(request.body); return reply.send({ document: await withService(request, (service) => service.updateStudentDocument(id, body)) }); }
    catch (error) { return handleError(request, reply, error); }
  });
  app.get('/api/v1/student-documents/:id/download', { preHandler: requirePermission('enrollments.view') }, async (request, reply) => {
    try {
      const { id } = uuidParamsSchema.parse(request.params);
      const document = await withService(request, (service) => service.getStudentDocument(id));
      if (document.r2Key) {
        if (!isStudentDocumentStorageKey(document.r2Key, request.claims!.schemaName, document.studentId)) {
          request.log.warn({ documentId: id }, '[enrollments] foreign storage key refused on download');
          throw new EnrollmentsModuleError('Fichier du document introuvable.', 404, 'DOCUMENT_FILE_NOT_FOUND');
        }
        if (!isR2Configured()) throw new EnrollmentsModuleError('Le stockage des documents est indisponible. Réessayez plus tard.', 503, 'DOCUMENT_STORAGE_UNAVAILABLE');
        return reply.send({ url: await presignDownload(document.r2Key, 300) });
      }
      if (document.fileUrl) return reply.send({ url: document.fileUrl });
      throw new EnrollmentsModuleError('Fichier du document introuvable.', 404, 'DOCUMENT_FILE_NOT_FOUND');
    } catch (error) { return handleError(request, reply, error); }
  });
  app.delete('/api/v1/student-documents/:id', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try {
      const { id } = uuidParamsSchema.parse(request.params);
      const document = await withService(request, (service) => service.getStudentDocument(id));
      if (document.r2Key && isR2Configured()) {
        // Une clé hors du préfixe de l'élève n'est jamais supprimée du bucket partagé.
        if (isStudentDocumentStorageKey(document.r2Key, request.claims!.schemaName, document.studentId)) {
          await deleteFromR2(document.r2Key);
        } else {
          request.log.warn({ documentId: id }, '[enrollments] foreign storage key not deleted');
        }
      }
      return reply.send(await withService(request, (service) => service.deleteStudentDocument(id)));
    }
    catch (error) { return handleError(request, reply, error); }
  });

  app.post('/api/v1/students/:studentId/enrollment-documents/upload', { preHandler: requirePermission('enrollments.edit') }, async (request, reply) => {
    try {
      const { studentId } = studentParamsSchema.parse(request.params);
      if (!isR2Configured()) throw new EnrollmentsModuleError('Le stockage des documents est indisponible. Réessayez plus tard.', 503, 'DOCUMENT_STORAGE_UNAVAILABLE');
      const file = await request.file();
      if (!file) throw new EnrollmentsModuleError('Aucun fichier reçu.', 400, 'FILE_REQUIRED');
      // Rejet rapide d'un type annoncé manifestement hors liste ; les octets décident ensuite (F-T1-06).
      const declaredMime = normalizeUploadMime(file.mimetype);
      if (!ALLOWED_DOCUMENT_MIME.has(declaredMime) && declaredMime !== GENERIC_BINARY_MIME) {
        throw new EnrollmentsModuleError('Type de document non pris en charge.', 400, 'INVALID_FILE_TYPE');
      }
      const field = file.fields.documentTypeId;
      const firstField = Array.isArray(field) ? field[0] : field;
      const documentTypeId = z.string().uuid().parse(
        firstField?.type === 'field' ? firstField.value : undefined
      );
      await withService(request, (service) => service.assertDocumentTypeAllowed(studentId, documentTypeId));
      const buffer = await file.toBuffer();
      if (buffer.length > 10 * 1024 * 1024) throw new EnrollmentsModuleError('Fichier trop volumineux (10 Mo maximum).', 400, 'FILE_TOO_LARGE');
      // Audit F-T1-06 : type réel déduit des octets (comme le module documents), jamais du nom ni
      // du Content-Type client. Extension et Content-Type de stockage viennent du type réel.
      const verdict = verifyDocumentUpload(buffer, declaredMime);
      if (!verdict.ok) {
        if (verdict.reason === 'empty') throw new EnrollmentsModuleError('Le fichier est vide.', 400, 'FILE_EMPTY');
        if (verdict.reason === 'mismatch') throw new EnrollmentsModuleError('Le contenu du fichier ne correspond pas à son type déclaré.', 400, 'FILE_MIME_MISMATCH');
        throw new EnrollmentsModuleError('Type de document non pris en charge.', 400, 'INVALID_FILE_TYPE');
      }
      const key = buildStudentDocumentStorageKey(request.claims!.schemaName, studentId, `${randomUUID()}.${verdict.extension}`);
      await uploadBuffer(key, buffer, verdict.mime);
      const document = await withService(request, (service) => service.upsertStudentDocument({ studentId, documentTypeId, status: 'provided', r2Key: key }));
      return reply.code(201).send({ document });
    } catch (error) { return handleError(request, reply, error); }
  });
}
