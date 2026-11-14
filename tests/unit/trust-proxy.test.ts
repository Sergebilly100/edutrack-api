/**
 * Fix-Lot 5 : Fastify 5.12 n'accepte plus `trustProxy: <nombre>` (échec « fermé » : toutes
 * les requêtes auraient l'IP du proxy). La confiance se donne par adresse.
 */
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_TRUST_PROXY, resolveTrustProxy } from '../../src/shared/utils/trust-proxy.js';

const apps: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const buildApp = async (trustProxy: boolean | string) => {
  const app = Fastify({ logger: false, trustProxy });
  apps.push(app);
  app.get('/who', async (request) => ({ ip: request.ip, protocol: request.protocol }));
  await app.ready();
  return app;
};

const who = async (app: Awaited<ReturnType<typeof buildApp>>, remoteAddress: string, forwardedFor?: string) => {
  const response = await app.inject({
    method: 'GET',
    url: '/who',
    remoteAddress,
    headers: {
      ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}),
      'x-forwarded-proto': 'https',
    },
  });
  return response.json() as { ip: string; protocol: string };
};

describe('resolveTrustProxy', () => {
  it('utilise les réseaux privés par défaut', () => {
    expect(resolveTrustProxy(undefined)).toBe(DEFAULT_TRUST_PROXY);
    expect(resolveTrustProxy('  ')).toBe(DEFAULT_TRUST_PROXY);
  });

  it('accepte true, false et une liste explicite', () => {
    expect(resolveTrustProxy('true')).toBe(true);
    expect(resolveTrustProxy('FALSE')).toBe(false);
    expect(resolveTrustProxy('10.0.0.5, 192.168.1.0/24')).toBe('10.0.0.5, 192.168.1.0/24');
  });
});

describe('trustProxy par adresse', () => {
  it('derrière un proxy privé : IP client et protocole viennent de X-Forwarded-*', async () => {
    const app = await buildApp(resolveTrustProxy(undefined));
    expect(await who(app, '172.18.0.2', '41.202.10.7')).toEqual({ ip: '41.202.10.7', protocol: 'https' });
    expect(await who(app, '10.0.0.3', '41.202.10.7')).toEqual({ ip: '41.202.10.7', protocol: 'https' });
  });

  it("client direct (adresse publique) : X-Forwarded-For est ignoré, pas d'usurpation", async () => {
    const app = await buildApp(resolveTrustProxy(undefined));
    expect(await who(app, '41.202.10.7', '1.2.3.4')).toEqual({ ip: '41.202.10.7', protocol: 'http' });
  });

  it('un nombre de sauts échoue fermé : tout le monde aurait l’IP du proxy (raison du changement)', async () => {
    const app = await buildApp(1 as unknown as boolean);
    expect((await who(app, '172.18.0.2', '41.202.10.7')).ip).toBe('172.18.0.2');
  });
});
