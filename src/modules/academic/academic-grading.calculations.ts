import { retainedScore, sumAdjustmentPoints } from '../../shared/utils/grade-adjustment.js';

export const ACADEMIC_AVERAGE_SCALE = 20;

export type WeightedEvaluationGrade = {
  score: number;
  maxScore: number;
  coefficient: number;
};

export type WeightedSubjectAverage = {
  average: number | null;
  coefficient: number;
};

const roundAverage = (value: number): number => Math.round(value * 1000) / 1000;

export const calculateSubjectAverage = (
  grades: readonly WeightedEvaluationGrade[]
): number | null => {
  if (grades.length === 0) {
    return null;
  }

  let weightedTotal = 0;
  let coefficientTotal = 0;

  for (const grade of grades) {
    if (grade.maxScore <= 0 || grade.coefficient <= 0) {
      throw new Error('Le barème et le coefficient doivent être positifs.');
    }
    if (grade.score < 0 || grade.score > grade.maxScore) {
      throw new Error('La note doit être comprise entre 0 et le barème.');
    }

    const normalizedScore = (grade.score / grade.maxScore) * ACADEMIC_AVERAGE_SCALE;
    weightedTotal += normalizedScore * grade.coefficient;
    coefficientTotal += grade.coefficient;
  }

  return roundAverage(weightedTotal / coefficientTotal);
};

export const calculateGeneralAverage = (
  subjects: readonly WeightedSubjectAverage[]
): number | null => {
  const gradedSubjects = subjects.filter(
    (subject): subject is { average: number; coefficient: number } =>
      subject.average !== null
  );

  if (gradedSubjects.length === 0) {
    return null;
  }

  let weightedTotal = 0;
  let coefficientTotal = 0;

  for (const subject of gradedSubjects) {
    if (subject.coefficient <= 0) {
      throw new Error('Le coefficient de la matière doit être positif.');
    }
    weightedTotal += subject.average * subject.coefficient;
    coefficientTotal += subject.coefficient;
  }

  return roundAverage(weightedTotal / coefficientTotal);
};

export type StudentPeriodGrade = {
  evaluationId: string;
  subjectId: string;
  subjectCoefficient: number;
  score: number;
  maxScore: number;
  coefficient: number;
};

export type StudentPeriodAdjustment = {
  subjectId: string;
  points: number;
  evaluationId: string | null;
  appliesTo: 'evaluation' | 'average';
};

/**
 * Moyennes par matière d'un élève sur une période (décision de Serge, nov. 2026) :
 * - toute note compte avec son coefficient d'évaluation (devoir programmé ou note spontanée sur 20) ;
 * - un bonus / malus rattaché à un devoir modifie la note retenue de ce devoir (bornée au barème) ;
 * - un bonus / malus en attente de devoir ne compte pas encore ;
 * - une note spontanée V1 conservée (`average`) garde l'ancien calcul : points ajoutés à la moyenne.
 */
export const calculateStudentSubjectAverages = (
  grades: readonly StudentPeriodGrade[],
  adjustments: readonly StudentPeriodAdjustment[]
): Array<{ subjectId: string; average: number; coefficient: number }> => {
  const pointsByEvaluation = new Map<string, number[]>();
  const averagePointsBySubject = new Map<string, number[]>();
  for (const adjustment of adjustments) {
    if (adjustment.appliesTo === 'average') {
      averagePointsBySubject.set(adjustment.subjectId, [...(averagePointsBySubject.get(adjustment.subjectId) ?? []), adjustment.points]);
    } else if (adjustment.evaluationId) {
      pointsByEvaluation.set(adjustment.evaluationId, [...(pointsByEvaluation.get(adjustment.evaluationId) ?? []), adjustment.points]);
    }
  }

  const subjects = new Map<string, { coefficient: number; grades: WeightedEvaluationGrade[] }>();
  for (const grade of grades) {
    const subject = subjects.get(grade.subjectId) ?? { coefficient: grade.subjectCoefficient, grades: [] };
    subject.grades.push({
      score: retainedScore(grade.score, grade.maxScore, pointsByEvaluation.get(grade.evaluationId) ?? []),
      maxScore: grade.maxScore,
      coefficient: grade.coefficient,
    });
    subjects.set(grade.subjectId, subject);
  }

  const averages: Array<{ subjectId: string; average: number; coefficient: number }> = [];
  for (const [subjectId, subject] of subjects) {
    const baseAverage = calculateSubjectAverage(subject.grades);
    if (baseAverage === null) continue;
    const averagePoints = sumAdjustmentPoints(averagePointsBySubject.get(subjectId) ?? []);
    averages.push({
      subjectId,
      average: roundAverage(Math.max(0, Math.min(ACADEMIC_AVERAGE_SCALE, baseAverage + averagePoints))),
      coefficient: subject.coefficient,
    });
  }
  return averages;
};
