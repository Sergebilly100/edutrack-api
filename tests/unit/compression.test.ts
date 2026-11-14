/**
 * Audit Fix-Lot 8, F-T4-06 : les réponses JSON de l'API partaient non compressées (le nginx du
 * front n'a pas `gzip_proxied`, donc ne compresse pas `/api/v1/`). La compression est faite
 * par l'API, au-delà de 1 Ko, sans toucher aux fichiers déjà compressés (ZIP, PDF) ni à l'ETag.
 */
import { gunzipSync } from 'node:zlib';

import etag from '@fastify/etag';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { registerCompression } from '../../src/shared/http/compression.js';

const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

// Forme proche de /schedule/weekly : beaucoup de créneaux répétitifs.
const weekly = {
  slots: Array.from({ length: 3000 }, (_, index) => ({
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    dayOfWeek: (index % 6) + 1,
    startTime: '08:00:00',
    endTime: '09:00:00',
    subject: 'Mathématiques',
    className: `6e ${index % 12}`,
    teacherName: 'KOUAME Serge',
    roomName: 'Salle A1',
  })),
};

const buildApp = async () => {
  const app = Fastify({ logger: false });
  apps.push(app);
  await app.register(etag);
  await registerCompression(app);
  app.get('/weekly', async () => weekly);
  app.get('/small', async () => ({ ok: true }));
  app.get('/zip', async (_request, reply) => reply.type('application/zip').send(Buffer.alloc(4096, 1)));
  app.get('/pdf', async (_request, reply) => reply.type('application/pdf').send(Buffer.alloc(4096, 1)));
  await app.ready();
  return app;
};

describe('compression HTTP de l’API (F-T4-06)', () => {
  it('compresse une grosse réponse JSON en gzip et la rend identique une fois décompressée', async () => {
    const app = await buildApp();
    const plain = await app.inject({ method: 'GET', url: '/weekly' });
    const gzipped = await app.inject({ method: 'GET', url: '/weekly', headers: { 'accept-encoding': 'gzip' } });
    expect(gzipped.headers['content-encoding']).toBe('gzip');
    expect(gzipped.headers.vary).toContain('accept-encoding');
    expect(gzipped.rawPayload.length).toBeLessThan(plain.rawPayload.length / 5);
    expect(JSON.parse(gunzipSync(gzipped.rawPayload).toString('utf8'))).toEqual(weekly);
  });

  it('préfère brotli quand le client l’accepte', async () => {
    const app = await buildApp();
    const response = await app.inject({ method: 'GET', url: '/weekly', headers: { 'accept-encoding': 'br, gzip' } });
    expect(response.headers['content-encoding']).toBe('br');
  });

  it('ne compresse pas une petite réponse, ni un ZIP ou un PDF', async () => {
    const app = await buildApp();
    for (const url of ['/small', '/zip', '/pdf']) {
      const response = await app.inject({ method: 'GET', url, headers: { 'accept-encoding': 'gzip' } });
      expect(response.headers['content-encoding'], url).toBeUndefined();
    }
  });

  it('sans Accept-Encoding, la réponse reste en clair', async () => {
    const app = await buildApp();
    const response = await app.inject({ method: 'GET', url: '/weekly', headers: { 'accept-encoding': '' } });
    expect(response.headers['content-encoding']).toBeUndefined();
  });

  it("l'ETag continue de produire des 304", async () => {
    const app = await buildApp();
    const first = await app.inject({ method: 'GET', url: '/weekly', headers: { 'accept-encoding': 'gzip' } });
    const etagValue = first.headers.etag as string;
    expect(etagValue).toBeTruthy();
    const second = await app.inject({
      method: 'GET', url: '/weekly', headers: { 'accept-encoding': 'gzip', 'if-none-match': etagValue },
    });
    expect(second.statusCode).toBe(304);
  });
});
