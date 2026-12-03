import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { TenantDb } from '../../src/shared/database/db.js';
import { loadDemoMigrations } from '../../src/shared/database/demo/demo-migrations.js';
import { DemoRepository } from '../../src/shared/database/demo/demo.repository.js';
import { ReportCardsRepository } from '../../src/modules/report-cards/report-cards.repository.js';
import { ReportCardsService } from '../../src/modules/report-cards/report-cards.service.js';
import { ConductRepository } from '../../src/modules/conduct/conduct.repository.js';
import { AcademicGradingRepository } from '../../src/modules/academic/academic-grading.repository.js';
import { AcademicGradingService } from '../../src/modules/academic/academic-grading.service.js';

/**
 * Retour de Serge (nov. 2026) : un élève inscrit après la fin d'une période ne doit rien devoir sur cette
 * période (notes, conduite, bulletin), une matière sans évaluation ne doit pas bloquer la classe, et une
 * réclamation ne doit pas faire repasser la période entière « en cours ».
 */
const withTenant = async (work: (tx: TenantDb, ids: Record<string, string>) => Promise<void>) => {
  const schema = `school_demo_pm_${randomBytes(4).toString('hex')}`;
  const statements = await loadDemoMigrations(schema);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL_TEST, max: 1 });
  try {
    await expect(drizzle(pool).transaction(async (transaction) => {
      const tx = transaction as unknown as TenantDb;
      await new DemoRepository(tx).migrate(schema, statements);
      const one = async (query: ReturnType<typeof sql>) => (await transaction.execute<{ id: string }>(query)).rows[0]!.id;
      const ids: Record<string, string> = {};
      ids.director = await one(sql`INSERT INTO users (role, name, password_hash) VALUES ('director', 'Direction', 'test') RETURNING id::text`);
      ids.teacherUser = await one(sql`INSERT INTO users (role, name, password_hash) VALUES ('teacher', 'KONÉ Awa', 'test') RETURNING id::text`);
      ids.teacher = await one(sql`INSERT INTO teachers (user_id, username, type) VALUES (${ids.teacherUser}::uuid, 'prof-pm', 'permanent') RETURNING id::text`);
      ids.year = await one(sql`INSERT INTO school_years (label, start_date, end_date, end_of_year_review_start_date, status)
        VALUES ('Membership test', '2026-03-01', '2026-12-31', '2026-12-01', 'active') RETURNING id::text`);
      ids.level = await one(sql`INSERT INTO levels (name, order_index) VALUES ('6e PM', 1) RETURNING id::text`);
      ids.klass = await one(sql`INSERT INTO classes (name, level_id, school_year_id) VALUES ('6e A', ${ids.level}::uuid, ${ids.year}::uuid) RETURNING id::text`);
      ids.english = await one(sql`INSERT INTO subjects (level_id, name, coefficient) VALUES (${ids.level}::uuid, 'Anglais', 2) RETURNING id::text`);
      ids.maths = await one(sql`INSERT INTO subjects (level_id, name, coefficient) VALUES (${ids.level}::uuid, 'Mathématiques', 4) RETURNING id::text`);
      // T1 est terminée depuis longtemps ; T2 couvre aujourd'hui (la date d'inscription du nouvel élève est « maintenant »).
      ids.t1 = await one(sql`INSERT INTO grading_periods (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
        VALUES (${ids.year}::uuid, 'trimester', 1, 'Trimestre 1', '2026-03-01', '2026-05-01', '2026-05-31') RETURNING id::text`);
      ids.t2 = await one(sql`INSERT INTO grading_periods (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
        VALUES (${ids.year}::uuid, 'trimester', 2, 'Trimestre 2', '2026-06-01', '2099-01-01', '2099-02-01') RETURNING id::text`);
      for (const subject of [ids.english, ids.maths]) {
        await tx.execute(sql`INSERT INTO teacher_subject_assignments (teacher_id, subject_id, class_id)
          VALUES (${ids.teacher}::uuid, ${subject}::uuid, ${ids.klass}::uuid)`);
      }
      // A : là depuis le début. B : inscrit après la fin du Trimestre 1.
      ids.studentA = await one(sql`INSERT INTO students (first_name, last_name) VALUES ('Awa', 'Ancien') RETURNING id::text`);
      ids.studentB = await one(sql`INSERT INTO students (first_name, last_name) VALUES ('Serge', 'Nouveau') RETURNING id::text`);
      await tx.execute(sql`INSERT INTO enrollments (student_id, class_id, school_year_id, type, status, enrolled_at)
        VALUES (${ids.studentA}::uuid, ${ids.klass}::uuid, ${ids.year}::uuid, 'new_registration', 'confirmed', '2026-03-02T08:00:00Z')`);
      await tx.execute(sql`INSERT INTO enrollments (student_id, class_id, school_year_id, type, status, enrolled_at)
        VALUES (${ids.studentB}::uuid, ${ids.klass}::uuid, ${ids.year}::uuid, 'new_registration', 'confirmed', '2026-08-15T08:00:00Z')`);
      await work(tx, ids);
      throw new Error('ROLLBACK_PM_TEST');
    }).catch((error: unknown) => {
      if (error instanceof Error && error.message === 'ROLLBACK_PM_TEST') throw error;
      if (error instanceof Error && 'cause' in error && error.cause) throw error.cause;
      throw error;
    })).rejects.toThrow('ROLLBACK_PM_TEST');
  } finally {
    await pool.end();
  }
};

