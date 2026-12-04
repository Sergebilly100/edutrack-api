import { civilDateSchema } from '../../shared/utils/date-validation.js';
import { z } from 'zod';

const isoDateSchema = civilDateSchema;
const positiveDecimalSchema = z.number().finite().positive();
const abbreviationSchema = z.string().trim().max(30).nullable().transform((value) => value || null);

export const academicIdParamsSchema = z.object({ id: z.string().uuid() });

export const listSubjectsQuerySchema = z.object({
  levelId: z.string().uuid().optional(),
});

export const createSubjectBodySchema = z.object({
  levelId: z.string().uuid(),
  name: z.string().trim().min(1).max(100),
  abbreviation: abbreviationSchema.optional(),
  coefficient: positiveDecimalSchema,
});

const batchSubjectAssignmentSchema = z.object({
  levelId: z.string().uuid(),
  coefficient: positiveDecimalSchema,
});

const uniqueBatchAssignments = <T extends { assignments: Array<{ levelId: string; subjectId?: string }> }>(
  input: T,
  context: z.RefinementCtx
) => {
  const seenLevelIds = new Set<string>();
  const seenSubjectIds = new Set<string>();
  input.assignments.forEach((assignment, index) => {
    if (seenLevelIds.has(assignment.levelId)) {
      context.addIssue({
        code: 'custom',
        message: 'Chaque niveau ne peut être choisi qu’une fois.',
        path: ['assignments', index, 'levelId'],
      });
    }
    seenLevelIds.add(assignment.levelId);

    if (assignment.subjectId && seenSubjectIds.has(assignment.subjectId)) {
      context.addIssue({
        code: 'custom',
        message: 'Chaque matière ne peut être choisie qu’une fois.',
        path: ['assignments', index, 'subjectId'],
      });
    }
    if (assignment.subjectId) seenSubjectIds.add(assignment.subjectId);
  });
};

export const createSubjectsBulkBodySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    abbreviation: abbreviationSchema.optional(),
    assignments: z.array(batchSubjectAssignmentSchema).min(1).max(100),
  })
  .superRefine(uniqueBatchAssignments);

export const updateSubjectsBulkBodySchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    abbreviation: abbreviationSchema.optional(),
    assignments: z.array(batchSubjectAssignmentSchema.extend({
      subjectId: z.string().uuid().optional(),
    })).min(1).max(100).refine(
      (assignments) => assignments.some((assignment) => assignment.subjectId !== undefined),
      { message: 'Choisissez au moins une matière existante.', path: ['assignments'] }
    ),
  })
  .superRefine(uniqueBatchAssignments);

export const updateSubjectBodySchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    abbreviation: abbreviationSchema.optional(),
    coefficient: positiveDecimalSchema.optional(),
  })
  .refine((input) => input.name !== undefined || input.coefficient !== undefined || input.abbreviation !== undefined, {
    message: 'Modifiez au moins un champ.',
  });

export const listGradingPeriodsQuerySchema = z.object({
  schoolYearId: z.string().uuid().optional(),
});

export const createGradingPeriodBodySchema = z
  .object({
    schoolYearId: z.string().uuid(),
    type: z.enum(['trimester', 'semester']),
    orderIndex: z.number().int().positive(),
    label: z.string().trim().min(1).max(100),
    startDate: isoDateSchema,
    reviewStartDate: isoDateSchema,
    endDate: isoDateSchema,
  })
  .refine((input) => input.startDate <= input.endDate, {
    message: 'La date de fin doit être postérieure ou égale à la date de début.',
    path: ['startDate'],
  }).refine((input) => input.startDate <= input.reviewStartDate && input.reviewStartDate <= input.endDate, {
    message: 'Le début de revue (arrêt des notes) doit se situer entre le début et la fin de la période.', path: ['reviewStartDate'],
  });

export const updateGradingPeriodBodySchema = z
  .object({
    orderIndex: z.number().int().positive().optional(),
    label: z.string().trim().min(1).max(100).optional(),
    startDate: isoDateSchema.optional(),
    reviewStartDate: isoDateSchema.optional(),
    endDate: isoDateSchema.optional(),
  })
  .refine((input) => Object.values(input).some((value) => value !== undefined), {
    message: 'Modifiez au moins un champ.',
  })
  .refine(
    (input) => !input.startDate || !input.endDate || input.startDate <= input.endDate,
    { message: 'La date de fin doit être postérieure ou égale à la date de début.', path: ['startDate'] }
  );

/** Plusieurs périodes d'une année enregistrées ensemble : seul l'état final du calendrier est contrôlé. */
export const updateGradingCalendarBodySchema = z.object({
  periods: z.array(z.object({
    id: z.string().uuid(),
    startDate: isoDateSchema,
    reviewStartDate: isoDateSchema,
    endDate: isoDateSchema,
  })).min(1).max(3)
    .refine((periods) => new Set(periods.map((period) => period.id)).size === periods.length, { message: 'Chaque période ne peut figurer qu’une fois.' }),
});

