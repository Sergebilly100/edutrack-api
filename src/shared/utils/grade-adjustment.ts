/**
 * Bonus / malus d'une note spontanée (décision de Serge, nov. 2026) : les points s'ajoutent à la
 * note d'un devoir, ou s'en retirent. La note retenue reste dans le barème du devoir (0 à max).
 * Partagé par le calcul des moyennes, le tableau de bord et le portail parent.
 */
const roundScore = (value: number): number => Math.round(value * 1000) / 1000;

export const sumAdjustmentPoints = (points: readonly number[]): number =>
  roundScore(points.reduce((total, value) => total + value, 0));

export const retainedScore = (score: number, maxScore: number, points: readonly number[]): number =>
  Math.min(maxScore, Math.max(0, roundScore(score + sumAdjustmentPoints(points))));
