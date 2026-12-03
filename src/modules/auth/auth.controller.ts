import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sql } from 'drizzle-orm';
import { z, ZodError } from 'zod';

import { db, withTenantSchema } from '../../shared/database/db.js';
import { getRowsUntyped as getRows } from '../../shared/utils/db-helpers.js';
import { cached } from '../../shared/cache/redis-cache.js';
import { getBlockingTenantStatus, tenantSuspendedPayload } from '../../shared/cache/tenant-status.js';
import {
  extractHostname,
  resolveTenantFromHostname,
} from '../../shared/tenancy/tenant-host.js';
import {
  changePassword,
  getMe,
  login,
  listUserSessions,
  logout,
  registerRefreshToken,
  registerParentRefreshToken,
  refreshAccessToken,
  revokeUserSession,
  signAccessToken,
  signRefreshToken,
  updateMe,
  verifyAccessToken,
  verifyRefreshToken,
} from './auth.service.js';
import { buildParentPortalService, ParentPortalError } from '../parent-portal/parent-portal.service.js';
import { ParentPortalAccessDeniedError } from '../../shared/auth/parent-eligibility.js';
import { parentLoginSchema } from '../parent-portal/parent-portal.types.js';
import {
  clearFailedLogins,
  isLoginLocked,
  recordFailedLogin,
} from '../../shared/auth/login-lockout.js';
import { logSwallowed } from '../../shared/observability/logger.js';
import { fingerprintIdentifier, logSecurityEvent, requestSecurityContext } from '../../shared/observability/security-events.js';
import { isTenantSchemaHeaderAllowed } from '../../shared/utils/tenant-header.js';
import { normalizeIvorianPhone, PHONE_CI_REGEX } from '../../shared/utils/phone.js';
import { adminSchemaName, isPlatformAdmin } from '../../shared/auth/platform-admin.js';
import { getRevokeAt, TokenRevocationUnavailableError } from '../../shared/auth/token-version.js';
import {
  AUTH_BRUTEFORCE_RATE_LIMIT,
  loginIdentityRateLimit,
  createLoginIpCeilingHook,
} from '../../shared/utils/rate-limit.js';
import { isUniqueViolation } from '../../shared/utils/db-errors.js';


/**
 * Audit F2-U1-05 (Q2-U1-4) : le directeur, le personnel et le professeur ne pouvaient pas se connecter avec leur numéro
 * tapé « comme sur un téléphone » (`07 01 23 45 67`, `+225 07 01 23 45 67`) alors que les parents le pouvaient. L'identifiant
 * est normalisé AVANT la recherche et avant la clé de verrouillage (sinon chaque variante de saisie aurait son propre
 * compteur) : un numéro prend le format stocké (`225` + 10 chiffres), un e-mail est mis en minuscules ; un nom d'utilisateur
 * reste tel quel (égalité exacte).
 */
const normalizeLoginIdentifier = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed.includes('@')) return trimmed.toLowerCase();
  if (/^[+\d][\d\s.\-()]*$/.test(trimmed)) return normalizeIvorianPhone(trimmed);
  return trimmed;
};

const loginSchema = z.object({
  identifier: z.string().trim().min(4).max(255).transform(normalizeLoginIdentifier),
  password: z.string().min(1),
});

const refreshSchema = z.object({
  refreshToken: z.string().trim().min(1).optional(),
});
const sessionParamsSchema = z.object({
  sessionId: z.string().uuid(),
});

const strongPasswordSchema = z
  .string()
  .min(8)
  .regex(/[A-Z]/, 'Le mot de passe doit contenir au moins une majuscule')
  .regex(/[0-9]/, 'Le mot de passe doit contenir au moins un chiffre');

const changePasswordSchema = z
  .object({
    current_password: z.string().trim().min(1).optional(),
    new_password: strongPasswordSchema.optional(),
    currentPassword: z.string().trim().min(1).optional(),
    newPassword: strongPasswordSchema.optional(),
    confirmPassword: z.string().min(1).optional(),
  })
  .superRefine((body, ctx) => {
    const currentPassword = body.current_password ?? body.currentPassword;
    const newPassword = body.new_password ?? body.newPassword;

    if (!currentPassword) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['current_password'],
        message: 'Le mot de passe actuel est requis',
      });
    }

    if (!newPassword) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['new_password'],
        message: 'Le nouveau mot de passe est requis',
      });
    }

    if (body.confirmPassword !== undefined && newPassword && body.confirmPassword !== newPassword) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['confirmPassword'],
        message: 'Les mots de passe ne correspondent pas',
      });
    }
  });

