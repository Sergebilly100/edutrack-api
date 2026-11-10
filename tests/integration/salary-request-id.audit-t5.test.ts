/**
 * Audit T5 (F-T5-04) : un paiement de salaire rejoué (file hors ligne, réponse
 * perdue, double envoi) avec la même clé ne crée jamais un second paiement.
 */
import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { getAuthHeaders, queryTenant, request, tenantTable } from './setup.js';

const createSalaryRecord = async (type: 'vacataire' | 'permanent') => {
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 10_000)}`;
  const [user] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('users')} (role, name, email, password_hash, is_active)
     VALUES ('teacher', 'Prof T5', $1, 'hash', true) RETURNING id`,
    [`prof.t5.${suffix}@edutrack.local`]
  );
  const [teacher] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('teachers')} (user_id, username, type, subjects, hourly_rate, monthly_salary)
     VALUES ($1::uuid, $2, $3, ARRAY['Français']::text[], $4, $5) RETURNING id`,
    [user!.id, `prof_t5_${suffix}`, type, type === 'vacataire' ? 5000 : null, type === 'permanent' ? 300000 : null]
  );
  const [record] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('salary_records')} (teacher_id, period_month, hours_planned, hours_done, hourly_rate, total_fcfa, status)
     VALUES ($1::uuid, '2078-03-01', 10, 10, 5000, $2, 'pending') RETURNING id`,
    [teacher!.id, type === 'vacataire' ? 50000 : 300000]
  );
  return record!.id;
};

const paymentsOf = (recordId: string) =>
  queryTenant<{ count: number; hours: string | null }>(
    `SELECT COUNT(*)::int AS count, SUM(hours_paid)::text AS hours FROM ${tenantTable('salary_payments')} WHERE salary_record_id = $1::uuid`,
    [recordId]
  );

describe('F-T5-04 - clé anti-doublon des paiements de salaire', () => {
  it('vacataire : la même clé rejouée (y compris en parallèle) ne paie les heures qu\'une fois', async () => {
    const director = await getAuthHeaders('director');
    const recordId = await createSalaryRecord('vacataire');
    const requestId = randomUUID();
    const pay = (id: string) => request()
      .patch(`/api/v1/billing/salary/${recordId}/status`)
      .set(director)
      .send({ status: 'paid', hoursToPay: 2, notes: 'Audit T5', requestId: id });

    const first = await pay(requestId);
    expect(first.status).toBe(200);
    const replays = await Promise.all([pay(requestId), pay(requestId), pay(requestId)]);
    expect(replays.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(await paymentsOf(recordId)).toEqual([{ count: 1, hours: '2.00' }]);

    // Une nouvelle demande (autre clé) reste un nouveau paiement légitime.
    const second = await pay(randomUUID());
    expect(second.status).toBe(200);
    expect((await paymentsOf(recordId))[0]!.count).toBe(2);
  });

  it('permanent : rejouer la même clé répond 200 sans second paiement', async () => {
    const director = await getAuthHeaders('director');
    const recordId = await createSalaryRecord('permanent');
    const requestId = randomUUID();
    const pay = () => request()
      .patch(`/api/v1/billing/salary/${recordId}/status`)
      .set(director)
      .send({ status: 'paid', notes: 'Audit T5', requestId });

    expect((await pay()).status).toBe(200);
    expect((await pay()).status).toBe(200);
    expect((await paymentsOf(recordId))[0]!.count).toBe(1);
  });
});