describe('élève absent d’une période passée', () => {
  it('ne figure ni dans l’effectif, ni dans la conduite, ni dans les notes attendues de la période terminée', async () => {
    await withTenant(async (tx, ids) => {
      const cards = new ReportCardsRepository(tx);
      expect((await cards.listClassStudents(ids.klass)).map((student) => student.id).sort()).toEqual([ids.studentA, ids.studentB].sort());
      expect((await cards.listClassStudents(ids.klass, ids.t1)).map((student) => student.id)).toEqual([ids.studentA]);
      expect((await cards.listClassStudents(ids.klass, ids.t2)).map((student) => student.id).sort()).toEqual([ids.studentA, ids.studentB].sort());

      const readinessT1 = (await cards.listClassReadiness(ids.t1, ids.year)).find((row) => row.class_id === ids.klass)!;
      expect(readinessT1.headcount).toBe(1);
      expect((await cards.listClassReadiness(ids.t2, ids.year)).find((row) => row.class_id === ids.klass)!.headcount).toBe(2);

      const conduct = new ConductRepository(tx);
      expect((await conduct.listDecisionStudents(ids.klass, ids.t1)).map((student) => student.id)).toEqual([ids.studentA]);
      expect((await conduct.listDecisionStudents(ids.klass, ids.t2)).map((student) => student.id).sort()).toEqual([ids.studentA, ids.studentB].sort());

      // Devoir du Trimestre 1 : seule la note de l'élève présent est attendue.
      const evaluation = (await tx.execute<{ id: string }>(sql`INSERT INTO evaluations (subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label)
        VALUES (${ids.english}::uuid, ${ids.klass}::uuid, ${ids.t1}::uuid, ${ids.teacher}::uuid, 'scheduled', 1, 'Devoir 1') RETURNING id::text`)).rows[0]!.id;
      const grading = new AcademicGradingRepository(tx);
      expect((await grading.getScheduledGradeProgress(ids.teacher, ids.klass, ids.t1)).find((row) => row.subjectId === ids.english))
        .toMatchObject({ evaluationCount: 1, expectedGrades: 1, enteredGrades: 0 });
      expect(await grading.countMissingScheduledGrades(ids.teacher, ids.klass, ids.english, ids.t1)).toBe(1);
      expect((await grading.getScheduledGradeProgress(ids.teacher, ids.klass, ids.t2)).length).toBe(0);
      void evaluation;
    });
  });

  it('est exclu même s’il a déjà des données : elles ne servent à aucun calcul et ne bloquent rien', async () => {
    await withTenant(async (tx, ids) => {
      const evaluation = (await tx.execute<{ id: string }>(sql`INSERT INTO evaluations (subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label)
        VALUES (${ids.english}::uuid, ${ids.klass}::uuid, ${ids.t1}::uuid, ${ids.teacher}::uuid, 'scheduled', 1, 'Devoir 1') RETURNING id::text`)).rows[0]!.id;
      for (const [student, score] of [[ids.studentA, 12], [ids.studentB, 19]] as const) {
        await tx.execute(sql`INSERT INTO evaluation_grades (evaluation_id, student_id, score, max_score)
          VALUES (${evaluation}::uuid, ${student}::uuid, ${score}, 20)`);
        await tx.execute(sql`INSERT INTO student_period_averages (student_id, subject_id, grading_period_id, average)
          VALUES (${student}::uuid, ${ids.english}::uuid, ${ids.t1}::uuid, ${score}), (${student}::uuid, NULL, ${ids.t1}::uuid, ${score})`);
      }
      await tx.execute(sql`INSERT INTO conduct_grades (student_id, grading_period_id, note, decided_by_user_id)
        VALUES (${ids.studentB}::uuid, ${ids.t1}::uuid, 15, ${ids.director}::uuid)`);
      await tx.execute(sql`INSERT INTO report_cards (student_id, class_id, grading_period_id, general_average, rank, class_average,
        class_min_average, class_max_average, class_headcount, status)
        VALUES (${ids.studentB}::uuid, ${ids.klass}::uuid, ${ids.t1}::uuid, 19, 1, 19, 19, 19, 1, 'generated')`);

      const cards = new ReportCardsRepository(tx);
      expect((await cards.listClassStudents(ids.klass, ids.t1)).map((student) => student.id)).toEqual([ids.studentA]);
      expect((await cards.listSubjectAverages(ids.klass, ids.t1)).map((row) => row.studentId)).toEqual([ids.studentA]);
      expect((await cards.listGeneralAverages(ids.klass, ids.t1)).map((row) => row.studentId)).toEqual([ids.studentA]);
      expect(await cards.listPublishableCardsOfClass(ids.klass, ids.t1)).toEqual([]);
      expect(await cards.listCardsOfClass(ids.klass, ids.t1)).toEqual([]);
      expect((await cards.listClassReadiness(ids.t1, ids.year)).find((row) => row.class_id === ids.klass))
        .toMatchObject({ headcount: 1, with_general: 1, with_conduct: 0 });
      expect(await new ReportCardsService(cards).listClaimStudents(ids.klass, ids.t1)).toEqual([expect.objectContaining({ id: ids.studentA })]);

      const grading = new AcademicGradingRepository(tx);
      expect((await grading.listClassSubjectAverages(ids.klass, ids.t1)).map((row) => row.studentId)).toEqual([ids.studentA]);
      expect(await grading.listSubjectPeriodStudentIds(ids.klass, ids.english, ids.t1)).toEqual([ids.studentA]);
      expect((await grading.getScheduledGradeProgress(ids.teacher, ids.klass, ids.t1)).find((row) => row.subjectId === ids.english))
        .toMatchObject({ expectedGrades: 1, enteredGrades: 1 });
      // La matière se valide sans que les données de B soient supprimées ; et plus aucune note n'est acceptée pour B.
      const service = new AcademicGradingService(grading);
      await expect(service.upsertGrade(evaluation, { studentId: ids.studentB, score: 10, maxScore: 20, comment: null }, ids.teacherUser))
        .rejects.toMatchObject({ code: 'STUDENT_NOT_IN_PERIOD' });
      const completion = { classId: ids.klass, subjectId: ids.english, gradingPeriodId: ids.t1 };
      await service.updateCompletion({ ...completion, status: 'in_progress' }, ids.teacherUser);
      await expect(service.updateCompletion({ ...completion, status: 'completed' }, ids.teacherUser)).resolves.toBeDefined();
    });
  });

  it('reste dans la période quand son inscription date du dernier jour', async () => {
    await withTenant(async (tx, ids) => {
      await tx.execute(sql`UPDATE enrollments SET enrolled_at = '2026-05-31T22:00:00Z' WHERE student_id = ${ids.studentB}::uuid`);
      const roster = await new ReportCardsRepository(tx).listClassStudents(ids.klass, ids.t1);
      expect(roster.map((student) => student.id).sort()).toEqual([ids.studentA, ids.studentB].sort());
    });
  });
});

