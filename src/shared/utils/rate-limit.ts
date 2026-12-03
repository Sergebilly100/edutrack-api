/**
 * Configs de rate-limit réutilisables pour les routes sensibles.
 *
 * Sécurité (03/12/2026) : un plafond GLOBAL s'applique à toutes les routes (avant : seules 10 routes sur 463 étaient
 * limitées). Il est large, compté par compte connecté (une école entière partage souvent une IP, les parents sur
 * réseau mobile aussi) et par IP pour les appels anonymes. Les routes qui déclarent `config.rateLimit` gardent leur
 * propre budget (connexion, envois de SMS/identifiants, imports). Ce module centralise les budgets.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';

import { logSecurityEvent, requestSecurityContext } from '../observability/security-events.js';

const isProduction = process.env.NODE_ENV === 'production';

const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/**
 * Routes d'authentification sensibles au brute-force (change-password) hors du
 * module auth. Aligné sur le budget login (`AUTH_LOGIN_RATE_LIMIT_*`).
 */
export const AUTH_BRUTEFORCE_RATE_LIMIT = {
  max: parsePositiveInt(
    process.env.AUTH_LOGIN_RATE_LIMIT_MAX,
    isProduction ? 10 : 200
  ),
  timeWindow: process.env.AUTH_LOGIN_RATE_LIMIT_WINDOW ?? '1 minute',
} as const;

/**
 * Routes qui mettent un SMS en queue (coût réel AfricasTalking/Orange) ou
 * déclenchent une opération lourde (import confirm). Budget volontairement bas
 * en prod pour limiter l'abus / l'explosion de coût.
 */
export const SENSITIVE_ACTION_RATE_LIMIT = {
  max: parsePositiveInt(
    process.env.SENSITIVE_ACTION_RATE_LIMIT_MAX,
    isProduction ? 20 : 200
  ),
  timeWindow: process.env.SENSITIVE_ACTION_RATE_LIMIT_WINDOW ?? '1 minute',
} as const;

/** Plafonds globaux par minute : compte connecté, appel anonyme (par IP). */
export const GLOBAL_RATE_LIMIT = {
  userMax: parsePositiveInt(process.env.GLOBAL_RATE_LIMIT_USER_MAX, isProduction ? 600 : 10_000),
  anonymousMax: parsePositiveInt(process.env.GLOBAL_RATE_LIMIT_ANONYMOUS_MAX, isProduction ? 1_000 : 10_000),
  timeWindow: process.env.GLOBAL_RATE_LIMIT_WINDOW ?? '1 minute',
} as const;

const USER_KEY_PREFIX = 'u:';
/** Sondes d'exploitation : jamais limitées. */
const UNLIMITED_PATHS = new Set(['/health', '/ready']);

/**
 * Clé de comptage : le compte VÉRIFIÉ si la garde d'authentification est déjà passée (`request.auth`, posé par les gardes
 * qui s'exécutent avant le limiteur, voir `hook: 'preHandler'`), sinon l'IP. Une clé tirée d'un jeton non vérifié
 * permettrait de multiplier les compteurs en forgeant des identifiants.
 */
export const rateLimitKey = (request: FastifyRequest): string => {
  const auth = request.auth;
  if (auth?.sub && auth.schemaName) return `${USER_KEY_PREFIX}${auth.schemaName}:${auth.sub}`;
  return `ip:${request.ip}`;
};

export const globalRateLimitMax = (_request: FastifyRequest, key: string): number =>
  key.startsWith(USER_KEY_PREFIX) ? GLOBAL_RATE_LIMIT.userMax : GLOBAL_RATE_LIMIT.anonymousMax;

/**
 * Options du plugin `@fastify/rate-limit` (server.ts).
 *
 * Audit F-T1-03 : avec un `redis`, les compteurs sont partagés entre instances
 * API (avant : mémoire par instance, limite multipliée par le nombre
 * d'instances). `skipOnError` : Redis injoignable → pas de limitation (fail-open,
 * comme le verrouillage de compte) plutôt qu'un login bloqué.
 *
 * `hook: 'preHandler'` : le limiteur s'ajoute APRÈS les gardes de la route, il compte donc par compte vérifié.
 */
