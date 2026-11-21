import { describe, expect, it } from 'vitest';

import {
  buildApprovedHoursMessage,
  buildRejectedHoursMessage,
  isReducedHours,
  normalizeTeacherContract,
  sanctionShortSentence,
  warningNoImpactSentence,
} from '../../src/shared/attendance/hours-impact.js';

describe('hours-impact : effet d\'une décision d\'heures selon le contrat', () => {
  it('normalise le contrat : seul « permanent » est permanent, le reste est vacataire', () => {
    expect(normalizeTeacherContract('permanent')).toBe('permanent');
    expect(normalizeTeacherContract('vacataire')).toBe('vacataire');
    expect(normalizeTeacherContract(undefined)).toBe('vacataire');
    expect(normalizeTeacherContract(null)).toBe('vacataire');
  });

  it('détecte une réduction d\'heures au-delà de l\'arrondi', () => {
    expect(isReducedHours(0.5, 1)).toBe(true);
    expect(isReducedHours(1, 1)).toBe(false);
    expect(isReducedHours(0.999, 1)).toBe(false);
    expect(isReducedHours(1, undefined)).toBe(false);
    expect(isReducedHours(1, 0)).toBe(false);
  });

  it('vacataire : heures validées → prises en compte dans la paie', () => {
    const message = buildApprovedHoursMessage({ contract: 'vacataire', courseName: 'Maths', date: '2026-11-03', validatedHours: 1, plannedHours: 1 });
    expect(message).toMatch(/validées/);
    expect(message).toMatch(/prises en compte dans votre paie/);
    expect(message).not.toMatch(/retenues sur/);
  });

  it('vacataire : heures réduites → seules ces heures sont payées', () => {
    const message = buildApprovedHoursMessage({ contract: 'vacataire', courseName: 'Maths', date: '2026-11-03', validatedHours: 0.5, plannedHours: 1 });
    expect(message).toMatch(/retenues sur/);
    expect(message).toMatch(/seules ces heures sont payées/);
  });

  it('permanent : jamais de paie, salaire fixe inchangé et assiduité', () => {
    const full = buildApprovedHoursMessage({ contract: 'permanent', courseName: 'Maths', date: '2026-11-03', validatedHours: 1, plannedHours: 1 });
    const reduced = buildApprovedHoursMessage({ contract: 'permanent', courseName: 'Maths', date: '2026-11-03', validatedHours: 0.5, plannedHours: 1 });
    const rejected = buildRejectedHoursMessage({ contract: 'permanent', courseName: 'Maths', date: '2026-11-03', reason: 'Cours non assuré' });
    for (const message of [full, reduced, rejected]) {
      expect(message).toMatch(/salaire fixe n'est pas modifié/);
      expect(message).toMatch(/assiduité/);
      expect(message).not.toMatch(/paie|payées?\b/);
    }
    expect(reduced).toMatch(/retenues sur/);
    expect(rejected).toMatch(/Motif : Cours non assuré/);
  });

  it('vacataire refusé : le cours n\'est pas comptabilisé dans la paie', () => {
    const message = buildRejectedHoursMessage({ contract: 'vacataire', courseName: 'Maths', date: '2026-11-03', reason: 'Absent' });
    expect(message).toMatch(/n'est pas comptabilisé dans votre paie/);
  });

  it('sanction et avertissement : phrases courtes adaptées au contrat', () => {
    expect(sanctionShortSentence('vacataire')).toMatch(/pas payé/);
    expect(sanctionShortSentence('permanent')).toMatch(/heures/);
    expect(warningNoImpactSentence('vacataire')).toMatch(/salaire/);
    expect(warningNoImpactSentence('permanent')).not.toMatch(/salaire/);
  });
});
