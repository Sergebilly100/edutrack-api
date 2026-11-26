/**
 * Audit n°2 - U8 : F2-U8-01, fuite de connexion sur les routes /api/v1/admin/* (archives/audit-prod/audit-2/08-performance.md).
 *
 * ROUGE tant que le correctif n'est pas appliqué : chaque réponse 403 de `requireRole('super_admin')` laisse `attachPublicDb`
 * acquérir une connexion APRÈS l'envoi de la réponse ; `onResponse` est déjà passé, la connexion n'est jamais rendue.
 * Au bout de PG_POOL_MAX requêtes refusées, plus aucune route ne répond (/ready : db false).
 *
 * Déclencheur (bissecté sur l'API compilée, retrait du seul hook => plus de fuite) : le hook global
 * `app.addHook('onSend', async (request, reply) => { reply.header('x-request-id', request.id) })` de `server.ts:123`.
 * Le harnais (`tests/support/school-harness.ts`) ne l'enregistre pas (F2-U8-02) : le test le reproduit ici.
 */
import etag from '@fastify/etag';
import Fastify from 'fastify';
import { beforeAll, describe, expect, it } from 'vitest';

import adminController from '../../src/modules/admin/admin.controller.js';
import { getPoolStats } from '../../src/shared/database/db.js';
import { registerCompression } from '../../src/shared/http/compression.js';
import { getAuthHeaders } from './setup.js';

const buildProductionLikeApp = async () => {
  const app = Fastify({ logger: false });
  app.addHook('onSend', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
  await app.register(etag);
  await registerCompression(app);
  await app.register(adminController, {});
  await app.ready();
  return app;
};

const checkedOut = (): number => {
  const stats = getPoolStats();
  return stats.totalCount - stats.idleCount;
};

describe('F2-U8-01 : un refus 403 sur /admin/* ne doit pas consommer de connexion', () => {
  let teacher: Record<string, string>;

  // Jeton obtenu avant toute fuite : le test rouge vide le pool du processus de test.
  beforeAll(async () => {
    teacher = await getAuthHeaders('teacher');
  });

  it('contrôle : sans le hook onSend global (comme le harnais), aucune fuite', async () => {
    const app = Fastify({ logger: false });
    await app.register(adminController, {});
    await app.ready();
    try {
      for (let i = 0; i < 10; i += 1) await app.inject({ method: 'GET', url: '/api/v1/admin/metrics', headers: teacher });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(checkedOut()).toBe(0);
    } finally {
      await app.close();
    }
  }, 90_000);

  it('10 refus 403 d\'un professeur ne laissent aucune connexion empruntée', async () => {
    const app = await buildProductionLikeApp();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        const response = await fetch(`${address}/api/v1/admin/metrics`, { headers: teacher });
        await response.text();
        statuses.push(response.status);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(new Set(statuses)).toEqual(new Set([403]));
      expect(checkedOut()).toBe(0);
    } finally {
      await app.close();
    }
  }, 90_000);
});
