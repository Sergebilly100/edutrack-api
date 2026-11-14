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

describe('T9 - variables vitales et fonctions dégradées en production', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  const vital = ['JWT_PRIVATE_KEY', 'JWT_PUBLIC_KEY', 'DATABASE_URL', 'REDIS_URL'];
  const optional = ['DEFAULT_SCHOOL_PHONE', 'CORS_ORIGINS', 'SALARY_EXPORT_SIGNING_SECRET', 'R2_ACCOUNT_ID', 'R2_ACCESS_KEY',
    'R2_SECRET_KEY', 'R2_BUCKET', 'AFRICASTALKING_API_KEY', 'AFRICASTALKING_USERNAME'];

  it('seules les 4 variables vitales bloquent le démarrage', async () => {
    const { assertRequiredSecrets } = await import('../../src/shared/utils/required-secrets.js');
    process.env.NODE_ENV = 'production';
    process.env.SMS_MOCK = 'false';
    for (const name of vital) process.env[name] = 'x';
    for (const name of optional) delete process.env[name];
    expect(() => assertRequiredSecrets()).not.toThrow();
    for (const name of vital) {
      delete process.env[name];
      expect(() => assertRequiredSecrets()).toThrow(new RegExp(name));
      process.env[name] = 'x';
    }
  });

  it('les variables non vitales absentes sont listées comme fonctions dégradées', async () => {
    const { listDegradedFeatures, listAppliedDefaults } = await import('../../src/shared/config/degraded-features.js');
    process.env.NODE_ENV = 'production';
    process.env.SMS_MOCK = 'true';
    for (const name of optional) delete process.env[name];
    expect(listDegradedFeatures().map((item) => item.feature)).toEqual(['document-storage', 'school-phone-fallback', 'sms']);
    expect(listAppliedDefaults()).toHaveLength(2);
    process.env.SMS_MOCK = 'false';
    process.env.DEFAULT_SCHOOL_PHONE = '2250700000000';
    for (const name of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY', 'R2_SECRET_KEY', 'R2_BUCKET']) process.env[name] = 'x';
    expect(listDegradedFeatures()).toEqual([]);
  });
});

