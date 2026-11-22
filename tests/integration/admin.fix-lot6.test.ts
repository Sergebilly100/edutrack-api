/**
 * Audit Fix-Lot 6 « Console à l'échelle ».
 *
 * - F-T4-05 : `listTenants` interrogeait TOUTES les écoles (≈ 4 requêtes chacune) puis
 *   découpait en mémoire : la page 2 coûtait autant que la page 1. Filtre, tri et pagination
 *   sont maintenant en SQL ; les métriques ne sont calculées que pour la page affichée.
 * - F-T1-09 : plus d'échappement SQL manuel (valeurs liées en paramètres).
 */
import { randomBytes } from 'node:crypto';

import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { signAccessToken } from '../../src/modules/auth/auth.service.js';
import { listTenants } from '../../src/modules/admin/admin.service.js';
import { listTenantsQuerySchema } from '../../src/modules/admin/admin.types.js';
import {
  TEST_SCHEMA_NAME, getSeedContext, queryPublic, queryTenant, request, tenantTable,
} from './setup.js';

const tag = randomBytes(3).toString('hex');
const ghostSchemas = Array.from({ length: 5 }, (_, i) => `school_ghost_l6_${tag}_${i}`);

/** Texte SQL d'une requête drizzle (chunks de texte, y compris imbriqués). */
const sqlText = (query: unknown): string => {
  const walk = (chunk: unknown): string => {
    if (typeof chunk === 'string') return chunk;
    if (Array.isArray(chunk)) return chunk.map(walk).join('');
    if (chunk && typeof chunk === 'object') {
      const record = chunk as { value?: unknown; queryChunks?: unknown };
      if (record.queryChunks) return walk(record.queryChunks);
      if (record.value !== undefined) return walk(record.value);
    }
    return '';
  };
  return walk(query);
};