export const createEvaluationBodySchema = z.object({
  lessonSlotId: z.string().uuid().optional(),
  subjectId: z.string().uuid(),
  classId: z.string().uuid(),
  gradingPeriodId: z.string().uuid(),
  type: z.enum(['scheduled', 'spontaneous']),
  coefficient: positiveDecimalSchema,
  label: z.string().trim().min(1).max(150),
  evaluationDate: isoDateSchema.optional(),
}).superRefine((input, context) => {
  if (input.type === 'scheduled' && !input.evaluationDate) {
    context.addIssue({ code: 'custom', message: 'La date de l’évaluation est obligatoire.', path: ['evaluationDate'] });
  }
});

/** Correction d'une évaluation programmée par son professeur (libellé, coefficient, date). */
export const updateEvaluationBodySchema = z.object({
  label: z.string().trim().min(1).max(150).optional(),
  coefficient: positiveDecimalSchema.optional(),
  evaluationDate: isoDateSchema.optional(),
}).refine((input) => input.label !== undefined || input.coefficient !== undefined || input.evaluationDate !== undefined, {
  message: 'Indiquez au moins une modification',
});

export const upsertEvaluationGradeBodySchema = z
  .object({
    studentId: z.string().uuid(),
    score: z.number().finite().nonnegative().nullable(),
    maxScore: positiveDecimalSchema,
    comment: z.string().trim().max(2000).nullable().optional(),
    /** « absent » ou « dispensé » : remplace la note (qui doit alors être nulle). */
    status: z.enum(['absent', 'exempt']).nullable().optional(),
  })
  .refine((input) => input.score === null || input.score <= input.maxScore, {
    message: 'La note ne peut pas dépasser le barème.',
    path: ['score'],
  })
  .refine((input) => !input.status || input.score === null, {
    message: 'Un élève absent ou dispensé n’a pas de note',
    path: ['status'],
  });

export const completionBodySchema = z.object({
  classId: z.string().uuid(),
  subjectId: z.string().uuid(),
  gradingPeriodId: z.string().uuid(),
  status: z.enum(['in_progress', 'completed']),
});

export const completionQuerySchema = z.object({
  classId: z.string().uuid(),
  gradingPeriodId: z.string().uuid(),
});

export type CreateSubjectInput = z.infer<typeof createSubjectBodySchema>;
export type CreateSubjectsBulkInput = z.infer<typeof createSubjectsBulkBodySchema>;
export type UpdateSubjectsBulkInput = z.infer<typeof updateSubjectsBulkBodySchema>;
export type UpdateSubjectInput = z.infer<typeof updateSubjectBodySchema>;
export type CreateGradingPeriodInput = z.infer<typeof createGradingPeriodBodySchema>;
export type UpdateGradingPeriodInput = z.infer<typeof updateGradingPeriodBodySchema>;
export type UpdateGradingCalendarInput = z.infer<typeof updateGradingCalendarBodySchema>;
export type CreateEvaluationInput = z.infer<typeof createEvaluationBodySchema>;
export type UpdateEvaluationInput = z.infer<typeof updateEvaluationBodySchema>;
export type UpsertEvaluationGradeInput = z.infer<typeof upsertEvaluationGradeBodySchema>;
export type CompletionInput = z.infer<typeof completionBodySchema>;

/** Déclaration « sans évaluation » : même périmètre qu'une validation, sans statut à choisir. */
export const noEvaluationBodySchema = completionBodySchema.omit({ status: true });

/**
 * Réponse du professeur à une réclamation de bulletin (refonte nov. 2026) : la note a été corrigée,
 * ou elle est maintenue (justification obligatoire). Dans les deux cas les moyennes sont revalidées.
 */
export const claimResponseBodySchema = z.object({
  outcome: z.enum(['corrected', 'grade_maintained']),
  comment: z.string().trim().max(2000).optional(),
}).refine((body) => body.outcome !== 'grade_maintained' || (body.comment?.length ?? 0) >= 10, {
  message: 'Expliquez en au moins 10 caractères pourquoi la note est maintenue',
  path: ['comment'],
});
export const claimResponseParamsSchema = z.object({ id: z.string().uuid() });
export type ClaimResponseInput = z.infer<typeof claimResponseBodySchema>;

export type TeacherClaimItem = {
  id: string;
  classId: string;
  className: string;
  subjectId: string;
  subjectName: string;
  gradingPeriodId: string;
  periodLabel: string;
  studentId: string | null;
  studentName: string | null;
  reason: string;
  createdAt: string;
  requestedByName: string | null;
  decisionReason: string | null;
  decidedAt: string | null;
  phase: string | null;
};

