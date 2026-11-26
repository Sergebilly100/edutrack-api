import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';

import { withTenantSchema } from '../database/db.js';
import { listEligibleParentStudentIds } from '../auth/parent-eligibility.js';
import type { PermissionKey } from '../types/index.js';
import {
  PermissionsRepository,
} from '../../modules/permissions/permissions.repository.js';
import { resolveEffectivePermissions } from '../../modules/permissions/permissions.service.js';
import { verifyAccessToken, type AccessTokenClaims } from '../../modules/auth/auth.service.js';
import { getRevokeAt, TokenRevocationUnavailableError } from '../auth/token-version.js';
import { getBlockingTenantStatus, tenantSuspendedPayload } from '../cache/tenant-status.js';
import { isPlatformAdmin } from '../auth/platform-admin.js';

const DIRECTOR_STAFF_ROLES = new Set(['director', 'staff']);
const TEACHER_DIRECTOR_STAFF_ROLES = new Set(['teacher', 'director', 'staff']);
const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

const extractBearerToken = (request: FastifyRequest): string => {
  const authorization = request.headers.authorization;
  if (!authorization) {
    throw new Error('Missing Authorization header');
  }

  const [scheme, token] = authorization.split(' ');
  if (scheme !== 'Bearer' || !token) {
    throw new Error('Invalid Authorization header');
  }

  return token;
};

/**
 * Résultat d'une garde : la réponse si elle a répondu (refus), rien si la requête peut continuer.
 *
 * Audit F2-U8-01 / F2-U9-01 : une garde qui répond DOIT `return` la réponse. Fastify attend alors (la réponse est
 * « thenable ») la fin de l'envoi avant de décider de la suite ; sans cela, avec un hook `onSend` asynchrone
 * (x-request-id, compression, etag : tous présents en production), `reply.sent` est encore faux et la chaîne
 * continue (connexion empruntée par `attachPublicDb`, handler exécuté après le 403).
 */
export type GuardResult = FastifyReply | void;

const unauthorized = (reply: FastifyReply, message: string): FastifyReply => {
  return reply.code(401).send({
    error: message,
    code: 'UNAUTHORIZED',
    statusCode: 401,
  });
};

const forbidden = (reply: FastifyReply, message: string): FastifyReply => {
  return reply.code(403).send({
    error: message,
    code: 'FORBIDDEN',
    statusCode: 403,
  });
};

export class ParentAccessError extends Error {
  constructor(public readonly statusCode: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'ParentAccessError';
  }
}

const internalError = (reply: FastifyReply, message = 'Internal server error'): FastifyReply => {
  return reply.code(500).send({
    error: message,
    code: 'INTERNAL_ERROR',
    statusCode: 500,
  });
};