const updateMeSchema = z
  .object({
    name: z.string().trim().min(2).max(255).optional(),
    // Le téléphone sert d'identifiant de connexion et de canal SMS : seul un numéro ivoirien complet est accepté
    // (saisie « 07 00 00 00 01 » ou « +225… » normalisée en 225 + 10 chiffres).
    phone: z
      .preprocess(
        (value) => (typeof value === 'string' ? normalizeIvorianPhone(value) : value),
        z.string().regex(PHONE_CI_REGEX)
      )
      .nullable()
      .optional(),
    profilePhotoUrl: z.string().trim().max(2_000_000).nullable().optional(),
  })
  .refine(
    (body) =>
      body.name !== undefined ||
      body.phone !== undefined ||
      body.profilePhotoUrl !== undefined,
    {
      message: 'Modifiez au moins un champ.',
    }
  );

const SCHEMA_NAME_REGEX = /^[a-z][a-z0-9_]{2,63}$/;
const SUBDOMAIN_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DEFAULT_LOCAL_SCHEMA =
  (process.env.AUTH_DEFAULT_TENANT_SCHEMA ?? 'school_sainte_marie').trim();
// Audit F-T1-08 : schéma dédié au super-admin (`platform_admin`), lu à chaque requête.
const adminSchema = (): string => adminSchemaName();
// Budget de la route change-password (brute-force du mot de passe actuel) : même source que le login.
const LOGIN_RATE_LIMIT_MAX = AUTH_BRUTEFORCE_RATE_LIMIT.max;
const LOGIN_RATE_LIMIT_WINDOW = AUTH_BRUTEFORCE_RATE_LIMIT.timeWindow;

const resolveSchemaBySubdomain = async (subdomain: string): Promise<string | null> => {
  return cached(`tenant:subdomain:${subdomain}`, 300, async () => {
    const result = await db.execute<{ schema_name: string }>(sql`
      SELECT schema_name
      FROM public.tenants
      WHERE subdomain = ${subdomain}
      LIMIT 1
    `);

    return getRows<{ schema_name: string }>(result)[0]?.schema_name ?? null;
  });
};

const resolveTenantBySchema = async (
  schemaName: string
): Promise<{ id: string; schema_name: string } | null> => {
  return cached(`tenant:schema:${schemaName}`, 300, async () => {
    const result = await db.execute<{ id: string; schema_name: string }>(sql`
      SELECT id::text, schema_name
      FROM public.tenants
      WHERE schema_name = ${schemaName}
      LIMIT 1
    `);

    return getRows<{ id: string; schema_name: string }>(result)[0] ?? null;
  });
};

type TenantStatusRow = {
  id: string;
  status: string;
  trial_ends_at: string | null;
};

const resolveTenantStatusBySchema = async (
  schemaName: string
): Promise<TenantStatusRow | null> => {
  try {
    const result = await db.execute<TenantStatusRow>(sql`
      SELECT id::text, status::text, trial_ends_at::text
      FROM public.tenants
      WHERE schema_name = ${schemaName}
      LIMIT 1
    `);
    return getRows<TenantStatusRow>(result)[0] ?? null;
  } catch (error) {
    logSwallowed('auth.tenant-status', error);
    return null;
  }
};

const getSchemaName = async (request: FastifyRequest): Promise<string> => {
  const headerValue = request.headers['x-tenant-schema'];
  if (isTenantSchemaHeaderAllowed() && typeof headerValue === 'string' && headerValue.trim().length > 0) {
    const schema = headerValue.trim();
    if (!SCHEMA_NAME_REGEX.test(schema)) {
      throw new Error('Invalid tenant schema');
    }
    return schema;
  }

  const subdomainHeader = request.headers['x-tenant-subdomain'];
  if (typeof subdomainHeader === 'string' && subdomainHeader.trim().length > 0) {
    const subdomain = subdomainHeader.trim().toLowerCase();
    if (!SUBDOMAIN_REGEX.test(subdomain)) {
      throw new Error('Adresse d’école invalide.');
    }
    const schema = await resolveSchemaBySubdomain(subdomain);
    if (!schema) {
      throw new Error('École introuvable.');
    }
    return schema;
  }

  const hostname = extractHostname(request);
  if (hostname) {
    const tenant = resolveTenantFromHostname(hostname);
    if (tenant?.type === 'schema') {
      if (!SCHEMA_NAME_REGEX.test(tenant.value)) {
        throw new Error('Invalid tenant schema');
      }
      return tenant.value;
    }
    if (tenant?.type === 'subdomain') {
      const schema = await resolveSchemaBySubdomain(tenant.value);
      if (!schema) {
        throw new Error('École introuvable.');
      }
      return schema;
    }

    // Support de l'hôte "localhost" pour le développement local : on retourne un schéma par défaut si défini et valide.
    const isLocalHost =
      hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
    if (isLocalHost && SCHEMA_NAME_REGEX.test(DEFAULT_LOCAL_SCHEMA)) {
      return DEFAULT_LOCAL_SCHEMA;
    }
  }

  throw new Error('École non identifiée. Reconnectez-vous.');
};

