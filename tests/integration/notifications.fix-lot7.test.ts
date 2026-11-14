/**
 * Audit Fix-Lot 7 « Notifications ».
 *
 * - F-T2-06 : une re-soumission de l'appel APRÈS l'envoi du SMS d'absence (job différé terminé,
 *   donc retiré) recréait un second SMS pour le même élève, le même cours et le même jour.
 * - F-T3-12 : la file des PDF demandés par l'utilisateur n'avait aucun nouvel essai.
 */
import { randomUUID } from 'node:crypto';

import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createBillingPdfQueue } from '../../src/modules/billing/billing.queue.js';
import { NotificationsService } from '../../src/modules/notifications/notifications.service.js';
import { withTenantSchema } from '../../src/shared/database/db.js';
import { TEST_SCHEMA_NAME, queryPublic, queryTenant, tenantTable } from './setup.js';

let tenantId = '';
let previousFeature: { is_enabled: boolean; monetize_parent_alerts: boolean } | null = null;

beforeAll(async () => {
  const rows = await queryPublic<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('Audit L7', $1, $2, 'pro', 'active', 200, true)
     ON CONFLICT (schema_name) DO UPDATE SET updated_at = NOW()
     RETURNING id::text`,
    [`audit-l7-${Date.now()}`, TEST_SCHEMA_NAME]
  );
  tenantId = rows[0]!.id;
  const [feature] = await queryPublic<{ is_enabled: boolean; monetize_parent_alerts: boolean }>(
    `SELECT is_enabled, monetize_parent_alerts FROM public.school_sms_features WHERE tenant_id = $1::uuid`,
    [tenantId]
  );
  previousFeature = feature ?? null;
  // Portail parent actif, alertes non monétisées : le SMS d'absence part sans abonnement.
  await queryPublic(
    `INSERT INTO public.school_sms_features (tenant_id, is_enabled, monetize_parent_alerts)
     VALUES ($1::uuid, true, false)
     ON CONFLICT (tenant_id) DO UPDATE SET is_enabled = true, monetize_parent_alerts = false`,
    [tenantId]
  );
});

afterAll(async () => {
  if (previousFeature) {
    await queryPublic(
      `UPDATE public.school_sms_features SET is_enabled = $2, monetize_parent_alerts = $3 WHERE tenant_id = $1::uuid`,
      [tenantId, previousFeature.is_enabled, previousFeature.monetize_parent_alerts]
    );
  }
});

const buildService = () => {
  const jobs: Array<{ name: string; data: { to?: string; notificationType?: string } }> = [];
  const service = new NotificationsService({
    withTenantSchema,
    smsQueue: {
      add: async (name: string, data: { to?: string; notificationType?: string }) => {
        jobs.push({ name, data });
        return { id: `test-${jobs.length}` };
      },
    } as never,
  });
  return { service, jobs };
};

describe("F-T2-06 : un seul SMS d'absence par élève, cours et jour", () => {
  it("une seconde notification pour la même absence (re-soumission après envoi) n'envoie rien de plus", async () => {
    const studentId = randomUUID();
    const scheduleId = randomUUID();
    const payload = {
      tenantId,
      schemaName: TEST_SCHEMA_NAME,
      studentId,
      scheduleId,
      studentFirstName: 'Awa',
      parentPhone: '2250701999001',
      subject: 'Mathématiques',
      date: '2026-11-13',
      schoolPhone: '2250700000000',
    };
    const { service, jobs } = buildService();

    await service.handleStudentAbsent(payload);
    const firstSms = jobs.filter((job) => job.name === 'send-sms').length;
    expect(firstSms).toBe(1);

    await service.handleStudentAbsent(payload);
    expect(jobs.filter((job) => job.name === 'send-sms')).toHaveLength(1);

    const logs = await queryTenant<{ status: string }>(
      `SELECT status FROM ${tenantTable('notifications_log')}
        WHERE type = 'student_absent_parent' AND channel = 'sms'
          AND metadata->>'studentId' = $1 AND metadata->>'date' = $2`,
      [studentId, payload.date]
    );
    expect(logs.filter((row) => row.status === 'queued')).toHaveLength(1);
  });

  it('une absence le même jour sur un autre cours reste notifiée', async () => {
    const studentId = randomUUID();
    const base = {
      tenantId, schemaName: TEST_SCHEMA_NAME, studentId, studentFirstName: 'Awa',
      parentPhone: '2250701999002', subject: 'Français', date: '2026-11-13', schoolPhone: '2250700000000',
    };
    const { service, jobs } = buildService();
    await service.handleStudentAbsent({ ...base, scheduleId: randomUUID() });
    await service.handleStudentAbsent({ ...base, scheduleId: randomUUID() });
    expect(jobs.filter((job) => job.name === 'send-sms')).toHaveLength(2);
  });
});

describe('F-T3-12 : nouvel essai des PDF demandés par l’utilisateur', () => {
  it('la file pdf-exports retente 3 fois avec attente progressive', async () => {
    const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379/9', { maxRetriesPerRequest: null });
    const queue = createBillingPdfQueue(redis);
    try {
      await queue.waitUntilReady();
      expect(queue.defaultJobOptions.attempts).toBe(3);
      expect(queue.defaultJobOptions.backoff).toMatchObject({ type: 'exponential' });
    } finally {
      await queue.close();
      await redis.quit();
    }
  });
});
