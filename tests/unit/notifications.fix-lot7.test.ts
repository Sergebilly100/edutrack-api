/**
 * Audit Fix-Lot 7 :
 * - F-T2-06 : le worker doit ATTENDRE le traitement du SMS d'absence différé, sinon une erreur
 *   d'envoi n'est jamais retentée par BullMQ (le job est marqué terminé).
 * - F-T1-10 : en mode e-mail simulé, l'adresse du destinataire et le contenu ne sont pas journalisés.
 */
import { describe, expect, it, vi } from 'vitest';

import { processNotificationJob } from '../../src/modules/notifications/notifications.queue.js';
import { defaultEmailSender } from '../../src/modules/notifications/notifications.service.js';
import { logger } from '../../src/shared/observability/logger.js';

const deferredJob = {
  type: 'deferred-student-absent' as const,
  schemaName: 'school_test',
  tenantId: '00000000-0000-4000-8000-000000000001',
  studentId: '00000000-0000-4000-8000-000000000002',
  scheduleId: '00000000-0000-4000-8000-000000000003',
  studentFirstName: 'Awa',
  parentPhone: '2250701999001',
  parentEmail: null,
  subject: 'Maths',
  date: '2026-11-13',
  schoolPhone: '2250700000000',
};

describe('F-T2-06 : SMS d’absence différé', () => {
  it("le worker attend le traitement et remonte l'erreur (nouvel essai BullMQ)", async () => {
    const onDeferredStudentAbsent = vi.fn(async () => {
      throw new Error('fournisseur SMS indisponible');
    });
    await expect(
      processNotificationJob(deferredJob as never, {
        repository: {} as never,
        smsSender: vi.fn() as never,
        emailSender: vi.fn() as never,
        onDeferredStudentAbsent,
      })
    ).rejects.toThrow('fournisseur SMS indisponible');
    expect(onDeferredStudentAbsent).toHaveBeenCalledTimes(1);
  });

  it('le worker ne termine le job qu’après la fin du traitement', async () => {
    let done = false;
    await processNotificationJob(deferredJob as never, {
      repository: {} as never,
      smsSender: vi.fn() as never,
      emailSender: vi.fn() as never,
      onDeferredStudentAbsent: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        done = true;
      },
    });
    expect(done).toBe(true);
  });
});

describe('F-T1-10 : e-mail simulé', () => {
  it("ne journalise ni l'adresse du destinataire ni le contenu", async () => {
    const previous = { provider: process.env.EMAIL_PROVIDER, mock: process.env.EMAIL_MOCK };
    process.env.EMAIL_PROVIDER = 'mock';
    const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined as never);
    try {
      const result = await defaultEmailSender({
        to: 'parent.secret@example.ci',
        subject: 'Sujet confidentiel',
        text: 'Contenu confidentiel',
        type: 'student_absent_parent',
      } as never);
      expect(result.status).toBe('sent');
      const logged = JSON.stringify(info.mock.calls);
      expect(logged).not.toContain('parent.secret@example.ci');
      expect(logged).not.toContain('confidentiel');
    } finally {
      info.mockRestore();
      process.env.EMAIL_PROVIDER = previous.provider;
      if (previous.mock === undefined) delete process.env.EMAIL_MOCK; else process.env.EMAIL_MOCK = previous.mock;
      if (previous.provider === undefined) delete process.env.EMAIL_PROVIDER;
    }
  });
});
