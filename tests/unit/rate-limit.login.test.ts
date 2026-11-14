/**
 * Audit F-T1-03 (Fix-Lot 3) : le rate-limit de connexion ne doit pas pénaliser
 * des professeurs légitimes qui partagent la même IP publique (Wi-Fi d'école,
 * NAT opérateur). Clé = IP + identifiant ; un plafond IP plus large couvre le
 * bourrage d'identifiants.
 */
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { afterEach, describe, expect, it } from 'vitest';

import {
  loginIdentityRateLimit,
  createLoginIpCeilingHook,
  rateLimitPluginOptions,
} from '../../src/shared/utils/rate-limit.js';

const apps: Array<ReturnType<typeof Fastify>> = [];

const buildApp = async (config: { identityMax: number; ipMax: number }) => {
  const app = Fastify({ logger: false });
  apps.push(app);
  await app.register(rateLimit, rateLimitPluginOptions());
  app.post(
    '/login',
    {
      config: { rateLimit: loginIdentityRateLimit({ max: config.identityMax, timeWindow: '1 minute' }) },
      onRequest: [createLoginIpCeilingHook(app, { max: config.ipMax, timeWindow: '1 minute' })!],
    },
    async () => ({ ok: true })
  );
  await app.ready();
  return app;
};

const login = (app: Awaited<ReturnType<typeof buildApp>>, identifier: string, ip = '10.0.0.1') =>
  app.inject({
    method: 'POST',
    url: '/login',
    remoteAddress: ip,
    payload: { identifier, password: 'x' },
  });

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('rate-limit de connexion (F-T1-03)', () => {
  it("ne bloque pas 30 professeurs différents derrière la même IP (plus que le budget par identifiant)", async () => {
    const app = await buildApp({ identityMax: 3, ipMax: 300 });
    const statuses: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      statuses.push((await login(app, `prof${i}@ecole.ci`)).statusCode);
    }
    expect(statuses.every((s) => s === 200)).toBe(true);
  });

  it("bloque le martelage d'un même identifiant depuis la même IP", async () => {
    const app = await buildApp({ identityMax: 3, ipMax: 300 });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await login(app, 'cible@ecole.ci')).statusCode);
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
  });

  it("l'identifiant est comparé sans tenir compte de la casse ni des espaces", async () => {
    const app = await buildApp({ identityMax: 2, ipMax: 300 });
    await login(app, 'Cible@Ecole.ci');
    await login(app, '  cible@ecole.ci ');
    expect((await login(app, 'CIBLE@ECOLE.CI')).statusCode).toBe(429);
  });

  it("un autre identifiant sur la même IP garde son propre budget", async () => {
    const app = await buildApp({ identityMax: 2, ipMax: 300 });
    await login(app, 'a@ecole.ci');
    await login(app, 'a@ecole.ci');
    expect((await login(app, 'a@ecole.ci')).statusCode).toBe(429);
    expect((await login(app, 'b@ecole.ci')).statusCode).toBe(200);
  });

  it("une autre IP garde son budget pour le même identifiant", async () => {
    const app = await buildApp({ identityMax: 1, ipMax: 300 });
    await login(app, 'a@ecole.ci', '10.0.0.1');
    expect((await login(app, 'a@ecole.ci', '10.0.0.1')).statusCode).toBe(429);
    expect((await login(app, 'a@ecole.ci', '10.0.0.2')).statusCode).toBe(200);
  });

  it("le plafond par IP bloque le bourrage d'identifiants depuis une même IP", async () => {
    const app = await buildApp({ identityMax: 3, ipMax: 5 });
    const statuses: number[] = [];
    for (let i = 0; i < 7; i += 1) statuses.push((await login(app, `bot${i}@x.ci`)).statusCode);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429]);
  });

  it("sans identifiant dans le corps, la clé retombe sur l'IP", async () => {
    const app = await buildApp({ identityMax: 2, ipMax: 300 });
    const post = () =>
      app.inject({ method: 'POST', url: '/login', remoteAddress: '10.0.0.9', payload: { password: 'x' } });
    await post();
    await post();
    expect((await post()).statusCode).toBe(429);
  });
});