describe('T9 - SMS d\'absence sans téléphone d\'école', () => {
  it('retire la mention « Contact école » au lieu d\'afficher N/A', async () => {
    const { renderSmsTemplate, buildStudentAbsentSms } = await import('../../src/modules/notifications/notifications.sms.js');
    const template = 'IvoirEdu: {studentFirstName} absent(e) en {subject} le {date}. Connectez-vous à votre espace parent. Contact école: {schoolPhone}';
    const base = { studentFirstName: 'Awa', subject: 'Maths', date: '12/11/2026' };
    expect(renderSmsTemplate(template, { ...base, schoolPhone: '' })).toBe('IvoirEdu: Awa absent(e) en Maths le 12/11/2026. Connectez-vous à votre espace parent.');
    expect(renderSmsTemplate(template, { ...base, schoolPhone: '2250700000000' })).toContain('Contact école: 2250700000000');
    expect(buildStudentAbsentSms({ ...base, schoolPhone: '' })).not.toMatch(/Contact|N\/A/);
    expect(buildStudentAbsentSms({ ...base, schoolPhone: '2250700000000' })).toContain('Contact école: 2250700000000');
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

describe('F-T9-05 - journaux et Sentry sans paramètres SQL', () => {
  const drizzleMessage = 'Failed query: INSERT INTO parents (phone, full_name) VALUES ($1, $2)\nparams: 2250700000001,Awa Koné';

  it('masque les paramètres SQL d\'une erreur Drizzle (propriétés, message, cause)', async () => {
    const { safeErrorSerializer } = await import('../../src/shared/observability/logger.js');
    const error = Object.assign(new Error(drizzleMessage), { query: 'INSERT INTO parents …', params: ['2250700000001', 'Awa Koné'] });
    Object.assign(error, { cause: Object.assign(new Error('duplicate key'), { params: ['2250700000001'] }) });
    const serialized = JSON.stringify(safeErrorSerializer(error));
    expect(serialized).not.toContain('2250700000001');
    expect(serialized).not.toContain('Awa Koné');
    expect(serialized).toContain('INSERT INTO parents');
    expect(safeErrorSerializer(drizzleMessage)).toBe('Failed query: INSERT INTO parents (phone, full_name) VALUES ($1, $2)\nparams: [masqués]');
  });

  it('nettoie un événement Sentry avant envoi', async () => {
    const { scrubSentryEvent } = await import('../../src/shared/observability/sentry.js');
    const event = scrubSentryEvent({
      type: undefined,
      exception: { values: [{ value: drizzleMessage }] },
      request: { headers: { authorization: 'Bearer x', cookie: 'refresh_token=y', 'user-agent': 'ok' }, data: '{"phone":"2250700000001"}' },
    });
    expect(JSON.stringify(event)).not.toMatch(/2250700000001|Bearer x|refresh_token/);
    expect(event.request?.headers?.['user-agent']).toBe('ok');
  });
});

describe('F-T9-07 - rotation des clés JWT', () => {
  it('un jeton signé par l\'ancienne clé reste valide tant qu\'elle est déclarée précédente', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const { signJwtRs256, verifyJwtRs256WithAnyKey } = await import('../../src/shared/auth/jwt.js');
    const pair = () => generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const oldPair = pair();
    const newPair = pair();
    const token = signJwtRs256({ payload: { sub: 'u1' }, privateKeyPem: oldPair.privateKey, expiresIn: '15m' });
    expect(verifyJwtRs256WithAnyKey({ token, publicKeysPem: [newPair.publicKey, oldPair.publicKey] }).sub).toBe('u1');
    expect(() => verifyJwtRs256WithAnyKey({ token, publicKeysPem: [newPair.publicKey] })).toThrow('Invalid JWT signature');
    expect(() => verifyJwtRs256WithAnyKey({ token: 'pas.un.jeton', publicKeysPem: [newPair.publicKey, oldPair.publicKey] })).toThrow();
  });
});

describe('F-T10-07 - erreurs absorbées tracées sans inonder les journaux', () => {
  it('une ligne par contexte et par minute, avec le nombre d\'occurrences masquées', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-12T08:00:00Z'));
    const { logger, logSwallowed } = await import('../../src/shared/observability/logger.js');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    for (let index = 0; index < 500; index += 1) logSwallowed('test.redis-down', new Error('ECONNREFUSED'));
    expect(warn).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2026-11-12T08:01:01Z'));
    logSwallowed('test.redis-down', new Error('ECONNREFUSED'));
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1]![0]).toMatchObject({ context: 'test.redis-down', suppressedSinceLast: 499 });
    logSwallowed('test.autre-contexte', new Error('x'));
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
    vi.useRealTimers();
  });
});

// Audit T12 : la cause d'une erreur Drizzle (erreur PostgreSQL) reste dans les journaux, paramètres masqués.
describe('safeErrorSerializer : cause conservée', () => {
  it('sérialise la cause et y masque les paramètres SQL', async () => {
    const { safeErrorSerializer } = await import('../../src/shared/observability/logger.js');
    const cause = Object.assign(new Error('timeout exceeded when trying to connect'), { params: ['2250700000000'] });
    const error = Object.assign(new Error('Failed query: select 1\nparams: 2250700000000'), { cause });
    const serialized = safeErrorSerializer(error) as { message: string; cause?: { message?: string; params?: unknown } };
    expect(serialized.cause?.message).toBe('timeout exceeded when trying to connect');
    expect(serialized.cause?.params).toBe('[masqués]');
    expect(serialized.message).not.toContain('2250700000000');
  });
});
