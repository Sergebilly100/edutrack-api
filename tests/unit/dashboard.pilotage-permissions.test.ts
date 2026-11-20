import { describe, expect, it } from 'vitest';

import { redactPilotageByPermissions } from '../../src/modules/dashboard/dashboard.permissions.js';
import type { PermissionKey } from '../../src/shared/types/index.js';

const pilotage = {
  population: { activeStudents: 73, activeTeachers: 6, activeClasses: 3 },
  academic: [{ levelId: 'l1', averageScore: 12.5 }],
  risks: {
    studentAbsences: 0,
    studentGrades: 3,
    studentPayments: 64,
    teacherAbsences: 6,
    teacherLateness: 0,
    teachersAtRisk: 6,
  },
};

const has = (...granted: PermissionKey[]) => (permission: PermissionKey) => granted.includes(permission);

describe('/dashboard/pilotage : aucun chiffre sans la permission (règle Q8)', () => {
  it('sans payments.view, le nombre de paiements en retard n\'est pas communiqué', () => {
    const result = redactPilotageByPermissions(pilotage, has('students.view'));
    expect(result.risks.studentPayments).toBeNull();
    expect(result.risks.studentGrades).toBe(3);
  });

  it('avec payments.view, il l\'est', () => {
    expect(redactPilotageByPermissions(pilotage, has('students.view', 'payments.view')).risks.studentPayments).toBe(64);
  });

  it('sans teachers.view ni attendance.view, aucun chiffre sur les professeurs', () => {
    const result = redactPilotageByPermissions(pilotage, has('students.view'));
    expect(result.risks.teacherAbsences).toBeNull();
    expect(result.risks.teacherLateness).toBeNull();
    expect(result.risks.teachersAtRisk).toBeNull();
    expect(result.population.activeTeachers).toBeNull();
  });

  it('avec attendance.view ou teachers.view, les chiffres professeurs sont visibles', () => {
    for (const permission of ['attendance.view', 'teachers.view'] as const) {
      const result = redactPilotageByPermissions(pilotage, has(permission));
      expect(result.risks.teachersAtRisk).toBe(6);
      expect(result.population.activeTeachers).toBe(6);
    }
  });

  it('sans students.view ni attendance.view, aucun chiffre sur les élèves', () => {
    const result = redactPilotageByPermissions(pilotage, has('teachers.view'));
    expect(result.risks.studentAbsences).toBeNull();
    expect(result.risks.studentGrades).toBeNull();
    expect(result.population.activeStudents).toBeNull();
  });

  it('sans evaluations.view, aucune moyenne par niveau', () => {
    expect(redactPilotageByPermissions(pilotage, has('students.view')).academic).toEqual([]);
    expect(redactPilotageByPermissions(pilotage, has('evaluations.view')).academic).toHaveLength(1);
  });

  it('ne modifie pas l\'objet d\'origine', () => {
    redactPilotageByPermissions(pilotage, has());
    expect(pilotage.risks.studentPayments).toBe(64);
  });
});
