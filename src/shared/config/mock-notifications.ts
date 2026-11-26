/**
 * Audit F2-U6-12 / Q2-U6-2 : en production, aucun envoi factice (SMS ou e-mail) ne doit passer inaperçu.
 *
 * Avec `SMS_MOCK=true`, tous les SMS sont marqués « envoyés » alors qu'aucun parent n'est prévenu : la direction voit
 * « envoyé », l'erreur de configuration ne se voit nulle part. Décision de Serge (26/11/2026) : l'API REFUSE de démarrer
 * en production avec un envoi factice, sauf variable explicite `ALLOW_MOCK_NOTIFICATIONS=true` (à poser seulement sur
 * un environnement de recette qui tourne en NODE_ENV=production).
 *
 * Ceci complète `assertRequiredSecrets` (4 variables vitales) : le motif de refus est ici un échec SILENCIEUX et trompeur,
 * pas une simple fonction en veille (principe T9 : « ne pas bloquer inutilement » reste vrai pour tout le reste).
 */
type Env = Record<string, string | undefined>;

const isTrue = (value: string | undefined): boolean => (value ?? '').trim().toLowerCase() === 'true';

export const isProductionEnv = (env: Env = process.env): boolean => env.NODE_ENV === 'production';

/** Vrai si l'exploitant a explicitement autorisé les envois factices (environnement de recette). */
export const areMockNotificationsAllowed = (env: Env = process.env): boolean =>
  isTrue(env.ALLOW_MOCK_NOTIFICATIONS);

/** Variables d'envoi factice interdites pour la configuration donnée (vide hors production ou si autorisé). */
export const findForbiddenMockNotificationVariables = (env: Env = process.env): string[] => {
  if (!isProductionEnv(env) || areMockNotificationsAllowed(env)) return [];
  return ['SMS_MOCK', 'EMAIL_MOCK'].filter((name) => isTrue(env[name]));
};

export const assertNoMockNotificationsInProduction = (env: Env = process.env): void => {
  const forbidden = findForbiddenMockNotificationVariables(env);
  if (forbidden.length === 0) return;
  throw new Error([
    `Envoi factice refusé en production : ${forbidden.join(', ')} = true.`,
    'Avec cette configuration, aucun SMS ni e-mail ne partirait réellement alors que l\'application afficherait « envoyé ».',
    'Retirez ces variables ; sur un environnement de recette uniquement, posez ALLOW_MOCK_NOTIFICATIONS=true.',
  ].join('\n'));
};
