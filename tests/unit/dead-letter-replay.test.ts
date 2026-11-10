import { describe, expect, it, vi } from 'vitest';

vi.mock('../../src/shared/observability/sentry.js', () => ({ captureException: vi.fn() }));

import { replayDeadLetterJob } from '../../src/shared/queue/dead-letter-queue.js';

// Audit F-T3-07 : « rejouer » doit remettre le job dans sa file, pas seulement le supprimer.
const dlqWith = (data: Record<string, unknown> | null) => {
  const job = data ? { data, remove: vi.fn().mockResolvedValue(undefined) } : null;
  return { dlq: { getJob: vi.fn().mockResolvedValue(job) }, job };
};

const payload = {
  originalQueue: 'notifications-sms',
  originalJobId: '42',
  originalJobName: 'send-sms',
  data: { type: 'send-sms', to: '2250700000001', queueRef: 'q-1' },
  failedReason: '503',
  attemptsMade: 3,
  failedAt: '2026-11-11T08:00:00.000Z',
};

describe('replayDeadLetterJob', () => {
  it('remet le job dans sa file d\'origine puis le retire de la DLQ', async () => {
    const { dlq, job } = dlqWith(payload);
    const sms = { add: vi.fn().mockResolvedValue({ id: 'new-1' }) };

    const result = await replayDeadLetterJob(dlq as never, 'dlq-1', { 'notifications-sms': sms });

    expect(sms.add).toHaveBeenCalledWith('send-sms', payload.data, expect.objectContaining({ attempts: 3 }));
    expect(job!.remove).toHaveBeenCalled();
    expect(result).toEqual({ replayed: 'dlq-1', originalQueue: 'notifications-sms', newJobId: 'new-1' });
  });

  it('résout l\'ancienne étiquette billing-pdf vers la vraie file pdf-exports', async () => {
    const { dlq } = dlqWith({ ...payload, originalQueue: 'billing-pdf', originalJobName: 'salary-export' });
    const pdf = { add: vi.fn().mockResolvedValue({ id: 'pdf-1' }) };
    const result = await replayDeadLetterJob(dlq as never, 'dlq-2', { 'pdf-exports': pdf });
    expect(pdf.add).toHaveBeenCalled();
    expect(result.originalQueue).toBe('pdf-exports');
  });

  it('refuse une file inconnue sans retirer le job de la DLQ', async () => {
    const { dlq, job } = dlqWith({ ...payload, originalQueue: 'ancienne-file' });
    await expect(replayDeadLetterJob(dlq as never, 'dlq-3', {})).rejects.toMatchObject({ statusCode: 409, code: 'DLQ_QUEUE_UNKNOWN' });
    expect(job!.remove).not.toHaveBeenCalled();
  });

  it('refuse un job dont les données ont été masquées (accès parent)', async () => {
    const { dlq, job } = dlqWith({ ...payload, data: { notificationType: 'parent_access_credentials', redacted: true } });
    const sms = { add: vi.fn() };
    await expect(replayDeadLetterJob(dlq as never, 'dlq-4', { 'notifications-sms': sms })).rejects.toMatchObject({ code: 'DLQ_PAYLOAD_REDACTED' });
    expect(sms.add).not.toHaveBeenCalled();
    expect(job!.remove).not.toHaveBeenCalled();
  });

  it('404 si le job n\'existe pas', async () => {
    const { dlq } = dlqWith(null);
    await expect(replayDeadLetterJob(dlq as never, 'absent', {})).rejects.toMatchObject({ statusCode: 404 });
  });

  it('garde le job en DLQ si la remise en file échoue', async () => {
    const { dlq, job } = dlqWith(payload);
    const sms = { add: vi.fn().mockRejectedValue(new Error('redis down')) };
    await expect(replayDeadLetterJob(dlq as never, 'dlq-5', { 'notifications-sms': sms })).rejects.toThrow('redis down');
    expect(job!.remove).not.toHaveBeenCalled();
  });
});
