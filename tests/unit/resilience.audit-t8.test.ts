import { afterEach, describe, expect, it, vi } from 'vitest';

// Audit T8 (archives/audit-prod/08-load-resilience.md).
describe('F-T8-07 - échec d\'un export PDF', () => {
  it('ne montre jamais la trace technique à l\'utilisateur', async () => {
    const { describePdfJobFailure } = await import('../../src/shared/queue/pdf-job-failure.js');
    const tls = describePdfJobFailure('write EPROTO 80BF6D04:error:0A000410:SSL routines:ssl3_read_bytes:ssl/tls alert handshake failure');
    expect(tls).toBe('Le document n’a pas pu être enregistré pour le moment. Réessayez dans quelques minutes.');
    expect(describePdfJobFailure('Cannot read properties of undefined (reading "id")')).toContain('contactez le support');
    expect(describePdfJobFailure(null)).toContain('La génération du document a échoué');
    for (const message of [tls, describePdfJobFailure('ECONNRESET')]) expect(message).not.toMatch(/SSL|EPROTO|ECONN/);
  });
});

describe('F-T8-08 - variables obligatoires en production', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it('DEFAULT_SCHOOL_PHONE est exigée au démarrage, avec les autres variables', async () => {
    const { assertRequiredSecrets } = await import('../../src/shared/utils/required-secrets.js');
    process.env.NODE_ENV = 'production';
    process.env.SMS_MOCK = 'true';
    for (const name of ['JWT_PRIVATE_KEY', 'JWT_PUBLIC_KEY', 'DATABASE_URL', 'REDIS_URL', 'CORS_ORIGINS', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY', 'R2_SECRET_KEY', 'R2_BUCKET']) {
      process.env[name] = 'x';
    }
    process.env.SALARY_EXPORT_SIGNING_SECRET = 'x'.repeat(32);
    delete process.env.DEFAULT_SCHOOL_PHONE;
    expect(() => assertRequiredSecrets()).toThrow(/DEFAULT_SCHOOL_PHONE/);
    process.env.DEFAULT_SCHOOL_PHONE = '2250700000000';
    expect(() => assertRequiredSecrets()).not.toThrow();
  });
});

describe('F-T8-05 - rôle du processus', () => {
  const saved = process.env.PROCESS_ROLE;
  afterEach(() => { process.env.PROCESS_ROLE = saved; vi.resetModules(); });

  it.each([
    [undefined, 'all', true],
    ['api', 'api', false],
    ['worker', 'worker', true],
  ])('PROCESS_ROLE=%s → rôle %s, workers démarrés : %s', async (raw, role, runs) => {
    if (raw === undefined) delete process.env.PROCESS_ROLE; else process.env.PROCESS_ROLE = raw;
    vi.resetModules();
    const module = await import('../../src/shared/queue/process-role.js');
    expect(module.PROCESS_ROLE).toBe(role);
    expect(module.RUNS_WORKERS).toBe(runs);
    expect(module.workerRunOptions).toEqual({ autorun: runs });
  });

  it('refuse une valeur inconnue au démarrage', async () => {
    process.env.PROCESS_ROLE = 'cron';
    vi.resetModules();
    await expect(import('../../src/shared/queue/process-role.js')).rejects.toThrow(/PROCESS_ROLE invalide/);
  });
});
