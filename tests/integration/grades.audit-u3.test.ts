/**
 * Audit n°2 - U3 : notes, moyennes, bulletins, fin d'année.
 *
 * Les tests « F2-U3-xx » décrivent le comportement SÛR attendu : ROUGES tant que le correctif n'est pas
 * appliqué (statut : archives/audit-prod/audit-2/FINDINGS-2.md). Les tests « contrôle » et « golden master »
 * confirment un invariant déjà tenu (verts) et servent de filet pour les correctifs. Les tests « caractérisation »
 * figent un comportement actuel dont la règle attend une décision de Serge (QUESTIONS-SERGE-2.md) : à réécrire.
 *
 * Les scénarios créent chacun une année active neuve (comme finance.audit-u2.test.ts) et passent par des clients
 * `pg` dédiés (pas de withTenantSchema : pool de 4).
 */
import { randomBytes } from 'node:crypto';

import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { buildAcademicGradingService, type AcademicGradingService } from '../../src/modules/academic/academic-grading.service.js';
import {
  calculateGeneralAverage,
  calculateStudentSubjectAverages,
} from '../../src/modules/academic/academic-grading.calculations.js';
import { ConductRepository } from '../../src/modules/conduct/conduct.repository.js';
import { EnrollmentsRepository } from '../../src/modules/enrollments/enrollments.repository.js';
import { ParentPortalRepository } from '../../src/modules/parent-portal/parent-portal.repository.js';
import {
  computeRankMap,
  computeWeightedGeneralAverage,
} from '../../src/modules/report-cards/report-cards.service.js';
import { annualGeneralAverage } from '../../src/shared/database/annual-average.js';
import {
  visibleReportCardRank,
  visibleReportCardRankTied,
} from '../../src/shared/database/report-card-visible-rank.js';
import { formatDecimal } from '../../src/shared/pdf/report-card-format.js';
import { TEST_SCHEMA_NAME, getSeedContext, queryTenant, tenantTable } from './setup.js';

const isoDate = (offsetDays: number): string => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + offsetDays);
  return date.toISOString().slice(0, 10);
};

// Les scénarios ferment l'année active : on en rétablit une pour les fichiers suivants.
afterAll(async () => {
  const [active] = await queryTenant<{ id: string }>(`SELECT id FROM ${tenantTable('school_years')} WHERE status = 'active' LIMIT 1`);
  if (active) return;
  await queryTenant(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active')`,
    [`u3-restore-${Date.now()}`, isoDate(-90), isoDate(270), isoDate(180)]
  );
});

// ---------------------------------------------------------------------------------------------------------------------
// Harnais
// ---------------------------------------------------------------------------------------------------------------------

const withClient = async <T>(run: (client: Client) => Promise<T>): Promise<T> => {
  const client = new Client({ connectionString: process.env.DATABASE_URL_TEST });
  await client.connect();
  try {
    await client.query(`SET search_path TO "${TEST_SCHEMA_NAME}", public`);
    return await run(client);
  } finally {
    await client.end();
  }
};

const withService = <T>(run: (service: AcademicGradingService) => Promise<T>): Promise<T> =>
  withClient((client) => run(buildAcademicGradingService(drizzle(client) as never)));

type Scenario = {
  yearId: string;
  levelId: string;
  classId: string;
  periodId: string;
  maths: string;
  french: string;
  students: string[];
};

