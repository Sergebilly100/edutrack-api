import { createHash } from 'node:crypto';

import type { FastifyBaseLogger, FastifyRequest } from 'fastify';

/**
 * Sécurité (03/12/2026) : journal des événements de sécurité.
 *
 * Une ligne `warn` par événement, toujours avec le champ `security_event` : le collecteur de journaux (Alloy) peut
 * filtrer sur ce champ et déclencher une alerte (rafale d'échecs de connexion, comptes verrouillés, refus répétés).
 * Aucune donnée personnelle en clair (règle AGENTS.md) : l'identifiant saisi (téléphone, e-mail) n'est jamais écrit,
 * seulement une empreinte courte qui permet de regrouper les tentatives sur un même compte. Les comptes connectés
 * sont désignés par leur UUID.
 */
export type SecurityEvent =
  | 'login_failed'
  | 'account_locked'
  | 'login_locked_attempt'
  | 'refresh_token_rejected'
  | 'access_denied'
  | 'rate_limited';

/** Empreinte non réversible d'un identifiant saisi (12 caractères suffisent pour regrouper). */
export const fingerprintIdentifier = (identifier: string): string =>
  createHash('sha256').update(identifier.trim().toLowerCase()).digest('hex').slice(0, 12);

export const logSecurityEvent = (
  log: Pick<FastifyBaseLogger, 'warn'>,
  event: SecurityEvent,
  details: Record<string, string | number | boolean | null | undefined> = {}
): void => {
  log.warn({ security_event: event, ...details }, `[security] ${event}`);
};

/** Contexte commun d'une requête : route, méthode, IP résolue par `trustProxy`, compte vérifié s'il existe. */
export const requestSecurityContext = (request: FastifyRequest): Record<string, string | undefined> => ({
  method: request.method,
  route: request.routeOptions?.url ?? request.url.split('?')[0],
  ip: request.ip,
  schema: request.auth?.schemaName,
  user_id: request.auth?.sub,
  role: request.auth?.role,
});
