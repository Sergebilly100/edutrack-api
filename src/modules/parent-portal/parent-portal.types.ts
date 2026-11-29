import { civilMonthSchema, civilWeekSchema } from '../../shared/utils/date-validation.js';
import { normalizeIvorianPhone } from '../../shared/utils/phone.js';
import { z } from 'zod';

export const parentLoginSchema = z.object({
  phone: z.preprocess(
    (value) => (typeof value === 'string' ? normalizeIvorianPhone(value) : value),
    z.string().trim().regex(/^225\d{10}$/)
  ),
  password: z.string().min(1),
});

export const parentStudentIdParamsSchema = z.object({
  studentId: z.string().uuid(),
});

export const parentScheduleQuerySchema = z.object({
  week: civilWeekSchema,
});

export const parentAbsencesQuerySchema = z.object({
  month: civilMonthSchema,
});

export const parentGradesQuerySchema = z.object({
  gradingPeriodId: z.string().uuid().optional(),
});

export const parentChangePasswordSchema = z.object({
  current_password: z.string().min(1),
  new_password: z
    .string()
    .min(8, 'Le mot de passe doit contenir au moins 8 caractères')
    .regex(/[A-Z]/, 'Le mot de passe doit contenir au moins une majuscule')
    .regex(/[0-9]/, 'Le mot de passe doit contenir au moins un chiffre'),
});

export const parentNotificationParamsSchema = z.object({
  notificationId: z.string().uuid(),
});

export const parentNotificationsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export type ParentStudentSummary = {
  id: string;
  first_name: string;
  last_name: string;
  class_name: string;
};

export type ParentSubscriptionStatus = 'active' | 'expired' | 'cancelled';

export type ParentNotificationType =
  | 'payment_reminder'
  | 'evaluation.planifiee'
  | 'notes.disponibles'
  | 'cahier.publie'
  | 'daily_summary';

export type ParentNotification = {
  id: string;
  type: ParentNotificationType;
  message: string;
  /** Texte court (fil pédagogique), jamais de valeur de note. */
  body: string | null;
  /** Écran cible dans le portail parent. */
  link: string | null;
  createdAt: string;
  readAt: string | null;
  studentId: string | null;
  studentName: string | null;
};

export type ParentGradePeriod = {
  id: string;
  label: string;
  isCurrent: boolean;
};

export type ParentGradeEvaluation = {
  id: string;
  label: string;
  date: string | null;
  type: 'scheduled' | 'spontaneous';
  coefficient: number;
  score: number;
  maxScore: number;
  /** Justificatif donné par le professeur pour une note spontanée sur 20 ; absent pour un devoir. */
  reason?: string;
  /** Note retenue quand des bonus / malus s'appliquent à ce devoir (bornée au barème). */
  retainedScore?: number;
};

/**
 * Bonus / malus donné pendant un cours :
 * - `applied` : ajouté ou retiré à la note du devoir `evaluationId` ;
 * - `pending` : attend le prochain devoir du professeur ;
 * - `average` : ancienne note spontanée (avant nov. 2026), ajoutée à la moyenne de la matière.
 */
export type ParentGradeAdjustment = {
  id: string;
  date: string;
  points: number;
  reason: string;
  status: 'applied' | 'pending' | 'average';
  evaluationId: string | null;
};

export type ParentGradeSubject = {
  id: string;
  name: string;
  average: number | null;
  evaluations: ParentGradeEvaluation[];
  adjustments: ParentGradeAdjustment[];
};

export type ParentGradesResponse = {
  schoolYear: { id: string; label: string };
  periods: ParentGradePeriod[];
  selectedGradingPeriodId: string | null;
  subjects: ParentGradeSubject[];
  conductGrade: number | null;
  resultsInRevision: boolean;
};
