import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, z } from 'zod';

import { withTenantSchema } from '../../shared/database/db.js';
import { requireDirectorOrSecretary } from '../../shared/middleware/auth.middleware.js';
import { normalizeUploadMime, verifyDocumentUpload } from '../../shared/files/document-upload.js';

import {
  DocumentsModuleError,
  buildDocumentsService,
} from './documents.service.js';

const MAX_UPLOAD_SIZE_BYTES = 10 * 1024 * 1024;
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const entityParamsSchema = z.object({
  entityType: z.enum(['teacher', 'student']),
  entityId: z.string().regex(UUID_REGEX),
});

const documentParamsSchema = z.object({
  id: z.string().regex(UUID_REGEX),
});

const downloadQuerySchema = z.object({
  raw: z.enum(['true', 'false']).optional(),
});

type UploadPayload = {
  type: string;
  name: string;
  fileName: string;
  contentType: string;
  fileBuffer: Buffer;
};

const normalizeString = (value: unknown): string => {
  if (typeof value !== 'string') {
    return '';
  }

  return value.trim();
};

const resolveBaseUrl = (request: FastifyRequest): string => {
  const configured = process.env.APP_BASE_URL?.trim();
  if (configured) {
    return configured.replace(/\/$/, '');
  }

  const host = request.headers.host;
  if (!host) {
    return 'http://localhost:3000';
  }

  return `${request.protocol}://${host}`;
};

const hasEntityPermission = (
  request: FastifyRequest,
  entityType: 'teacher' | 'student'
): boolean => {
  const role = request.claims?.role;

  if (role === 'director') {
    return true;
  }

  const permissionKey = entityType === 'teacher' ? 'teachers.documents' : 'students.documents';

  return request.permissions?.has(permissionKey) ?? false;
};

const ensureDocumentsPermission = (
  request: FastifyRequest,
  reply: FastifyReply,
  entityType: 'teacher' | 'student'
): boolean => {
  if (hasEntityPermission(request, entityType)) {
    return true;
  }

  const permissionKey = entityType === 'teacher' ? 'teachers.documents' : 'students.documents';

  void reply.code(403).send({
    error: `Autorisation requise : ${permissionKey}.`,
    code: 'FORBIDDEN',
    statusCode: 403,
  });

  return false;
};

const readUpload = async (request: FastifyRequest): Promise<UploadPayload> => {
  let fileName: string | null = null;
  let contentType: string | null = null;
  let fileBuffer: Buffer | null = null;
  let type = '';
  let name = '';

  const parts = request.parts({
    limits: {
      fileSize: MAX_UPLOAD_SIZE_BYTES,
      files: 1,
      fields: 20,
    },
  });

  for await (const part of parts) {
    if (part.type === 'file') {
      if (fileBuffer) {
        throw new DocumentsModuleError('Un seul fichier est autorisé.', 400, 'DOCUMENT_MULTIPLE_FILES');
      }

      fileName = normalizeString(part.filename);
      contentType = normalizeUploadMime(part.mimetype);

      const buffer = await part.toBuffer();
      if (part.file.truncated || buffer.length > MAX_UPLOAD_SIZE_BYTES) {
        throw new DocumentsModuleError('Fichier trop volumineux (10 Mo maximum).', 413, 'DOCUMENT_FILE_TOO_LARGE');
      }

      fileBuffer = buffer;
      continue;
    }

    if (part.fieldname === 'type') {
      type = normalizeString(part.value);
      continue;
    }

    if (part.fieldname === 'name') {
      name = normalizeString(part.value);
      continue;
    }
  }

  if (!fileBuffer || !fileName || !contentType) {
    throw new DocumentsModuleError('Un fichier est obligatoire.', 400, 'DOCUMENT_FILE_REQUIRED');
  }

  const verdict = verifyDocumentUpload(fileBuffer, contentType);
  if (!verdict.ok) {
    if (verdict.reason === 'empty') {
      throw new DocumentsModuleError('Le fichier est vide.', 400, 'DOCUMENT_FILE_EMPTY');
    }
    if (verdict.reason === 'invalid_type') {
      throw new DocumentsModuleError(
        'Type de fichier non autorisé. Formats acceptés: PDF, PNG, JPEG, WEBP.',
        400,
        'DOCUMENT_INVALID_MIME'
      );
    }
    throw new DocumentsModuleError(
      "Le contenu du fichier ne correspond pas à son type déclaré.",
      400,
      'DOCUMENT_MIME_MISMATCH'
    );
  }
  const detectedMime = verdict.mime;

  if (!type) {
    throw new DocumentsModuleError('Le type du document est obligatoire.', 400, 'DOCUMENT_TYPE_REQUIRED');
  }

  if (!name) {
    throw new DocumentsModuleError('Le nom du document est obligatoire.', 400, 'DOCUMENT_NAME_REQUIRED');
  }

  return {
    type,
    name,
    fileName,
    contentType: detectedMime,
    fileBuffer,
  };
};

