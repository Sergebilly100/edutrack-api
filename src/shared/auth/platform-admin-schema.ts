/**
 * Nom du schéma du compte super-admin. Module sans dépendance (ni base ni configuration) : les scripts
 * d'installation et de migration le lisent sans ouvrir de connexion applicative (F2-U0-09).
 */
export const PLATFORM_ADMIN_SCHEMA = 'platform_admin';

/** Schéma du compte super-admin, lu à chaque appel (réglage d'environnement possible en test). */
export const adminSchemaName = (): string =>
  (process.env.AUTH_ADMIN_SCHEMA ?? PLATFORM_ADMIN_SCHEMA).trim() || PLATFORM_ADMIN_SCHEMA;
