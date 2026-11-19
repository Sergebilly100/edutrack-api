import {
  deleteFromR2,
  isR2Configured,
  keyFromPrivateRef,
  keyFromPublicUrl,
  readR2Buffer,
  uploadBuffer,
} from '../../shared/storage/r2.js';

import type { IdentityStorage } from './school-identity.service.js';

/**
 * Stockage R2 : tous les objets (logo, cachet-signature) sont privés et lus via l'API authentifiée.
 * Le logo est référencé par `r2://<clé>` ; d'anciens logos publics (URL http) restent lisibles.
 */
export const r2IdentityStorage: IdentityStorage = {
  isConfigured: isR2Configured,
  putPrivate: async (key, body, contentType) => {
    await uploadBuffer(key, body, contentType);
  },
  read: readR2Buffer,
  remove: deleteFromR2,
  keyFromPublicUrl: (url) => keyFromPrivateRef(url) ?? keyFromPublicUrl(url),
};
