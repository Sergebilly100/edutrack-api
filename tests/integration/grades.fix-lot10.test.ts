/**
 * Audit lot 10, F-T7-32 (décision de Serge : garder l'existant) : le barème est porté par
 * l'évaluation. La première note fixe le barème ; une note sur un autre barème est refusée.
 * Les évaluations historiques mixtes (`mixed_scale`) restent telles quelles.
 */
import { randomBytes } from 'node:crypto';

import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';

import { AcademicGradingRepository } from '../../src/modules/academic/academic-grading.repository.js';
import { TEST_SCHEMA_NAME, getSeedContext, queryTenant, tenantTable } from './setup.js';

const tag = randomBytes(3).toString('hex');
let subjectId = '';
let classId = '';
let periodId = '';
const studentIds: string[] = [];

const newEvaluation = async (mixed = false): Promise<string> => {
  const [row] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('evaluations')} (subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label${mixed ? ', mixed_scale' : ''})
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'scheduled', 1, $5${mixed ? ', true' : ''}) RETURNING id::text`,
    [subjectId, classId, periodId, getSeedContext().teacherId, `L10 ${tag}`]
  );
  return row!.id;
};

const withRepository = async <T>(run: (repository: AcademicGradingRepository) => Promise<T>): Promise<T> => {
  const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
  await client.connect();
  try {
    await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
    return await run(new AcademicGradingRepository(drizzle(client) as never));
  } finally {
    await client.end();
  }
};

const grade = (evaluationId: string, studentId: string, score: number, maxScore: number) =>
  queryTenant(
    `INSERT INTO ${tenantTable('evaluation_grades')} (evaluation_id, student_id, score, max_score) VALUES ($1::uuid, $2::uuid, $3, $4)`,
    [evaluationId, studentId, score, maxScore]
  );

beforeAll(async () => {
  const [klass] = await queryTenant<{ id: string; level_id: string | null; school_year_id: string | null }>(
    `SELECT c.id::text, c.level_id::text, c.school_year_id::text
       FROM ${tenantTable('schedules')} s JOIN ${tenantTable('classes')} c ON c.id = s.class_id
      WHERE s.id = $1::uuid`,
    [getSeedContext().scheduleId]
  );
  classId = klass!.id;
  let levelId = klass!.level_id;
  if (!levelId) {
    levelId = (await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, 92, false) RETURNING id::text`,
      [`Niveau ${tag}`]
    ))[0]!.id;
  }
  const schoolYearId = klass!.school_year_id ?? (await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, status)
     VALUES ($1, '2090-09-01', '2091-06-30', 'draft') RETURNING id::text`,
    [`Année ${tag}`]
  ))[0]!.id;
  subjectId = (await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('subjects')} (level_id, name, coefficient) VALUES ($1::uuid, $2, 1) RETURNING id::text`,
    [levelId, `Barème ${tag}`]
  ))[0]!.id;
  periodId = (await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('grading_periods')} (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
     VALUES ($1::uuid, 'trimester', 90, $2, '2090-09-01', '2090-11-15', '2090-12-15') RETURNING id::text`,
    [schoolYearId, `T barème ${tag}`]
  ))[0]!.id;
  for (const index of [1, 2]) {
    studentIds.push((await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule) VALUES ($1::uuid, 'Barème', $2, $3) RETURNING id::text`,
      [classId, `L10-${index}`, `L10-${tag}-${index}`]
    ))[0]!.id);
  }
});

describe('F-T7-32 : barème porté par l’évaluation', () => {
  it('la première note fixe le barème ; une note sur un autre barème est refusée', async () => {
    const evaluationId = await newEvaluation();
    const results = await withRepository(async (repository) => [
      await repository.lockEvaluationScale(evaluationId, studentIds[0]!, 20),
    ]);
    expect(results[0]).toEqual({ ok: true, maxScore: 20 });
    await grade(evaluationId, studentIds[0]!, 15, 20);
    const mismatch = await withRepository((repository) => repository.lockEvaluationScale(evaluationId, studentIds[1]!, 10));
    expect(mismatch).toEqual({ ok: false, maxScore: 20 });
    const same = await withRepository((repository) => repository.lockEvaluationScale(evaluationId, studentIds[1]!, 20));
    expect(same).toEqual({ ok: true, maxScore: 20 });
  });

  it('la seule note de l’évaluation peut encore changer de barème', async () => {
    const evaluationId = await newEvaluation();
    await withRepository((repository) => repository.lockEvaluationScale(evaluationId, studentIds[0]!, 20));
    await grade(evaluationId, studentIds[0]!, 15, 20);
    const changed = await withRepository((repository) => repository.lockEvaluationScale(evaluationId, studentIds[0]!, 10));
    expect(changed).toEqual({ ok: true, maxScore: 10 });
  });

  it('une évaluation historique mixte accepte toujours toute note (aucune réécriture)', async () => {
    const evaluationId = await newEvaluation(true);
    await grade(evaluationId, studentIds[0]!, 7, 10);
    await grade(evaluationId, studentIds[1]!, 14, 20);
    const result = await withRepository((repository) => repository.lockEvaluationScale(evaluationId, studentIds[1]!, 20));
    expect(result).toEqual({ ok: true, maxScore: null });
    const [evaluation] = await queryTenant<{ max_score: string | null }>(
      `SELECT max_score::text FROM ${tenantTable('evaluations')} WHERE id = $1::uuid`, [evaluationId]
    );
    expect(evaluation!.max_score).toBeNull();
  });

  it('la migration 0108 fixe le barème des évaluations homogènes et marque les mixtes', async () => {
    const homogeneous = await newEvaluation();
    await grade(homogeneous, studentIds[0]!, 8, 10);
    await grade(homogeneous, studentIds[1]!, 9, 10);
    const mixed = await newEvaluation();
    await grade(mixed, studentIds[0]!, 8, 10);
    await grade(mixed, studentIds[1]!, 18, 20);
    await queryTenant(`UPDATE ${tenantTable('evaluations')} SET max_score = NULL, mixed_scale = false WHERE id IN ($1::uuid, $2::uuid)`, [homogeneous, mixed]);
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync(new URL('../../src/shared/database/migrations/0108_evaluation_max_score.sql', import.meta.url), 'utf8')
      .replace(/"tenant"/g, `"${TEST_SCHEMA_NAME}"`);
    await queryTenant(sql);
    await queryTenant(sql); // idempotente
    const rows = await queryTenant<{ id: string; max_score: string | null; mixed_scale: boolean }>(
      `SELECT id::text, max_score::text, mixed_scale FROM ${tenantTable('evaluations')} WHERE id IN ($1::uuid, $2::uuid)`, [homogeneous, mixed]
    );
    expect(rows.find((row) => row.id === homogeneous)).toMatchObject({ max_score: '10.000', mixed_scale: false });
    expect(rows.find((row) => row.id === mixed)).toMatchObject({ max_score: null, mixed_scale: true });
    const grades = await queryTenant<{ max_score: string }>(
      `SELECT max_score::text FROM ${tenantTable('evaluation_grades')} WHERE evaluation_id = $1::uuid ORDER BY max_score`, [mixed]
    );
    expect(grades.map((row) => row.max_score)).toEqual(['10.000', '20.000']);
  });
});
