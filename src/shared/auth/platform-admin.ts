import { sql } from 'drizzle-orm';

import { db } from '../database/db.js';
import { createTenantSchema } from '../database/tenant-init.js';

/**
 * Compte super-admin de la plateforme (audit F-T1-08).
 *
 * Avant : le super-admin était une ligne `users` de l'école `school_sainte_marie` : supprimer ou
 * restaurer cette école emportait la console, et l'école pouvait toucher au compte. Il vit
 * désormais dans un schéma dédié, `platform_admin` (même structure qu'une école, mais aucune ligne
 * dans `public.tenants` : ce n'est pas une école). `AUTH_ADMIN_SCHEMA` reste réglable.
 */
export const PLATFORM_ADMIN_SCHEMA = 'platform_admin';

/** Schéma du compte super-admin, lu à chaque appel (réglage d'environnement possible en test). */
export const adminSchemaName = (): string =>
  (process.env.AUTH_ADMIN_SCHEMA ?? PLATFORM_ADMIN_SCHEMA).trim() || PLATFORM_ADMIN_SCHEMA;

/**
 * Le rôle `super_admin` ne vaut que pour le schéma admin. Un jeton `super_admin` émis pour une
 * école (compte historique réactivé, base restaurée…) n'ouvre ni la console ni les exemptions.
 */
export const isPlatformAdmin = (claims: { role?: string; schemaName?: string } | undefined | null): boolean =>
  claims?.role === 'super_admin' && claims.schemaName === adminSchemaName();

const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

export type MoveSuperAdminsResult = { found: number; copied: number; deactivated: number };

/**
 * Déplace les comptes `super_admin` d'un schéma d'école vers le schéma admin (idempotent) :
 * crée le schéma cible si besoin (migrations comprises), copie chaque compte avec le même
 * identifiant et le même mot de passe, puis désactive l'ancien compte dans l'école (les traces
 * d'audit qui le référencent restent valides). `dryRun` compte sans rien écrire.
 */
export const moveSuperAdmins = async (options: {
  sourceSchema: string;
  targetSchema?: string;
  dryRun?: boolean;
}): Promise<MoveSuperAdminsResult> => {
  const source = options.sourceSchema;
  const target = options.targetSchema ?? adminSchemaName();
  if (!SCHEMA_NAME.test(source) || !SCHEMA_NAME.test(target)) throw new Error('Nom de schéma invalide');
  if (source === target) return { found: 0, copied: 0, deactivated: 0 };

  const countResult = await db.execute<{ found: number }>(sql`
    SELECT COUNT(*)::int AS found FROM ${sql.identifier(source)}.users WHERE role = 'super_admin'
  `);
  const found = Number(countResult.rows[0]?.found ?? 0);
  if (options.dryRun || found === 0) return { found, copied: 0, deactivated: 0 };

  await createTenantSchema(target);

  return db.transaction(async (tx) => {
    const columns = await tx.execute<{ column_name: string; data_type: string; udt_name: string }>(sql`
      SELECT s.column_name, t.data_type, t.udt_name
      FROM information_schema.columns s
      JOIN information_schema.columns t
        ON t.table_schema = ${target} AND t.table_name = 'users' AND t.column_name = s.column_name
      WHERE s.table_schema = ${source} AND s.table_name = 'users'
      ORDER BY s.ordinal_position
    `);
    const list = sql.join(columns.rows.map((row) => sql.identifier(row.column_name)), sql`, `);
    // Les enums (rôle…) sont propres à chaque schéma : conversion par le texte vers le type cible.
    const values = sql.join(columns.rows.map((row) => row.data_type === 'USER-DEFINED'
      ? sql`${sql.identifier(row.column_name)}::text::${sql.identifier(target)}.${sql.identifier(row.udt_name)}`
      : sql.identifier(row.column_name)), sql`, `);
    const copied = await tx.execute(sql`
      INSERT INTO ${sql.identifier(target)}.users (${list})
      SELECT ${values} FROM ${sql.identifier(source)}.users WHERE role = 'super_admin'
      ON CONFLICT (id) DO NOTHING
    `);
    const deactivated = await tx.execute(sql`
      UPDATE ${sql.identifier(source)}.users u
      SET is_active = false
      WHERE u.role = 'super_admin' AND u.is_active = true
        AND EXISTS (SELECT 1 FROM ${sql.identifier(target)}.users t WHERE t.id = u.id)
    `);
    return { found, copied: copied.rowCount ?? 0, deactivated: deactivated.rowCount ?? 0 };
  });
};
