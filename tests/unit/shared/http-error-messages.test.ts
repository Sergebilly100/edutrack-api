import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { globalErrorPayload, INTERNAL_ERROR_MESSAGE } from '../../../src/shared/http/error-messages.js';
import '../../../src/shared/utils/zod-locale.js';

describe('gestionnaire d’erreurs global : jamais d’anglais renvoyé à l’écran', () => {
  it('masque les 5xx derrière un message français', () => {
    expect(globalErrorPayload({ message: 'relation "x" does not exist' })).toEqual({ error: INTERNAL_ERROR_MESSAGE, code: 'INTERNAL', statusCode: 500 });
  });

  it('traduit les erreurs de Fastify et de ses plugins selon le statut', () => {
    expect(globalErrorPayload({ message: 'Request body is too large', statusCode: 413, code: 'FST_ERR_CTP_BODY_TOO_LARGE' }).error).toBe('Fichier ou contenu trop volumineux.');
    expect(globalErrorPayload({ message: 'body must have required property name', statusCode: 400, code: 'FST_ERR_VALIDATION' }).error).toMatch(/^Requête invalide/);
    expect(globalErrorPayload({ message: 'Rate limit exceeded, retry in 1 minute', statusCode: 429 }).error).toMatch(/^Trop de requêtes/);
  });

  it('garde le message métier (déjà en français) et son code', () => {
    expect(globalErrorPayload({ message: 'Classe introuvable.', statusCode: 404, code: 'CLASS_NOT_FOUND' })).toEqual({ error: 'Classe introuvable.', code: 'CLASS_NOT_FOUND', statusCode: 404 });
  });

  it('valide avec des messages Zod en français', () => {
    expect(z.string().uuid().safeParse('x').error?.issues[0]?.message).toBe('UUID invalide');
  });
});
