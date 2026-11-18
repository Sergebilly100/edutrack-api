import { describe, expect, it } from 'vitest';

import { claimResponseBodySchema } from '../../src/modules/academic/academic-grading.types.js';

describe('réponse du professeur à une réclamation de bulletin', () => {
  it('accepte « note corrigée » sans commentaire', () => {
    expect(claimResponseBodySchema.parse({ outcome: 'corrected' })).toEqual({ outcome: 'corrected' });
  });

  it('exige une justification d’au moins 10 caractères pour maintenir la note', () => {
    expect(claimResponseBodySchema.safeParse({ outcome: 'grade_maintained' }).success).toBe(false);
    expect(claimResponseBodySchema.safeParse({ outcome: 'grade_maintained', comment: '  court  ' }).success).toBe(false);
    expect(claimResponseBodySchema.parse({ outcome: 'grade_maintained', comment: ' Copie revue : la note est juste. ' }))
      .toEqual({ outcome: 'grade_maintained', comment: 'Copie revue : la note est juste.' });
  });

  it('refuse une issue inconnue', () => {
    expect(claimResponseBodySchema.safeParse({ outcome: 'refused' }).success).toBe(false);
  });
});