const handleError = (reply: FastifyReply, error: unknown): FastifyReply => {
  if (error instanceof ZodError) {
    return reply.code(400).send({
      error: 'Données invalides : vérifiez les informations saisies.',
      code: 'BAD_REQUEST',
      statusCode: 400,
    });
  }

  if (error instanceof DocumentsModuleError) {
    return reply.code(error.statusCode).send({
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    });
  }

  if (error instanceof Error && error.message.includes('File too large')) {
    return reply.code(413).send({
      error: 'Fichier trop volumineux (10 Mo maximum).',
      code: 'DOCUMENT_FILE_TOO_LARGE',
      statusCode: 413,
    });
  }

  return reply.code(500).send({
    error: 'Erreur inattendue. Réessayez dans un instant.',
    code: 'INTERNAL_SERVER_ERROR',
    statusCode: 500,
  });
};

export default async function documentsController(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/documents/:entityType/:entityId', { preHandler: requireDirectorOrSecretary }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const params = entityParamsSchema.parse(request.params ?? {});

      if (!ensureDocumentsPermission(request, reply, params.entityType)) {
        return;
      }

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildDocumentsService(tenantDb);
        return service.listDocuments({
          entityType: params.entityType,
          entityId: params.entityId,
          baseUrl: resolveBaseUrl(request),
        });
      });

      return reply.send(result);
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.post('/api/v1/documents/:entityType/:entityId', { preHandler: requireDirectorOrSecretary }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const params = entityParamsSchema.parse(request.params ?? {});

      if (!ensureDocumentsPermission(request, reply, params.entityType)) {
        return;
      }

      const upload = await readUpload(request);

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildDocumentsService(tenantDb);
        return service.uploadDocument({
          schemaName: claims.schemaName,
          uploadedBy: claims.sub,
          entityType: params.entityType,
          entityId: params.entityId,
          type: upload.type,
          name: upload.name,
          fileName: upload.fileName,
          fileBuffer: upload.fileBuffer,
          contentType: upload.contentType,
          baseUrl: resolveBaseUrl(request),
        });
      });

      return reply.code(201).send(result);
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.put('/api/v1/documents/:id', { preHandler: requireDirectorOrSecretary }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const params = documentParamsSchema.parse(request.params ?? {});
      const metadata = await withTenantSchema(claims.schemaName, async (tenantDb) =>
        buildDocumentsService(tenantDb).getDocumentMetadata(params.id)
      );

      if (!ensureDocumentsPermission(request, reply, metadata.entityType)) {
        return;
      }

      const upload = await readUpload(request);
      const result = await withTenantSchema(claims.schemaName, async (tenantDb) =>
        buildDocumentsService(tenantDb).replaceDocument({
          schemaName: claims.schemaName,
          documentId: params.id,
          name: upload.name,
          fileName: upload.fileName,
          fileBuffer: upload.fileBuffer,
          contentType: upload.contentType,
          baseUrl: resolveBaseUrl(request),
        })
      );

      return reply.send(result);
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.get('/api/v1/documents/:id/download', { preHandler: requireDirectorOrSecretary }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const params = documentParamsSchema.parse(request.params ?? {});
      const query = downloadQuerySchema.parse(request.query ?? {});

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildDocumentsService(tenantDb);

        const metadata = await service.getDocumentMetadata(params.id);
        if (!ensureDocumentsPermission(request, reply, metadata.entityType)) {
          return null;
        }

        if (query.raw === 'true') {
          return service.getDownloadPayload({
            schemaName: claims.schemaName,
            documentId: params.id,
            adminId: claims.sub,
            ipAddress: request.ip,
            baseUrl: resolveBaseUrl(request),
          });
        }

        return service.createDownloadUrl({
          schemaName: claims.schemaName,
          documentId: params.id,
          adminId: claims.sub,
          ipAddress: request.ip,
          baseUrl: resolveBaseUrl(request),
        });
      });

      if (!result) {
        return;
      }

      if (query.raw === 'true' && 'buffer' in result) {
        const safeFileName = result.fileName.replace(/"/g, '');
        reply.header('Content-Type', result.contentType);
        reply.header('Content-Disposition', `attachment; filename="${safeFileName}"`);
        return reply.send(result.buffer);
      }

      return reply.send(result);
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.delete('/api/v1/documents/:id', { preHandler: requireDirectorOrSecretary }, async (request, reply) => {
    try {
      const claims = request.claims!;
      const params = documentParamsSchema.parse(request.params ?? {});

      const result = await withTenantSchema(claims.schemaName, async (tenantDb) => {
        const service = buildDocumentsService(tenantDb);

        const metadata = await service.getDocumentMetadata(params.id);
        if (!ensureDocumentsPermission(request, reply, metadata.entityType)) {
          return null;
        }

        return service.deleteDocument({
          documentId: params.id,
        });
      });

      if (!result) {
        return;
      }

      return reply.send(result);
    } catch (error) {
      return handleError(reply, error);
    }
  });
}