const extractBearerToken = (request: FastifyRequest): string => {
  const authorization = request.headers.authorization;
  if (!authorization) {
    throw new Error('Authentification requise. Reconnectez-vous.');
  }

  const [scheme, token] = authorization.split(' ');
  if (scheme !== 'Bearer' || !token) {
    throw new Error('En-tête d’authentification invalide. Reconnectez-vous.');
  }

  return token;
};

const parseCookies = (rawCookieHeader: string | undefined): Record<string, string> => {
  if (!rawCookieHeader) {
    return {};
  }

  return rawCookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce<Record<string, string>>((acc, cookiePart) => {
      const separatorIndex = cookiePart.indexOf('=');
      if (separatorIndex < 1) {
        return acc;
      }

      const key = cookiePart.slice(0, separatorIndex);
      const value = cookiePart.slice(separatorIndex + 1);
      acc[key] = decodeURIComponent(value);
      return acc;
    }, {});
};

const getClientContext = (
  request: FastifyRequest
): { userAgent: string | null; ipAddress: string | null } => {
  const rawUserAgent = request.headers['user-agent'];
  const userAgent =
    typeof rawUserAgent === 'string' && rawUserAgent.trim().length > 0
      ? rawUserAgent.trim().slice(0, 512)
      : null;
  // Sécurité (03/12/2026) : `request.ip` (résolu par `trustProxy`, seuls les proxys de confiance peuvent fournir
  // X-Forwarded-For). Lire l'en-tête directement laissait un client inscrire l'adresse de son choix dans ses sessions.
  const ipAddress = request.ip || null;
  return { userAgent, ipAddress };
};

const setRefreshCookie = (reply: FastifyReply, refreshToken: string): void => {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const cookie = `refresh_token=${encodeURIComponent(refreshToken)}; HttpOnly; SameSite=Strict; Path=/api/v1/auth; Max-Age=2592000${secure}`;
  reply.header('Set-Cookie', cookie);
};

const clearRefreshCookie = (reply: FastifyReply): void => {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  const cookie = `refresh_token=; HttpOnly; SameSite=Strict; Path=/api/v1/auth; Max-Age=0${secure}`;
  reply.header('Set-Cookie', cookie);
};

// Vérifié APRÈS la validation des identifiants : un inconnu n'apprend rien
// du statut de l'école, et aucun jeton n'est émis pour une école bloquée.
const rejectIfTenantBlocked = async (reply: FastifyReply, schemaName: string): Promise<boolean> => {
  const blockingStatus = await getBlockingTenantStatus(schemaName);
  if (!blockingStatus) return false;
  reply.code(403).send(tenantSuspendedPayload(blockingStatus));
  return true;
};

const assertWritableSession =(request: FastifyRequest, claims: { readOnly?: boolean }): void => {
  if (claims.readOnly && request.method.toUpperCase() !== 'GET') {
    throw new Error('Session en lecture seule');
  }
};

/**
 * Audit F2-U0-07 : les écritures de `/auth/*` (profil dont le téléphone qui sert d'identifiant, sessions, mot de passe)
 * ne vérifiaient que la signature et l'expiration du jeton : ni jeton révoqué par une réinitialisation, ni école
 * suspendue. `GET /auth/me` reste volontairement permissif (il sert à AFFICHER la suspension). Renvoie les revendications
 * du jeton, ou `null` après avoir répondu (le handler fait alors `return reply`).
 */
const requireLiveClaims = async (request: FastifyRequest, reply: FastifyReply): Promise<Awaited<ReturnType<typeof verifyAccessToken>> | null> => {
  try {
    const claims = await verifyAccessToken(extractBearerToken(request));
    const iat = typeof (claims as { iat?: unknown }).iat === 'number' ? (claims as { iat: number }).iat : 0;
    let revokeAt = 0;
    try {
      revokeAt = await getRevokeAt(claims.schemaName, claims.sub);
    } catch (error) {
      if (error instanceof TokenRevocationUnavailableError) {
        reply.code(503).send({ error: 'La connexion est momentanément indisponible. Réessayez dans un instant.', code: 'AUTH_TEMPORARILY_UNAVAILABLE', statusCode: 503 });
        return null;
      }
      throw error;
    }
    if (revokeAt > 0 && iat <= revokeAt) {
      reply.code(401).send({ error: 'Session invalidée, veuillez vous reconnecter', code: 'UNAUTHORIZED', statusCode: 401 });
      return null;
    }
    if (!isPlatformAdmin(claims)) {
      const blockingStatus = await getBlockingTenantStatus(claims.schemaName);
      if (blockingStatus) {
        reply.code(403).send(tenantSuspendedPayload(blockingStatus));
        return null;
      }
    }
    return claims;
  } catch (error) {
    handleError(reply, error);
    return null;
  }
};