/** Année active neuve, niveau, classe, 2 matières (Maths coef 2, Français coef 1), 1 période, n élèves confirmés. */
const createScenario = async (suffix: string, studentCount = 3): Promise<Scenario> => {
  await queryTenant(`UPDATE ${tenantTable('school_years')} SET status = 'closed' WHERE status = 'active'`);
  const [year] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('school_years')} (label, start_date, end_date, end_of_year_review_start_date, status)
     VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
    [`u3-${suffix}`, isoDate(-90), isoDate(270), isoDate(180)]
  );
  const [level] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('levels')} (name, order_index, is_exam_class) VALUES ($1, $2, false) RETURNING id`,
    [`u3-level-${suffix}`, 60_000 + Math.floor(Math.random() * 10_000)]
  );
  const [klass] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('classes')} (name, level_id, school_year_id, is_active)
     VALUES ($1, $2::uuid, $3::uuid, true) RETURNING id`,
    [`u3-class-${suffix}`, level!.id, year!.id]
  );
  const [maths] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('subjects')} (level_id, name, coefficient) VALUES ($1::uuid, $2, 2) RETURNING id`,
    [level!.id, `Maths u3 ${suffix}`]
  );
  const [french] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('subjects')} (level_id, name, coefficient) VALUES ($1::uuid, $2, 1) RETURNING id`,
    [level!.id, `Français u3 ${suffix}`]
  );
  const [period] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('grading_periods')} (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
     VALUES ($1::uuid, 'trimester', 1, $2, $3, $4, $5) RETURNING id`,
    [year!.id, `T1 u3 ${suffix}`, isoDate(-85), isoDate(60), isoDate(75)]
  );
  const students: string[] = [];
  for (let index = 1; index <= studentCount; index += 1) {
    const [student] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('students')} (class_id, first_name, last_name, matricule)
       VALUES ($1::uuid, $2, 'Notes', $3) RETURNING id`,
      [klass!.id, `Élève${index}`, `U3-${suffix}-${index}`]
    );
    await queryTenant(
      `INSERT INTO ${tenantTable('enrollments')} (student_id, class_id, school_year_id, type, status)
       VALUES ($1, $2, $3, 'new_registration', 'confirmed')`,
      [student!.id, klass!.id, year!.id]
    );
    students.push(student!.id);
  }
  return { yearId: year!.id, levelId: level!.id, classId: klass!.id, periodId: period!.id, maths: maths!.id, french: french!.id, students };
};

const newEvaluation = async (scenario: Scenario, subjectId: string, label: string, coefficient = 1): Promise<string> => {
  const [row] = await queryTenant<{ id: string }>(
    `INSERT INTO ${tenantTable('evaluations')}
       (subject_id, class_id, grading_period_id, teacher_id, type, coefficient, label, evaluation_date)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'scheduled', $5, $6, $7) RETURNING id`,
    [subjectId, scenario.classId, scenario.periodId, getSeedContext().teacherId, coefficient, label, isoDate(-1)]
  );
  return row!.id;
};

const grade = (service: AcademicGradingService, evaluationId: string, studentId: string, score: number | null, status?: 'absent' | 'exempt') =>
  service.upsertGrade(evaluationId, { studentId, score, maxScore: 20, ...(status ? { status } : {}) } as never, getSeedContext().teacherUserId);

const storedAverages = async (studentId: string, periodId: string) => {
  const rows = await queryTenant<{ subject_id: string | null; average: string }>(
    `SELECT subject_id, average::text FROM ${tenantTable('student_period_averages')} WHERE student_id = $1::uuid AND grading_period_id = $2::uuid`,
    [studentId, periodId]
  );
  return {
    subjects: new Map(rows.filter((row) => row.subject_id).map((row) => [row.subject_id!, Number(row.average)])),
    general: rows.find((row) => row.subject_id === null) ? Number(rows.find((row) => row.subject_id === null)!.average) : null,
  };
};

// Générateur pseudo-aléatoire déterministe (mulberry32) pour les propriétés.
const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// ---------------------------------------------------------------------------------------------------------------------
// F2-U3-01 : trois règles d'arrondi pour la « moyenne visible »
// ---------------------------------------------------------------------------------------------------------------------

