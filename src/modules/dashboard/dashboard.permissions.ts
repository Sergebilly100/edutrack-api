import type { PermissionKey } from '../../shared/types/index.js';

type HasPermission = (permission: PermissionKey) => boolean;

type PilotageRisks = {
  studentAbsences: number;
  studentGrades: number;
  studentPayments: number;
  teacherAbsences: number;
  teacherLateness: number;
  teachersAtRisk: number;
};

type PilotagePopulation = { activeStudents: number; activeTeachers: number; activeClasses: number };

type Pilotage = { population: PilotagePopulation; risks: PilotageRisks; academic: unknown[] } & Record<string, unknown>;

type Nullable<T> = { [K in keyof T]: T[K] | null };

export type RedactedPilotage<P extends Pilotage> = Omit<P, 'population' | 'risks'> & {
  population: Nullable<PilotagePopulation>;
  risks: Nullable<PilotageRisks>;
};

/**
 * Règle de Serge (Q8) : aucun chiffre pour lequel l'utilisateur n'a pas la permission.
 * Mêmes permissions que les routes `/risk/students` et `/risk/teachers` : élèves = students.view ou
 * attendance.view, professeurs = teachers.view ou attendance.view, paiements = payments.view.
 * La performance académique par niveau demande evaluations.view (c'est la permission de la page « Détails » vers laquelle le bloc renvoie).
 * Le directeur a toutes les permissions effectives, donc ne voit aucune différence.
 */
export const redactPilotageByPermissions = <P extends Pilotage>(
  pilotage: P,
  has: HasPermission
): RedactedPilotage<P> => {
  const canSeeStudents = has('students.view') || has('attendance.view');
  const canSeeTeachers = has('teachers.view') || has('attendance.view');
  const canSeePayments = has('payments.view');
  const { population, risks } = pilotage;

  return {
    ...pilotage,
    academic: has('evaluations.view') ? pilotage.academic : [],
    population: {
      activeStudents: canSeeStudents ? population.activeStudents : null,
      activeTeachers: canSeeTeachers ? population.activeTeachers : null,
      activeClasses: population.activeClasses,
    },
    risks: {
      studentAbsences: canSeeStudents ? risks.studentAbsences : null,
      studentGrades: canSeeStudents ? risks.studentGrades : null,
      studentPayments: canSeePayments ? risks.studentPayments : null,
      teacherAbsences: canSeeTeachers ? risks.teacherAbsences : null,
      teacherLateness: canSeeTeachers ? risks.teacherLateness : null,
      teachersAtRisk: canSeeTeachers ? risks.teachersAtRisk : null,
    },
  };
};
