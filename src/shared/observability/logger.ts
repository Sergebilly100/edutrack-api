import pino from 'pino';

/**
 * Logger applicatif partagé.
 *
 * Utilisé par les workers, queues et modules qui ne disposent pas d'un
 * `request.log` Fastify. Pour les handlers HTTP, préférer `request.log`
 * afin de bénéficier de la corrélation request_id / tenant_id.
 *
 * Audit F-T9-05 : les erreurs Drizzle portent la requête SQL ET ses paramètres (téléphones,
 * noms, montants…), dans leurs propriétés et dans leur message (« Failed query: … params: … »).
 * Les paramètres sont masqués avant écriture ; la requête reste lisible pour le diagnostic.
 */
const PARAMS_IN_MESSAGE = /(\n\s*params:)[\s\S]*$/;

export const redactSqlParams = (text: string): string => text.replace(PARAMS_IN_MESSAGE, '$1 [masqués]');

type SerializedError = Record<string, unknown> & { message?: unknown; params?: unknown; cause?: unknown };

const scrubError = (value: SerializedError, depth = 0): SerializedError => {
  const copy: SerializedError = { ...value };
  if ('params' in copy) copy.params = '[masqués]';
  if (typeof copy.message === 'string') copy.message = redactSqlParams(copy.message);
  if (typeof copy.stack === 'string') copy.stack = redactSqlParams(copy.stack);
  if (copy.cause && typeof copy.cause === 'object' && depth < 3) copy.cause = scrubError(copy.cause as SerializedError, depth + 1);
  return copy;
};

/** Sérialiseur d'erreur sans paramètres SQL (accepte aussi une simple chaîne). */
export const safeErrorSerializer = (error: unknown): unknown => {
  if (typeof error === 'string') return redactSqlParams(error);
  if (!error || typeof error !== 'object') return error;
  // Audit T12 : errWithCause garde la cause (erreur PostgreSQL sous une DrizzleQueryError) ; les
  // paramètres SQL de la cause sont masqués par scrubError comme ceux de l'erreur principale.
  const serialized = error instanceof Error ? pino.stdSerializers.errWithCause(error) : error;
  return scrubError(serialized as SerializedError);
};

/** Options communes au logger partagé et au logger de Fastify. */
export const loggerOptions = {
  level: process.env.LOG_LEVEL ?? 'info',
  serializers: { err: safeErrorSerializer, error: safeErrorSerializer, cause: safeErrorSerializer },
} as const;

export const logger = pino({
  ...loggerOptions,
  base: { service: 'edutrack-api' },
});

/**
 * Audit F-T10-07 : trace d'une erreur volontairement absorbée (repli sans effet pour
 * l'utilisateur). Une ligne `warn` par contexte et par minute au plus, avec le nombre
 * d'occurrences masquées : une panne (Redis, base) ne noie pas les journaux.
 */
const SWALLOWED_LOG_INTERVAL_MS = 60_000;
const swallowedState = new Map<string, { lastAt: number; suppressed: number }>();

export const logSwallowed = (context: string, error: unknown, details: Record<string, unknown> = {}): void => {
  const now = Date.now();
  const state = swallowedState.get(context);
  if (state && now - state.lastAt < SWALLOWED_LOG_INTERVAL_MS) {
    state.suppressed += 1;
    return;
  }
  logger.warn({ err: error, context, suppressedSinceLast: state?.suppressed ?? 0, ...details }, `[swallowed] ${context}`);
  swallowedState.set(context, { lastAt: now, suppressed: 0 });
};
