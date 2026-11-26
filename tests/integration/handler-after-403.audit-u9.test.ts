/**
 * Audit n°2 - U9 : le handler s'exécute-t-il après un 403 de garde, en configuration de production ?
 * (extension de F2-U8-01 ; voir archives/audit-prod/audit-2/SYNTHESE-2.md).
 *
 * Application « comme la production » : hook onSend global, @fastify/etag, compression, puis une route tenant
 * protégée par la seule garde `requirePermission('rooms.create')`. Un personnel SANS aucun droit envoie POST /rooms.
 * Attendu : 403 et aucune salle créée.
 */
import etag from '@fastify/etag';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import roomsController from '../../src/modules/rooms/rooms.controller.js';
import { registerCompression } from '../../src/shared/http/compression.js';
import { getAuthHeaders, queryTenant } from './setup.js';

const ROOM = 'U9-SALLE-INTERDITE';

describe('F2-U9-01 : un 403 de garde ne doit pas laisser le handler écrire (hooks de production)', () => {
  it.each([
    ['avec les hooks de production', true, 'staff'],
    ['sans hook global (comme le harnais)', false, 'staff'],
    ['avec les hooks de production, SANS jeton (401)', true, 'anonyme'],
    ['avec les hooks de production, professeur', true, 'teacher'],
  ] as const)('POST /rooms %s', async (_label, productionHooks, who) => {
    const staff = who === 'anonyme' ? {} : await getAuthHeaders(who);
    const logs: string[] = [];
    const app = Fastify({ logger: { level: 'warn', stream: { write: (line: string) => { logs.push(line); } } } });
    if (productionHooks) {
      app.addHook('onSend', async (request, reply) => {
        reply.header('x-request-id', request.id);
      });
      await app.register(etag);
      await registerCompression(app);
    }
    await app.register(roomsController);
    await app.ready();
    await queryTenant('DELETE FROM rooms WHERE name = $1', [ROOM]);
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/rooms',
        headers: { ...staff, 'content-type': 'application/json', 'accept-encoding': 'gzip' },
        payload: { name: ROOM, capacity: 30 },
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      const created = await queryTenant<{ n: number }>('SELECT count(*)::int AS n FROM rooms WHERE name = $1', [ROOM]);
      console.log(JSON.stringify({ logsAlreadySent: logs.filter((l) => /already sent|rooms|FST_ERR/i.test(l)).map((l) => l.slice(0, 160)) }));
      console.log(JSON.stringify({ productionHooks, status: response.statusCode, sallesCreees: created[0]?.n }));
      expect([401, 403]).toContain(response.statusCode);
      expect(created[0]?.n).toBe(0);
    } finally {
      await queryTenant('DELETE FROM rooms WHERE name = $1', [ROOM]);
      await app.close();
    }
  }, 60_000);

  it('rafale : 150 POST /rooms (10 simultanés) d\'un personnel sans droit ne créent aucune salle', async () => {
    const staff = await getAuthHeaders('staff');
    const app = Fastify({ logger: false });
    app.addHook('onSend', async (request, reply) => {
      reply.header('x-request-id', request.id);
    });
    await app.register(etag);
    await registerCompression(app);
    await app.register(roomsController);
    await app.ready();
    await queryTenant("DELETE FROM rooms WHERE name LIKE 'U9-RAFALE-%'");
    try {
      const statuses = new Set<number>();
      for (let batch = 0; batch < 15; batch += 1) {
        const results = await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            app.inject({
              method: 'POST',
              url: '/api/v1/rooms',
              headers: { ...staff, 'content-type': 'application/json', 'accept-encoding': 'gzip' },
              payload: { name: `U9-RAFALE-${batch}-${i}`, capacity: 30 },
            }),
          ),
        );
        for (const r of results) statuses.add(r.statusCode);
      }
      await new Promise((resolve) => setTimeout(resolve, 800));
      const created = await queryTenant<{ n: number }>("SELECT count(*)::int AS n FROM rooms WHERE name LIKE 'U9-RAFALE-%'");
      console.log(JSON.stringify({ rafale: 150, statuts: [...statuses], sallesCreees: created[0]?.n }));
      expect([...statuses]).toEqual([403]);
      expect(created[0]?.n).toBe(0);
    } finally {
      await queryTenant("DELETE FROM rooms WHERE name LIKE 'U9-RAFALE-%'");
      await app.close();
    }
  }, 120_000);
});