export const authenticateRequest = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<GuardResult> => {
  request.user = null;
  request.auth = undefined;
  request.claims = undefined;
  request.permissions = undefined;

  let claims: AccessTokenClaims;

  try {
    const token = extractBearerToken(request);
    claims = await verifyAccessToken(token);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid access token';
    if (message === 'Missing Authorization header' || message === 'Invalid Authorization header') {
      return unauthorized(reply, message);
    }

    return unauthorized(reply, 'Invalid access token');
  }

  if (claims.readOnly && !READ_ONLY_METHODS.has(request.method.toUpperCase())) {
    return forbidden(reply, 'Session en lecture seule');
  }

  // Si le mot de passe doit être changé, on ne laisse passer que les routes
  // strictement nécessaires : changement de mdp, profil courant, déconnexion, refresh.
  if (claims.mustChangePassword) {
    const url = request.url;
    const method = request.method.toUpperCase();
    const isChangePassword = method === 'POST' && url.startsWith('/api/v1/auth/change-password');
    const isMe = method === 'GET' && url.startsWith('/api/v1/auth/me');
    const isLogout = method === 'POST' && url.startsWith('/api/v1/auth/logout');
    const isRefresh = method === 'POST' && url.startsWith('/api/v1/auth/refresh');
    if (!isChangePassword && !isMe && !isLogout && !isRefresh) {
      return reply.code(403).send({
        error: 'Password change required',
        code: 'PASSWORD_CHANGE_REQUIRED',
        statusCode: 403,
      });
    }
  }

  // Reject tokens issued before the last password reset for this user.
  // Fail-closed: if Redis is unreachable we'd rather return 503 than honor a
  // potentially-revoked token (a stolen access token must not survive a Redis outage).
  const iat = typeof (claims as Record<string, unknown>).iat === 'number'
    ? (claims as Record<string, unknown>).iat as number
    : 0;
  let revokeAt = 0;
  try {
    revokeAt = await getRevokeAt(claims.schemaName, claims.sub);
  } catch (error) {
    if (error instanceof TokenRevocationUnavailableError) {
      request.log.error(
        { schema: claims.schemaName, userId: claims.sub },
        '[auth] redis_revocation_unavailable'
      );
      return reply.code(503).send({
        error: 'Authentication temporarily unavailable',
        code: 'AUTH_TEMPORARILY_UNAVAILABLE',
        statusCode: 503,
      });
    }
    throw error;
  }
  // `iat <= revokeAt` (et non `<`) : l'iat JWT est en secondes, donc un token
  // émis DANS la même seconde que la révocation a iat == revokeAt et doit aussi
  // tomber, sinon un token volé survit jusqu'à la fin de la seconde courante.
  // Les credentials réémis pour la session courante après un changement de mdp
  // sont signés avec iat > revokeAt (cf. signAccessTokenAfter dans auth.service),
  // ils passent donc cette borne.
  if (revokeAt > 0 && iat <= revokeAt) {
    return unauthorized(reply, 'Session invalidée, veuillez vous reconnecter');
  }

  // Une école suspendue ou résiliée perd l'accès sur TOUTES les routes
  // authentifiées, y compris avec un jeton émis avant la suspension.
  // Le super-admin de la plateforme (schéma admin, F-T1-08) n'est jamais bloqué.
  if (!isPlatformAdmin(claims)) {
    const blockingStatus = await getBlockingTenantStatus(claims.schemaName);
    if (blockingStatus) {
      return reply.code(403).send(tenantSuspendedPayload(blockingStatus));
    }
  }

  try {
    const permissions = await withTenantSchema(claims.schemaName, async (tenantDb) => {
      const repository = new PermissionsRepository(tenantDb);
      return resolveEffectivePermissions(repository, claims);
    });

    request.claims = claims;
    request.auth = claims;
    request.user = {
      userId: claims.sub,
      schemaName: claims.schemaName,
    };
    request.permissions = new Set<PermissionKey>(permissions);
  } catch (error) {
    request.log.error(
      { err: error instanceof Error ? error.message : 'unknown error' },
      '[auth] failed to resolve permissions'
    );
    return internalError(reply, 'Failed to resolve permissions');
  }
};

export const requireRole =
  (role: AccessTokenClaims['role']) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<GuardResult> => {
    if (!request.auth) {
      return unauthorized(reply, 'Unauthorized');
    }

    if (request.auth.role !== role) {
      return forbidden(reply, `Role ${role} required`);
    }
    // Audit F-T1-08 : le rôle super_admin ne vaut que pour le schéma admin de la plateforme.
    if (role === 'super_admin' && !isPlatformAdmin(request.auth)) {
      return forbidden(reply, 'Super admin required');
    }
  };

export const requireDirectorOrSecretary = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<GuardResult> => {
  await authenticateRequest(request, reply);
  if (reply.sent) {
    return;
  }

  const claims = request.auth;
  if (!claims) {
    return unauthorized(reply, 'Unauthorized');
  }

  if (!DIRECTOR_STAFF_ROLES.has(claims.role)) {
    return forbidden(reply, 'Forbidden');
  }

  request.claims = claims;
};

export const requireTeacher = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<GuardResult> => {
  await authenticateRequest(request, reply);
  if (reply.sent) {
    return;
  }

  const claims = request.auth;
  if (!claims) {
    return unauthorized(reply, 'Unauthorized');
  }

  if (claims.role !== 'teacher') {
    return forbidden(reply, 'Forbidden');
  }

  request.claims = claims;
};

export const requireTeacherOrDirector = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<GuardResult> => {
  await authenticateRequest(request, reply);
  if (reply.sent) {
    return;
  }

  const claims = request.auth;
  if (!claims) {
    return unauthorized(reply, 'Unauthorized');
  }

  if (claims.role !== 'teacher' && claims.role !== 'director') {
    return forbidden(reply, 'Forbidden');
  }

  request.claims = claims;
};