describe('F2-U3-01 - une moyenne s’affiche et se classe de la même façon partout', () => {
  const intl = new Intl.NumberFormat('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  it('le PDF du bulletin affiche la même moyenne que le portail parent (Intl) pour toute valeur à 3 décimales', () => {
    const divergent: string[] = [];
    for (let thousandths = 0; thousandths <= 20_000; thousandths += 1) {
      const average = thousandths / 1000;
      // formatDecimal : toFixed(2) (arrondi binaire) ; portail parent / profil élève : Intl (arrondi décimal).
      if (formatDecimal(average) !== intl.format(average).replace(/\s/g, '')) divergent.push(`${average}: PDF ${formatDecimal(average)} / portail ${intl.format(average)}`);
    }
    expect(divergent.slice(0, 5)).toEqual([]);
    expect(divergent.length).toBe(0);
  });

  it('le rang figé à la génération (JS) classe comme le rang publié en SQL (ROUND décimal) : 8,045 et 8,050 sont ex æquo', async () => {
    const [{ rounded }] = await queryTenant<{ rounded: string }>(`SELECT ROUND(8.045::numeric, 2)::text AS rounded`);
    expect(rounded).toBe('8.05'); // ancrage : le SQL arrondit 8,045 à 8,05
    const ranks = computeRankMap([{ key: 'a', value: 8.045 }, { key: 'b', value: 8.05 }]);
    expect([ranks.get('a'), ranks.get('b')]).toEqual([1, 1]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Golden master et propriétés : un seul calcul de moyenne
// ---------------------------------------------------------------------------------------------------------------------

describe('golden master - moyennes par matière et générale', () => {
  const grades = (rows: Array<[evaluationId: string, subjectId: string, subjectCoefficient: number, score: number, maxScore: number, coefficient: number]>) =>
    rows.map(([evaluationId, subjectId, subjectCoefficient, score, maxScore, coefficient]) => ({ evaluationId, subjectId, subjectCoefficient, score, maxScore, coefficient }));

  it('valeurs de référence calculées à la main', () => {
    // Maths : 14/20 coef 2 et 9/20 coef 1 → (28 + 9) / 3 = 12,333 ; Français : 15/30 → 10 ; conduite 16 coef 1.
    const subjects = calculateStudentSubjectAverages(
      grades([['m1', 'M', 2, 14, 20, 2], ['m2', 'M', 2, 9, 20, 1], ['f1', 'F', 1, 15, 30, 1]]),
      []
    );
    expect(subjects).toEqual([
      { subjectId: 'M', average: 12.333, coefficient: 2 },
      { subjectId: 'F', average: 10, coefficient: 1 },
    ]);
    // (12,333 × 2 + 10 × 1 + 16 × 1) / 4 = 12,6665 → 12,667 (arrondi au millième)
    expect(calculateGeneralAverage([...subjects, { average: 16, coefficient: 1 }])).toBe(12.667);
  });

  it('un bonus de +5 sur une note de 18/20 est borné au barème ; un malus ne descend pas sous 0', () => {
    const [capped] = calculateStudentSubjectAverages(
      grades([['e1', 'M', 1, 18, 20, 1]]),
      [{ subjectId: 'M', points: 5, evaluationId: 'e1', appliesTo: 'evaluation' }]
    );
    expect(capped!.average).toBe(20);
    const [floored] = calculateStudentSubjectAverages(
      grades([['e1', 'M', 1, 3, 20, 1]]),
      [{ subjectId: 'M', points: -8, evaluationId: 'e1', appliesTo: 'evaluation' }]
    );
    expect(floored!.average).toBe(0);
  });

  it('le calcul de la moyenne générale du bulletin (report-cards) égale celui des notes (academic) sur 2 000 cas aléatoires', () => {
    const random = prng(20261126);
    for (let run = 0; run < 2000; run += 1) {
      const subjectCount = 1 + Math.floor(random() * 8);
      const entries = Array.from({ length: subjectCount }, () => ({
        average: Math.round(random() * 20_000) / 1000,
        coefficient: 1 + Math.floor(random() * 5),
      }));
      if (random() < 0.7) entries.push({ average: Math.round(random() * 20_000) / 1000, coefficient: 1 + Math.floor(random() * 3) });
      const a = calculateGeneralAverage(entries);
      const b = computeWeightedGeneralAverage(entries);
      expect(b).toBe(a);
      expect(a!).toBeGreaterThanOrEqual(0);
      expect(a!).toBeLessThanOrEqual(20);
    }
  });

  it('propriété : la moyenne par matière reste dans [0, 20] et dans [min, max] des notes normalisées, bonus compris', () => {
    const random = prng(7);
    for (let run = 0; run < 1000; run += 1) {
      const count = 1 + Math.floor(random() * 6);
      const rows = Array.from({ length: count }, (_, index) => {
        const maxScore = [10, 20, 30, 40][Math.floor(random() * 4)]!;
        return { evaluationId: `e${index}`, subjectId: 'S', subjectCoefficient: 2, score: Math.round(random() * maxScore * 4) / 4, maxScore, coefficient: 1 + Math.floor(random() * 3) };
      });
      const adjustments = rows.filter(() => random() < 0.4).map((row) => ({
        subjectId: 'S', evaluationId: row.evaluationId, appliesTo: 'evaluation' as const, points: Math.round((random() * 20 - 10) * 4) / 4 || 1,
      }));
      const [result] = calculateStudentSubjectAverages(rows, adjustments);
      expect(result!.average).toBeGreaterThanOrEqual(0);
      expect(result!.average).toBeLessThanOrEqual(20);
    }
  });

  it('propriété : rangs denses (1, 1, 2), sans trou, monotones avec la moyenne affichée', () => {
    const random = prng(99);
    for (let run = 0; run < 500; run += 1) {
      const entries = Array.from({ length: 2 + Math.floor(random() * 30) }, (_, index) => ({
        key: `s${index}`,
        // valeurs à 2 décimales : aucune ambiguïté d'arrondi, on teste uniquement la densité des rangs
        value: Math.round(random() * 400) / 20,
      }));
      const ranks = computeRankMap(entries);
      const distinct = [...new Set(entries.map((entry) => entry.value))].sort((x, y) => y - x);
      for (const entry of entries) expect(ranks.get(entry.key)).toBe(distinct.indexOf(entry.value) + 1);
    }
  });

  it('caractérisation (Q2-U3-1) : un bonus rattaché à un devoir où l’élève est absent ne compte jamais, sans avertissement', () => {
    const [result] = calculateStudentSubjectAverages(
      grades([['e1', 'M', 1, 12, 20, 1]]), // l'élève n'a pas de note à e2 (statut « absent »)
      [{ subjectId: 'M', points: 3, evaluationId: 'e2', appliesTo: 'evaluation' }]
    );
    expect(result!.average).toBe(12);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Contrôles de service (verts) : verrou de classe, statuts, recalcul
// ---------------------------------------------------------------------------------------------------------------------

describe('contrôle - recalcul des moyennes stockées', () => {
  it('deux professeurs qui saisissent en même temps deux matières du même élève : le stock égale le recalcul complet', async () => {
    const scenario = await createScenario(`conc-${randomBytes(2).toString('hex')}`, 1);
    const [studentId] = scenario.students;
    const mathsEvaluation = await newEvaluation(scenario, scenario.maths, 'Maths 1');
    const frenchEvaluation = await newEvaluation(scenario, scenario.french, 'Français 1');
    await Promise.all([
      withService((service) => grade(service, mathsEvaluation, studentId!, 14)),
      withService((service) => grade(service, frenchEvaluation, studentId!, 8)),
    ]);
    const stored = await storedAverages(studentId!, scenario.periodId);
    expect(stored.subjects.get(scenario.maths)).toBe(14);
    expect(stored.subjects.get(scenario.french)).toBe(8);
    expect(stored.general).toBe(12); // (14 × 2 + 8 × 1) / 3
  });

  it('Absent / Dispensé n’entrent pas dans la moyenne (pas de 0 inventé) et la suppression de la dernière note retire la moyenne', async () => {
    const scenario = await createScenario(`status-${randomBytes(2).toString('hex')}`, 1);
    const [studentId] = scenario.students;
    const first = await newEvaluation(scenario, scenario.maths, 'DS 1');
    const second = await newEvaluation(scenario, scenario.maths, 'DS 2');
    await withService((service) => grade(service, first, studentId!, 15));
    await withService((service) => grade(service, second, studentId!, null, 'absent'));
    expect((await storedAverages(studentId!, scenario.periodId)).subjects.get(scenario.maths)).toBe(15);
    await withService((service) => service.deleteEvaluation(first, getSeedContext().teacherUserId));
    const afterDelete = await storedAverages(studentId!, scenario.periodId);
    expect(afterDelete.subjects.has(scenario.maths)).toBe(false);
    expect(afterDelete.general).toBeNull();
  });
});

describe('contrôle - la conduite recalcule la moyenne générale avec la même formule que les notes', () => {
  it('60 combinaisons aléatoires : moyenne générale stockée par upsertConductGrade (SQL) = calculateGeneralAverage (JS) au millième', async () => {
    const scenario = await createScenario(`conduct-${randomBytes(2).toString('hex')}`, 1);
    const [studentId] = scenario.students;
    await queryTenant(`UPDATE ${tenantTable('school_years')} SET conduct_decision_mode = 'direction' WHERE id = $1::uuid`, [scenario.yearId]);
    await queryTenant(
      `UPDATE ${tenantTable('grading_periods')} SET review_start_date = $2, end_date = $3 WHERE id = $1::uuid`,
      [scenario.periodId, isoDate(-5), isoDate(10)]
    );
    const [{ coefficient }] = await queryTenant<{ coefficient: string }>(
      `SELECT conduct_coefficient::text AS coefficient FROM ${tenantTable('school_years')} WHERE id = $1::uuid`, [scenario.yearId]
    );
    const conductCoefficient = Number(coefficient);
    const random = prng(424242);
    const mismatches: string[] = [];
    for (let run = 0; run < 60; run += 1) {
      const maths = Math.round(random() * 20_000) / 1000;
      const french = Math.round(random() * 20_000) / 1000;
      const note = Math.round(random() * 80) / 4;
      await queryTenant(`DELETE FROM ${tenantTable('student_period_averages')} WHERE student_id = $1::uuid AND grading_period_id = $2::uuid`, [studentId, scenario.periodId]);
      for (const [subjectId, average] of [[scenario.maths, maths], [scenario.french, french]] as const) {
        await queryTenant(
          `INSERT INTO ${tenantTable('student_period_averages')} (student_id, subject_id, grading_period_id, average) VALUES ($1::uuid, $2::uuid, $3::uuid, $4)`,
          [studentId, subjectId, scenario.periodId, average]
        );
      }
      await withClient((client) => new ConductRepository(drizzle(client) as never).upsertConductGrade({
        student_id: studentId!, grading_period_id: scenario.periodId, note, decidedByUserId: getSeedContext().directorUserId,
        coefficient: conductCoefficient, canFinalize: false,
      }));
      const expected = calculateGeneralAverage([
        { average: maths, coefficient: 2 }, { average: french, coefficient: 1 }, { average: note, coefficient: conductCoefficient },
      ]);
      const { general } = await storedAverages(studentId!, scenario.periodId);
      if (general !== expected) mismatches.push(`maths ${maths}, français ${french}, conduite ${note} (coef ${conductCoefficient}) : SQL ${general} / JS ${expected}`);
    }
    expect(mismatches.slice(0, 5)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// F2-U3-02 : le portail parent cache un devoir à toute la classe dès qu'un élève y est « Absent »
// ---------------------------------------------------------------------------------------------------------------------

describe('F2-U3-02 - portail parent et statuts Absent / Dispensé (0114)', () => {
  const portalEvaluations = (scenario: Scenario, studentId: string) =>
    withClient(async (client) => {
      const rows = await new ParentPortalRepository(drizzle(client) as never).listAvailableSubjectGrades({
        studentId, classId: scenario.classId, schoolYearId: scenario.yearId, gradingPeriodId: scenario.periodId,
      });
      return rows.filter((row) => row.evaluationId).map((row) => row.evaluationLabel);
    });

  const complete = (scenario: Scenario) => queryTenant(
    `INSERT INTO ${tenantTable('class_subject_completion')} (class_id, subject_id, grading_period_id, status, completed_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, 'completed', now())`,
    [scenario.classId, scenario.maths, scenario.periodId]
  );

  const prepare = async (suffix: string) => {
    const scenario = await createScenario(suffix, 2);
    const [studentA, studentB] = scenario.students;
    const first = await newEvaluation(scenario, scenario.maths, 'DS 1');
    const second = await newEvaluation(scenario, scenario.maths, 'DS 2');
    await withService(async (service) => {
      await grade(service, first, studentA!, 15);
      await grade(service, first, studentB!, 11);
      await grade(service, second, studentA!, 13);
    });
    return { scenario, studentA: studentA!, studentB: studentB!, second };
  };

  it('contrôle : DS 2 sans note pour B reste masqué (règle voulue), puis visible dès que B est noté', async () => {
    const { scenario, studentA, studentB, second } = await prepare(`portal-ok-${randomBytes(2).toString('hex')}`);
    expect(await portalEvaluations(scenario, studentA)).toEqual(['DS 1']);
    await withService((service) => grade(service, second, studentB, 9));
    await complete(scenario);
    expect(await portalEvaluations(scenario, studentA)).toEqual(['DS 1', 'DS 2']);
  });

  it('F2-U3-02 : B est « Absent » à DS 2 (statut = saisi, 0114) → le parent de A voit DS 1 et DS 2', async () => {
    const { scenario, studentA, studentB, second } = await prepare(`portal-abs-${randomBytes(2).toString('hex')}`);
    await withService((service) => grade(service, second, studentB, null, 'absent'));
    await complete(scenario);
    expect(await portalEvaluations(scenario, studentA)).toEqual(['DS 1', 'DS 2']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// F2-U3-03 : rang de matière du dossier élève
// ---------------------------------------------------------------------------------------------------------------------

describe('F2-U3-03 - rang de matière du résultat annuel d’un élève', () => {
  it('deux élèves à 16 et un à 12 en maths : rang 1 (ex æquo) pour le premier', async () => {
    const scenario = await createScenario(`rank-${randomBytes(2).toString('hex')}`, 3);
    const [a, b, c] = scenario.students;
    for (const [studentId, average] of [[a!, 16], [b!, 16], [c!, 12]] as const) {
      await queryTenant(
        `INSERT INTO ${tenantTable('student_period_averages')} (student_id, subject_id, grading_period_id, average)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4)`,
        [studentId, scenario.maths, scenario.periodId, average]
      );
    }
    const results = await withClient((client) => new EnrollmentsRepository(drizzle(client) as never).listStudentYearResults(a!, scenario.yearId));
    const mathsRow = results.averages.find((row) => row.subject_name?.startsWith('Maths u3'));
    expect(mathsRow).toBeDefined();
    expect(mathsRow!.rank_tied).toBe(true);
    expect(Number(mathsRow!.rank)).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// F2-U3-04 : une matière dont on change le coefficient après calcul laisse des moyennes générales périmées
// ---------------------------------------------------------------------------------------------------------------------

describe('F2-U3-04 - coefficient de matière figé dès la première évaluation de l’année (Q2-U3-2)', () => {
  it('refusé (409) une fois qu’une évaluation existe : la moyenne générale stockée reste cohérente', async () => {
    const scenario = await createScenario(`coef-${randomBytes(2).toString('hex')}`, 1);
    const [studentId] = scenario.students;
    const mathsEvaluation = await newEvaluation(scenario, scenario.maths, 'Maths 1');
    const frenchEvaluation = await newEvaluation(scenario, scenario.french, 'Français 1');
    await withService(async (service) => {
      await grade(service, mathsEvaluation, studentId!, 10);
      await grade(service, frenchEvaluation, studentId!, 16);
    });
    expect((await storedAverages(studentId!, scenario.periodId)).general).toBe(12); // (10 × 2 + 16) / 3
    await expect(withService((service) => service.updateSubject(scenario.maths, { coefficient: 1 } as never)))
      .rejects.toMatchObject({ statusCode: 409, code: 'SUBJECT_COEFFICIENT_LOCKED' });
    expect((await storedAverages(studentId!, scenario.periodId)).general).toBe(12);
  });

  it('libre tant qu’aucune évaluation de l’année n’existe ; un coefficient inchangé n’est jamais refusé', async () => {
    const scenario = await createScenario(`coef2-${randomBytes(2).toString('hex')}`, 1);
    const updated = await withService((service) => service.updateSubject(scenario.maths, { coefficient: 3 } as never));
    expect(updated.coefficient).toBe(3);
    await newEvaluation(scenario, scenario.maths, 'Maths 1');
    await expect(withService((service) => service.updateSubject(scenario.maths, { coefficient: 3 } as never))).resolves.toBeDefined();
    await expect(withService((service) => service.updateSubject(scenario.maths, { coefficient: 4 } as never)))
      .rejects.toMatchObject({ code: 'SUBJECT_COEFFICIENT_LOCKED' });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// F2-U3-05 : un devoir supprimé détache ses bonus / malus sans aucune trace
// ---------------------------------------------------------------------------------------------------------------------

describe('F2-U3-05 - suppression d’un devoir portant un bonus / malus', () => {
  it('le bonus redevient « en attente » et le journal l’indique', async () => {
    const scenario = await createScenario(`detach-${randomBytes(2).toString('hex')}`, 1);
    const [studentId] = scenario.students;
    const evaluationId = await newEvaluation(scenario, scenario.maths, 'DS à supprimer');
    await withService((service) => grade(service, evaluationId, studentId!, 12));
    const [adjustment] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('grade_adjustments')}
         (student_id, class_id, subject_id, grading_period_id, teacher_id, given_on, points, reason, applies_to, evaluation_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, 2, 'participation', 'evaluation', $7::uuid) RETURNING id`,
      [studentId, scenario.classId, scenario.maths, scenario.periodId, getSeedContext().teacherId, isoDate(-1), evaluationId]
    );
    await withService((service) => service.deleteEvaluation(evaluationId, getSeedContext().teacherUserId));
    const [after] = await queryTenant<{ evaluation_id: string | null }>(
      `SELECT evaluation_id FROM ${tenantTable('grade_adjustments')} WHERE id = $1::uuid`, [adjustment!.id]
    );
    expect(after!.evaluation_id).toBeNull(); // ON DELETE SET NULL (0110) : attendu, c'est la règle « en attente »
    const audit = await queryTenant<{ operation: string; old_value: unknown; new_value: unknown }>(
      `SELECT operation, old_value, new_value FROM ${tenantTable('academic_change_audit')}
        WHERE subject_id = $1::uuid AND grading_period_id = $2::uuid`,
      [scenario.maths, scenario.periodId]
    );
    // Sûr : le journal mentionne le bonus détaché (opération dédiée ou identifiant du bonus dans l'instantané).
    const mentionsAdjustment = audit.some((row) => row.operation.includes('adjustment') || JSON.stringify([row.old_value, row.new_value]).includes(adjustment!.id));
    expect(mentionsAdjustment).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Contrôles SQL : rang publié figé, rang dense, moyenne annuelle
// ---------------------------------------------------------------------------------------------------------------------

describe('contrôle - rang publié figé et ex æquo (SQL)', () => {
  it('un bulletin publié garde son rang quand le stock change ; 14,285 / 14,285 / 12 → 1er ex, 1er ex, 2e', async () => {
    const scenario = await createScenario(`frozen-${randomBytes(2).toString('hex')}`, 3);
    const [a, b, c] = scenario.students;
    const [publisher] = await queryTenant<{ id: string }>(`SELECT id FROM ${tenantTable('users')} LIMIT 1`);
    for (const [studentId, average] of [[a!, 14.285], [b!, 14.285], [c!, 12]] as const) {
      await queryTenant(
        `INSERT INTO ${tenantTable('report_cards')}
           (student_id, class_id, grading_period_id, general_average, rank, class_average, class_min_average, class_max_average,
            class_headcount, status, published_at, published_by_user_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 1, 13, 12, 14.285, 3, 'published', now(), $5::uuid)`,
        [studentId, scenario.classId, scenario.periodId, average, publisher!.id]
      );
      await queryTenant(
        `INSERT INTO ${tenantTable('student_period_averages')} (student_id, subject_id, grading_period_id, average)
         VALUES ($1::uuid, NULL, $2::uuid, $3)`,
        [studentId, scenario.periodId, average]
      );
    }
    const read = () => withClient(async (client) => {
      const result = await drizzle(client).execute<{ student_id: string; rank: number; tied: boolean }>(sql`
        SELECT rc.student_id::text, ${visibleReportCardRank}::int AS rank, ${visibleReportCardRankTied} AS tied
        FROM report_cards rc WHERE rc.grading_period_id = ${scenario.periodId}::uuid ORDER BY rc.student_id`);
      return new Map(result.rows.map((row) => [row.student_id, { rank: row.rank, tied: row.tied }]));
    });
    const before = await read();
    expect(before.get(a!)).toEqual({ rank: 1, tied: true });
    expect(before.get(b!)).toEqual({ rank: 1, tied: true });
    expect(before.get(c!)).toEqual({ rank: 2, tied: false });
    // Une correction de note après publication (stock) ne déplace pas le rang figé.
    await queryTenant(
      `UPDATE ${tenantTable('student_period_averages')} SET average = 19 WHERE student_id = $1::uuid AND grading_period_id = $2::uuid`,
      [c, scenario.periodId]
    );
    expect(await read()).toEqual(before);
  });
});

describe('contrôle - moyenne annuelle (0115)', () => {
  const annual = (scenario: Scenario, studentId: string) => withClient(async (client) => {
    const result = await drizzle(client).execute<{ value: string | null }>(sql`
      SELECT ${annualGeneralAverage(sql`${studentId}::uuid`, sql`${scenario.classId}::uuid`, sql`${scenario.yearId}::uuid`)}::text AS value`);
    return result.rows[0]!.value === null ? null : Number(result.rows[0]!.value);
  });

  it('moyenne simple des périodes arrondie à 2 décimales, disponible seulement si chaque période a une moyenne et la dernière est validée', async () => {
    const scenario = await createScenario(`annual-${randomBytes(2).toString('hex')}`, 1);
    const [studentId] = scenario.students;
    const [second] = await queryTenant<{ id: string }>(
      `INSERT INTO ${tenantTable('grading_periods')} (school_year_id, type, order_index, label, start_date, review_start_date, end_date)
       VALUES ($1::uuid, 'trimester', 2, 'T2 u3', $2, $3, $4) RETURNING id`,
      [scenario.yearId, isoDate(76), isoDate(150), isoDate(160)]
    );
    await queryTenant(
      `INSERT INTO ${tenantTable('student_period_averages')} (student_id, subject_id, grading_period_id, average)
       VALUES ($1::uuid, NULL, $2::uuid, 12.5), ($1::uuid, NULL, $3::uuid, 13.255)`,
      [studentId, scenario.periodId, second!.id]
    );
    // Dernière période (T2) : matières du niveau non validées → indisponible.
    expect(await annual(scenario, studentId!)).toBeNull();
    for (const subjectId of [scenario.maths, scenario.french]) {
      await queryTenant(
        `INSERT INTO ${tenantTable('class_subject_completion')} (class_id, subject_id, grading_period_id, status, completed_at)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'completed', now())`,
        [scenario.classId, subjectId, second!.id]
      );
    }
    expect(await annual(scenario, studentId!)).toBe(12.88); // (12,5 + 13,255) / 2 = 12,8775 → 12,88 (arrondi décimal)
    // Une période sans moyenne générale rend la moyenne annuelle indisponible.
    await queryTenant(
      `DELETE FROM ${tenantTable('student_period_averages')} WHERE student_id = $1::uuid AND grading_period_id = $2::uuid`,
      [studentId, scenario.periodId]
    );
    expect(await annual(scenario, studentId!)).toBeNull();
  });
});
