/**
 * Audit T12 (C6) : branches d'isolation de `tenant.middleware.ts`.
 *
 * Le schéma d'école vient du jeton signé ; l'en-tête `x-tenant-schema` ne sert
 * qu'en l'absence de jeton (routes publiques d'une école) et ne doit jamais le
 * remplacer. Une école suspendue ou résiliée est fermée, sauf pour se
 * déconnecter, relire son profil ou renouveler la session, et sauf pour le
 * super-admin.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';

const mocks = vi.hoisted(() => ({
  acquireTenantDb: vi.fn(),
  getBlockingTenantStatus: vi.fn(),
  release: vi.fn(),
}));

vi.mock('../../src/shared/database/db.js', () => ({ acquireTenantDb: mocks.acquireTenantDb }));
vi.mock('../../src/shared/cache/tenant-status.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/shared/cache/tenant-status.js')>()),
  getBlockingTenantStatus: mocks.getBlockingTenantStatus,
}));

import { attachPublicDb, attachTenantDb, releaseTenantDb } from '../../src/shared/middleware/tenant.middleware.js';

type Claims = { schemaName?: string; role?: string };
const makeRequest = (input: { url?: string; claims?: Claims; header?: unknown } = {}) => ({
  url: input.url ?? '/api/v1/students',
  claims: input.claims,
  headers: input.header === undefined ? {} : { 'x-tenant-schema': input.header },
  db: undefined as unknown,
  tenantDbRelease: undefined as unknown,
}) as unknown as FastifyRequest;

const makeReply = () => {
  const reply = { statusCode: 200, payload: undefined as unknown, code: vi.fn(), send: vi.fn() };
  reply.code.mockImplementation((status: number) => { reply.statusCode = status; return reply; });
  reply.send.mockImplementation((payload: unknown) => { reply.payload = payload; return reply; });
  return reply;
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getBlockingTenantStatus.mockResolvedValue(null);
  mocks.acquireTenantDb.mockImplementation(async (schema: string) => ({ db: { schema }, release: mocks.release }));
});

describe('C6 - isolation des écoles (attachTenantDb)', () => {
  it('le schéma du jeton prime : un en-tête désignant une autre école est ignoré', async () => {
    const request = makeRequest({ claims: { schemaName: 'school_a', role: 'director' }, header: 'school_b' });
    const reply = makeReply();
    await attachTenantDb(request, reply as unknown as FastifyReply);
    expect(mocks.acquireTenantDb).toHaveBeenCalledTimes(1);
    expect(mocks.acquireTenantDb).toHaveBeenCalledWith('school_a');
    expect(request.db).toEqual({ schema: 'school_a' });
    expect(reply.code).not.toHaveBeenCalled();
  });

  it('sans jeton, l’en-tête valide est utilisé (espaces retirés)', async () => {
    const request = makeRequest({ header: '  school_public  ' });
    await attachTenantDb(request, makeReply() as unknown as FastifyReply);
    expect(mocks.acquireTenantDb).toHaveBeenCalledWith('school_public');
    expect(request.tenantDbRelease).toBe(mocks.release);
  });

  it.each([
    ['absent', undefined],
    ['tableau (en-tête répété)', ['school_a', 'school_b']],
    ['majuscules', 'School_A'],
    ['commence par un chiffre', '1school'],
    ['trop court', 'ab'],
    ['trop long (65 caractères)', `s${'a'.repeat(64)}`],
    ['injection SQL', 'school_a; DROP SCHEMA public'],
    ['guillemets', 'school_a"'],
    ['point (schéma qualifié)', 'public.users'],
    ['tiret', 'school-a'],
    ['vide', '   '],
  ])('refuse un en-tête %s (400) sans jamais ouvrir de connexion', async (_label, header) => {
    const request = makeRequest({ header });
    const reply = makeReply();
    await attachTenantDb(request, reply as unknown as FastifyReply);
    expect(reply.statusCode).toBe(400);
    expect(reply.payload).toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.acquireTenantDb).not.toHaveBeenCalled();
    expect(request.db).toBeNull();
  });

  it('un schéma de jeton au format invalide n’est jamais utilisé tel quel', async () => {
    const request = makeRequest({ claims: { schemaName: 'school_a; DROP', role: 'director' } });
    const reply = makeReply();
    await attachTenantDb(request, reply as unknown as FastifyReply);
    // Sans en-tête de repli : 400 et aucune connexion. (Le jeton étant signé, ce cas ne vient que d'un défaut interne.)
    expect(reply.statusCode).toBe(400);
    expect(mocks.acquireTenantDb).not.toHaveBeenCalled();
  });

  it.each(['suspended', 'cancelled'] as const)('école %s : 403 TENANT_SUSPENDED, aucune connexion ouverte', async (status) => {
    mocks.getBlockingTenantStatus.mockResolvedValue(status);
    const request = makeRequest({ claims: { schemaName: 'school_a', role: 'director' } });
    const reply = makeReply();
    await attachTenantDb(request, reply as unknown as FastifyReply);
    expect(mocks.getBlockingTenantStatus).toHaveBeenCalledWith('school_a');
    expect(reply.statusCode).toBe(403);
    expect(reply.payload).toMatchObject({ code: 'TENANT_SUSPENDED', redirect: '/maintenance' });
    expect(mocks.acquireTenantDb).not.toHaveBeenCalled();
  });

  it('école suspendue : la même fermeture s’applique par l’en-tête (routes publiques)', async () => {
    mocks.getBlockingTenantStatus.mockResolvedValue('suspended');
    const reply = makeReply();
    await attachTenantDb(makeRequest({ header: 'school_a' }), reply as unknown as FastifyReply);
    expect(reply.statusCode).toBe(403);
    expect(mocks.acquireTenantDb).not.toHaveBeenCalled();
  });

  it.each([
    '/api/v1/auth/me',
    '/api/v1/auth/logout',
    '/api/v1/auth/refresh',
    '/api/v1/auth/refresh?redirect=/dashboard',
  ])('école suspendue : %s reste ouvert (sortie et session)', async (url) => {
    mocks.getBlockingTenantStatus.mockResolvedValue('suspended');
    const reply = makeReply();
    await attachTenantDb(makeRequest({ url, claims: { schemaName: 'school_a', role: 'director' } }), reply as unknown as FastifyReply);
    expect(reply.code).not.toHaveBeenCalled();
    expect(mocks.acquireTenantDb).toHaveBeenCalledWith('school_a');
  });

  it('une route qui ressemble seulement à une route d’authentification reste fermée', async () => {
    mocks.getBlockingTenantStatus.mockResolvedValue('suspended');
    const reply = makeReply();
    await attachTenantDb(makeRequest({ url: '/api/v1/students?next=/api/v1/auth/me', claims: { schemaName: 'school_a', role: 'director' } }), reply as unknown as FastifyReply);
    expect(reply.statusCode).toBe(403);
  });

  it('le super-admin de la plateforme (schéma admin) n’est pas concerné par une suspension', async () => {
    mocks.getBlockingTenantStatus.mockResolvedValue('suspended');
    const reply = makeReply();
    await attachTenantDb(makeRequest({ claims: { schemaName: 'platform_admin', role: 'super_admin' } }), reply as unknown as FastifyReply);
    expect(reply.code).not.toHaveBeenCalled();
    expect(mocks.getBlockingTenantStatus).not.toHaveBeenCalled();
    expect(mocks.acquireTenantDb).toHaveBeenCalledWith('platform_admin');
  });

  it('un jeton super_admin émis pour une école reste soumis à sa suspension (F-T1-08)', async () => {
    mocks.getBlockingTenantStatus.mockResolvedValue('suspended');
    const reply = makeReply();
    await attachTenantDb(makeRequest({ claims: { schemaName: 'school_admin', role: 'super_admin' } }), reply as unknown as FastifyReply);
    expect(reply.code).toHaveBeenCalledWith(403);
    expect(mocks.acquireTenantDb).not.toHaveBeenCalled();
  });

  it('remet à zéro la connexion de la requête avant tout contrôle', async () => {
    const request = makeRequest({ header: 'BAD' });
    (request as unknown as { db: unknown }).db = { stale: true };
    await attachTenantDb(request, makeReply() as unknown as FastifyReply);
    expect(request.db).toBeNull();
    expect(request.tenantDbRelease).toBeNull();
  });
});

describe('C6 - connexion publique et libération', () => {
  it('attachPublicDb ouvre toujours le schéma public', async () => {
    const request = makeRequest();
    await attachPublicDb(request);
    expect(mocks.acquireTenantDb).toHaveBeenCalledWith('public');
  });

  it('releaseTenantDb libère une seule fois, même appelé deux fois', async () => {
    const request = makeRequest({ header: 'school_a' });
    await attachTenantDb(request, makeReply() as unknown as FastifyReply);
    await releaseTenantDb(request);
    await releaseTenantDb(request);
    expect(mocks.release).toHaveBeenCalledTimes(1);
    expect(request.db).toBeNull();
  });
});
