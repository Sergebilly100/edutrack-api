/**
 * Audit T9 : variables d'environnement non vitales.
 *
 * Seules DATABASE_URL, REDIS_URL, JWT_PRIVATE_KEY et JWT_PUBLIC_KEY bloquent le démarrage
 * (`assertRequiredSecrets`). Les autres ne doivent jamais empêcher un déploiement : la fonction
 * concernée se met en veille proprement (ou prend un réglage sûr par défaut), une ligne
 * d'avertissement est écrite au démarrage et `/ready` liste les fonctions dégradées dans
 * `degraded`, sans passer en 503 (l'API reste utilisable).
 */
export type DegradedFeature = {
  /** Identifiant stable, affiché dans `/ready`. */
  feature: string;
  /** Variables manquantes ou réglage en cause. */
  variables: string[];
  /** Conséquence pour les utilisateurs, en français. */
  impact: string;
};

const isSet = (name: string): boolean => Boolean(process.env[name]?.trim());
const isProduction = (): boolean => process.env.NODE_ENV === 'production';

export const R2_VARIABLES = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY', 'R2_SECRET_KEY', 'R2_BUCKET'] as const;

/** Stockage des documents (R2) configuré ? Sinon dépôts et téléchargements de documents indisponibles. */
export const isDocumentStorageConfigured = (): boolean => R2_VARIABLES.every(isSet);

/** Fonctions dégradées pour la configuration courante (calcul pur, relu à chaque appel). */
export const listDegradedFeatures = (): DegradedFeature[] => {
  const degraded: DegradedFeature[] = [];
  const missingR2 = R2_VARIABLES.filter((name) => !isSet(name));
  if (missingR2.length > 0) {
    degraded.push({
      feature: 'document-storage',
      variables: missingR2,
      impact: 'Documents des dossiers élèves, logo et cachet indisponibles (réponse 503) ; exports PDF gardés sur le disque du serveur, perdus au redéploiement ; le reste fonctionne.',
    });
  }
  if (!isSet('DEFAULT_SCHOOL_PHONE')) {
    degraded.push({
      feature: 'school-phone-fallback',
      variables: ['DEFAULT_SCHOOL_PHONE'],
      impact: 'Si le directeur n’a pas de téléphone, les SMS d’absence partent sans la mention « Contact école ».',
    });
  }
  if (isProduction() && (process.env.SMS_MOCK ?? '').trim().toLowerCase() === 'true') {
    degraded.push({
      feature: 'sms',
      variables: ['SMS_MOCK'],
      impact: 'SMS_MOCK=true : AUCUN SMS n’est réellement envoyé aux parents ni à la direction.',
    });
  }
  return degraded;
};

/** Réglages par défaut appliqués (informatif, journalisé au démarrage, sans dégradation). */
export const listAppliedDefaults = (): string[] => {
  const defaults: string[] = [];
  if (isProduction() && !isSet('CORS_ORIGINS')) {
    defaults.push('CORS_ORIGINS absente : aucune origine externe autorisée (normal si le front est servi sur le même domaine que l’API).');
  }
  if (!isSet('SALARY_EXPORT_SIGNING_SECRET')) {
    defaults.push('SALARY_EXPORT_SIGNING_SECRET absente : secret des liens de téléchargement dérivé de la clé JWT privée.');
  }
  return defaults;
};
