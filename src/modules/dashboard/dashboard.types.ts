import { civilMonthSchema, civilDateSchema } from '../../shared/utils/date-validation.js';
import { z } from 'zod';

export const dashboardStatsQuerySchema = z.object({
  date: civilDateSchema
    .optional()
    .default(() => new Date().toISOString().slice(0, 10)),
  month: civilMonthSchema
    .optional()
    .default(() => new Date().toISOString().slice(0, 7)),
});

export type DashboardStatsQuery = z.infer<typeof dashboardStatsQuerySchema>;

export const dashboardPilotageQuerySchema = z.object({
  schoolYearId: z.string().uuid().optional(),
  gradingPeriodId: z.string().uuid().optional(),
});

export type TeacherAttendanceStats = {
  globalRate: number;
  partTime: {
    rate: number;
    present: number;
    expected: number;
  };
  fullTime: {
    rate: number;
    present: number;
    expected: number;
  };
};

export type StudentAttendanceStats = {
  /** Présents / élèves appelés (appels faits) ; null tant qu'aucun appel n'est fait. */
  rate: number | null;
  present: number;
  absent: number;
  /** Absences justifiées par la vie scolaire (jamais comptées présentes). */
  excused: number;
  /** Élèves pas encore appelés sur les cours assurés ou à venir. */
  notMarked: number;
  /** Élèves attendus sur les cours assurés ou à venir (hors cours non assurés). */
  total: number;
  courses: {
    total: number;
    /** Cours où l'appel a été fait. */
    rollcallDone: number;
    /** Cours non assurés (professeur absent) : exclus du taux. */
    notHeld: number;
    /** Cours à venir, en cours ou terminés sans appel. */
    pending: number;
  };
};

export type SalaryStats = {
  monthlyTotal: number;
  toPayCurrentPeriod: number;
  totalPaid: number;
  remainingToPay: number;
  economy: {
    label: string;
    plannedHours: number;
    completedHours: number;
    savedAmount: number;
  };
};

export type SubscriptionStats = {
  isEnabled: boolean;
  collectedAmount: number;
  activeSubscribers: number;
  collectionRate: number;
  expectedAmount: number;
};

export type DashboardStats = {
  teacherAttendance: TeacherAttendanceStats;
  studentAttendance: StudentAttendanceStats;
  salaries: SalaryStats;
  subscriptions: SubscriptionStats;
};