describe('matière sans évaluation', () => {
  it('est validée à vide par la direction ou le professeur et ne bloque plus les bulletins', async () => {
    await withTenant(async (tx, ids) => {
      const cards = new ReportCardsRepository(tx);
      const service = new ReportCardsService(cards);
      expect(await cards.listIncompleteSubjects(ids.klass, ids.t1)).toEqual(['Anglais', 'Mathématiques']);

      // La direction déclare Anglais sans attendre le professeur.
      await expect(service.declareSubjectWithoutEvaluation({ classId: ids.klass, subjectId: ids.english, gradingPeriodId: ids.t1, userId: ids.director }))
        .resolves.toMatchObject({ noEvaluation: true });
      expect(await cards.listIncompleteSubjects(ids.klass, ids.t1)).toEqual(['Mathématiques']);
      await expect(service.declareSubjectWithoutEvaluation({ classId: ids.klass, subjectId: ids.english, gradingPeriodId: ids.t1, userId: ids.director }))
        .rejects.toMatchObject({ code: 'SUBJECT_AVERAGES_VALIDATED' });

      // Le professeur déclare Mathématiques (période et classe encore ouvertes).
      const grading = new AcademicGradingService(new AcademicGradingRepository(tx));
      await grading.declareSubjectWithoutEvaluation({ classId: ids.klass, subjectId: ids.maths, gradingPeriodId: ids.t1, status: 'completed' }, ids.teacherUser);
      expect(await cards.listIncompleteSubjects(ids.klass, ids.t1)).toEqual([]);
      const completion = await new AcademicGradingRepository(tx).getCompletion(ids.klass, ids.t1);
      expect(completion.find((row) => row.subjectId === ids.maths)).toMatchObject({ status: 'completed', noEvaluation: true, evaluationCount: 0 });
    });
  });

  it('est refusée s’il existe déjà une évaluation, ou si les bulletins sont déjà générés', async () => {
    await withTenant(async (tx, ids) => {
      const service = new ReportCardsService(new ReportCardsRepository(tx));
      await tx.execute(sql`INSERT INTO evaluations (subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label)
        VALUES (${ids.english}::uuid, ${ids.klass}::uuid, ${ids.t1}::uuid, ${ids.teacher}::uuid, 'scheduled', 1, 'Devoir 1')`);
      await expect(service.declareSubjectWithoutEvaluation({ classId: ids.klass, subjectId: ids.english, gradingPeriodId: ids.t1, userId: ids.director }))
        .rejects.toMatchObject({ code: 'SUBJECT_HAS_EVALUATIONS' });
      const grading = new AcademicGradingService(new AcademicGradingRepository(tx));
      await expect(grading.declareSubjectWithoutEvaluation({ classId: ids.klass, subjectId: ids.english, gradingPeriodId: ids.t1, status: 'completed' }, ids.teacherUser))
        .rejects.toMatchObject({ code: 'SUBJECT_HAS_EVALUATIONS' });

      await tx.execute(sql`INSERT INTO report_cards (student_id, class_id, grading_period_id, general_average, rank, class_average,
        class_min_average, class_max_average, class_headcount, status)
        VALUES (${ids.studentA}::uuid, ${ids.klass}::uuid, ${ids.t1}::uuid, 12, 1, 12, 12, 12, 1, 'generated')`);
      await expect(service.declareSubjectWithoutEvaluation({ classId: ids.klass, subjectId: ids.maths, gradingPeriodId: ids.t1, userId: ids.director }))
        .rejects.toMatchObject({ code: 'CARDS_ALREADY_GENERATED' });
    });
  });
});

