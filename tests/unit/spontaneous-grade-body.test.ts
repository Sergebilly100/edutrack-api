import { describe, expect, it } from 'vitest';

import { spontaneousGradeBodySchema } from '../../src/modules/academic/academic-grading.types.js';

const context = {
  lessonSlotId: '550e8400-e29b-41d4-a716-446655440010',
  subjectId: '550e8400-e29b-41d4-a716-446655440003',
  classId: '550e8400-e29b-41d4-a716-446655440004',
  gradingPeriodId: '550e8400-e29b-41d4-a716-446655440005',
  evaluationDate: '2026-09-07',
  studentId: '550e8400-e29b-41d4-a716-446655440011',
  comment: 'Participation',
};

describe('corps d’une note spontanée', () => {
  it('accepte une note sur 20 avec un coefficient', () => {
    expect(spontaneousGradeBodySchema.parse({ ...context, kind: 'grade', score: 14.5, coefficient: 2 }))
      .toMatchObject({ kind: 'grade', score: 14.5, coefficient: 2 });
  });

  it('refuse une note hors barème ou un coefficient nul', () => {
    expect(() => spontaneousGradeBodySchema.parse({ ...context, kind: 'grade', score: 21, coefficient: 1 })).toThrow();
    expect(() => spontaneousGradeBodySchema.parse({ ...context, kind: 'grade', score: 12, coefficient: 0 })).toThrow();
  });

  it('refuse un bonus / malus nul', () => {
    expect(() => spontaneousGradeBodySchema.parse({ ...context, kind: 'bonus', points: 0 })).toThrow();
  });

  it('traduit l’ancien corps { adjustment } en bonus « prochain devoir »', () => {
    expect(spontaneousGradeBodySchema.parse({ ...context, adjustment: -1 }))
      .toMatchObject({ kind: 'bonus', points: -1 });
  });
});
