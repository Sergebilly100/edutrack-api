/**
 * Audit F-T1-04 : l'en-tête `x-tenant-schema` (développement, e2e, démos locales) permet de
 * cibler une école par son nom de schéma ; en production il contournerait la liaison
 * domaine / sous-domaine ↔ école. Réservé hors production, sauf indicateur explicite
 * `ALLOW_TENANT_SCHEMA_HEADER=true`. Lu à chaque requête.
 *
 * Utilisé par les routes qui résolvent l'école depuis la requête SANS jeton (login,
 * `school/public-info`). Les routes authentifiées prennent le schéma du jeton signé.
 */
export const isTenantSchemaHeaderAllowed = (): boolean =>
  process.env.NODE_ENV !== 'production' || process.env.ALLOW_TENANT_SCHEMA_HEADER === 'true';
