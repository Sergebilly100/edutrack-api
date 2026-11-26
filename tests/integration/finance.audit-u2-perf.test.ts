/**
 * Audit n°2 - U2 : mesure (pas un test de non-régression) du coût d'un encaissement quand l'école grossit.
 * Hypothèse F2-U2-06 : chaque paiement recalcule le cache financier de TOUTE l'année (recalcStudent filtre
 * après avoir calculé tous les élèves), dans la transaction qui tient le verrou de l'élève.
 *
 * Exécution : AUDIT_U2_PERF=1 npx vitest run --project=integration tests/integration/finance.audit-u2-perf.test.ts
 * (les tailles se règlent par AUDIT_U2_SIZES="300,1500,3000"). Sans AUDIT_U2_PERF, le fichier est ignoré.
 */
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';

import { withTenantSchema } from '../../src/shared/database/db.js';
import { buildFinanceService } from '../../src/modules/finance/finance.service.js';
import { getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable, TEST_SCHEMA_NAME } from './setup.js';

const enabled = process.env.AUDIT_U2_PERF === '1';
const sizes = (process.env.AUDIT_U2_SIZES ?? '300,1500,3000').split(',').map((value) => Number(value.trim()));
const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};
const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

describe.skipIf(!enabled)('F2-U2-06 - coût d\'un encaissement selon la taille de l\'école', () => {
  it('mesure POST /payments et POST /tuition/overrides à N élèves', async () => {
    await queryPublic(`INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
      VALUES ('U2 perf', $1, $2, 'pro', 'active', 50, true) ON CONFLICT (schema_name) DO NOTHING`,
    [TEST_SCHEMA_NAME.replaceAll('_', '-'), TEST_SCHEMA_NAME]);
    const headers = await getAuthHeaders('director');
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
    const stamp = Date.now();
    const [year] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
       VALUES ($1, $2, $3, $4, 'active') RETURNING id`, [`u2p-${stamp}`, isoDate(-90), isoDate(270), isoDate(180)]);
    const [level] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
      [`u2p-level-${stamp}`, 60_000 + Math.floor(Math.random() * 1000)]);
    const [klass] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active) VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
      [`u2p-class-${stamp}`, level!.id, year!.id]);
    expect((await request().put(`/api/v1/tuition-plans/levels/${level!.id}`).set(headers).send({
      totalAmount: 1_000_000, schoolYearId: year!.id, currency: 'FCFA', registrationAmount: 0,
      scheduleSteps: [{ dueDate: isoDate(-1), cumulativeAmountExpected: 300_000 }, { dueDate: isoDate(60), cumulativeAmountExpected: 1_000_000 }],
    })).status).toBe(200);

    let seeded = 0;
    const lines: string[] = [];
    for (const [sizeIndex, target] of sizes.entries()) {
      const missing = target - seeded;
      await queryTenant(
        `WITH created AS (
           INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
           SELECT $1::uuid, 'Perf', 'Eleve' || n, 'U2P-' || $3 || '-' || n FROM generate_series($4::int + 1, $4::int + $5::int) AS n
           RETURNING id)
         INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
         SELECT id, $1::uuid, $2::uuid, 'new_registration', 'confirmed' FROM created`,
        [klass!.id, year!.id, String(stamp), seeded, missing]);
      seeded = target;
      const students = await queryTenant<{ id: string }>(
        `SELECT id::text FROM ${tenantTable('students')} WHERE matricule LIKE $1 ORDER BY matricule LIMIT 12`, [`U2P-${stamp}-%`]);
      // Premier appel (cache froid du plan) écarté.
      const durations: number[] = [];
      for (const [index, student] of students.entries()) {
        const started = performance.now();
        const response = await request().post('/api/v1/payments').set(headers).send({
          studentId: student.id, schoolYearId: year!.id, amount: 10_000 + index, method: 'cash',
        });
        const elapsed = performance.now() - started;
        expect(response.status, JSON.stringify(response.body)).toBe(201);
        if (index > 0) durations.push(elapsed);
      }
      const overrideStudent = students.at(-1 - sizeIndex)!;
      const startedOverride = performance.now();
      const override = await request().post('/api/v1/tuition/overrides').set(headers).send({
        studentId: overrideStudent.id, schoolYearId: year!.id, discountAmount: 50_000, reason: 'mesure U2',
      });
      const overrideMs = performance.now() - startedOverride;
      if (override.status !== 201) {
        // Diagnostic : rejouer l'appel de service pour lire l'exception masquée par le 500 générique.
        try {
          await withTenantSchema(TEST_SCHEMA_NAME, (db) => buildFinanceService(db).grantTuitionOverride({
            studentId: overrideStudent.id, schoolYearId: year!.id, discountAmount: 50_000, reason: 'diag U2',
            grantedByUserId: getSeedContext().directorUserId, actorRole: 'director',
          }));
        } catch (error) { console.log('[U2-PERF-DIAG]', (error as Error).message, (error as Error).stack?.split('\n').slice(0, 8).join('\n')); }
      }
      expect(override.status, JSON.stringify(override.body)).toBe(201);
      lines.push(`N=${target} POST /payments médiane ${median(durations).toFixed(0)} ms (max ${Math.max(...durations).toFixed(0)}) ; POST /tuition/overrides ${overrideMs.toFixed(0)} ms`);
    }
    // Import de paiements : 200 lignes, 200 élèves distincts (les 12 premiers déjà payés, écartés par le reste dû).
    const importRows = Number(process.env.AUDIT_U2_IMPORT_ROWS ?? 200);
    const importStudents = await queryTenant<{ matricule: string }>(
      `SELECT matricule FROM ${tenantTable('students')} WHERE matricule LIKE $1 ORDER BY matricule OFFSET 20 LIMIT $2`, [`U2P-${stamp}-%`, importRows]);
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Caisse');
    sheet.addRow(['Code élève', 'Somme', 'Jour', 'Réf', 'Canal']);
    importStudents.forEach((student, index) => sheet.addRow([student.matricule, 20_000, isoDate(-2), `U2P-REF-${stamp}-${index}`, 'Caisse']));
    const file = Buffer.from(await workbook.xlsx.writeBuffer());
    await request().put('/api/v1/payment-import/profile').set(headers).send({
      label: 'U2 perf',
      fields: [
        { sourceColumnLabel: 'Code élève', targetField: 'matricule', translations: [] },
        { sourceColumnLabel: 'Somme', targetField: 'montant', translations: [] },
        { sourceColumnLabel: 'Jour', targetField: 'date', translations: [] },
        { sourceColumnLabel: 'Réf', targetField: 'reference', translations: [] },
        { sourceColumnLabel: 'Canal', targetField: 'method', translations: [{ sourceValue: 'Caisse', targetValue: 'cash' }] },
      ],
    });
    // Un encaisseur concurrent : latence d'un POST /payments pendant l'import (verrou du compteur de reçus du jour).
    const cashierStudent = (await queryTenant<{ id: string }>(`SELECT id::text FROM ${tenantTable('students')} WHERE matricule LIKE $1 ORDER BY matricule LIMIT 1 OFFSET 15`, [`U2P-${stamp}-%`]))[0]!;
    const importStarted = performance.now();
    const importPromise = request().post('/api/v1/payment-import/confirm').set(headers).attach('file', file, 'perf.xlsx');
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const cashierStarted = performance.now();
    const concurrent = await request().post('/api/v1/payments').set(headers).send({
      studentId: cashierStudent.id, schoolYearId: year!.id, amount: 5_000, method: 'cash',
    });
    const cashierMs = performance.now() - cashierStarted;
    const imported = await importPromise;
    const importMs = performance.now() - importStarted;
    lines.push(`Import ${importRows} lignes à N=${seeded} : ${importMs.toFixed(0)} ms (HTTP ${imported.status}, créés ${imported.body?.createdCount}) ; POST /payments concurrent ${cashierMs.toFixed(0)} ms (HTTP ${concurrent.status})`);
    // eslint-disable-next-line no-console
    console.log(`\n[U2-PERF]\n${lines.join('\n')}\n`);
    // Nettoyage : les élèves de mesure n'ont pas de valeur pour d'autres tests.
    await queryTenant(`DELETE FROM ${tenantTable('student_tuition_overrides')} WHERE student_id IN (SELECT id FROM ${tenantTable('students')} WHERE matricule LIKE $1)`, [`U2P-${stamp}-%`]);
  }, 600_000);
});
