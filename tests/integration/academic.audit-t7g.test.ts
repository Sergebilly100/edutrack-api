/**
 * Audit T7g (archives/audit-prod/features/grades-report-cards-decisions.md).
 *
 * F-T7-31 : la décision de fin d'année d'un élève déjà réinscrit est figée, et
 * chaque changement de décision est historisé.
 * F-T7-30 (décision Serge) : pas de plafond sur les points spontanés, mais la
 * direction est prévenue au-delà de ±10, avec la note, le justificatif et un lien.
 */
import { describe, expect, it } from 'vitest';

import {
  TEST_SCHEMA_NAME, getAuthHeaders, getSeedContext, queryPublic, queryTenant, request, tenantTable,
} from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

// Année active en période de revue de fin d'année, élève inscrit (confirmé).
const createReviewYearStudent = async (suffix: string) => {
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
    [`t7g-${suffix}`, isoDate(-250), isoDate(40), isoDate(-10)]
  );
  const order = 50_000 + Math.floor(Math.random() * 10_000);
  const [level] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
    [`t7g-6e-${suffix}`, order]
  );
  const [nextLevel] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
    [`t7g-5e-${suffix}`, order + 1]
  );
  const [klass] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
     VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
    [`t7g-class-${suffix}`, level!.id, year!.id]
  );
  const [student] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
     VALUES ($1::uuid, 'Awa', 'Décision', $2) RETURNING id`,
    [klass!.id, `T7G-${suffix}`]
  );
  await queryTenant(
    // Inscrit depuis le début de l'année : il fait partie de toutes ses périodes.
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status, enrolled_at)
     VALUES ($1, $2, $3, 'new_registration', 'confirmed', $4::date)`,
    [student!.id, klass!.id, year!.id, isoDate(-250)]
  );
  return { yearId: year!.id, levelId: level!.id, nextLevelId: nextLevel!.id, studentId: student!.id, classId: klass!.id };
};

// Moyenne annuelle disponible : une période, une matière du niveau validée et une moyenne générale.
const seedAnnualAverage = async (context: { yearId: string; levelId: string; studentId: string; classId: string }, average = 12) => {
  const [period] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('grading_periods')} (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
     VALUES ($1::uuid, 'trimester', 1, 'T1 annuelle', $2, $3, $3) RETURNING id::text`,
    [context.yearId, isoDate(-240), isoDate(-20)]
  );
  const [subject] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('subjects')} (level_id, name, coefficient) VALUES ($1::uuid, 'Maths annuelle', 4) RETURNING id::text`,
    [context.levelId]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('student_period_averages')} (student_id, subject_id, grading_period_id, average)
     VALUES ($1::uuid, NULL, $2::uuid, $3)`,
    [context.studentId, period!.id, average]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('class_subject_completion')} (class_id, subject_id, grading_period_id, status, completed_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'completed', now())`,
    [context.classId, subject!.id, period!.id]
  );
};


