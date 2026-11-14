/**
 * Configs de rate-limit réutilisables pour les routes sensibles.
 *
 * Le rate-limit global est désactivé (`global: false` dans server.ts) : seules
 * les routes qui déclarent explicitement `config.rateLimit` sont protégées.
 * Ce module centralise les budgets pour éviter de dupliquer le parsing d'env
 * dans chaque controller.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';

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

/**
 * Options du plugin `@fastify/rate-limit` (server.ts).
 *
 * Audit F-T1-03 : avec un `redis`, les compteurs sont partagés entre instances
 * API (avant : mémoire par instance, limite multipliée par le nombre
 * d'instances). `skipOnError` : Redis injoignable → pas de limitation (fail-open,
 * comme le verrouillage de compte) plutôt qu'un login bloqué.
 */
export const rateLimitPluginOptions = (
  options: { redis?: Redis; nameSpace?: string } = {}
): { global: false; skipOnError: true; redis?: Redis; nameSpace?: string } => ({
  global: false,
  skipOnError: true,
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