export const rateLimitPluginOptions = (
  options: { redis?: Redis; nameSpace?: string } = {}
) => ({
  global: true,
  hook: 'preHandler' as const,
  max: globalRateLimitMax,
  timeWindow: GLOBAL_RATE_LIMIT.timeWindow,
  keyGenerator: rateLimitKey,
  allowList: (request: FastifyRequest): boolean => UNLIMITED_PATHS.has(request.url.split('?')[0] ?? ''),
  skipOnError: true as const,
  onExceeded: (request: FastifyRequest, key: string): void => {
    logSecurityEvent(request.log, 'rate_limited', { ...requestSecurityContext(request), key_kind: key.startsWith(USER_KEY_PREFIX) ? 'user' : 'ip' });
  },
  ...(options.redis ? { redis: options.redis, nameSpace: options.nameSpace } : {}),
});

type LimitWindow = { max?: number; timeWindow?: string };

const LOGIN_IDENTITY_FIELDS = ['identifier', 'phone', 'email'] as const;

/**
 * Clé de rate-limit d'un login : IP + identifiant (sans casse ni espaces).
 * Sans identifiant lisible dans le corps, retombe sur l'IP seule.
 *
 * Audit F-T1-03 : les professeurs d'une école partagent souvent la même IP
 * publique ; une clé par IP seule renvoyait 429 à des utilisateurs légitimes.
 * Le verrouillage par compte (`login-lockout`) couvre l'attaque répartie sur
 * plusieurs IP ; le plafond par IP (`loginIpCeilingRateLimit`) couvre le
 * bourrage d'identifiants depuis une même IP.
 */
export const loginIdentityKey = (request: FastifyRequest): string => {
  const body = request.body;
  if (typeof body === 'object' && body !== null) {
    for (const field of LOGIN_IDENTITY_FIELDS) {
      const raw = (body as Record<string, unknown>)[field];
      if (typeof raw === 'string' && raw.trim().length > 0) {
        return `${request.ip}|${raw.trim().toLowerCase().slice(0, 128)}`;
      }
    }
  }
  return request.ip;
};

/** Budget par (IP, identifiant) ; lu après l'analyse du corps (`preHandler`). */
export const loginIdentityRateLimit = (overrides: LimitWindow = {}) => ({
  max: overrides.max ?? AUTH_BRUTEFORCE_RATE_LIMIT.max,
  timeWindow: overrides.timeWindow ?? AUTH_BRUTEFORCE_RATE_LIMIT.timeWindow,
  hook: 'preHandler' as const,
  keyGenerator: loginIdentityKey,
});

/**
 * Plafond par IP, partagé par toutes les routes de connexion (même clé) : large
 * pour laisser passer une école entière derrière une seule IP.
 */
export const loginIpCeilingRateLimit = (overrides: LimitWindow = {}) => ({
  max:
    overrides.max ??
    parsePositiveInt(process.env.AUTH_LOGIN_IP_RATE_LIMIT_MAX, isProduction ? 300 : 2000),
  timeWindow: overrides.timeWindow ?? AUTH_BRUTEFORCE_RATE_LIMIT.timeWindow,
  keyGenerator: (request: FastifyRequest): string => request.ip,
});

/**
 * Hook `onRequest` du plafond par IP, ou `null` si le plugin de rate-limit n'est pas
 * enregistré (certains montages de test).
 *
 * Le plugin n'exécute qu'UN limiteur par requête (drapeau interne) : un second limiteur
 * posé via `app.rateLimit()` désactiverait en silence le budget par identifiant de la route.
 * `createRateLimit` compte sans ce drapeau ; la réponse 429 est construite ici, au format
 * d'erreur de l'API.
 */
export const createLoginIpCeilingHook = (
  app: FastifyInstance,
  overrides: LimitWindow = {}
): ((request: FastifyRequest, reply: FastifyReply) => Promise<void>) | null => {
  if (!app.hasDecorator('createRateLimit')) return null;
  const count = app.createRateLimit(loginIpCeilingRateLimit(overrides));
  return async (request, reply) => {
    const result = await count(request);
    if (result.isAllowed || !result.isExceeded) return;
    void reply.header('retry-after', result.ttlInSeconds);
    await reply.code(429).send({
      error: 'Trop de tentatives de connexion depuis cette adresse. Réessayez plus tard.',
      code: 'RATE_LIMITED',
      statusCode: 429,
      retryAfterSeconds: result.ttlInSeconds,
    });
  };
};
