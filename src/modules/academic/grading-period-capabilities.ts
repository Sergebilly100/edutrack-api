import { todayInBusinessTimezone } from '../../shared/utils/business-time.js';

export type PeriodDates = {
  startDate: string;
  reviewStartDate: string;
  endDate: string;
};

export const getPeriodCapabilities = (
  period: PeriodDates,
  previousReviewStartDate: string | null,
  isCompleted: boolean,
  today: string = todayInBusinessTimezone(),
  schoolYearActive = true,
) => {
  // Le début de revue organise la conduite et les bulletins ; seul l'état de
  // la matière et la clôture de la classe verrouillent les notes.
  const notesEntryOpen = !isCompleted;
  const conductReviewOpen = schoolYearActive && !isCompleted
    && today >= period.reviewStartDate && today <= period.endDate;
  return {
    notesEntryOpen,
    conductReviewOpen,
    bulletinGenerationAvailable: schoolYearActive && !isCompleted && today >= period.reviewStartDate,
    isClosed: isCompleted,
  };
};

/**
 * Une classe est-elle verrouillée sur cette période ? Une classe dont les bulletins sont rouverts par une
 * réclamation (`correctionClassIds`) ne l'est plus, même si la période reste terminée pour l'ensemble de l'école.
 */
export const isClassClosedInPeriod = (
  period: { isCompleted: boolean; closedClassIds: string[]; correctionClassIds?: string[] },
  classId: string,
): boolean => !(period.correctionClassIds ?? []).includes(classId)
  && (period.isCompleted || period.closedClassIds.includes(classId));

export const validatePeriodSequence = (periods: Array<PeriodDates & { orderIndex: number }>): string | null => {
  const ordered = [...periods].sort((a, b) => a.orderIndex - b.orderIndex);
  for (const [index, period] of ordered.entries()) {
    if (period.startDate > period.reviewStartDate || period.reviewStartDate > period.endDate) {
      return 'Le début de revue (arrêt des notes) doit se situer entre le début et la fin de la période';
    }
    const previous = ordered[index - 1];
    if (previous && (period.startDate <= previous.startDate || period.startDate > previous.reviewStartDate || period.reviewStartDate <= previous.reviewStartDate)) {
      return 'La période suivante doit commencer après le début de la précédente, au plus tard au début de sa revue, et sa propre revue doit commencer plus tard';
    }
  }
  return null;
};

// Existing schools can have several legacy gaps. A director must be able to
// repair one boundary without being blocked by another, untouched boundary.
export const validatePeriodChange = (
  periods: Array<PeriodDates & { orderIndex: number }>,
  changedOrderIndex: number,
): string | null => {
  const ordered = [...periods].sort((a, b) => a.orderIndex - b.orderIndex);
  const index = ordered.findIndex((period) => period.orderIndex === changedOrderIndex);
  if (index < 0) return 'Période introuvable dans le calendrier';
  return validatePeriodSequence(ordered.slice(Math.max(0, index - 1), index + 2));
};

