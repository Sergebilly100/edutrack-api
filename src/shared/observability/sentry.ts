import * as Sentry from '@sentry/node';

import { redactSqlParams } from './logger.js';

const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'x-tenant-schema']);

/**
 * Audit F-T9-05 : rien de personnel ne part chez Sentry. Paramètres SQL masqués dans les
 * messages d'exception, en-têtes d'authentification et cookies retirés, corps de requête omis.
 */
export const scrubSentryEvent = <T extends Sentry.ErrorEvent>(event: T): T => {
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = redactSqlParams(exception.value);
  }
  if (event.message) event.message = redactSqlParams(event.message);
  if (event.request) {
    delete event.request.data;
    delete event.request.cookies;
    if (event.request.headers) {
      for (const name of Object.keys(event.request.headers)) {
        if (SENSITIVE_HEADERS.has(name.toLowerCase())) delete event.request.headers[name];
      }
    }
  }
  return event;
};

let initialized = false;

export const initSentry = (): boolean => {
  if (initialized) return true;
  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn) return false;
  Sentry.init({
    dsn,
    tracesSampleRate: Number(process.env.SENTRY_TRACES_SAMPLE_RATE ?? 0.1),
    environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'development',
    // Audit F-T9-05 : version déployée (tag d'image ou commit), pour relier une erreur à un déploiement.
    release: process.env.SENTRY_RELEASE ?? process.env.APP_VERSION,
    sendDefaultPii: false,
    beforeSend: scrubSentryEvent,
  });
  initialized = true;
  return true;
};

export const isSentryEnabled = (): boolean => initialized;

export const captureException = (
  error: unknown,
  context?: {
    schemaName?: string;
    userId?: string;
    tenantId?: string;
    route?: string;
    [key: string]: unknown;
  }
): void => {
  if (!initialized) return;
  Sentry.withScope((scope) => {
    if (context) {
      if (context.schemaName) scope.setTag('schema', context.schemaName);
      if (context.userId) scope.setTag('userId', context.userId);
      if (context.tenantId) scope.setTag('tenantId', context.tenantId);
      if (context.route) scope.setTag('route', context.route);
      scope.setContext('request', { ...context });
    }
    Sentry.captureException(error);
  });
};
