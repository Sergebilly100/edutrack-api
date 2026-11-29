import type { FastifyReply, FastifyRequest } from 'fastify';

import { acquireTenantDb } from '../database/db.js';
import { getBlockingTenantStatus, tenantSuspendedPayload } from '../cache/tenant-status.js';
import { isPlatformAdmin } from '../auth/platform-admin.js';

const SCHEMA_NAME_REGEX = /^[a-z][a-z0-9_]{2,63}$/;

const badRequest = (reply: FastifyReply): FastifyReply => {
  return reply.code(400).send({
    error: 'École non identifiée : en-tête d’école manquant ou invalide.',
    code: 'BAD_REQUEST',
    statusCode: 400,
  });
};

const ensureTenantOperational = async (
  request: FastifyRequest,
  reply: FastifyReply,
  schemaName: string
): Promise<boolean> => {
  const url = request.url.split('?')[0] ?? '';
  if (
    url.startsWith('/api/v1/auth/me') ||
    url.startsWith('/api/v1/auth/logout') ||
    url.startsWith('/api/v1/auth/refresh')
  ) {
    return true;
  }
  // Le super-admin de la plateforme (schéma admin, F-T1-08) n'est pas concerné par la
  // suspension d'une école.
  if (isPlatformAdmin(request.claims)) return true;
  const status = await getBlockingTenantStatus(schemaName);
  if (status) {
    reply.code(403).send(tenantSuspendedPayload(status));
    return false;
  }
  return true;
};

// Audit F2-U8-01 : quand une réponse est partie (refus), on `return reply` : Fastify attend la fin de l'envoi
// avant la suite de la chaîne. Un simple `return` laisse `reply.sent` faux sous un hook `onSend` asynchrone.
export const attachTenantDb = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> => {
  request.db = null;
  request.tenantDbRelease = null;
  // Filet (réponse déjà terminée uniquement) : la vraie protection est le `return reply` des gardes, car sous un
  // onSend asynchrone `reply.sent` reste faux juste après un refus.
  if (reply.sent) return;

  const schemaFromJwt = request.claims?.schemaName?.trim();
  if (schemaFromJwt && SCHEMA_NAME_REGEX.test(schemaFromJwt)) {
    if (!(await ensureTenantOperational(request, reply, schemaFromJwt))) return reply;
    const tenant = await acquireTenantDb(schemaFromJwt);
    request.db = tenant.db;
    request.tenantDbRelease = tenant.release;
    return;
  }

  const headerValue = request.headers['x-tenant-schema'];
  if (typeof headerValue !== 'string') {
    return badRequest(reply);
  }

  const schemaName = headerValue.trim();
  if (!SCHEMA_NAME_REGEX.test(schemaName)) {
    return badRequest(reply);
  }

  if (!(await ensureTenantOperational(request, reply, schemaName))) return reply;
  const tenant = await acquireTenantDb(schemaName);
  request.db = tenant.db;
  request.tenantDbRelease = tenant.release;
};

export const attachPublicDb = async (request: FastifyRequest, reply?: FastifyReply): Promise<void> => {
  request.db = null;
  request.tenantDbRelease = null;
  // Filet (réponse déjà terminée uniquement) : voir attachTenantDb ; la vraie protection est le `return reply` des gardes.
  if (reply?.sent) return;

  const tenant = await acquireTenantDb('public');
  request.db = tenant.db;
  request.tenantDbRelease = tenant.release;
};

export const releaseTenantDb = async (request: FastifyRequest): Promise<void> => {
  if (request.tenantDbRelease) {
    request.tenantDbRelease();
    request.tenantDbRelease = null;
  }

  request.db = null;
};
