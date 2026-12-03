/**
 * Sécurité (03/12/2026) : `NODE_ENV` décide seul de plusieurs protections. Hors `production` exact :
 * documentation Swagger publiée, en-tête `x-tenant-schema` accepté à la connexion, cookie de session sans `Secure`,
 * CORS ouvert à toute origine (sans `CORS_ORIGINS`), envois factices et mot de passe d'import partagé autorisés.
 *
 * Une faute de frappe (`prod`, `Production`, ` production`) désactivait tout cela sans le moindre message : l'API refuse
 * désormais de démarrer avec une telle valeur. L'image Docker pose `NODE_ENV=production` par défaut (Dockerfile) ;
 * un environnement de recette ou de développement la remplace explicitement.
 */
type Env = Record<string, string | undefined>;

const PRODUCTION = 'production';
const PRODUCTION_LOOKALIKES = new Set(['production', 'prod']);

/** Valeur qui ressemble à la production sans l'être exactement (casse, espaces, abréviation). */
export const isMistypedProductionEnv = (env: Env = process.env): boolean => {
  const raw = env.NODE_ENV;
  if (raw === undefined || raw === PRODUCTION) return false;
  return PRODUCTION_LOOKALIKES.has(raw.trim().toLowerCase());
};

export const assertValidNodeEnv = (env: Env = process.env): void => {
  if (!isMistypedProductionEnv(env)) return;
  throw new Error([
    `NODE_ENV="${env.NODE_ENV}" n'est pas reconnu comme la production.`,
    'Les protections de production (cookie Secure, CORS, Swagger fermé, en-tête d\'école refusé) seraient désactivées.',
    'Utilisez exactement NODE_ENV=production.',
  ].join('\n'));
};

/** Protections relâchées hors production : à journaliser au démarrage pour qu'un oubli se voie. */
export const listRelaxedProductionSafeguards = (env: Env = process.env): string[] => {
  if (env.NODE_ENV === PRODUCTION) return [];
  const relaxed = [
    'cookie de session sans Secure',
    'en-tête x-tenant-schema accepté à la connexion',
    'envois factices et mot de passe d\'import partagé autorisés',
  ];
  if (!(env.CORS_ORIGINS ?? '').trim()) relaxed.push('CORS ouvert à toute origine');
  relaxed.push('documentation Swagger publiée sur /docs');
  return relaxed;
};