export const requireTeacherOrDirectorOrSecretary = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<GuardResult> => {
  await authenticateRequest(request, reply);
  if (reply.sent) {
    return;
  }

  const claims = request.auth;
  if (!claims) {
    return unauthorized(reply, 'Unauthorized');
  }

  if (!TEACHER_DIRECTOR_STAFF_ROLES.has(claims.role)) {
    return forbidden(reply, 'Forbidden');
  }

  request.claims = claims;
};

export const requireDirector = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<GuardResult> => {
  await authenticateRequest(request, reply);
  if (reply.sent) {
    return;
  }

  const claims = request.auth;
  if (!claims) {
    return unauthorized(reply, 'Unauthorized');
  }

  if (claims.role !== 'director') {
    return forbidden(reply, 'Forbidden');
  }

  request.claims = claims;
};

export const requireSuperAdmin = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<GuardResult> => {
  await authenticateRequest(request, reply);
  if (reply.sent) {
    return;
  }

  const claims = request.auth;
  if (!claims) {
    return unauthorized(reply, 'Unauthorized');
  }

  if (!isPlatformAdmin(claims)) {
    return forbidden(reply, 'Super admin required');
  }

  request.claims = claims;
};

export const requirePermission =
  (permission: PermissionKey) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<GuardResult> => {
    await authenticateRequest(request, reply);
    if (reply.sent) {
      return;
    }

    if (!request.permissions?.has(permission)) {
      return forbidden(reply, `Permission ${permission} required`);
    }
  };

export const requireParent = async (
  request: FastifyRequest,
  reply: FastifyReply
): Promise<GuardResult> => {
  request.user = null;
  request.auth = undefined;
  request.claims = undefined;
  request.permissions = undefined;
  request.parentId = undefined;
  request.allowedStudentIds = undefined;

  let claims: AccessTokenClaims;
  try {
    const token = extractBearerToken(request);
    claims = await verifyAccessToken(token);
  } catch {
    return unauthorized(reply, 'Invalid access token');
  }

  if (claims.role !== 'parent') {
    return forbidden(reply, 'Forbidden');
  }

  const blockingStatus = await getBlockingTenantStatus(claims.schemaName);
  if (blockingStatus) {
    return reply.code(403).send(tenantSuspendedPayload(blockingStatus));
  }

  const allowsPasswordChangeRoute =
    request.method.toUpperCase() === 'POST' &&
    request.url.startsWith('/api/v1/parent/auth/change-password');
  const parentState = await withTenantSchema(claims.schemaName, async (tenantDb) => {
    const result = await tenantDb.execute<{ must_change_password: boolean }>(sql`
      SELECT COALESCE(must_change_password, false) AS must_change_password
      FROM parents
      WHERE id = ${claims.sub}::uuid
        AND is_active = true
      LIMIT 1
    `);
    return {
      mustChangePassword: result.rows[0]?.must_change_password ?? false,
      allowedStudentIds: await listEligibleParentStudentIds(tenantDb, claims.sub),
    };
  });

  if (parentState.allowedStudentIds.length === 0) {
    return reply.code(403).send({
      error: 'Parent portal access denied',
      code: 'PARENT_PORTAL_ACCESS_DENIED',
      statusCode: 403,
    });
  }

  if (!allowsPasswordChangeRoute) {
    const mustChangePassword = parentState.mustChangePassword;
    if (mustChangePassword) {
      return reply.code(403).send({
        error: 'Password change required',
        code: 'PASSWORD_CHANGE_REQUIRED',
        statusCode: 403,
      });
    }
  }

  request.claims = claims;
  request.auth = claims;
  request.user = {
    userId: claims.sub,
    schemaName: claims.schemaName,
  };
  request.parentId = claims.sub;
  request.allowedStudentIds = parentState.allowedStudentIds;
};

export const checkStudentAccess = (request: FastifyRequest, studentId: string): void => {
  const allowed = request.allowedStudentIds ?? [];
  if (!allowed.includes(studentId)) {
    throw new ParentAccessError(403, 'STUDENT_ACCESS_DENIED', 'Student access denied');
  }
};