describe('période pendant une réclamation sur des bulletins déjà générés', () => {
  it('reste finalisée pour l’école et ne rouvre que la classe concernée, « en correction »', async () => {
    await withTenant(async (tx, ids) => {
      const grading = new AcademicGradingRepository(tx);
      await tx.execute(sql`INSERT INTO class_subject_completion (class_id, subject_id, grading_period_id, status, completed_at)
        VALUES (${ids.klass}::uuid, ${ids.english}::uuid, ${ids.t1}::uuid, 'completed', now())`);
      await tx.execute(sql`INSERT INTO grading_period_class_closures (class_id, grading_period_id) VALUES (${ids.klass}::uuid, ${ids.t1}::uuid)`);
      await tx.execute(sql`INSERT INTO report_cards (student_id, class_id, grading_period_id, general_average, rank, class_average,
        class_min_average, class_max_average, class_headcount, status, published_at, published_by_user_id)
        VALUES (${ids.studentA}::uuid, ${ids.klass}::uuid, ${ids.t1}::uuid, 12, 1, 12, 12, 12, 1, 'published', now(), ${ids.director}::uuid)`);
      const before = (await grading.listGradingPeriods(ids.year)).find((period) => period.id === ids.t1)!;
      expect(before).toMatchObject({ isCompleted: true, closedClassIds: [ids.klass], correctionClassIds: [], notesEntryOpen: false });

      const service = new ReportCardsService(new ReportCardsRepository(tx));
      const claim = await service.createClaim({ classId: ids.klass, subjectId: ids.english, gradingPeriodId: ids.t1, userId: ids.director,
        reason: 'Note publiée incorrecte pour un élève', canPublish: true, canCorrectPublished: true });
      expect(claim.status).toBe('approved');

      const during = (await grading.listGradingPeriods(ids.year)).find((period) => period.id === ids.t1)!;
      // La clôture de la classe a sauté, mais la période n'est PAS redevenue « en cours ».
      expect(during).toMatchObject({ isCompleted: true, closedClassIds: [], correctionClassIds: [ids.klass],
        notesEntryOpen: false, conductReviewOpen: false, isCurrent: false });
    });
  });
});

