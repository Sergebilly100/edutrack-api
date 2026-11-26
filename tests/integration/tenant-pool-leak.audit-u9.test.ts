/**
 * Audit n°2 - U9 : la fuite de connexion de F2-U8-01 touche-t-elle aussi les routes TENANT dont la chaîne est
 * `[garde, attachTenantDb]` (emploi du temps, imports, école) ? Un professeur appelle une route réservée à la direction.
 */
import etag from '@fastify/etag';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import scheduleController from '../../src/modules/schedule/schedule.controller.js';
import { getPoolStats } from '../../src/shared/database/db.js';
import { registerCompression } from '../../src/shared/http/compression.js';
import { getAuthHeaders } from './setup.js';

const checkedOut = (): number => {
  const stats = getPoolStats();
  return stats.totalCount - stats.idleCount;
};

describe('F2-U9-02 : 403 sur une route tenant [garde, attachTenantDb] : aucune connexion ne doit rester empruntée', () => {
  it('professeur sur POST /schedule/periods (direction/secrétariat seulement), hooks de production', async () => {
    const teacher = await getAuthHeaders('teacher');
    const app = Fastify({ logger: false });
    app.addHook('onSend', async (request, reply) => {
      reply.header('x-request-id', request.id);
    });
    await app.register(etag);
    await registerCompression(app);
    await app.register(scheduleController);
    await app.ready();
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        const r = await app.inject({
          method: 'POST',
          url: '/api/v1/schedule/periods',
          headers: { ...teacher, 'content-type': 'application/json', 'accept-encoding': 'gzip' },
          payload: { name: 'U9', start_date: '2070-01-01', end_date: '2070-06-30' },
        });
        statuses.push(r.statusCode);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      console.log(JSON.stringify({ statuses, emprunteesApres: checkedOut() }));
      expect(new Set(statuses)).toEqual(new Set([403]));
      expect(checkedOut()).toBe(0);
    } finally {
      await app.close();
    }
  }, 90_000);
});
