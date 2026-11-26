import etag from '@fastify/etag';
import type { FastifyInstance } from 'fastify';

import { registerCompression } from './compression.js';

/**
 * Hooks de réponse GLOBAUX de l'API (x-request-id, ETag, compression).
 *
 * Extraits de `server.ts` pour que le harnais d'intégration enregistre exactement les mêmes hooks
 * (audit F2-U8-02) : ces hooks `onSend` sont asynchrones, donc `reply.sent` reste faux un instant après
 * `reply.send()`. Sans eux dans les tests, un défaut d'enchaînement des gardes (F2-U8-01 : une connexion
 * empruntée après un 403, jamais rendue) était invisible des 872 tests d'intégration.
 */
export const registerRequestIdHeaderHook = (app: FastifyInstance): void => {
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
};

/**
 * ETag puis compression (dans cet ordre : l'ETag est calculé sur le contenu en clair, F-T4-06).
 * À appeler directement sur l'instance racine, jamais via `app.register(...)` (un plugin non
 * encapsulé par `fastify-plugin` limiterait ces hooks à un contexte enfant).
 */
export const registerResponseHooks = async (app: FastifyInstance): Promise<void> => {
  void app.register(etag);
  await registerCompression(app);
};
