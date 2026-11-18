import { describe, expect, it } from 'vitest';

import {
  calculateGeneralAverage,
  calculateStudentSubjectAverages,
  calculateSubjectAverage,
} from '../../src/modules/academic/academic-grading.calculations.js';
import { retainedScore } from '../../src/shared/utils/grade-adjustment.js';

describe('academic grading cascade', () => {
  it('normalise une évaluation unique sur 20', () => {
    expect(calculateSubjectAverage([{ score: 15, maxScore: 30, coefficient: 2 }])).toBe(10);
  });

  it('pondère plusieurs évaluations par leur coefficient propre', () => {
    expect(
      calculateSubjectAverage([
        { score: 10, maxScore: 20, coefficient: 1 },
        { score: 18, maxScore: 20, coefficient: 3 },
      ])
    ).toBe(16);
  });

  it('retourne null pour une matière sans évaluation', () => {
    expect(calculateSubjectAverage([])).toBeNull();
  });

  it('exclut les matières sans note et pondère les moyennes matière', () => {
    expect(
      calculateGeneralAverage([
        { average: 16, coefficient: 4 },
        { average: 12, coefficient: 2 },
        { average: null, coefficient: 1 },
      ])
    ).toBe(14.667);
  });

  it('refuse un barème ou un coefficient invalide', () => {
    expect(() => calculateSubjectAverage([{ score: 1, maxScore: 0, coefficient: 1 }])).toThrow();
    expect(() => calculateGeneralAverage([{ average: 10, coefficient: 0 }])).toThrow();
  });
});

describe('notes spontanées (décision nov. 2026)', () => {
  const grade = (evaluationId: string, score: number, coefficient = 1, subjectId = 'maths') => ({
    evaluationId, subjectId, subjectCoefficient: 3, score, maxScore: 20, coefficient,
  });

  it('borne la note retenue au barème du devoir', () => {
    expect(retainedScore(12, 20, [2])).toBe(14);
    expect(retainedScore(19, 20, [3])).toBe(20);
    expect(retainedScore(1, 20, [-2])).toBe(0);
    expect(retainedScore(12, 20, [2, -0.5])).toBe(13.5);
    expect(retainedScore(12, 20, [])).toBe(12);
  });

  it('applique un bonus / malus à la note du devoir rattaché, pas à la moyenne', () => {
    const [maths] = calculateStudentSubjectAverages(
      [grade('devoir-1', 10, 1), grade('devoir-2', 14, 1)],
      [{ subjectId: 'maths', points: 2, evaluationId: 'devoir-1', appliesTo: 'evaluation' }],
    );
    // (12 + 14) / 2 = 13, et non 12 + 2 = 14.
    expect(maths).toEqual({ subjectId: 'maths', average: 13, coefficient: 3 });
  });

  it('ignore un bonus / malus en attente de devoir', () => {
    expect(calculateStudentSubjectAverages(
      [grade('devoir-1', 10)],
      [{ subjectId: 'maths', points: 4, evaluationId: null, appliesTo: 'evaluation' }],
    )).toEqual([{ subjectId: 'maths', average: 10, coefficient: 3 }]);
  });

  it('compte une note spontanée sur 20 avec son coefficient, comme un devoir', () => {
    expect(calculateStudentSubjectAverages(
      [grade('devoir-1', 10, 2), grade('note-spontanee', 16, 1)],
      [],
    )).toEqual([{ subjectId: 'maths', average: 12, coefficient: 3 }]);
  });

  it('garde l’ancien calcul pour une note spontanée V1 conservée, borné à 20', () => {
    expect(calculateStudentSubjectAverages(
      [grade('devoir-1', 19)],
      [{ subjectId: 'maths', points: 2, evaluationId: null, appliesTo: 'average' }],
    )).toEqual([{ subjectId: 'maths', average: 20, coefficient: 3 }]);
  });

  it('ne crée pas de moyenne pour une matière sans aucune note', () => {
    expect(calculateStudentSubjectAverages(
      [grade('devoir-1', 10)],
      [{ subjectId: 'francais', points: 1, evaluationId: null, appliesTo: 'average' }],
    ).map((item) => item.subjectId)).toEqual(['maths']);
  });
});