const handleError = (reply: FastifyReply, error: unknown): FastifyReply => {
  if (error instanceof ZodError) {
    return reply.code(400).send({
      error: 'Données invalides : vérifiez les informations saisies.',
      code: 'BAD_REQUEST',
      statusCode: 400,
    });
  }

  if (error instanceof ParentPortalAccessDeniedError) {
    return reply.code(error.statusCode).send({
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    });
  }

  // Erreur base de données (requête en échec, schéma absent…) : jamais renvoyée telle quelle au client
  // (elle contient le SQL et l'identifiant saisi). On ne journalise que le code Postgres, sans donnée personnelle.
  const pgCode = (() => {
    const cause = typeof error === 'object' && error !== null && 'cause' in error ? (error as { cause: unknown }).cause : error;
    return typeof cause === 'object' && cause !== null && 'code' in cause ? String((cause as { code: unknown }).code) : '';
  })();
  if (error instanceof Error && (error.message.startsWith('Failed query') || /^[0-9A-Z]{5}$/.test(pgCode))) {
    reply.log.error({ pgCode: pgCode || 'unknown' }, '[auth] database failure during authentication');
    return reply.code(503).send({
      error: 'Service de connexion momentanément indisponible. Réessayez dans un instant ou contactez l’administration IvoirEdu.',
      code: 'SERVICE_UNAVAILABLE',
      statusCode: 503,
    });
  }

  const message = error instanceof Error ? error.message : 'Erreur inattendue. Réessayez dans un instant.';
  const isUnauthorized =
    message === 'Identifiant ou mot de passe incorrect.' ||
    message === 'Seul le super administrateur peut se connecter depuis cette adresse.' ||
    message === 'Authentification requise. Reconnectez-vous.' ||
    message === 'En-tête d’authentification invalide. Reconnectez-vous.' ||
    message === 'Session expirée : reconnectez-vous.' ||
    message === 'Session expirée. Reconnectez-vous.' ||
    message === 'Session invalide ou expirée. Reconnectez-vous.' ||
    message === 'Le mot de passe actuel est incorrect.' ||
    (error instanceof Error && error.name === 'JWTExpired');
  const isForbidden =
    message === 'Modification de mot de passe non autorisée pour ce rôle' ||
    message === 'Session en lecture seule';
  const isInternal = message === 'Impossible d’ouvrir la session. Réessayez dans un instant.';
  // Audit F2-U2-07 : le SQLSTATE est dans `error.cause` avec drizzle (lecture via le module partagé).
  const isConflict = isUniqueViolation(error, 'users_email_unique') || isUniqueViolation(error, 'users_phone_unique');

  const statusCode = isUnauthorized
    ? 401
    : isForbidden
      ? 403
      : isConflict
        ? 409
        : isInternal
          ? 500
          : 400;
  const errorCode =
    statusCode === 401
      ? 'UNAUTHORIZED'
      : statusCode === 403
        ? 'FORBIDDEN'
        : statusCode === 409
          ? 'CONFLICT'
          : statusCode === 500
            ? 'INTERNAL_ERROR'
          : 'BAD_REQUEST';
  const finalMessage =
    statusCode === 409
      ? isUniqueViolation(error, 'users_email_unique')
        ? 'Cet email est déjà utilisé'
        : 'Ce numéro est déjà utilisé'
      : message;

  return reply.code(statusCode).send({
    error: finalMessage,
    code: errorCode,
    statusCode,
  });
};

