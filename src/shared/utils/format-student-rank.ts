/** Formate uniquement un rang d'élève ; l'appelant choisit son état non renseigné. */
/** Rang dense ; un rang partagé est suivi de « ex æquo » (décision Serge, Q-T12-6). */
export function formatStudentRank(rank: number | null | undefined, tied = false): string | null {
  if (typeof rank !== 'number' || !Number.isSafeInteger(rank) || rank < 1) return null;
  return `${rank === 1 ? '1er' : `${rank}ème`}${tied === true ? ' ex æquo' : ''}`;
}

export function formatStudentRankWithHeadcount(
  rank: number | null | undefined,
  headcount: number | null | undefined,
  tied = false,
): string | null {
  const label = formatStudentRank(rank, tied);
  if (!label) return null;
  return typeof headcount === 'number' && Number.isSafeInteger(headcount) && headcount > 0
    ? `${label} / ${headcount}`
    : label;
}
