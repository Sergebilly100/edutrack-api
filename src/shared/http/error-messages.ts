/**
 * Messages d'erreur renvoyés par le gestionnaire global (server.ts).
 *
 * Les erreurs métier portent déjà un message français. Celles levées par Fastify et ses
 * plugins (validation de schéma, corps trop volumineux, multipart, limitation de débit)
 * arrivent en anglais (« Request body is too large », « Rate limit exceeded… ») : elles
 * sont remplacées par une phrase française selon le statut. Les 5xx restent masquées.
 */

export const INTERNAL_ERROR_MESSAGE = 'Erreur interne. Réessayez dans un instant.';
export const ROUTE_NOT_FOUND_MESSAGE = 'Adresse introuvable.';

const FRAMEWORK_STATUS_MESSAGES: Record<number, string> = {
  400: 'Requête invalide : vérifiez les informations saisies.',
  401: 'Authentification requise. Reconnectez-vous.',
  403: 'Accès refusé.',
  404: 'Ressource introuvable.',
  405: 'Méthode non autorisée.',
  406: 'Format de réponse non pris en charge.',
  413: 'Fichier ou contenu trop volumineux.',
  415: 'Format de contenu non pris en charge.',
  429: 'Trop de requêtes. Patientez une minute, puis réessayez.',
};

/** Erreur produite par Fastify ou un de ses plugins (codes `FST_*`, limitation de débit). */
const isFrameworkError = (statusCode: number, code: string | undefined): boolean =>
  (code?.startsWith('FST_') ?? false) || statusCode === 429;

export type ErrorPayload = { error: string; code: string; statusCode: number };

export const globalErrorPayload = (error: { message: string; statusCode?: number; code?: string }): ErrorPayload => {
  const statusCode = error.statusCode ?? 500;
  if (statusCode >= 500) return { error: INTERNAL_ERROR_MESSAGE, code: 'INTERNAL', statusCode };
  if (isFrameworkError(statusCode, error.code)) {
    return {
      error: FRAMEWORK_STATUS_MESSAGES[statusCode] ?? FRAMEWORK_STATUS_MESSAGES[400]!,
      code: error.code ?? 'ERROR',
      statusCode,
    };
  }
  return { error: error.message, code: error.code ?? 'ERROR', statusCode };
};