const withCountingDb = async <T>(
  run: (db: never, counter: { metrics: number; total: number }) => Promise<T>
): Promise<T> => {
  const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
  await client.connect();
  await client.query('SET search_path TO public');
  const counter = { metrics: 0, total: 0 };
  const real = drizzle(client);
  const counting = new Proxy(real, {
    get(target, prop) {
      if (prop === 'execute') {
        return (query: unknown) => {
          counter.total += 1;
          if (sqlText(query).includes("INTERVAL '48 hours'")) counter.metrics += 1;
          return (target.execute as (q: unknown) => Promise<unknown>)(query);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  try {
    return await run(counting as never, counter);
  } finally {
    await client.end();
  }
};

const query = (overrides: Record<string, unknown> = {}) => listTenantsQuerySchema.parse(overrides);

const truth = async (where = 'TRUE', params: unknown[] = []) => {
  const [row] = await queryPublic<{ n: number }>(`SELECT COUNT(*)::int AS n FROM public.tenants t WHERE ${where}`, params);
  return row!.n;
};

const ensureTestSchoolRow = async (name = 'Audit L6') => {
  const rows = await queryPublic<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ($1, $2, $3, 'pro', 'active', 200, true)
     ON CONFLICT (schema_name) DO UPDATE SET name = EXCLUDED.name, plan = 'pro', status = 'active', updated_at = NOW()
     RETURNING id::text`,
    [name, `audit-l6-${tag}`, TEST_SCHEMA_NAME]
  );
  return rows[0]!.id;
};

beforeAll(async () => {
  await ensureTestSchoolRow();
  for (const [index, schema] of ghostSchemas.entries()) {
    await queryPublic(
      `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
       VALUES ($1, $2, $3, 'essential', $4, 50, true)`,
      [`Ghost L6 ${index}`, schema.replaceAll('_', '-'), schema, index % 2 === 0 ? 'trial' : 'cancelled']
    );
  }
});

afterAll(async () => {
  await queryPublic(`DELETE FROM public.tenants WHERE schema_name = ANY($1::text[])`, [ghostSchemas]);
  await ensureTestSchoolRow('Audit T7h');
});

describe('F-T4-05 - pagination, filtres et résumé en SQL', () => {
  it('total et pages viennent de la base ; la page 2 diffère de la page 1', async () => {
    const total = await truth();
    expect(total).toBeGreaterThanOrEqual(6);
    const [first, second] = await withCountingDb(async (db) => [
      await listTenants(db, query({ page: 1, limit: 2 })),
      await listTenants(db, query({ page: 2, limit: 2 })),
    ]);
    expect(first.pagination).toEqual({ page: 1, limit: 2, total, totalPages: Math.ceil(total / 2) });
    expect(first.tenants).toHaveLength(2);
    expect(second.tenants).toHaveLength(2);
    const firstIds = first.tenants.map((tenant) => tenant.id);
    expect(second.tenants.some((tenant) => firstIds.includes(tenant.id))).toBe(false);

    const expected = await queryPublic<{ id: string }>(
      `SELECT id::text FROM public.tenants ORDER BY created_at DESC, id LIMIT 4`
    );
    expect([...firstIds, ...second.tenants.map((tenant) => tenant.id)]).toEqual(expected.map((row) => row.id));
  });

  it("ne calcule les métriques que pour la page affichée (pas pour toutes les écoles)", async () => {
    await withCountingDb(async (db, counter) => {
      const result = await listTenants(db, query({ page: 2, limit: 2 }));
      expect(result.tenants).toHaveLength(2);
      expect(counter.metrics).toBeLessThanOrEqual(2);
    });
  });

  // Plan personnalisé (nov. 2026) : le filtre « plan » porte sur le mode SMS du plan de l'école.
  it('filtre par plan (mode SMS) et statut en SQL (totaux identiques à la base)', async () => {
    // Plan 1 = aucun service parents ouvert avec SMS (les écoles fantômes n'ont pas de ligne).
    const expected = await truth(`t.status = 'trial' AND NOT EXISTS (
      SELECT 1 FROM public.school_sms_features f WHERE f.tenant_id = t.id AND f.is_enabled AND f.sms_enabled)`);
    expect(expected).toBeGreaterThanOrEqual(3);
    await withCountingDb(async (db) => {
      const result = await listTenants(db, query({ sms_mode: 'disabled', status: 'trial', limit: 200 }));
      expect(result.pagination.total).toBe(expected);
      expect(result.tenants.every((tenant) => tenant.smsMode === 'disabled' && tenant.status === 'trial')).toBe(true);
    });
  });

  it("le résumé couvre toutes les écoles, quels que soient la page et les filtres", async () => {
    const [active, trial] = await Promise.all([truth(`t.status = 'active'`), truth(`t.status = 'trial'`)]);
    const [mrr] = await queryPublic<{ total: number }>(
      `SELECT COALESCE(SUM(mrr_fcfa), 0)::int AS total FROM public.subscriptions WHERE status IN ('active', 'past_due')`
    );
    await withCountingDb(async (db) => {
      const filtered = await listTenants(db, query({ sms_mode: 'disabled', page: 2, limit: 1 }));
      expect(filtered.summary.activeTenants).toBe(active);
      expect(filtered.summary.trialTenants).toBe(trial);
      expect(filtered.summary.totalMrrFcfa).toBe(mrr!.total);
    });
  });

  it('le risque de départ vient du dernier pointage : filtre et résumé sont cohérents', async () => {
    const churn = await import('../../src/modules/admin/admin.tenant-churn.js');
    const context = getSeedContext();
    await queryTenant(
      `INSERT INTO ${tenantTable('attendances_teacher')} (teacher_id, schedule_id, date, status, checked_in_at, validation_status)
       VALUES ($1::uuid, $2::uuid, CURRENT_DATE, 'present', NOW(), 'not_required')`,
      [context.teacherId, context.scheduleId]
    );
    await churn.invalidateTenantChurnIndex();
    const total = await truth();
    await withCountingDb(async (db) => {
      const safe = await listTenants(db, query({ churnRisk: false, limit: 200 }));
      const atRisk = await listTenants(db, query({ churnRisk: true, limit: 200 }));
      expect(safe.tenants.map((tenant) => tenant.schemaName)).toContain(TEST_SCHEMA_NAME);
      expect(safe.tenants.some((tenant) => ghostSchemas.includes(tenant.schemaName))).toBe(false);
      expect(atRisk.tenants.map((tenant) => tenant.schemaName)).not.toContain(TEST_SCHEMA_NAME);
      expect(atRisk.pagination.total + safe.pagination.total).toBe(total);
      expect(safe.summary.churnRiskTenants).toBe(atRisk.pagination.total);
    });
  });

  it('une école orpheline reste listée, signalée, sans faire échouer la page', async () => {
    await withCountingDb(async (db) => {
      const result = await listTenants(db, query({ plan: 'essential', status: 'trial', limit: 200 }));
      const ghost = result.tenants.find((tenant) => tenant.schemaName === ghostSchemas[0]);
      expect(ghost).toMatchObject({ metricsUnavailable: true, activeUsers48h: 0, churnRisk: true });
    });
  });
});

describe('F-T1-09 - plus d\'échappement SQL manuel', () => {
  const trickyName = `L'École "Test" \\ $1 ); -- ${tag}`;

  it("le tableau de bord SMS renvoie le nom d'école exact, quelles que soient ses apostrophes et barres obliques", async () => {
    const tenantId = await ensureTestSchoolRow(trickyName);
    await queryTenant(
      `INSERT INTO ${tenantTable('notifications_log')} (type, channel, recipient_phone, message, status, sent_at)
       VALUES ('student_absent_parent', 'sms', '2250700000000', 'Message audit L6', 'sent', NOW())`
    );
    const admin = {
      authorization: `Bearer ${await signAccessToken({
        sub: getSeedContext().superAdminUserId, role: 'super_admin', schemaName: TEST_SCHEMA_NAME, tenantId,
      })}`,
    };
    const response = await request().get('/api/v1/admin/sms/dashboard').set(admin);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const entry = (response.body.history as Array<{ tenantId: string; school: string; type: string }>)
      .find((row) => row.tenantId === tenantId && row.type === 'student_absent_parent');
    expect(entry?.school).toBe(trickyName);
  });

  it("l'export d'une école n'interpole plus de texte dans le curseur de pagination", async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('../../src/modules/admin/admin.export.ts', import.meta.url), 'utf8');
    const service = readFileSync(new URL('../../src/modules/admin/admin.service.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/replace\(\/'\/g/);
    expect(service).not.toMatch(/replace\(\/'\/g/);
  });
});
