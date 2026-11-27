/**
 * Audit n°2 - Fix-Lot 7 (performance et robustesse) :
 * - historique de présence : période plafonnée (F2-U8-04) ;
 * - identifiants mal formés : 400 et non 500 (F2-U8-16) ;
 * - snapshot financier d'un seul élève : mêmes chiffres que le calcul de toute l'année, filtré dans le SQL (F2-U2-06) ;
 * - journal de caisse en PDF : plafond de lignes (F2-U7-01).
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { FinancialCacheRepository } from '../../src/modules/finance/financial-cache.repository.js';
import { FinanceService } from '../../src/modules/finance/finance.service.js';
import { getAuthHeaders, queryTenant, request, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

describe('F2-U8-04 : période de l\'historique de présence plafonnée', () => {
  it('refuse plus de 92 jours (400) et accepte une période courte', async () => {
    const headers = await getAuthHeaders('director');
    const tooLong = await request().get('/api/v1/attendance/history/detail').query({ from: '2026-01-01', to: '2026-12-31' }).set(headers);
    expect(tooLong.status, JSON.stringify(tooLong.body)).toBe(400);
    const ok = await request().get('/api/v1/attendance/history/detail').query({ from: '2026-11-01', to: '2026-11-30' }).set(headers);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });
});

describe('F2-U8-16 : identifiant mal formé = 400', () => {
  it('GET /students/x/dossier répond 400', async () => {
    const headers = await getAuthHeaders('director');
    const response = await request().get('/api/v1/students/x/dossier').set(headers);
    expect(response.status, JSON.stringify(response.body)).toBe(400);
  });
});

describe('F2-U2-06 : snapshot financier ciblé', () => {
  it('un élève = la même ligne que dans le calcul de toute l\'année', async () => {
    const [year] = await queryTenant<{ id: string }>(`SELECT id::text FROM ${tenantTable('school_years')} WHERE status = 'active' LIMIT 1`);
    const [student] = await queryTenant<{ student_id: string }>(
      `SELECT e.student_id::text FROM ${tenantTable('enrollments')} e WHERE e.school_year_id = $1::uuid AND e.status = 'confirmed' LIMIT 1`, [year?.id ?? null]
    );
    if (!year || !student) return; // base de test sans élève confirmé : rien à comparer
    const client = new Client({ connectionString: process.env.DATABASE_URL, options: `-c search_path=${TEST_SCHEMA_NAME},public` });
    await client.connect();
    try {
      const repository = new FinancialCacheRepository(drizzle(client) as never);
      const all = await repository.listStudentFinancialSnapshots(year.id);
      const single = await repository.listStudentFinancialSnapshotSingle(student.student_id, year.id);
      expect(single).toEqual(all.filter((row) => row.studentId === student.student_id));
      expect(single.length).toBeLessThanOrEqual(1);
    } finally {
      await client.end();
    }
  });
});

describe('F2-U7-01 : journal de caisse en PDF plafonné', () => {
  it('refuse (422) au-delà de 5 000 lignes, accepte en dessous', async () => {
    const make = (total: number) => new FinanceService({ getCashJournalSummary: vi.fn().mockResolvedValue({ total }) } as never);
    await expect(make(5_001).assertCashJournalPdfSize({} as never)).rejects.toMatchObject({ statusCode: 422, code: 'CASH_JOURNAL_TOO_LARGE' });
    await expect(make(5_000).assertCashJournalPdfSize({} as never)).resolves.toBeUndefined();
  });
});
