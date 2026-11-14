import compress from '@fastify/compress';
import type { FastifyInstance } from 'fastify';

/**
 * Compression HTTP des réponses de l'API (audit F-T4-06).
 *
 * Le nginx du front compresse ses fichiers statiques mais pas `/api/v1/` (`gzip_proxied` absent,
 * donc `off`) : les réponses JSON partaient en clair (`/schedule/weekly` ≈ 1 Mo au bench T4).
 * La compression est faite ici, pour toutes les topologies (nginx, hébergeur, accès direct) ;
 * nginx ne recompresse pas une réponse déjà encodée.
 *
 * - seuil 1 Ko : les petites réponses ne paient pas le coût de compression ;
 * - brotli (qualité 4, défaut du plugin) si le client l'accepte, sinon gzip ;
 * - types déjà compressés (ZIP, PDF, images) ignorés (liste `mime-db` du plugin) ;
 * - à enregistrer APRÈS `@fastify/etag` : l'ETag est calculé sur le contenu en clair.
 */
export const COMPRESSION_THRESHOLD_BYTES = 1024;

export const registerCompression = async (app: FastifyInstance): Promise<void> => {
  await app.register(compress, {
    global: true,
    threshold: COMPRESSION_THRESHOLD_BYTES,
    encodings: ['br', 'gzip'],
  });
};
