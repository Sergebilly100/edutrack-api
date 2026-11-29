import { z } from 'zod';

export const generateReportCardBodySchema = z.object({
  class_id: z.string().uuid(),
  grading_period_id: z.string().uuid(),
});

export type GenerateReportCardBody = z.infer<typeof generateReportCardBodySchema>;

export const reportCardIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const readinessQuerySchema = z.object({
  grading_period_id: z.string().uuid(),
});

export const reportCardClassesQuerySchema = z.object({
  schoolYearId: z.string().uuid(),
});

export const parentReportCardsQuerySchema = z.object({
  schoolYearId: z.string().uuid().optional(),
});

export const publishBulkBodySchema = z.object({
  class_id: z.string().uuid().optional(),
  grading_period_id: z.string().uuid(),
});

export const createReportCardClaimBodySchema = z.object({
  classId: z.string().uuid(),
  studentId: z.string().uuid().optional(),
  subjectId: z.string().uuid(),
  gradingPeriodId: z.string().uuid(),
  reason: z.string().trim().min(10).max(4000),
});

export const decideReportCardClaimBodySchema = z.object({
  decision: z.enum(['approved', 'refused']),
  reason: z.string().trim().min(10).max(4000),
});

export const reportCardClaimQuerySchema = z.object({
  schoolYearId: z.string().uuid().optional(),
  gradingPeriodId: z.string().uuid().optional(),
  classId: z.string().uuid().optional(),
  studentId: z.string().uuid().optional(),
  subjectId: z.string().uuid().optional(),
  status: z.enum(['open', 'pending_exceptional_authorization', 'approved', 'refused', 'cancelled', 'corrected', 'regenerated', 'republished']).optional(),
});

export const declareNoEvaluationBodySchema = z.object({
  classId: z.string().uuid(),
  subjectId: z.string().uuid(),
  gradingPeriodId: z.string().uuid(),
});

/** Relance du professeur : clôturer et valider les moyennes d'une matière avant la génération des bulletins. */
export const subjectClosureReminderBodySchema = declareNoEvaluationBodySchema.extend({
  force: z.boolean().optional().default(false),
});

export const subjectClosureRemindersQuerySchema = z.object({
  classId: z.string().uuid(),
  gradingPeriodId: z.string().uuid(),
});

export const claimIdParamsSchema = z.object({ id: z.string().uuid() });

export type PublishBulkBody = z.infer<typeof publishBulkBodySchema>;

export type ReportCardLineItem = {
  id: string;
  subjectId: string | null;
  subjectName: string | null;
  lineType: 'subject' | 'conduct';
  average: number;
  coefficient: number;
  rank: number | null;
  /** Rang partagé avec un autre élève de la classe (« ex æquo », Q-T12-6). */
  rankTied: boolean;
};

export type ReportCardDetail = {
  id: string;
  studentId: string;
  studentName: string;
  classId: string;
  className: string;
  gradingPeriodId: string;
  periodLabel: string;
  schoolYearLabel: string;
  generalAverage: number;
  rank: number;
  rankTied: boolean;
  classAverage: number;
  classMinAverage: number;
  classMaxAverage: number;
  classHeadcount: number;
  /** Moyenne générale annuelle figée (bulletin de dernière période uniquement, sinon null). */
  annualAverage: number | null;
  /** Responsable des conduites de la classe, figé à la génération (dernière période). */
  conductResponsibleName: string | null;
  yearEndDecision: {
    decision: 'promoted' | 'repeat' | 'expelled';
  } | null;
  status: 'generated' | 'published';
  generatedAt: string;
  publishedAt: string | null;
  lines: ReportCardLineItem[];
};

export type ReportCardSummaryItem = {
  id: string;
  studentId: string;
  studentName: string;
  generalAverage: number;
  annualAverage?: number | null;
  rank: number;
  status: 'generated' | 'published';
};

export type ClassReadiness = {
  classId: string;
  className: string;
  headcount: number;
  studentsWithGeneralAverage: number;
  studentsWithFinalConduct: number;
  subjects: Array<{
    subjectId: string;
    subjectName: string;
    completedCount: number;
    expectedCount: number;
    complete: boolean;
  }>;
  readyToGenerate: boolean;
};
