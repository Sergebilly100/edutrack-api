import { z } from 'zod';

export const classDecisionSchema = z.enum(['promoted', 'repeat', 'expelled']);
export type ClassDecisionValue = z.infer<typeof classDecisionSchema>;

export const classDecisionStudentParamsSchema = z.object({
  studentId: z.string().uuid(),
});

export const listClassDecisionsQuerySchema = z.object({
  level_id: z.string().uuid().optional(),
  class_id: z.string().uuid().optional(),
});

export const validateClassDecisionBodySchema = z
  .object({
    finalDecision: classDecisionSchema,
    nextLevelId: z.string().uuid().nullable().default(null),
  })
  .strict();

export type ValidateClassDecisionInput = z.infer<typeof validateClassDecisionBodySchema>;

const bulkDecisionRuleSchema = z
  .object({
    finalDecision: classDecisionSchema,
    nextLevelId: z.string().uuid().nullable(),
  })
  .strict();

export const bulkClassDecisionsBodySchema = z
  .object({
    levelId: z.string().uuid().optional(),
    classId: z.string().uuid().optional(),
    threshold: z.number().min(0).max(20),
    atOrAbove: bulkDecisionRuleSchema,
    below: bulkDecisionRuleSchema,
  })
  .strict()
  .refine((value) => value.levelId || value.classId, {
    message: 'Choisissez un niveau ou une classe.',
    path: ['levelId'],
  });

export type BulkClassDecisionsInput = z.infer<typeof bulkClassDecisionsBodySchema>;

export type EndOfYearSchoolYear = {
  id: string;
  label: string;
  endDate: string;
  endOfYearReviewStartDate: string;
};

export type ClassDecisionItem = {
  studentId: string;
  studentFirstName: string;
  studentLastName: string;
  studentMatricule: string | null;
  className: string;
  currentLevelId: string;
  currentLevelName: string;
  /** Moyenne générale ANNUELLE (moyenne des périodes) : base de la décision de passage. */
  annualAverage: number | null;
  /** Motif lisible quand la moyenne annuelle n'est pas encore disponible (sinon null). */
  annualAverageMissingReason?: string | null;
  suggestedDecision: ClassDecisionValue | null;
  finalDecision: ClassDecisionValue | null;
  nextLevelId: string | null;
  nextLevelName: string | null;
  validatedAt: string | null;
};

export type BulkClassDecisionPreviewItem = ClassDecisionItem & {
  proposedDecision: ClassDecisionValue | null;
  proposedNextLevelId: string | null;
  proposedNextLevelName: string | null;
  isEligible: boolean;
  /** ALREADY_RE_ENROLLED : élève déjà inscrit l'année suivante, décision figée (audit F-T7-31). */
  blockingReason: 'ANNUAL_AVERAGE_PENDING' | 'ALREADY_RE_ENROLLED' | null;
};

export type BulkClassDecisionsPreview = {
  items: BulkClassDecisionPreviewItem[];
  eligibleCount: number;
  pendingCount: number;
  /** Élèves déjà réinscrits : écartés de l'application groupée sans la bloquer. */
  lockedCount: number;
  canApply: boolean;
};

export type LevelOption = { id: string; name: string; orderIndex: number };
export type ClassOption = { id: string; name: string; levelId: string };
