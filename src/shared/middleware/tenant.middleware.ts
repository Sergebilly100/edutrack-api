import type { FastifyReply, FastifyRequest } from 'fastify';

import { acquireTenantDb } from '../database/db.js';
import { getBlockingTenantStatus, tenantSuspendedPayload } from '../cache/tenant-status.js';
import { isPlatformAdmin } from '../auth/platform-admin.js';

const SCHEMA_NAME_REGEX = /^[a-z][a-z0-9_]{2,63}$/;

const badRequest = (reply: FastifyReply): FastifyReply => {
  return reply.code(400).send({
    error: 'Invalid or missing x-tenant-schema header',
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

export const attachTenantDb = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> => {
  request.db = null;
  request.tenantDbRelease = null;

  const schemaFromJwt = request.claims?.schemaName?.trim();
  if (schemaFromJwt && SCHEMA_NAME_REGEX.test(schemaFromJwt)) {
    if (!(await ensureTenantOperational(request, reply, schemaFromJwt))) return;
    const tenant = await acquireTenantDb(schemaFromJwt);
    request.db = tenant.db;
    request.tenantDbRelease = tenant.release;
    return;
  }

  const headerValue = request.headers['x-tenant-schema'];
  if (typeof headerValue !== 'string') {
    void badRequest(reply);
    return;
  }

  const schemaName = headerValue.trim();
  if (!SCHEMA_NAME_REGEX.test(schemaName)) {
    void badRequest(reply);
    return;
  }

  if (!(await ensureTenantOperational(request, reply, schemaName))) return;
  const tenant = await acquireTenantDb(schemaName);
  request.db = tenant.db;
  request.tenantDbRelease = tenant.release;
};

export const attachPublicDb = async (request: FastifyRequest): Promise<void> => {
  request.db = null;
  request.tenantDbRelease = null;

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
