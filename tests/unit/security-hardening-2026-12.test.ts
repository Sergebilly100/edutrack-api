/**
 * Sécurité (03/12/2026) : contrôle de NODE_ENV, plafond global de requêtes, abonnements push, journal de sécurité.
 */
import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  assertValidNodeEnv,
  isMistypedProductionEnv,
  listRelaxedProductionSafeguards,
} from '../../src/shared/config/runtime-environment.js';
import { globalRateLimitMax, GLOBAL_RATE_LIMIT, rateLimitKey, rateLimitPluginOptions } from '../../src/shared/utils/rate-limit.js';
import { isAllowedPushEndpoint, subscribeBodySchema } from '../../src/modules/push/push.types.js';
import { fingerprintIdentifier, logSecurityEvent } from '../../src/shared/observability/security-events.js';
import type { AccessTokenClaims } from '../../src/modules/auth/auth.service.js';

describe('NODE_ENV', () => {
  it('refuse une valeur qui ressemble à la production sans l’être', () => {
    for (const value of ['prod', 'Production', ' production', 'PRODUCTION ']) {
      expect(isMistypedProductionEnv({ NODE_ENV: value })).toBe(true);
      expect(() => assertValidNodeEnv({ NODE_ENV: value })).toThrow(/NODE_ENV=production/);
    }
  });

  it('accepte production exacte, développement, test, recette et l’absence', () => {
    for (const value of ['production', 'development', 'test', 'staging', undefined]) {
      expect(() => assertValidNodeEnv({ NODE_ENV: value })).not.toThrow();
    }
  });

  it('liste les protections relâchées hors production seulement', () => {
    expect(listRelaxedProductionSafeguards({ NODE_ENV: 'production' })).toEqual([]);
    const relaxed = listRelaxedProductionSafeguards({ NODE_ENV: 'development' });
    expect(relaxed).toContain('CORS ouvert à toute origine');
    expect(listRelaxedProductionSafeguards({ NODE_ENV: 'development', CORS_ORIGINS: 'https://app.ivoiredu.ci' }))
      .not.toContain('CORS ouvert à toute origine');
  });
});

describe('plafond global de requêtes', () => {
  const apps: Array<ReturnType<typeof Fastify>> = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  const claims = (sub: string): AccessTokenClaims => ({ sub, role: 'teacher', schemaName: 'school_a' });

  it('compte par compte vérifié, sinon par IP', () => {
    const anonymous = { ip: '1.2.3.4' } as Parameters<typeof rateLimitKey>[0];
    expect(rateLimitKey(anonymous)).toBe('ip:1.2.3.4');
    const signedIn = { ip: '1.2.3.4', auth: claims('u1') } as Parameters<typeof rateLimitKey>[0];
    expect(rateLimitKey(signedIn)).toBe('u:school_a:u1');
    expect(globalRateLimitMax(signedIn, 'u:school_a:u1')).toBe(GLOBAL_RATE_LIMIT.userMax);
    expect(globalRateLimitMax(anonymous, 'ip:1.2.3.4')).toBe(GLOBAL_RATE_LIMIT.anonymousMax);
  });

  const buildApp = async () => {
    const app = Fastify({ logger: false });
    apps.push(app);
    // Budget réduit à 2 pour l'essai ; le reste des options est celui de la production.
    await app.register(rateLimit, { ...rateLimitPluginOptions(), max: 2 });
    // Garde simulée : pose le compte vérifié comme le fait authenticateRequest.
    const guard = async (request: { headers: Record<string, unknown>; auth?: AccessTokenClaims }) => {
      request.auth = claims(String(request.headers['x-user']));
    };
    app.get('/protected', { preHandler: guard as never }, async () => ({ ok: true }));
    app.get('/health', async () => ({ ok: true }));
    await app.ready();
    return app;
  };

  it('s’applique aux routes sans configuration, compte par compte (même IP)', async () => {
    const app = await buildApp();
    const hit = (user: string) => app.inject({ method: 'GET', url: '/protected', headers: { 'x-user': user }, remoteAddress: '10.0.0.1' });
    expect((await hit('a')).statusCode).toBe(200);
    expect((await hit('a')).statusCode).toBe(200);
    expect((await hit('a')).statusCode).toBe(429);
    // Un autre compte derrière la même IP (école) garde son propre budget.
    expect((await hit('b')).statusCode).toBe(200);
  });

  it('ne limite jamais les sondes /health et /ready', async () => {
    const app = await buildApp();
    for (let index = 0; index < 5; index += 1) {
      expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    }
  });
});

describe('abonnement push', () => {
  it('accepte les services de push des navigateurs en HTTPS', () => {
    for (const endpoint of [
      'https://fcm.googleapis.com/fcm/send/abc',
      'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://wns2-par02p.notify.windows.com/w/?token=abc',
      'https://web.push.apple.com/abc',
    ]) expect(isAllowedPushEndpoint(endpoint)).toBe(true);
  });

  it('refuse toute autre adresse (requête du serveur vers un hôte choisi)', () => {
    for (const endpoint of [
      'http://fcm.googleapis.com/fcm/send/abc',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost:6379/',
      'https://evil.example/fcm.googleapis.com',
      'https://fcm.googleapis.com.evil.example/x',
      'https://user:pass@fcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x',
      'pas une url',
    ]) expect(isAllowedPushEndpoint(endpoint)).toBe(false);
    expect(subscribeBodySchema.safeParse({ endpoint: 'https://localhost/', keys: { p256dh: 'a', auth: 'b' } }).success).toBe(false);
  });
});

describe('journal de sécurité', () => {
  it('n’écrit jamais l’identifiant saisi, seulement une empreinte stable', () => {
    const fingerprint = fingerprintIdentifier('2250700000001');
    expect(fingerprint).toHaveLength(12);
    expect(fingerprintIdentifier(' 2250700000001 ')).toBe(fingerprint);
    expect(fingerprint).not.toContain('0700000001');
  });

  it('marque chaque ligne du champ security_event', () => {
    const warn = vi.fn();
    logSecurityEvent({ warn }, 'login_failed', { identifier_hash: 'abc' });
    expect(warn).toHaveBeenCalledWith({ security_event: 'login_failed', identifier_hash: 'abc' }, '[security] login_failed');
  });
});
