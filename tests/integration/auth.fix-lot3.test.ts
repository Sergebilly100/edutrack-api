/**
 * Audit Fix-Lot 3, F-T1-04 : l'en-tête `x-tenant-schema` (développement) ne doit
 * pas permettre, en production, de cibler une école par son nom de schéma au
 * login : la liaison domaine / sous-domaine ↔ école doit primer.
 */
import { afterEach, describe, expect, it } from 'vitest';

import {
  TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, request,
} from './setup.js';

const ensureTenantRow = async (): Promise<string> => {
  const rows = await queryPublic<{ subdomain: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('Audit Fix-Lot 3', $1, $2, 'pro', 'active', 200, true)
     ON CONFLICT (schema_name) DO UPDATE SET updated_at = NOW()
     RETURNING subdomain`,
    [`audit-t1-${Date.now()}`, TEST_SCHEMA_NAME]
  );
  return rows[0]!.subdomain;
};

const credentials = () => ({
  identifier: getSeedContext().teacherUsername,
  password: getSeedContext().teacherPassword,
});

const previousEnv = { nodeEnv: process.env.NODE_ENV, allow: process.env.ALLOW_TENANT_SCHEMA_HEADER };

afterEach(() => {
  process.env.NODE_ENV = previousEnv.nodeEnv;
  if (previousEnv.allow === undefined) delete process.env.ALLOW_TENANT_SCHEMA_HEADER;
  else process.env.ALLOW_TENANT_SCHEMA_HEADER = previousEnv.allow;
});

describe('F-T1-04 : x-tenant-schema réservé au développement', () => {
  it("hors production, l'en-tête reste accepté (développement, e2e, démos)", async () => {
    const response = await request()
      .post('/api/v1/auth/login/teacher')
      .set('x-tenant-schema', TEST_SCHEMA_NAME)
      .send(credentials());
    expect(response.status).toBe(200);
  });

  it("en production, l'en-tête seul ne désigne plus l'école (400, pas de jeton)", async () => {
    process.env.NODE_ENV = 'production';
    const response = await request()
      .post('/api/v1/auth/login/teacher')
      .set('Host', 'inconnu.example.com')
      .set('x-tenant-schema', TEST_SCHEMA_NAME)
      .send(credentials());
    expect(response.status).toBe(400);
    expect(response.body.accessToken).toBeUndefined();
  });

  it("en production, l'en-tête ne remplace pas le sous-domaine de l'école", async () => {
    const subdomain = await ensureTenantRow();
    process.env.NODE_ENV = 'production';
    const response = await request()
      .post('/api/v1/auth/login/teacher')
      .set('Host', 'inconnu.example.com')
      .set('x-tenant-schema', 'school_autre_ecole')
      .set('x-tenant-subdomain', subdomain)
      .send(credentials());
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(typeof response.body.accessToken).toBe('string');
  });

  it("en production, l'indicateur explicite ALLOW_TENANT_SCHEMA_HEADER=true réautorise l'en-tête", async () => {
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_TENANT_SCHEMA_HEADER = 'true';
    const response = await request()
      .post('/api/v1/auth/login/teacher')
      .set('Host', 'inconnu.example.com')
      .set('x-tenant-schema', TEST_SCHEMA_NAME)
      .send(credentials());
    expect(response.status).toBe(200);
  });

  it("route authentifiée (attachTenantDb) : l'en-tête ne remplace jamais le schéma du jeton, même en production", async () => {
    const { authorization } = await getAuthHeaders('director');
    process.env.NODE_ENV = 'production';
    const response = await request()
      .get('/api/v1/schedule/periods')
      .set({ authorization, 'x-tenant-schema': 'school_autre_ecole' });
    // Le schéma vient du jeton (école de test) : si l'en-tête était lu, ce schéma inexistant ferait échouer la requête.
    expect(response.status, JSON.stringify(response.body)).toBe(200);
  });

  it("school/public-info : en production, l'en-tête seul ne désigne plus l'école (404)", async () => {
    await ensureTenantRow();
    process.env.NODE_ENV = 'production';
    const response = await request()
      .get('/api/v1/school/public-info')
      .set('Host', 'inconnu.example.com')
      .set('x-tenant-schema', TEST_SCHEMA_NAME);
    expect(response.status).toBe(404);
    expect(response.body.name).toBeUndefined();
  });

  it("school/public-info : hors production, l'en-tête reste accepté ; en production, le sous-domaine fonctionne", async () => {
    const subdomain = await ensureTenantRow();
    const dev = await request().get('/api/v1/school/public-info').set('x-tenant-schema', TEST_SCHEMA_NAME);
    expect(dev.status, JSON.stringify(dev.body)).toBe(200);
    expect(typeof dev.body.name).toBe('string');

    process.env.NODE_ENV = 'production';
    const prod = await request()
      .get('/api/v1/school/public-info')
      .set('Host', 'inconnu.example.com')
      .set('x-tenant-subdomain', subdomain);
    expect(prod.status, JSON.stringify(prod.body)).toBe(200);
    expect(prod.body.name).toBe(dev.body.name);
  });
});
