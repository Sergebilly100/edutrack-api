import { z } from 'zod';

/**
 * Sécurité (03/12/2026) : l'endpoint est l'adresse que le SERVEUR appellera pour livrer la notification. Toute URL était
 * acceptée : un compte connecté pouvait faire émettre par l'API des requêtes vers un hôte de son choix (réseau interne
 * compris). Seuls les services de push des navigateurs, en HTTPS, sont acceptés.
 */
const PUSH_SERVICE_HOST_SUFFIXES = [
  'fcm.googleapis.com', // Chrome, Edge (Android), Opera, navigateurs Chromium
  'push.services.mozilla.com', // Firefox
  'notify.windows.com', // Edge (Windows)
  'push.apple.com', // Safari
] as const;

export const isAllowedPushEndpoint = (value: string): boolean => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_SERVICE_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
};

const pushEndpointSchema = z.string().max(2048).refine(isAllowedPushEndpoint, 'Service de notification non reconnu.');

export const subscribeBodySchema = z.object({
  endpoint: pushEndpointSchema,
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
});

export const unsubscribeBodySchema = z.object({
  endpoint: z.string().url().max(2048),
});
