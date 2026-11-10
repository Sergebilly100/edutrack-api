import { sql } from 'drizzle-orm';

import { db } from '../database/db.js';
import { cached, cacheDel } from './redis-cache.js';

export type TenantLifecycleStatus = 'trial' | 'active' | 'suspended' | 'cancelled';

type TenantStatusRow = { status: TenantLifecycleStatus };

const TTL_SECONDS = 60;

const buildKey = (schemaName: string): string => `tenant:status:${schemaName}`;

export const getTenantStatus = async (
  schemaName: string
): Promise<TenantLifecycleStatus | null> => {
  return cached<TenantLifecycleStatus | null>(buildKey(schemaName), TTL_SECONDS, async () => {
    const result = await db.execute<TenantStatusRow>(sql`
      SELECT status::text AS status
      FROM public.tenants
      WHERE schema_name = ${schemaName}
      LIMIT 1
    `);
    return result.rows[0]?.status ?? null;
  });
};

export const invalidateTenantStatusCache = async (schemaName: string): Promise<void> => {
  await cacheDel(buildKey(schemaName));
};

export type BlockingTenantStatus = Extract<TenantLifecycleStatus, 'suspended' | 'cancelled'>;

const BLOCKING_TENANT_STATUSES: ReadonlySet<TenantLifecycleStatus> = new Set(['suspended', 'cancelled']);

/**
 * Statut bloquant de l'école (suspendue / résiliée), ou null si l'école peut
 * travailler. Lu via le cache Redis (60 s) : une suspension prend effet en
 * moins d'une minute, immédiatement si le cache est invalidé.
 */
export const getBlockingTenantStatus = async (
  schemaName: string
): Promise<BlockingTenantStatus | null> => {
  const status = await getTenantStatus(schemaName);
  return status && BLOCKING_TENANT_STATUSES.has(status) ? (status as BlockingTenantStatus) : null;
};

export const tenantSuspendedPayload = (status: BlockingTenantStatus) => ({
  error: status === 'cancelled' ? 'Tenant cancelled' : 'Tenant suspended',
  code: 'TENANT_SUSPENDED' as const,
  statusCode: 403 as const,
  redirect: '/maintenance',
});
