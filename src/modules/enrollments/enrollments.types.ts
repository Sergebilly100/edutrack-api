import { z } from 'zod';
import { confirmEnrollmentPaymentBodySchema } from '../finance/finance.types.js';

export { confirmEnrollmentPaymentBodySchema };

export const enrollmentTypeSchema = z.enum(['new_registration', 're_registration']);
export const enrollmentStatusSchema = z.enum([
  'pending_cashier',
  'pending_dossier',
  'confirmed',
  'blocked_unpaid',
]);
export const studentDocumentStatusSchema = z.enum(['missing', 'provided', 'to_renew']);

export type EnrollmentStatus = z.infer<typeof enrollmentStatusSchema>;
export type EnrollmentType = z.infer<typeof enrollmentTypeSchema>;
export type StudentDocumentStatus = z.infer<typeof studentDocumentStatusSchema>;

export const uuidParamsSchema = z.object({ id: z.string().uuid() }).strict();
export const studentParamsSchema = z.object({ studentId: z.string().uuid() }).strict();

export const enrollmentListQuerySchema = z.object({
  school_year_id: z.string().uuid().optional(),
  level_id: z.string().uuid().optional(),
  class_id: z.string().uuid().optional(),
  status: enrollmentStatusSchema.optional(),
  type: enrollmentTypeSchema.optional(),
  /** `incomplete` : dossier à compléter (statut « dossier à compléter » ou pièces obligatoires manquantes). */
  documents: z.enum(['incomplete']).optional(),
  search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const reEnrollmentCandidatesQuerySchema = z.object({
  school_year_id: z.string().uuid().optional(),
  source_school_year_id: z.string().uuid().optional(),
  source_school_year_label: z.string().regex(/^\d{4}-\d{4}$/).optional(),
  campaign_status: z.enum(['decision_pending', 'ready', 'to_process', 'awaiting_cashier', 'awaiting_documents', 'blocked_unpaid', 'confirmed', 're_enrolled', 'excluded', 'financial_unavailable', 'all']).default('all'),
  level_id: z.string().uuid().optional(),
  class_id: z.string().uuid().optional(),
  search: z.string().trim().min(1).max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).refine((value) => Boolean(value.school_year_id || value.source_school_year_id || value.source_school_year_label), {
  message: 'A source or target school year is required',
});

export const createEnrollmentBodySchema = z
  .object({
    studentId: z.string().uuid(),
    classId: z.string().uuid(),
    schoolYearId: z.string().uuid(),
    levelId: z.string().uuid().optional(),
    expectedActiveSchoolYearId: z.string().uuid().optional(),
    sourceSchoolYearLabel: z.string().regex(/^\d{4}-\d{4}$/).optional(),
    type: enrollmentTypeSchema,
    hasPreviousYearUnpaid: z.boolean().default(false),
    // Absent ou null = non renseigné (anciens clients). Le formulaire envoie false par défaut.
    isRepeating: z.boolean().nullable().optional(),
  })
  .strict();

export const updateEnrollmentBodySchema = z
  .object({
    classId: z.string().uuid().optional(),
    levelId: z.string().uuid().optional(),
    expectedActiveSchoolYearId: z.string().uuid().optional(),
    status: z.enum(['pending_cashier', 'pending_dossier']).optional(),
    // undefined = conserver ; null = remettre à « non renseigné ».
    isRepeating: z.boolean().nullable().optional(),
  })
  .strict()
  .refine((value) => value.classId !== undefined || value.status !== undefined || value.isRepeating !== undefined, {
    message: 'At least one field must be provided',
  })
  .refine((value) => (!value.levelId && !value.expectedActiveSchoolYearId) || Boolean(value.classId), {
    message: 'Class selection is required for contextual validation',
  });

export const requiredDocumentListQuerySchema = z.object({ level_id: z.string().uuid().optional() });
export const createRequiredDocumentTypeBodySchema = z
  .object({ levelId: z.string().uuid(), name: z.string().trim().min(1).max(150), isMandatory: z.boolean().default(true) })
  .strict();
export const createRequiredDocumentTypesBodySchema = z
  .object({
    levelIds: z.array(z.string().uuid()).min(1).max(50).transform((ids) => [...new Set(ids)]),
    name: z.string().trim().min(1).max(150),
    isMandatory: z.boolean().default(true),
  })
  .strict();
export const syncRequiredDocumentTypesBodySchema = createRequiredDocumentTypesBodySchema.extend({
  documentTypeIds: z.array(z.string().uuid()).min(1).max(50).transform((ids) => [...new Set(ids)]),
});
export const updateRequiredDocumentTypeBodySchema = z
  .object({
    name: z.string().trim().min(1).max(150).optional(),
    isMandatory: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.name !== undefined || value.isMandatory !== undefined || value.isActive !== undefined, {
    message: 'At least one field must be provided',
  });

// URL externe de document : HTTPS uniquement (le front l'ouvre via window.open).
const externalDocumentUrlSchema = z
  .string()
  .url()
  .max(2_000)
  .refine((value) => value.toLowerCase().startsWith('https://'), { message: 'fileUrl must use https' });

// `r2Key` n'est volontairement PAS accepté : une clé de stockage n'est créée que
// par la route d'upload (bucket partagé entre écoles, cf. audit F-T1-02).
export const upsertStudentDocumentBodySchema = z
  .object({
    documentTypeId: z.string().uuid(),
    status: studentDocumentStatusSchema,
    fileUrl: externalDocumentUrlSchema.nullable().optional(),
    notes: z.string().trim().max(2_000).nullable().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.status === 'provided' && !value.fileUrl) {
      context.addIssue({ code: 'custom', message: 'A provided document requires an uploaded file or fileUrl' });
    }
  });

export const updateStudentDocumentBodySchema = z
  .object({
    status: studentDocumentStatusSchema.optional(),
    fileUrl: externalDocumentUrlSchema.nullable().optional(),
    notes: z.string().trim().max(2_000).nullable().optional(),
  })
  .strict()
  .refine((value) => Object.values(value).some((entry) => entry !== undefined), {
    message: 'At least one field must be provided',
  });