const reEnrollNextYear = async (context: Awaited<ReturnType<typeof createReviewYearStudent>>, suffix: string) => {
  const [nextYear] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, status)
     VALUES ($1, $2, $3, 'draft') RETURNING id`,
    [`t7g-next-${suffix}`, isoDate(80), isoDate(380)]
  );
  const [nextClass] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
     VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
    [`t7g-next-class-${suffix}`, context.nextLevelId, nextYear!.id]
  );
  await queryTenant(
    `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
     VALUES ($1, $2, $3, 're_registration', 'pending_cashier')`,
    [context.studentId, nextClass!.id, nextYear!.id]
  );
};

describe('F-T7-31 - une décision ne change plus après la réinscription', () => {
  it('historise les changements puis fige la décision d\'un élève réinscrit', async () => {
    const suffix = `${Date.now()}`;
    const context = await createReviewYearStudent(suffix);
    const director = await getAuthHeaders('director');
    const decide = (body: object) => request().patch(`/api/v1/class-decisions/${context.studentId}`).set(director).send(body);

    // Pas de décision sans moyenne annuelle.
    const withoutAverage = await decide({ finalDecision: 'promoted', nextLevelId: context.nextLevelId });
    expect(withoutAverage.status).toBe(409);
    expect(withoutAverage.body.code).toBe('ANNUAL_AVERAGE_REQUIRED');
    await seedAnnualAverage(context);

    expect((await decide({ finalDecision: 'promoted', nextLevelId: context.nextLevelId })).status).toBe(200);
    expect((await decide({ finalDecision: 'repeat', nextLevelId: context.levelId })).status).toBe(200);

    const history = await queryTenant<{ previous_decision: string | null; new_decision: string }>(
      `SELECT previous_decision::text, new_decision::text FROM ${tenantTable('class_decision_history')}
       WHERE student_id = $1::uuid ORDER BY changed_at, previous_decision NULLS FIRST`,
      [context.studentId]
    );
    expect(history).toEqual([
      { previous_decision: null, new_decision: 'promoted' },
      { previous_decision: 'promoted', new_decision: 'repeat' },
    ]);

    // L'élève est réinscrit l'année suivante : la décision est figée.
    await decide({ finalDecision: 'promoted', nextLevelId: context.nextLevelId });
    await reEnrollNextYear(context, suffix);
    const locked = await decide({ finalDecision: 'repeat', nextLevelId: context.levelId });
    expect(locked.status).toBe(409);
    expect(locked.body.code).toBe('DECISION_LOCKED_BY_ENROLLMENT');
    const [decision] = await queryTenant<{ final_decision: string }>(
      `SELECT final_decision::text FROM ${tenantTable('class_decisions')} WHERE student_id = $1::uuid`,
      [context.studentId]
    );
    expect(decision!.final_decision).toBe('promoted');
  });
});

describe('F-T7-30 - un point spontané supérieur à ±10 est signalé à la direction', () => {
  it('crée une alerte avec la note, le justificatif et le lien vers l\'évaluation', async () => {
    const context = getSeedContext();
    const [schedule] = await queryTenant<{ class_id: string; teacher_id: string }>(
      `SELECT class_id, teacher_id FROM ${tenantTable('schedules')} WHERE id = $1::uuid`, [context.scheduleId]
    );
    const suffix = `${Date.now()}`;
    const reviewContext = await createReviewYearStudent(`sp${suffix}`);
    await queryTenant(`UPDATE ${tenantTable('classes')} SET school_year_id = $1::uuid WHERE id = $2::uuid`,
      [reviewContext.yearId, schedule!.class_id]);
    const [subject] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('subjects')} (level_id, name, coefficient) VALUES ($1::uuid, $2, 1) RETURNING id`,
      [reviewContext.levelId, `Maths T7g ${suffix}`]
    );
    const [period] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('grading_periods')} (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
       VALUES ($1::uuid, 'trimester', 1, $2, $3, $4, $4) RETURNING id`,
      [reviewContext.yearId, `T7g ${suffix}`, isoDate(-250), isoDate(40)]
    );
    const [student] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
       VALUES ($1::uuid, 'Koffi', 'Bonus', $2) RETURNING id`,
      [schedule!.class_id, `T7G-SP-${suffix}`]
    );
    // Bonus / malus (migration 0110) : seuls les points ajoutés ou retirés alertent la direction.
    const [evaluation] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('grade_adjustments')}
         (student_id, class_id, subject_id, grading_period_id, teacher_id, lesson_slot_id, given_on, points, reason)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid, $7::date, 15, 'Exposé remarquable')
       RETURNING id`,
      [student!.id, schedule!.class_id, subject!.id, period!.id, schedule!.teacher_id, context.scheduleId, isoDate(-1)]
    );

    // Le recalcul des actions lit la configuration de l'école dans public.tenants.
    await queryPublic(
      `INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
       VALUES ('Audit T7g', $1, $2, 'pro', 'active', 200, true)
       ON CONFLICT (schema_name) DO UPDATE SET updated_at = NOW()`,
      [`audit-t7g-${suffix}`, TEST_SCHEMA_NAME]
    );
    const director = await getAuthHeaders('director');
    const response = await request().get('/api/v1/dashboard/action-items').set(director);
    expect(response.status).toBe(200);
    const alert = response.body.items.find((item: { type: string; referenceId: string }) =>
      item.type === 'spontaneous_grade_high' && item.referenceId === evaluation!.id);
    expect(alert).toBeDefined();
    expect(alert.message).toContain('+15 points');
    expect(alert.message).toContain('Exposé remarquable');
    expect(alert.href).toContain('/academic/evaluations?view=spontaneous');
    expect(alert.href).toContain(`class=${schedule!.class_id}`);
  });
});