export default async function authController(app: FastifyInstance): Promise<void> {
  // Audit F-T1-03 : plafond par IP commun aux 3 routes de connexion (clé = IP). Le plugin de
  // rate-limit n'est pas enregistré dans tous les montages (suites de test) : on ne branche
  // le plafond que s'il l'est.
  const loginIpCeiling = createLoginIpCeilingHook(app);

  app.post(
    '/api/v1/auth/login/teacher',
    {
      config: { rateLimit: loginIdentityRateLimit() },
      ...(loginIpCeiling ? { onRequest: [loginIpCeiling] } : {}),
    },
    async (request, reply) => {
      try {
        const body = loginSchema.parse(request.body);
        const schemaName = await getSchemaName(request);

        const lockState = await isLoginLocked(schemaName, body.identifier);
        if (lockState.locked) {

          logSecurityEvent(request.log, 'login_locked_attempt', { ...requestSecurityContext(request), schema: schemaName, identifier_hash: fingerprintIdentifier(body.identifier) });
          return reply.code(429).send({
            error: 'Trop de tentatives échouées. Réessayez plus tard.',
            code: 'ACCOUNT_LOCKED',
            statusCode: 429,
            retryAfterSeconds: lockState.remainingSeconds,
          });
        }

        let result;
        try {
          result = await withTenantSchema(schemaName, (tenantDb) =>
            login(tenantDb, {
              identifier: body.identifier,
              password: body.password,
              schemaName,
            })
          );
        } catch (loginErr) {
          // Seul un vrai échec d'identifiant doit alimenter le compteur de lockout.
          // Les erreurs techniques (SQL, réseau, Keycloak indispo…) remontent
          // telles quelles en 500 et ne pénalisent pas l'utilisateur.
          const isCredentialsError =
            loginErr instanceof Error && loginErr.message === 'Identifiant ou mot de passe incorrect.';
          if (!isCredentialsError) {
            throw loginErr;
          }
          const { lockedSeconds } = await recordFailedLogin(schemaName, body.identifier);
          logSecurityEvent(request.log, lockedSeconds > 0 ? 'account_locked' : 'login_failed', {
            ...requestSecurityContext(request), schema: schemaName, identifier_hash: fingerprintIdentifier(body.identifier), locked_seconds: lockedSeconds,
          });
          if (lockedSeconds > 0) {
            return reply.code(429).send({
              error: 'Trop de tentatives échouées. Réessayez plus tard.',
              code: 'ACCOUNT_LOCKED',
              statusCode: 429,
              retryAfterSeconds: lockedSeconds,
            });
          }
          throw loginErr;
        }

        if (result.user.role === 'super_admin') {
          return reply.code(403).send({
            error: 'Utilisez l\'Url /admin/login pour vous connecter en tant que super administrateur.',
            code: 'USE_ADMIN_LOGIN',
            statusCode: 403,
          });
        }

        await clearFailedLogins(schemaName, body.identifier);
        if (await rejectIfTenantBlocked(reply, schemaName)) return reply;

        const refreshToken = await signRefreshToken(result.user.id, schemaName);
        try {
          const context = getClientContext(request);
          await withTenantSchema(schemaName, (tenantDb) =>
            registerRefreshToken(tenantDb, refreshToken, context)
          );
        } catch (error) {
          request.log.error(
            { err: error instanceof Error ? error.message : 'unknown error', schemaName },
            '[auth] unable to persist refresh token at login'
          );
          throw new Error('Impossible d’ouvrir la session. Réessayez dans un instant.');
        }
        setRefreshCookie(reply, refreshToken);

        return reply.send(result);
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.post(
    '/api/v1/auth/login/admin',
    {
      config: { rateLimit: loginIdentityRateLimit() },
      ...(loginIpCeiling ? { onRequest: [loginIpCeiling] } : {}),
    },
    async (request, reply) => {
      try {
        const body = loginSchema.parse(request.body);

        const lockState = await isLoginLocked(adminSchema(), body.identifier);
        if (lockState.locked) {

          logSecurityEvent(request.log, 'login_locked_attempt', { ...requestSecurityContext(request), schema: adminSchema(), identifier_hash: fingerprintIdentifier(body.identifier) });
          return reply.code(429).send({
            error: 'Trop de tentatives échouées. Réessayez plus tard.',
            code: 'ACCOUNT_LOCKED',
            statusCode: 429,
            retryAfterSeconds: lockState.remainingSeconds,
          });
        }

        let result;
        try {
          result = await withTenantSchema(adminSchema(), (tenantDb) =>
            login(tenantDb, {
              identifier: body.identifier,
              password: body.password,
              schemaName: adminSchema(),
            })
          );
        } catch (loginErr) {
          const isCredentialsError =
            loginErr instanceof Error && loginErr.message === 'Identifiant ou mot de passe incorrect.';
          if (!isCredentialsError) {
            throw loginErr;
          }
          const { lockedSeconds } = await recordFailedLogin(adminSchema(), body.identifier);
          logSecurityEvent(request.log, lockedSeconds > 0 ? 'account_locked' : 'login_failed', {
            ...requestSecurityContext(request), schema: adminSchema(), identifier_hash: fingerprintIdentifier(body.identifier), locked_seconds: lockedSeconds,
          });
          if (lockedSeconds > 0) {
            return reply.code(429).send({
              error: 'Trop de tentatives échouées. Réessayez plus tard.',
              code: 'ACCOUNT_LOCKED',
              statusCode: 429,
              retryAfterSeconds: lockedSeconds,
            });
          }
          throw loginErr;
        }

        if (result.user.role !== 'super_admin') {
          return reply.code(403).send({
            error: 'Accès réservé aux super administrateurs.',
            code: 'FORBIDDEN',
            statusCode: 403,
          });
        }

        await clearFailedLogins(adminSchema(), body.identifier);

        const refreshToken = await signRefreshToken(result.user.id, adminSchema());
        try {
          const context = getClientContext(request);
          await withTenantSchema(adminSchema(), (tenantDb) =>
            registerRefreshToken(tenantDb, refreshToken, context)
          );
        } catch (error) {
          request.log.error(
            { err: error instanceof Error ? error.message : 'unknown error', schemaName: adminSchema() },
            '[auth] unable to persist refresh token at admin login'
          );
          throw new Error('Impossible d’ouvrir la session. Réessayez dans un instant.');
        }
        setRefreshCookie(reply, refreshToken);

        return reply.send(result);
      } catch (error) {
        return handleError(reply, error);
      }
    }
  );

  app.post(
    '/api/v1/auth/login/parent',
    {
      config: { rateLimit: loginIdentityRateLimit() },
      ...(loginIpCeiling ? { onRequest: [loginIpCeiling] } : {}),
    },
    async (request, reply) => {
      try {
        const body = parentLoginSchema.parse(request.body ?? {});
        const schemaName = await getSchemaName(request);
        const tenant = await resolveTenantBySchema(schemaName);
        if (!tenant) {
          throw new Error('École introuvable.');
        }

        const lockState = await isLoginLocked(schemaName, body.phone);
        if (lockState.locked) {

          logSecurityEvent(request.log, 'login_locked_attempt', { ...requestSecurityContext(request), schema: schemaName, identifier_hash: fingerprintIdentifier(body.phone) });
          return reply.code(429).send({
            error: 'Trop de tentatives échouées. Réessayez plus tard.',
            code: 'ACCOUNT_LOCKED',
            statusCode: 429,
            retryAfterSeconds: lockState.remainingSeconds,
          });
        }

        let auth;
        try {
          auth = await withTenantSchema(schemaName, async (tenantDb) => {
            const service = buildParentPortalService(tenantDb);
            return service.loginParent({ phone: body.phone, password: body.password });
          });
        } catch (loginErr) {
          // Seul un vrai échec d'identifiant (phone/mot de passe incorrect)
          // doit alimenter le compteur de lockout. Les erreurs métier
          // (abonnement expiré, service indisponible) ou techniques (SQL, réseau)
          // ne pénalisent pas l'utilisateur.
          const isCredentialsError =
            loginErr instanceof ParentPortalError &&
            loginErr.code === 'UNAUTHORIZED' &&
            loginErr.message === 'Identifiant ou mot de passe incorrect.';
          if (!isCredentialsError) {
            throw loginErr;
          }
          const { lockedSeconds } = await recordFailedLogin(schemaName, body.phone);
          logSecurityEvent(request.log, lockedSeconds > 0 ? 'account_locked' : 'login_failed', {
            ...requestSecurityContext(request), schema: schemaName, identifier_hash: fingerprintIdentifier(body.phone), locked_seconds: lockedSeconds,
          });
          if (lockedSeconds > 0) {
            return reply.code(429).send({
              error: 'Trop de tentatives échouées. Réessayez plus tard.',
              code: 'ACCOUNT_LOCKED',
              statusCode: 429,
              retryAfterSeconds: lockedSeconds,
            });
          }
          throw loginErr;
        }

        await clearFailedLogins(schemaName, body.phone);
        if (await rejectIfTenantBlocked(reply, schemaName)) return reply;

        const claims = {
          sub: auth.parentId,
          role: 'parent' as const,
          tenantId: tenant.id,
          schemaName,
          phone: auth.phone,
          fullName: auth.full_name,
          email: auth.email,
          studentIds: auth.studentIds,
          mustChangePassword: auth.mustChangePassword,
        };
        const accessToken = await signAccessToken(claims);
        const refreshToken = await signRefreshToken(auth.parentId, schemaName);
        // Sécurité (03/12/2026) : comme le personnel, la session parent est enregistrée (déconnexion et rotation effectives).
        try {
          const context = getClientContext(request);
          await withTenantSchema(schemaName, (tenantDb) => registerParentRefreshToken(tenantDb, refreshToken, context));
        } catch (error) {
          request.log.error(
            { err: error instanceof Error ? error.message : 'unknown error', schemaName },
            '[auth] unable to persist parent refresh token at login'
          );
          throw new Error('Impossible d’ouvrir la session. Réessayez dans un instant.');
        }
        setRefreshCookie(reply, refreshToken);

        return reply.send({
          accessToken,
          tokenType: 'Bearer',
          expiresIn: process.env.JWT_EXPIRY ?? '15m',
          user: {
            id: auth.parentId,
            role: 'parent',
            phone: auth.phone,
            fullName: auth.full_name,
            email: auth.email,
            studentIds: auth.studentIds,
            mustChangePassword: auth.mustChangePassword,
          },
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'SERVICE_NOT_AVAILABLE') {
          return reply.code(403).send({
            error: 'SERVICE_NOT_AVAILABLE',
            code: 'SERVICE_NOT_AVAILABLE',
            statusCode: 403,
          });
        }
        if (error instanceof ParentPortalError) {
          return reply.code(error.statusCode).send({
            error: error.message,
            code: error.code,
            statusCode: error.statusCode,
          });
        }
        return handleError(reply, error);
      }
    }
  );

  app.get('/api/v1/auth/me', async (request, reply) => {
    try {
      const token = extractBearerToken(request);
      const claims = await verifyAccessToken(token);

      const [result, tenant] = await Promise.all([
        withTenantSchema(claims.schemaName, (tenantDb) => getMe(tenantDb, claims.sub)),
        resolveTenantStatusBySchema(claims.schemaName),
      ]);

      return reply.send({
        ...result,
        tenant: tenant
          ? {
              id: tenant.id,
              status: tenant.status,
              trialEndsAt: tenant.trial_ends_at,
            }
          : null,
      });
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.post(
    '/api/v1/auth/refresh',
    {
      config: {
        rateLimit: {
          max: 30,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
      try {
        const parsedBody = refreshSchema.parse(request.body ?? {});
        const cookies = parseCookies(request.headers.cookie);
        const refreshToken = cookies.refresh_token ?? parsedBody.refreshToken;
        if (!refreshToken) {
          throw new Error('Session expirée : reconnectez-vous.');
        }

        const payload = await verifyRefreshToken(refreshToken);
        // Le refresh ne porte pas le rôle : sur le schéma du super-admin, on ne
        // peut trancher qu'après émission (voir plus bas). Ailleurs, on refuse
        // avant toute rotation du refresh token.
        const isAdminSchema = payload.schemaName === adminSchema();
        if (!isAdminSchema && (await rejectIfTenantBlocked(reply, payload.schemaName))) return reply;
        const context = getClientContext(request);
        const result = await withTenantSchema(payload.schemaName, (tenantDb) =>
          refreshAccessToken(tenantDb, refreshToken, context)
        );
        if (isAdminSchema) {
          const refreshedClaims = await verifyAccessToken(result.accessToken);
          if (refreshedClaims.role !== 'super_admin' && (await rejectIfTenantBlocked(reply, payload.schemaName))) {
            return reply;
          }
        }
        if ('refreshToken' in result && typeof result.refreshToken === 'string') {
          setRefreshCookie(reply, result.refreshToken);
        }

        return reply.send({
          accessToken: result.accessToken,
          tokenType: result.tokenType,
          expiresIn: result.expiresIn,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'Session expirée. Reconnectez-vous.') {
          // Jeton déjà utilisé, coupé ou inconnu : possible rejeu d'un jeton volé.
          logSecurityEvent(request.log, 'refresh_token_rejected', requestSecurityContext(request));
        }
        return handleError(reply, error);
      }
    }
  );

  app.post('/api/v1/auth/logout', async (request, reply) => {
    try {
      const parsedBody = refreshSchema.parse(request.body ?? {});
      const cookies = parseCookies(request.headers.cookie);
      const refreshToken = cookies.refresh_token ?? parsedBody.refreshToken;

      if (refreshToken) {
        try {
          const payload = await verifyRefreshToken(refreshToken);
          await withTenantSchema(payload.schemaName, (tenantDb) => logout(tenantDb, refreshToken));
        } catch {
          // Keep logout idempotent even when token is malformed/expired.
        }
      }

      clearRefreshCookie(reply);
      return reply.send({ success: true });
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.get('/api/v1/auth/sessions', async (request, reply) => {
    try {
      const claims = await requireLiveClaims(request, reply);
      if (!claims) return reply;
      const cookies = parseCookies(request.headers.cookie);
      const currentRefreshToken = cookies.refresh_token;

      const result = await withTenantSchema(claims.schemaName, (tenantDb) =>
        listUserSessions(tenantDb, { userId: claims.sub, currentRefreshToken })
      );

      return reply.send({ sessions: result });
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.delete('/api/v1/auth/sessions/:sessionId', async (request, reply) => {
    try {
      const claims = await requireLiveClaims(request, reply);
      if (!claims) return reply;
      assertWritableSession(request, claims);
      const { sessionId } = sessionParamsSchema.parse(request.params);

      const revoked = await withTenantSchema(claims.schemaName, (tenantDb) =>
        revokeUserSession(tenantDb, { userId: claims.sub, sessionId })
      );

      return reply.send({ success: revoked });
    } catch (error) {
      return handleError(reply, error);
    }
  });

  app.post(
    '/api/v1/auth/change-password',
    {
      // Brute-force du mot de passe actuel : même budget que le login.
      config: {
        rateLimit: {
          max: LOGIN_RATE_LIMIT_MAX,
          timeWindow: LOGIN_RATE_LIMIT_WINDOW,
        },
      },
    },
    async (request, reply) => {
      try {
        const claims = await requireLiveClaims(request, reply);
        if (!claims) return reply;
        assertWritableSession(request, claims);
        const body = changePasswordSchema.parse(request.body);
        const currentPassword = body.current_password ?? body.currentPassword;
        const newPassword = body.new_password ?? body.newPassword;

        const result = await withTenantSchema(claims.schemaName, (tenantDb) =>
          changePassword(tenantDb, {
            userId: claims.sub,
            currentPassword: currentPassword!,
            newPassword: newPassword!,
            schemaName: claims.schemaName,
          })
        );

        // changePassword a révoqué TOUTES les sessions (revoke_at + refresh tokens).
        // On réémet ici les credentials de la session courante pour qu'elle survive :
        // nouveau refresh cookie + accessToken frais renvoyé au front. Sans ça, le
        // client gardait un token invalidé → erreurs de chargement post-changement.
        const refreshToken = await signRefreshToken(claims.sub, claims.schemaName);
        try {
          const context = getClientContext(request);
          await withTenantSchema(claims.schemaName, (tenantDb) =>
            registerRefreshToken(tenantDb, refreshToken, context)
          );
        } catch (error) {
          request.log.error(
            { err: error instanceof Error ? error.message : 'unknown error', schemaName: claims.schemaName },
            '[auth] unable to persist refresh token after password change'
          );
          throw new Error('Impossible d’ouvrir la session. Réessayez dans un instant.');
        }
        setRefreshCookie(reply, refreshToken);

        return reply.code(200).send({ message: 'Mot de passe mis à jour', ...result });
      } catch (error) {
        if (error instanceof Error && error.message === 'Le mot de passe actuel est incorrect.') {
          return reply.code(401).send({ error: 'Mot de passe actuel incorrect' });
        }
        return handleError(reply, error);
      }
    }
  );

  app.patch('/api/v1/auth/me', async (request, reply) => {
    try {
      const claims = await requireLiveClaims(request, reply);
      if (!claims) return reply;
      assertWritableSession(request, claims);
      const body = updateMeSchema.parse(request.body);

      const result = await withTenantSchema(claims.schemaName, (tenantDb) =>
        updateMe(tenantDb, {
          userId: claims.sub,
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.phone !== undefined ? { phone: body.phone } : {}),
          ...(body.profilePhotoUrl !== undefined ? { profilePhotoUrl: body.profilePhotoUrl } : {}),
        })
      );

      return reply.send(result);
    } catch (error) {
      // users.phone est unique dans l'école : un numéro déjà porté par un autre compte est un conflit, pas une panne.
      const cause = typeof error === 'object' && error !== null && 'cause' in error ? (error as { cause: unknown }).cause : error;
      const dbError = (typeof cause === 'object' && cause !== null ? cause : {}) as { code?: string; constraint_name?: string; constraint?: string; detail?: string };
      const constraint = `${dbError.constraint_name ?? dbError.constraint ?? ''} ${dbError.detail ?? ''}`;
      if (dbError.code === '23505' && (constraint.includes('users_phone_unique') || constraint.includes('(phone)'))) {
        return reply.code(409).send({
          error: 'Ce numéro de téléphone est déjà utilisé par un autre compte',
          code: 'PHONE_ALREADY_EXISTS',
          statusCode: 409,
        });
      }
      return handleError(reply, error);
    }
  });
}
