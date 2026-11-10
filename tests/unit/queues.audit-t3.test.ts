/**
 * Audit T3 (archives/audit-prod/03-queues.md) - files BullMQ.
 *
 * Écrit rouge pendant l'audit (preuve de F-T3-04), protège désormais les
 * correctifs F-T3-04 (retry des échecs passagers) et F-T3-06 (pas de renvoi).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  dbExecute: vi.fn(),
  withTenantSchema: vi.fn(),
}));

vi.mock('../../src/shared/database/db.js', () => ({
  db: { execute: mocks.dbExecute },
  withTenantSchema: mocks.withTenantSchema,
}));

import { processNotificationJob } from '../../src/modules/notifications/notifications.queue.js';
import { isRetryableSmsHttpStatus } from '../../src/modules/notifications/notifications.service.js';

const tenantDb = { execute: vi.fn(), transaction: vi.fn() };
const repository = {
  updateNotificationLogStatus: vi.fn(),
  markQrAlertSent: vi.fn(),
};
const smsSender = vi.fn();
const emailSender = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.withTenantSchema.mockImplementation(async (_schemaName, callback) => callback(tenantDb));
});

describe('F-T3-04 - une panne passagère du fournisseur SMS doit être retentée', () => {
  it('lève une erreur au 1er essai sur 3 pour que BullMQ réessaie (HTTP 503 du fournisseur)', async () => {
    smsSender.mockResolvedValueOnce({ status: 'failed', retryable: true, errorMessage: "Africa's Talking error (503)" });

    await expect(processNotificationJob(smsJob(), deps(), 1, 3)).rejects.toThrow("Africa's Talking error (503)");
  });

  it('ne lève plus au dernier essai : le journal reste en échec', async () => {
    smsSender.mockResolvedValueOnce({ status: 'failed', retryable: true, errorMessage: 'timeout' });
    await expect(processNotificationJob(smsJob(), deps(), 3, 3)).resolves.toBeUndefined();
    expect(repository.updateNotificationLogStatus).toHaveBeenCalledWith(tenantDb, { queueRef: 'notif-audit-t3', status: 'failed' });
  });

  it('un échec définitif (numéro refusé) n\'est pas retenté', async () => {
    smsSender.mockResolvedValueOnce({ status: 'failed', errorMessage: 'InvalidPhoneNumber' });
    await expect(processNotificationJob(smsJob(), deps(), 1, 3)).resolves.toBeUndefined();
  });

  it('classe 408, 429 et 5xx comme passagers, les autres 4xx comme définitifs', () => {
    expect([408, 429, 500, 502, 503].every(isRetryableSmsHttpStatus)).toBe(true);
    expect([400, 401, 403, 404, 422].some(isRetryableSmsHttpStatus)).toBe(false);
  });
});

describe('F-T3-06 - un SMS déjà accepté par le fournisseur n\'est jamais renvoyé', () => {
  it('mémorise l\'envoi sur le job, puis un rejeu ne rappelle pas le fournisseur', async () => {
    smsSender.mockResolvedValueOnce({ status: 'sent', providerRef: 'provider-42' });
    const recordSmsSent = vi.fn();
    await processNotificationJob(smsJob(), deps(), 1, 3, { recordSmsSent });
    expect(recordSmsSent).toHaveBeenCalledWith('provider-42');

    smsSender.mockClear();
    await processNotificationJob({ ...smsJob(), sentProviderRef: 'provider-42' }, deps(), 2, 3, { recordSmsSent });
    expect(smsSender).not.toHaveBeenCalled();
    expect(repository.updateNotificationLogStatus).toHaveBeenLastCalledWith(
      tenantDb,
      expect.objectContaining({ queueRef: 'notif-audit-t3', status: 'sent', providerRef: 'provider-42' })
    );
  });
});

function smsJob() {
  return {
    type: 'send-sms' as const,
    to: '2250700000001',
    recipientPhone: '2250700000001',
    message: 'IvoirEdu : votre enfant est absent.',
    notificationType: 'student_absent_parent' as const,
    schemaName: 'school_sainte_marie',
    queueRef: 'notif-audit-t3',
  };
}

function deps() {
  return { repository: repository as never, smsSender, emailSender };
}
