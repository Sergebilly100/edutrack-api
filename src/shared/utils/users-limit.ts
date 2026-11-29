import { sql } from 'drizzle-orm';

import { db } from '../database/db.js';
import type { SQL } from 'drizzle-orm';

type TenantLimitRow = {
  max_users: number;
  max_admin_positions: number;
};

const getRows = <TRow>(result: unknown): TRow[] => {
  if (typeof result !== 'object' || result === null || !('rows' in result)) {
    return [];
  }

  const rows = (result as { rows?: TRow[] }).rows;
  return Array.isArray(rows) ? rows : [];
};

export const buildUsersLimitReachedMessage = (currentCount: number, maxUsers: number): string => {
  return `Limite d'utilisateurs atteinte (${currentCount}/${maxUsers}). Contactez IvoirEdu pour augmenter votre quota.`;
};

export const getPlanLimitsBySchemaName = async (schemaName: string): Promise<TenantLimitRow> => {
  const result = await db.execute<TenantLimitRow>(sql`
    SELECT max_users, max_admin_positions
    FROM public.tenants
    WHERE schema_name = ${schemaName}
    LIMIT 1
  `);

  const planLimits = getRows<TenantLimitRow>(result)[0];
  if (!planLimits) {
    throw new Error('École introuvable.');
  }

  return planLimits;
};

export const getMaxUsersBySchemaName = async (schemaName: string): Promise<number> => {
  const limits = await getPlanLimitsBySchemaName(schemaName);
  return limits.max_users;
};

/**
 * Quota de professeurs actifs (`public.tenants.max_users`), contrôlé sous verrou
 * consultatif propre à l'école, dans la transaction qui crée ou réactive les
 * comptes (audit F-T7-37). Utilisé par la création unitaire et par l'import :
 * deux écritures simultanées ne peuvent plus dépasser la limite.
 * Rend le nombre de professeurs actifs et la limite (lus après le verrou).
 */
export const lockTeacherQuota = async (
  executor: { execute: (query: SQL) => Promise<unknown> }
): Promise<{ activeTeachers: number; maxUsers: number }> => {
  await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtext('teacher-quota:' || current_schema()))`);
  const result = await executor.execute(sql`
    SELECT
      (SELECT COUNT(*)::int FROM users WHERE role = 'teacher' AND is_active = true) AS active_teachers,
      (SELECT max_users FROM public.tenants WHERE schema_name = current_schema() LIMIT 1) AS max_users
  `);
  const row = getRows<{ active_teachers: number; max_users: number | null }>(result)[0];
  if (row?.max_users === null || row?.max_users === undefined) {
    throw new Error('École introuvable.');
  }
  return { activeTeachers: Number(row.active_teachers), maxUsers: Number(row.max_users) };
};

/**
 * Quota de comptes staff actifs (`public.tenants.max_admin_positions`), même principe que
 * `lockTeacherQuota` : verrou consultatif propre à l'école, pris dans la transaction qui crée ou
 * réactive le compte. Deux créations simultanées ne peuvent plus dépasser la limite.
 * Rend le nombre de comptes staff actifs et la limite (lus après le verrou).
 */
export const lockStaffQuota = async (
  executor: { execute: (query: SQL) => Promise<unknown> }
): Promise<{ activeStaff: number; maxStaff: number }> => {
  await executor.execute(sql`SELECT pg_advisory_xact_lock(hashtext('staff-quota:' || current_schema()))`);
  const result = await executor.execute(sql`
    SELECT
      (SELECT COUNT(*)::int FROM users WHERE role::text IN ('secretary', 'staff') AND is_active = true) AS active_staff,
      (SELECT max_admin_positions FROM public.tenants WHERE schema_name = current_schema() LIMIT 1) AS max_staff
  `);
  const row = getRows<{ active_staff: number; max_staff: number | null }>(result)[0];
  if (row?.max_staff === null || row?.max_staff === undefined) {
    throw new Error('École introuvable.');
  }
  return { activeStaff: Number(row.active_staff), maxStaff: Number(row.max_staff) };
};
