/**
 * Audit F2-U7-08 : mot de passe partagé des professeurs importés.
 *
 * Si `IMPORT_TEACHER_DEFAULT_PASSWORD` est défini, tous les professeurs créés ou importés partagent le même mot de passe
 * jusqu'à leur première connexion : quiconque le connaît et sait le numéro d'un professeur peut se connecter à sa place
 * avant lui (`must_change_password` n'agit qu'APRÈS la première connexion). Décision de Serge (27/11/2026) : l'API refuse
 * de démarrer en production avec cette variable. Sans elle, chaque professeur reçoit un mot de passe aléatoire individuel.
 * Utile seulement en développement et en recette (NODE_ENV différent de `production`).
 */
type Env = Record<string, string | undefined>;

export const isSharedImportPasswordForbidden = (env: Env = process.env): boolean =>
  env.NODE_ENV === 'production' && (env.IMPORT_TEACHER_DEFAULT_PASSWORD ?? '').trim().length > 0;

export const assertNoSharedImportPasswordInProduction = (env: Env = process.env): void => {
  if (!isSharedImportPasswordForbidden(env)) return;
  throw new Error([
    'IMPORT_TEACHER_DEFAULT_PASSWORD est défini en production : refusé.',
    'Tous les professeurs importés partageraient le même mot de passe jusqu\'à leur première connexion.',
    'Retirez cette variable : chaque professeur reçoit alors un mot de passe aléatoire individuel.',
  ].join('\n'));
};