describe('relance « clôturez vos moyennes » depuis la page Bulletins', () => {
  it('notifie le professeur affecté, refuse un doublon sous 24 h sauf confirmation et une matière déjà validée', async () => {
    await withTenant(async (tx, ids) => {
      const service = new ReportCardsService(new ReportCardsRepository(tx));
      const input = { classId: ids.klass, subjectId: ids.maths, gradingPeriodId: ids.t1, force: false };

      const sent = await service.remindSubjectClosure(input);
      expect(sent).toMatchObject({ subjectId: ids.maths, recipients: 1 });
      const notifications = (await tx.execute<{ recipient_id: string; message: string; kind: string; url: string }>(sql`
        SELECT recipient_id::text, message, metadata->>'kind' AS kind, metadata->>'url' AS url FROM notifications_log
        WHERE metadata->>'kind' = 'subject_closure_reminder'`)).rows;
      expect(notifications).toEqual([expect.objectContaining({ recipient_id: ids.teacherUser, kind: 'subject_closure_reminder', url: '/academic/calculation' })]);
      expect(notifications[0]!.message).toContain('Mathématiques en 6e A (Trimestre 1)');
      expect(await service.listSubjectClosureReminders(ids.klass, ids.t1)).toEqual([{ subjectId: ids.maths, lastReminderAt: sent.lastReminderAt }]);

      // Doublon : refusé sous 24 h ; même confirmé, refusé dans la minute.
      await expect(service.remindSubjectClosure(input)).rejects.toMatchObject({ code: 'REMINDER_TOO_SOON' });
      await expect(service.remindSubjectClosure({ ...input, force: true })).rejects.toMatchObject({ code: 'REMINDER_TOO_SOON' });
      await tx.execute(sql`UPDATE notifications_log SET created_at = NOW() - INTERVAL '2 hours' WHERE metadata->>'kind' = 'subject_closure_reminder'`);
      await expect(service.remindSubjectClosure(input)).rejects.toMatchObject({ code: 'REMINDER_TOO_SOON' });
      await expect(service.remindSubjectClosure({ ...input, force: true })).resolves.toMatchObject({ recipients: 1 });

      // Matière validée : plus rien à relancer.
      await tx.execute(sql`INSERT INTO class_subject_completion (class_id, subject_id, grading_period_id, status, completed_at)
        VALUES (${ids.klass}::uuid, ${ids.english}::uuid, ${ids.t1}::uuid, 'completed', now())`);
      await expect(service.remindSubjectClosure({ ...input, subjectId: ids.english })).rejects.toMatchObject({ code: 'SUBJECT_AVERAGES_VALIDATED' });

      // Aucun professeur actif affecté : refus explicite.
      await tx.execute(sql`UPDATE teachers SET is_blocked = true WHERE id = ${ids.teacher}::uuid`);
      await tx.execute(sql`UPDATE notifications_log SET created_at = NOW() - INTERVAL '2 days' WHERE metadata->>'kind' = 'subject_closure_reminder'`);
      await expect(service.remindSubjectClosure(input)).rejects.toMatchObject({ code: 'NO_ACTIVE_TEACHER' });
    });
  });
});
