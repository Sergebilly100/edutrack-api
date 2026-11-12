import { Redis } from 'ioredis';

/**
 * Audit F-T8-03 : client Redis des requêtes HTTP (cache, révocation des jetons, verrouillage
 * des connexions). Avec `maxRetriesPerRequest: null` et sans délai, une panne de Redis figeait
 * toutes les requêtes authentifiées sans réponse. Ici, une commande échoue en
 * REDIS_COMMAND_TIMEOUT_MS (500 ms par défaut) : le cache retombe sur la base, la révocation
 * répond 503 (fail-closed), le verrouillage laisse passer (fail-open).
 *
 * Ne pas l'utiliser pour BullMQ : les files exigent `maxRetriesPerRequest: null` et des
 * commandes bloquantes (voir `shared/queue/shared-redis.ts`).
 */
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const COMMAND_TIMEOUT_MS = Number(process.env.REDIS_COMMAND_TIMEOUT_MS ?? 500);

export const createRequestPathRedis = (): Redis => {
  const client = new Redis(REDIS_URL, {
    lazyConnect: true,
    commandTimeout: COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
  });
  // Les erreurs de connexion sont gérées par chaque appelant ; sans écouteur, ioredis les
  // journalise en « Unhandled error event » à chaque tentative de reconnexion.
  client.on('error', () => undefined);
  return client;
};
