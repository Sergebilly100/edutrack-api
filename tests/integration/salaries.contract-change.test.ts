/**
 * Changement de contrat (vacataire ↔ permanent) : une fiche de salaire garde le contrat de SON mois.
 *
 * Bug constaté (nov. 2026) : le recalcul lisait le contrat actuel du professeur ; un permanent payé
 * 180 000 FCFA devenu vacataire voyait la fiche de ce mois repasser à 0 au recalcul suivant.
 */
import { describe, expect, it } from 'vitest';

import { TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryTenant, request, tenantTable } from './setup.js';

const recompute = async (teacherId: string, month: string) => {
  const { Client } = await import('pg');
  const { drizzle } = await import('drizzle-orm/node-postgres');
  const { recomputeSalaryRecords } = await import('../../src/shared/salary/salary-recompute.js');
  const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
  await client.connect();
  try {
    await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
    await recomputeSalaryRecords(drizzle(client) as never, { monthStart: `${month}-01`, monthEnd: `${month}-28`, teacherId });
  } finally {
    await client.end();
  }
};

const readRecord = async (id: string) => {
  const [row] = await queryTenant<{ total_fcfa: number; status: string; contract_type: string | null }>(
    `SELECT total_fcfa, status::text, contract_type::text FROM ${tenantTable('salary_records')} WHERE id = $1::uuid`,
    [id]
  );
  return row!;
};

const resetTeacher = async () => {
  const { teacherId } = getSeedContext();
  await queryTenant(`DELETE FROM ${tenantTable('salary_records')} WHERE teacher_id = $1::uuid`, [teacherId]);
  await queryTenant(`UPDATE ${tenantTable('teachers')} SET type = 'vacataire', hourly_rate = 5000, monthly_salary = NULL WHERE id = $1::uuid`, [teacherId]);
};

describe('changement de contrat : la fiche garde le contrat de son mois', () => {
  it('permanent payé devenu vacataire : le recalcul du mois passé garde le salaire fixe', async () => {
    const { teacherId } = getSeedContext();
    const director = await getAuthHeaders('director');
    await resetTeacher();
    try {
      await queryTenant(`UPDATE ${tenantTable('teachers')} SET type = 'permanent', monthly_salary = 180000 WHERE id = $1::uuid`, [teacherId]);
      const [record] = await queryTenant<{ id: string }>(
        `INSERT INTO ${tenantTable('salary_records')}
           (teacher_id, period_month, hours_planned, hours_done, hourly_rate, total_fcfa, status, paid_at, contract_type)
         VALUES ($1::uuid, '2023-06-01', 20, 20, 0, 180000, 'paid', NOW(), 'permanent') RETURNING id`,
        [teacherId]
      );

      const changed = await request().put(`/api/v1/teachers/${teacherId}`).set(director).send({ type: 'vacataire', hourly_rate: 5000 });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);

      await recompute(teacherId, '2023-06');
      const after = await readRecord(record!.id);
      expect(after.total_fcfa).toBe(180000);
      expect(after.status).toBe('paid');
      expect(after.contract_type).toBe('permanent');

      // Le détail du mois passé reste présenté comme celui d'un permanent.
      const details = await request().get(`/api/v1/billing/salary/${teacherId}?month=2023-06`).set(director);
      expect(details.status, JSON.stringify(details.body)).toBe(200);
      expect(details.body.teacher.type).toBe('permanent');
    } finally {
      await resetTeacher();
    }
  });

  it('fiche sans aucun paiement : elle suit le nouveau contrat du professeur', async () => {
    const { teacherId } = getSeedContext();
    await resetTeacher();
    try {
      const [record] = await queryTenant<{ id: string }>(
        `INSERT INTO ${tenantTable('salary_records')}
           (teacher_id, period_month, hours_planned, hours_done, hourly_rate, total_fcfa, status, contract_type)
         VALUES ($1::uuid, '2023-07-01', 0, 0, 5000, 0, 'nothing_to_pay', 'vacataire') RETURNING id`,
        [teacherId]
      );
      const changed = await request().put(`/api/v1/teachers/${teacherId}`).set(await getAuthHeaders('director'))
        .send({ type: 'permanent', monthly_salary: 200000 });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      expect((await readRecord(record!.id)).contract_type).toBe('permanent');
    } finally {
      await resetTeacher();
    }
  });

  it('fiche sans contrat mémorisé (ancien enregistrement) : repli sur le contrat actuel', async () => {
    const { teacherId } = getSeedContext();
    await resetTeacher();
    try {
      await queryTenant(`UPDATE ${tenantTable('teachers')} SET type = 'permanent', monthly_salary = 150000 WHERE id = $1::uuid`, [teacherId]);
      const [record] = await queryTenant<{ id: string }>(
        `INSERT INTO ${tenantTable('salary_records')}
           (teacher_id, period_month, hours_planned, hours_done, hourly_rate, total_fcfa, status, paid_at)
         VALUES ($1::uuid, '2023-08-01', 20, 20, 0, 150000, 'paid', NOW()) RETURNING id`,
        [teacherId]
      );
      await recompute(teacherId, '2023-08');
      expect((await readRecord(record!.id)).total_fcfa).toBe(150000);
    } finally {
      await resetTeacher();
    }
  });
});
