/**
 * Audit F-T1-03 (Fix-Lot 3) : le compteur de rate-limit est dans Redis, donc
 * partagé entre instances (avant : mémoire par instance, limite multipliée par
 * le nombre d'instances).
 */
import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { Redis } from 'ioredis';
import rateLimit from '@fastify/rate-limit';
import { describe, expect, it } from 'vitest';

import { createRequestPathRedis } from '../../src/shared/cache/request-redis.js';
import { loginIdentityRateLimit, rateLimitPluginOptions } from '../../src/shared/utils/rate-limit.js';

const buildInstance = async (nameSpace: string) => {
  const redis = createRequestPathRedis();
  const app = Fastify({ logger: false });
  await app.register(rateLimit, rateLimitPluginOptions({ redis, nameSpace }));
  app.post(
    '/login',
    { config: { rateLimit: loginIdentityRateLimit({ max: 3, timeWindow: '1 minute' }) } },
    async () => ({ ok: true })
  );
  app.addHook('onClose', async () => {
    redis.disconnect();
  });
  await app.ready();
  return app;
};

const hit = (app: Awaited<ReturnType<typeof buildInstance>>) =>
  app.inject({ method: 'POST', url: '/login', remoteAddress: '10.1.1.1', payload: { identifier: 'a@ecole.ci' } });

describe('store Redis du rate-limit', () => {
  it('partage le compteur entre deux instances API', async () => {
    const nameSpace = `test-rl-${randomUUID()}-`;
    const first = await buildInstance(nameSpace);
    const second = await buildInstance(nameSpace);
    try {
      expect((await hit(first)).statusCode).toBe(200);
      expect((await hit(second)).statusCode).toBe(200);
      expect((await hit(first)).statusCode).toBe(200);
      // 4e tentative, sur l'autre instance : le budget de 3 est partagé.
      expect((await hit(second)).statusCode).toBe(429);
    } finally {
      await first.close();
      await second.close();
    }
  });

  it('laisse passer (fail-open) quand Redis est injoignable', async () => {
    const dead = new Redis('redis://127.0.0.1:1', {
      lazyConnect: true,
      commandTimeout: 200,
      maxRetriesPerRequest: 1,
    });
    dead.on('error', () => undefined);
    const app = Fastify({ logger: false });
    await app.register(rateLimit, rateLimitPluginOptions({ redis: dead, nameSpace: `test-rl-${randomUUID()}-` }));
    app.post('/login', { config: { rateLimit: loginIdentityRateLimit({ max: 1, timeWindow: '1 minute' }) } }, async () => ({ ok: true }));
    await app.ready();
    try {
      const statuses = [];
      for (let i = 0; i < 3; i += 1) {
        statuses.push((await app.inject({ method: 'POST', url: '/login', payload: { identifier: 'a' } })).statusCode);
      }
      expect(statuses).toEqual([200, 200, 200]);
    } finally {
      await app.close();
      dead.disconnect();
    }
  });
});
