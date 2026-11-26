/**
 * Audit n°2 - U7 #15 : file des échecs et rejeu manuel d'un SMS (POST /notifications/:id/retry).
 * Le harnais n'enregistre pas le module (F2-U1-09) : on monte le contrôleur sur une instance Fastify dédiée, file factice.
 */
import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import notificationsController from '../../src/modules/notifications/notifications.controller.js';
import { getAuthHeaders, queryPublic, queryTenant, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

const added: Array<{ queueRef: string; to: string }> = [];
const app = Fastify({ logger: false });

beforeAll(async () => {
  await queryPublic(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
     VALUES ('U7 test', $1, $2, 'pro', 'active', 50, true) ON CONFLICT (schema_name) DO NOTHING`,
    [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME]
  );
  await app.register(notificationsController, {
    smsQueue: { add: async (_name: string, data: { queueRef: string; to: string }) => { await new Promise((r) => setTimeout(r, 20)); added.push({ queueRef: data.queueRef, to: data.to }); return { id: data.queueRef }; } },
  } as never);
  await app.ready();
});
afterAll(async () => { await app.close(); });

const failedSms = async (): Promise<string> => {
  const [row] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('notifications_log')} (type, channel, recipient_phone, message, status)
     VALUES ('student_absent_parent', 'sms', '2250700077001', 'Votre enfant est absent', 'failed') RETURNING id::text`);
  return row!.id;
};

describe('#15 rejeu manuel d\'un SMS échoué', () => {
  it('contrôle : un SMS échoué est remis en file une fois ; un SMS non échoué est refusé (409)', async () => {
    const headers = await getAuthHeaders('director');
    const id = await failedSms();
    const first = await app.inject({ method: 'POST', url: `/api/v1/notifications/${id}/retry`, headers });
    expect(first.statusCode, first.body).toBe(200);
    const second = await app.inject({ method: 'POST', url: `/api/v1/notifications/${id}/retry`, headers });
    expect(second.statusCode).toBe(409);
  }, 60_000);

  it('contrôle (non reproduit sur 2 rafales de 4) : clics simultanés sur « Renvoyer » → un seul SMS en file', async () => {
    const headers = await getAuthHeaders('director');
    const id = await failedSms();
    added.length = 0;
    const burst = await Promise.all(Array.from({ length: 4 }, () => app.inject({ method: 'POST', url: `/api/v1/notifications/${id}/retry`, headers })));
    const statuses = burst.map((r) => r.statusCode).sort();
    expect({ ok: statuses.filter((s) => s === 200).length, queued: added.length }, JSON.stringify(statuses)).toEqual({ ok: 1, queued: 1 });
  }, 60_000);
});
