import { civilMonthSchema } from '../../shared/utils/date-validation.js';
import { z } from 'zod';

export const monthQuerySchema = z.object({
  month: civilMonthSchema,
});

/** Option d'export PDF « Ajouter le visa du chef de l'établissement » (paramètre de requête GET). */
const includeChiefBoxQuery = z.enum(['true', 'false']).transform((value) => value === 'true').optional();

export const salaryExportQuerySchema = monthQuerySchema.extend({
  include_chief_box: includeChiefBoxQuery,
});

export const teacherParamsSchema = z.object({
  teacherId: z.string().uuid(),
});

export const salaryHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(2000).optional().default(24),
  offset: z.coerce.number().int().min(0).optional().default(0),
});

export const recordParamsSchema = z.object({
  recordId: z.string().uuid(),
});

export const jobParamsSchema = z.object({
  jobId: z.string().min(1).max(128),
});

export const updateSalaryStatusBodySchema = z.object({
  status: z.enum(['paid', 'disputed']),
  notes: z.string().trim().max(2000).optional(),
  hoursToPay: z.number().positive().max(744).optional(),
  /** Clé anti-doublon générée au clic (rejeu hors ligne) - audit F-T5-04. */
  requestId: z.string().uuid().optional(),
});

export const salarySingleExportBodySchema = z.object({
  teacherId: z.string().uuid(),
  periodMonth: civilMonthSchema,
  includeChiefBox: z.boolean().optional(),
});

export const salaryBulkExportBodySchema = z
  .object({
    teacherId: z.string().uuid().optional().nullable(),
    periodFrom: civilMonthSchema,
    periodTo: civilMonthSchema,
    includeChiefBox: z.boolean().optional(),
  })
  .refine((value) => value.periodFrom <= value.periodTo, {
    message: 'Le début de période doit précéder ou égaler la fin.',
    path: ['periodFrom'],
  });

export const paymentHistoryExportBodySchema = z
  .object({
    teacherId: z.string().uuid(),
    periodFrom: civilMonthSchema,
    periodTo: civilMonthSchema,
  })
  .refine((value) => value.periodFrom <= value.periodTo, {
    message: 'Le début de période doit précéder ou égaler la fin.',
    path: ['periodFrom'],
  });

export const jobDownloadQuerySchema = z.object({
  expires: z.coerce.number().int().positive(),
  signature: z.string().trim().min(32).max(256),
  uid: z.string().trim().uuid(),
});

export type SalaryMonthQuery = z.infer<typeof monthQuerySchema>;
export type SalaryTeacherParams = z.infer<typeof teacherParamsSchema>;
export type SalaryHistoryQuery = z.infer<typeof salaryHistoryQuerySchema>;
export type SalaryRecordParams = z.infer<typeof recordParamsSchema>;
export type SalaryJobParams = z.infer<typeof jobParamsSchema>;
export type UpdateSalaryStatusBody = z.infer<typeof updateSalaryStatusBodySchema>;
export type SalarySingleExportBody = z.infer<typeof salarySingleExportBodySchema>;
export type SalaryBulkExportBody = z.infer<typeof salaryBulkExportBodySchema>;
export type PaymentHistoryExportBody = z.infer<typeof paymentHistoryExportBodySchema>;
export type JobDownloadQuery = z.infer<typeof jobDownloadQuerySchema>;

export const recalculateSalaryBodySchema = z.object({
  month: civilMonthSchema,
  teacher_id: z.string().uuid().optional(),
});

export const bulkMarkPaidBodySchema = z.object({
  items: z
    .array(
      z.object({
        recordId: z.string().uuid(),
        hoursToPay: z.number().positive().max(744),
      })
    )
    .min(1)
    .max(100),
  notes: z.string().trim().max(2000).optional(),
});

export type BulkMarkPaidBody = z.infer<typeof bulkMarkPaidBodySchema>;