/** Une évaluation de la matière, avec la note de l'élève concerné par la réclamation. */
export type TeacherClaimEvaluation = {
  id: string;
  label: string;
  type: string;
  evaluationDate: string | null;
  coefficient: number;
  /** Note de l'élève concerné ; null pour une réclamation de classe ou une note non saisie. */
  score: number | null;
  maxScore: number | null;
  comment: string | null;
  gradedCount: number;
  /** Moyenne de la classe à cette évaluation, ramenée sur 20. */
  classAverage: number | null;
};

export type TeacherClaimAdjustment = { id: string; points: number; reason: string; appliesTo: string; evaluationId: string | null };

export type TeacherClaimDetail = {
  claim: TeacherClaimItem;
  evaluations: TeacherClaimEvaluation[];
  adjustments: TeacherClaimAdjustment[];
};

export type SubjectItem = {
  id: string;
  levelId: string;
  levelName: string;
  name: string;
  abbreviation: string | null;
  coefficient: number;
};

export type GradingPeriodItem = {
  id: string;
  schoolYearId: string;
  schoolYearStatus: 'draft' | 'active' | 'closed';
  type: 'trimester' | 'semester';
  orderIndex: number;
  label: string;
  startDate: string;
  reviewStartDate: string;
  endDate: string;
  notesEntryOpen: boolean;
  conductReviewOpen: boolean;
  bulletinGenerationAvailable: boolean;
  isClosed: boolean;
  closedClassIds: string[];
  /** Classes dont les bulletins sont rouverts par une réclamation : la période reste terminée pour les autres. */
  correctionClassIds: string[];
  hasGeneratedCards: boolean;
  /** Toutes les classes actives avec inscriptions confirmées ont leurs bulletins. */
  isCompleted: boolean;
  /** Compatibilité des anciens consommateurs : saisie ou revue ouverte. */
  isCurrent: boolean;
};

export const evaluationsScopeQuerySchema = z.object({
  classId: z.string().uuid(),
  gradingPeriodId: z.string().uuid(),
  date: isoDateSchema.optional(),
});
export const entryPeriodQuerySchema = z.object({
  classId: z.string().uuid(),
  date: isoDateSchema,
});
export type EvaluationsScopeQuery = z.infer<typeof evaluationsScopeQuerySchema>;

const spontaneousGradeContextSchema = z.object({
  lessonSlotId: z.string().uuid(),
  subjectId: z.string().uuid(),
  classId: z.string().uuid(),
  gradingPeriodId: z.string().uuid(),
  evaluationDate: isoDateSchema,
  studentId: z.string().uuid(),
  comment: z.string().trim().min(1).max(2000),
});

/**
 * Note spontanée (décision de Serge, nov. 2026) : le professeur choisit à chaque note.
 * - `grade` : note sur 20 qui compte comme une évaluation, avec son coefficient ;
 * - `bonus` : points ajoutés ou retirés à la note d'un devoir (`evaluationId`), ou au prochain
 *   devoir quand `evaluationId` est absent.
 * Un ancien client (PWA en cache) qui envoie encore `{ adjustment }` crée un bonus « prochain devoir ».
 */
export const spontaneousGradeBodySchema = z.preprocess(
  (body) => {
    if (body && typeof body === 'object' && !('kind' in body) && 'adjustment' in body) {
      const { adjustment, ...rest } = body as Record<string, unknown>;
      return { ...rest, kind: 'bonus', points: adjustment };
    }
    return body;
  },
  z.discriminatedUnion('kind', [
    spontaneousGradeContextSchema.extend({
      kind: z.literal('grade'),
      score: z.number().finite().min(0).max(20),
      coefficient: z.number().finite().positive().max(20),
    }),
    spontaneousGradeContextSchema.extend({
      kind: z.literal('bonus'),
      points: z.number().finite().min(-20).max(20).refine((value) => value !== 0, {
        message: 'Le bonus ou le malus doit être différent de zéro',
      }),
      evaluationId: z.string().uuid().nullable().optional(),
    }),
  ])
);
export type SpontaneousGradeInput = z.infer<typeof spontaneousGradeBodySchema>;
export type SpontaneousBonusInput = Extract<SpontaneousGradeInput, { kind: 'bonus' }>;
export type SpontaneousScoreInput = Extract<SpontaneousGradeInput, { kind: 'grade' }>;

/** Rattachement d'un bonus / malus : un devoir précis, ou `null` pour le prochain devoir. */
export const updateGradeAdjustmentBodySchema = z.object({
  evaluationId: z.string().uuid().nullable(),
});
export type UpdateGradeAdjustmentInput = z.infer<typeof updateGradeAdjustmentBodySchema>;
