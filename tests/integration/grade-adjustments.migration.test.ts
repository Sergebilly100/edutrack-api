/**
 * Migration 0110 (notes spontanées, décision de Serge, nov. 2026) : reprise des notes spontanées V1
 * « Note spontanée +2 / -1 », stockées comme des évaluations avec le signe dans le libellé.
 *   - matière déjà validée (ou bulletins générés) : ancien calcul conservé (applies_to = 'average') ;
 *   - sinon : bonus / malus en attente d'un devoir, à rattacher par le professeur.
 */
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { applyTenantMigrations, loadMigrationFiles } from '../../src/shared/database/migration-runner.js';
import { TEST_SCHEMA_NAME, getSeedContext, queryTenant, tenantTable } from './setup.js';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL_TEST!, max: 2 });
afterAll(async () => { await pool.end(); });

const replayMigration0110 = async () => {
  const files = (await loadMigrationFiles()).filter((file) => file.name === '0110_grade_adjustments.sql');
  expect(files).toHaveLength(1);
  const client = await pool.connect();
  try {
    await applyTenantMigrations(client, TEST_SCHEMA_NAME, { files, reapply: true });
  } finally {
    client.release();
  }
};

describe('migration 0110 : reprise des notes spontanées V1', () => {
  it('conserve l’ancien calcul si la matière est validée, sinon met le bonus en attente', async () => {
    const context = getSeedContext();
    const [schedule] = await queryTenant<{ class_id: string; teacher_id: string }>(
      `SELECT s.class_id, s.teacher_id FROM ${tenantTable('schedules')} s WHERE s.id = $1::uuid`, [context.scheduleId]
    );
    const suffix = `${Date.now()}`;
    const [level] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
      [`Mig0110 ${suffix}`, 70_000 + Math.floor(Math.random() * 10_000)]
    );
    const [validatedSubject, openSubject] = await Promise.all(['Validée', 'Ouverte'].map(async (name) => (await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('subjects')} (level_id, name, coefficient) VALUES ($1::uuid, $2, 1) RETURNING id`,
      [level!.id, `Mig0110 ${name} ${suffix}`]
    ))[0]!.id));
    // Année historique dédiée : la période du test ne croise aucune période du harnais.
    const [year] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
       VALUES ($1, '2019-09-01', '2020-06-30', '2020-06-01', 'closed') RETURNING id`,
      [`mig0110-${suffix}`.slice(0, 25)]
    );
    const [period] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('grading_periods')} (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
       VALUES ($1::uuid, 'trimester', 2, $2, '2020-01-01', '2020-03-01', '2020-03-31') RETURNING id`,
      [year!.id, `Mig0110 ${suffix}`]
    );
    const [student] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
       VALUES ($1::uuid, 'Ama', 'Migration', $2) RETURNING id`,
      [schedule!.class_id, `MIG0110-${suffix}`]
    );
    await queryTenant(
      `INSERT INTO ${tenantTable('class_subject_completion')} (class_id, subject_id, grading_period_id, status)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'completed')`,
      [schedule!.class_id, validatedSubject, period!.id]
    );
    const legacy = async (subjectId: string, label: string, score: number, comment: string | null) => {
      const [evaluation] = await queryTenant<{ id: string }>(
        `INSERT INTO ${tenantTable('evaluations')} (subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label, evaluation_date)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'spontaneous', 1, $5, '2020-02-10') RETURNING id`,
        [subjectId, schedule!.class_id, period!.id, schedule!.teacher_id, label]
      );
      await queryTenant(
        `INSERT INTO ${tenantTable('evaluation_grades')} (evaluation_id, student_id, score, max_score, comment)
         VALUES ($1::uuid, $2::uuid, $3, 20, $4)`,
        [evaluation!.id, student!.id, score, comment]
      );
      return evaluation!.id;
    };
    const validatedBonus = await legacy(validatedSubject, 'Note spontanée +2', 2, 'Participation');
    const openMalus = await legacy(openSubject, 'Note spontanée -1', 1, null);
    // Une note spontanée « sur 20 » (nouveau modèle) ne doit jamais être reprise.
    const scoreNote = await legacy(openSubject, 'Note spontanée', 14, 'Exposé');

    await replayMigration0110();
    await replayMigration0110();

    const adjustments = await queryTenant<{ id: string; points: string; reason: string; applies_to: string; evaluation_id: string | null; given_on: string }>(
      `SELECT id::text, points::text, reason, applies_to, evaluation_id::text, given_on::text
       FROM ${tenantTable('grade_adjustments')} WHERE student_id = $1::uuid ORDER BY points DESC`,
      [student!.id]
    );
    expect(adjustments).toEqual([
      { id: validatedBonus, points: '2.000', reason: 'Participation', applies_to: 'average', evaluation_id: null, given_on: '2020-02-10' },
      { id: openMalus, points: '-1.000', reason: 'Note spontanée', applies_to: 'evaluation', evaluation_id: null, given_on: '2020-02-10' },
    ]);
    const remaining = await queryTenant<{ id: string }>(
      `SELECT id::text FROM ${tenantTable('evaluations')} WHERE id IN ($1::uuid, $2::uuid, $3::uuid)`,
      [validatedBonus, openMalus, scoreNote]
    );
    expect(remaining.map((row) => row.id)).toEqual([scoreNote]);
  });
});
