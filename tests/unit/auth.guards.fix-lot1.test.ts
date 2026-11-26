/**
 * Audit n°2 - Fix-Lot 1 (F2-U8-01, F2-U9-01, F2-U8-02) : une garde qui répond doit arrêter la chaîne,
 * y compris quand un hook `onSend` ASYNCHRONE retarde `reply.sent` (x-request-id, compression, etag en production).
 *
 * Chaque garde est essayée sans jeton (réponse 401 sans accès base) derrière un `onSend` volontairement lent :
 * ni le hook suivant ni le handler ne doivent s'exécuter. Avant le correctif, `forbidden(reply); return;` laissait
 * `reply.sent` faux et la chaîne continuait (connexion empruntée par `attachPublicDb`, handler exécuté).
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/shared/database/db.js', () => ({
  withTenantSchema: async () => { throw new Error('base indisponible dans ce test'); },
  acquireTenantDb: async () => { throw new Error('connexion interdite : la requête a déjà été refusée'); },
}));

import {
  authenticateRequest,
  requireDirector,
  requireDirectorOrSecretary,
  requireParent,
  requirePermission,
  requireRole,
  requireSuperAdmin,
  requireTeacher,
  requireTeacherOrDirector,
  requireStaffPermission,
  requireTeacherOrStaffPermission,
} from '../../src/shared/middleware/auth.middleware.js';
import { attachTenantDb } from '../../src/shared/middleware/tenant.middleware.js';

const guards: Array<[string, (request: never, reply: never) => Promise<unknown>]> = [
  ['authenticateRequest', authenticateRequest as never],
  ['requireRole', requireRole('super_admin') as never],
  ['requirePermission', requirePermission('rooms.create') as never],
  ['requireDirector', requireDirector as never],
  ['requireDirectorOrSecretary', requireDirectorOrSecretary as never],
  ['requireTeacher', requireTeacher as never],
  ['requireTeacherOrDirector', requireTeacherOrDirector as never],
  ['requireStaffPermission', requireStaffPermission('schedule.view') as never],
  ['requireTeacherOrStaffPermission', requireTeacherOrStaffPermission(['schedule.view']) as never],
  ['requireSuperAdmin', requireSuperAdmin as never],
  ['requireParent', requireParent as never],
];

const apps: FastifyInstance[] = [];

const buildApp = async (preHandler: unknown[]) => {
  const state = { nextHookRuns: 0, handlerRuns: 0 };
  const app = Fastify({ logger: false });
  // onSend lent et asynchrone : au moment où la garde rend la main, `reply.sent` est encore faux.
  app.addHook('onSend', async (request, reply) => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    reply.header('x-request-id', request.id);
  });
  app.get('/protege', {
    preHandler: [
      ...(preHandler as never[]),
      async () => { state.nextHookRuns += 1; },
    ],
  }, async () => {
    state.handlerRuns += 1;
    return { ok: true };
  });
  await app.ready();
  apps.push(app);
  return { app, state };
};

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('gardes d\'authentification : la chaîne s\'arrête après la réponse (hook onSend asynchrone)', () => {
  it.each(guards)('%s : 401 sans jeton, ni hook suivant ni handler', async (_name, guard) => {
    const { app, state } = await buildApp([guard]);
    const response = await app.inject({ method: 'GET', url: '/protege' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(response.statusCode).toBe(401);
    expect(state.nextHookRuns).toBe(0);
    expect(state.handlerRuns).toBe(0);
  });

  it('attachTenantDb : 400 sans schéma, aucune connexion empruntée, handler non exécuté', async () => {
    const { app, state } = await buildApp([attachTenantDb]);
    const response = await app.inject({ method: 'GET', url: '/protege' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(response.statusCode).toBe(400);
    expect(state.nextHookRuns).toBe(0);
    expect(state.handlerRuns).toBe(0);
  });
});
