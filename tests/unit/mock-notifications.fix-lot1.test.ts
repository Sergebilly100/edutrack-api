/**
 * Audit n°2 - Fix-Lot 1 (F2-U6-12, Q2-U6-2) : pas d'envoi factice en production sans autorisation explicite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  areMockNotificationsAllowed,
  assertNoMockNotificationsInProduction,
  findForbiddenMockNotificationVariables,
} from '../../src/shared/config/mock-notifications.js';

describe('assertNoMockNotificationsInProduction', () => {
  it('refuse SMS_MOCK=true en production', () => {
    expect(() => assertNoMockNotificationsInProduction({ NODE_ENV: 'production', SMS_MOCK: 'true' })).toThrow(/SMS_MOCK/);
  });

  it('refuse EMAIL_MOCK=true en production, casse et espaces ignorés', () => {
    expect(() => assertNoMockNotificationsInProduction({ NODE_ENV: 'production', EMAIL_MOCK: ' TRUE ' })).toThrow(/EMAIL_MOCK/);
  });

  it('cite les deux variables quand les deux sont vraies', () => {
    expect(findForbiddenMockNotificationVariables({ NODE_ENV: 'production', SMS_MOCK: 'true', EMAIL_MOCK: 'true' }))
      .toEqual(['SMS_MOCK', 'EMAIL_MOCK']);
  });

  it('accepte l\'envoi factice hors production (développement, démonstration, tests)', () => {
    expect(() => assertNoMockNotificationsInProduction({ NODE_ENV: 'development', SMS_MOCK: 'true', EMAIL_MOCK: 'true' })).not.toThrow();
    expect(() => assertNoMockNotificationsInProduction({ NODE_ENV: 'test', SMS_MOCK: 'true' })).not.toThrow();
    expect(() => assertNoMockNotificationsInProduction({ SMS_MOCK: 'true' })).not.toThrow();
  });

  it('accepte en production sans envoi factice, y compris variables absentes ou fausses', () => {
    expect(() => assertNoMockNotificationsInProduction({ NODE_ENV: 'production' })).not.toThrow();
    expect(() => assertNoMockNotificationsInProduction({ NODE_ENV: 'production', SMS_MOCK: 'false', EMAIL_MOCK: '' })).not.toThrow();
  });

  it('ALLOW_MOCK_NOTIFICATIONS=true autorise explicitement une recette en production', () => {
    const env = { NODE_ENV: 'production', SMS_MOCK: 'true', ALLOW_MOCK_NOTIFICATIONS: 'true' };
    expect(areMockNotificationsAllowed(env)).toBe(true);
    expect(() => assertNoMockNotificationsInProduction(env)).not.toThrow();
  });

  it('une autre valeur que « true » n\'autorise rien', () => {
    expect(() => assertNoMockNotificationsInProduction({ NODE_ENV: 'production', SMS_MOCK: 'true', ALLOW_MOCK_NOTIFICATIONS: 'yes' })).toThrow();
  });
});

const dbExecute = vi.hoisted(() => vi.fn());
vi.mock('../../src/shared/database/db.js', () => ({
  db: { execute: dbExecute },
  withTenantSchema: vi.fn(),
}));

describe('defaultSmsSender : fournisseur « mock » de la console', () => {
  const previous = { NODE_ENV: process.env.NODE_ENV, SMS_MOCK: process.env.SMS_MOCK, ALLOW: process.env.ALLOW_MOCK_NOTIFICATIONS };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.SMS_MOCK = 'false';
    delete process.env.ALLOW_MOCK_NOTIFICATIONS;
    dbExecute.mockResolvedValueOnce({ rows: [{ allowed: true }] });
    dbExecute.mockResolvedValueOnce({
      rows: [{ sms_provider: 'mock', sms_api_base_url: null, sms_api_key: null, sms_sender_id: 'IvoirEdu', sms_maintenance_mode: false, sms_maintenance_message: null }],
    });
  });

  afterEach(() => {
    for (const [key, value] of [['NODE_ENV', previous.NODE_ENV], ['SMS_MOCK', previous.SMS_MOCK], ['ALLOW_MOCK_NOTIFICATIONS', previous.ALLOW]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const send = async () => {
    const { defaultSmsSender } = await import('../../src/modules/notifications/notifications.service.js');
    return defaultSmsSender({ to: '0700000001', message: 'Test', type: 'student_absent_parent', schemaName: 'school_demo' });
  };

  it('en production : échec explicite, jamais « envoyé », non retenté', async () => {
    process.env.NODE_ENV = 'production';
    const result = await send();
    expect(result.status).toBe('failed');
    expect(result).toMatchObject({ retryable: false });
    expect(result.status === 'failed' && result.errorMessage).toMatch(/non configuré/i);
  });

  it('hors production : le fournisseur mock capture le message (démonstration, développement)', async () => {
    process.env.NODE_ENV = 'development';
    const result = await send();
    expect(result).toMatchObject({ status: 'sent', providerRef: 'mock' });
  });

  it('en production avec ALLOW_MOCK_NOTIFICATIONS=true (recette) : le mock reste permis', async () => {
    process.env.NODE_ENV = 'production';
    process.env.ALLOW_MOCK_NOTIFICATIONS = 'true';
    const result = await send();
    expect(result).toMatchObject({ status: 'sent', providerRef: 'mock' });
  });
});
