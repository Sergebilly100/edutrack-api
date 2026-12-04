import { civilDateSchema } from '../../shared/utils/date-validation.js';
import { z } from 'zod';

export const paymentMethodSchema = z.enum(['mobile_money', 'cash', 'bank_transfer']);
export const mobileMoneyProviderSchema = z.enum(['orange_money', 'mtn_momo', 'moov_money', 'wave']);
const moneySchema = z.coerce.number().finite().nonnegative().max(999_999_999.99);
const positiveMoneySchema = moneySchema.refine((value) => value > 0, 'Amount must be greater than zero');
const uuidSchema = z.string().uuid();

export const paymentIdParamsSchema = z.object({ id: uuidSchema }).strict();
export const studentFinancialParamsSchema = z.object({ studentId: uuidSchema }).strict();
export const parentReceiptParamsSchema = z.object({ studentId: uuidSchema, id: uuidSchema }).strict();
export const tuitionPlanLevelParamsSchema = z.object({ levelId: uuidSchema }).strict();

export const schoolYearQuerySchema = z.object({ school_year_id: uuidSchema });

/**
 * Historique d'un élément financier (« qui » et « quand » sur chaque écran, décision de Serge
 * du 16/11 : pas de menu dédié). Lecture de public.audit_financial_events filtrée par élément.
 */
export const changeHistoryQuerySchema = z.discriminatedUnion('subject', [
  z.object({ subject: z.literal('tuition_plan'), level_id: uuidSchema, school_year_id: uuidSchema }),
  z.object({ subject: z.literal('payment_provider'), provider: z.enum(['orange_money', 'mtn_momo', 'moov_money', 'wave']) }),
  z.object({ subject: z.literal('parent_alerts') }),
  z.object({ subject: z.literal('student'), student_id: uuidSchema, school_year_id: uuidSchema.optional() }),
]);
export type ChangeHistoryQuery = z.infer<typeof changeHistoryQuerySchema>;

/** Droits de lecture par sujet : ceux de l'écran où l'historique s'affiche. */
export const CHANGE_HISTORY_PERMISSIONS = {
  tuition_plan: ['tuition.view', 'tuition.edit'],
  payment_provider: ['settings.school'],
  parent_alerts: ['settings.school'],
  student: ['tuition.view', 'payments.view', 'payments.record'],
} as const satisfies Record<ChangeHistoryQuery['subject'], readonly string[]>;
const cashJournalFiltersSchema = z.object({
  school_year_id: uuidSchema.optional(),
  from: civilDateSchema.optional(),
  to: civilDateSchema.optional(),
  class_id: uuidSchema.optional(),
  method: paymentMethodSchema.optional(),
  status: z.enum(['confirmed', 'cancelled']).optional(),
}).refine((value) => !value.from || !value.to || value.from <= value.to, {
  message: 'La date de fin doit être postérieure ou égale à la date de début.', path: ['from'],
});

export const cashJournalQuerySchema = cashJournalFiltersSchema.extend({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const cashJournalExportQuerySchema = cashJournalFiltersSchema.extend({
  format: z.enum(['xlsx', 'pdf']),
  /** Option d'export PDF « Ajouter le visa du chef de l'établissement » (ignorée pour l'Excel). */
  include_chief_box: z.enum(['true', 'false']).transform((value) => value === 'true').optional(),
});

export const paymentHistoryQuerySchema = z.object({
  school_year_id: uuidSchema,
  from: civilDateSchema.optional(),
  to: civilDateSchema.optional(),
  level_id: uuidSchema.optional(),
  class_id: uuidSchema.optional(),
  status: z.enum(['up_to_date', 'late']).optional(),
  /** Nom de l'élève, matricule ou référence du paiement (reçu, Mobile Money, reçu papier). */
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
}).refine((value) => !value.from || !value.to || value.from <= value.to, {
  message: 'La date de fin doit être postérieure ou égale à la date de début.', path: ['from'],
});

export const financialAlertLogsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});
export const paymentMappingProfileBodySchema = z.object({
  label: z.string().trim().min(1).max(255).optional(),
  fields: z.array(z.object({
    sourceColumnLabel: z.string().trim().min(1).max(255),
    targetField: z.enum(['matricule', 'montant', 'date', 'reference', 'method']),
    translations: z.array(z.object({
      sourceValue: z.string().trim().min(1).max(255),
      targetValue: paymentMethodSchema,
    }).strict()).default([]),
  }).strict()).length(5),
}).strict();
export const tuitionPlansQuerySchema = z.object({
  school_year_id: uuidSchema,
  level_id: uuidSchema.optional(),
});
export const agreementsRegisterQuerySchema = z.object({
  school_year_id: uuidSchema,
  kind: z.enum(['overrides', 'schedules']).default('overrides'),
  search: z.string().trim().max(120).optional(),
  student_id: uuidSchema.optional(),
  class_id: uuidSchema.optional(),
  level_id: uuidSchema.optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
  status: z.enum(['active', 'withdrawn', 'replaced', 'reset', 'all']).default('all'),
  /** Situation de paiement de l'élève : en retard, à jour (tout sauf en retard, comme le badge du registre) ou tous. */
  payment: z.enum(['late', 'up_to_date', 'all']).default('all'),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const overridesSummaryQuerySchema = z.object({
  school_year_id: uuidSchema,
});

export const agreementDetailParamsSchema = z.object({
  kind: z.enum(['overrides', 'schedules']),
  agreementId: uuidSchema,
});

export const recordPaymentBodySchema = z.object({
  studentId: uuidSchema,
  schoolYearId: uuidSchema,
  amount: positiveMoneySchema,
  method: paymentMethodSchema,
  providerReference: z.string().trim().min(1).max(255).optional(),
  schoolReceiptReference: z.string().trim().min(1).max(255).optional(),
  /**
   * Date à laquelle le paiement a réellement eu lieu (saisie de paiements reçus les jours précédents). Absente :
   * aujourd'hui. Jamais dans le futur ; fenêtre et début d'année contrôlés par le service (audit : demande du 26/11).
   */
  paymentDate: civilDateSchema.optional(),
  /** Maintient la saisie malgré un doublon probable signalé (409 PAYMENT_POSSIBLE_DUPLICATE). */
  confirmDuplicate: z.boolean().optional(),
}).strict();

export const confirmEnrollmentPaymentBodySchema = z.object({
  amount: positiveMoneySchema,
  method: paymentMethodSchema,
  providerReference: z.string().trim().min(1).max(255).optional(),
  schoolReceiptReference: z.string().trim().min(1, 'Cash receipt reference is required').max(255),
  confirmDuplicate: z.boolean().optional(),
}).strict();

/** Lignes signalées « doublon probable » que l'utilisateur demande d'importer quand même (« 3,8 »). */
export const paymentImportConfirmQuerySchema = z.object({
  confirm_duplicate_rows: z.string().regex(/^\d+(,\d+)*$/).max(10_000).optional()
    .transform((value) => value ? value.split(',').map(Number) : []),
});

export const cancelPaymentBodySchema = z.object({
  reason: z.string().trim().min(1, 'Cancellation reason is required').max(1_000),
}).strict();

/**
 * Minimum à verser pour confirmer une inscription en attente de caisse, à la place de la première
 * échéance du plan. Absent = inchangé ; null = retour au minimum du plan. Refusé si l'inscription est déjà confirmée.
 */
export const enrollmentMinimumAmountSchema = positiveMoneySchema.nullable().optional();

export const grantTuitionOverrideBodySchema = z.object({
  studentId: uuidSchema,
  schoolYearId: uuidSchema,
  overrideTotalAmount: moneySchema.optional(),
  discountAmount: moneySchema.optional(),
  enrollmentMinimumAmount: enrollmentMinimumAmountSchema,
  reason: z.string().trim().min(1).max(1_000),
}).strict().superRefine((value, context) => {
  const count = Number(value.overrideTotalAmount !== undefined) + Number(value.discountAmount !== undefined);
  if (count !== 1) {
    context.addIssue({
      code: 'custom',
      message: 'Indiquez soit un montant total, soit une remise (pas les deux).',
    });
  }
});

export const withdrawTuitionOverrideBodySchema = z.object({
  schoolYearId: uuidSchema,
  reason: z.string().trim().min(1, 'Le motif du retrait est obligatoire').max(1_000),
  scheduleResolution: z.enum(['keep', 'reset', 'replace']).default('keep'),
  installments: z.array(z.object({ dueDate: civilDateSchema, amount: positiveMoneySchema }).strict()).optional(),
}).strict();

export const upsertTuitionPlanBodySchema = z.object({
  schoolYearId: uuidSchema,
  totalAmount: moneySchema,
  registrationAmount: moneySchema.default(0),
  currency: z.string().trim().min(3).max(10).default('FCFA'),
  scheduleSteps: z.array(z.object({
    dueDate: civilDateSchema,
    cumulativeAmountExpected: moneySchema,
  }).strict()).default([]),
}).strict();

export const MAX_TUITION_COPY_TARGETS = 30;

export const tuitionPlanCopyBodySchema = z.object({
  schoolYearId: uuidSchema,
  targets: z.array(z.object({
    levelId: uuidSchema,
    /** Écraser le plan existant du niveau cible (confirmation explicite, niveau par niveau). */
    overwrite: z.boolean().default(false),
    /** Confirmer que des élèves inscrits sur ce niveau verront ce plan s'appliquer à eux. */
    confirmEnrolled: z.boolean().default(false),
  }).strict()).min(1).max(MAX_TUITION_COPY_TARGETS),
}).strict();
export type TuitionPlanCopyInput = z.infer<typeof tuitionPlanCopyBodySchema>;

export const upsertStudentTuitionScheduleBodySchema = z.object({
  schoolYearId: uuidSchema,
  reason: z.string().trim().min(1, 'Le motif de l’accord est obligatoire').max(1_000),
  enrollmentMinimumAmount: enrollmentMinimumAmountSchema,
  installments: z.array(z.object({
    dueDate: civilDateSchema,
    amount: positiveMoneySchema,
  }).strict()).min(1),
}).strict();

export const resetStudentTuitionScheduleBodySchema = z.object({
  reason: z.string().trim().min(1, 'Le motif du retour au plan commun est obligatoire').max(1_000),
}).strict();

export const upsertProviderSettingBodySchema = z.object({
  provider: mobileMoneyProviderSchema,
  merchantNumber: z.string().trim().min(1).max(100),
  apiCredentials: z.record(z.string(), z.unknown()),
  isActive: z.boolean(),
}).strict();

export type PaymentMethod = z.infer<typeof paymentMethodSchema>;
export type MobileMoneyProvider = z.infer<typeof mobileMoneyProviderSchema>;
export type UpsertTuitionPlanInput = z.infer<typeof upsertTuitionPlanBodySchema>;

export const financialSummaryQuerySchema = z.object({
  school_year_id: uuidSchema.optional(),
});

export const agingStudentsQuerySchema = z.object({
  school_year_id: uuidSchema.optional(),
  bucket: z.enum(['0-30', '31-60', '>60']),
  class_id: uuidSchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().min(1).max(120).optional(),
});

export const recoveryQuerySchema = z.object({
  school_year_id: uuidSchema,
  level_id: uuidSchema.optional(),
  class_id: uuidSchema.optional(),
}).strict();

/** Recherche globale d'un élève dans le recouvrement : au moins 2 caractères, niveau et classe facultatifs. */
export const recoverySearchQuerySchema = recoveryQuerySchema.extend({
  search: z.string().trim().min(2).max(100),
  status: z.enum(['late', 'up_to_date']).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const recoveryStudentsQuerySchema = recoveryQuerySchema.extend({
  class_id: uuidSchema,
  search: z.string().trim().max(100).optional(),
  status: z.enum(['late', 'up_to_date']).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const upsertFinancialAlertRuleBodySchema = z.object({
  daysOffset: z.number().int().min(0).max(365),
  channel: z.enum(['sms', 'in_app', 'both']),
  isActive: z.boolean(),
});

export const financialAlertRuleTypeParamsSchema = z.object({
  type: z.enum(['preventive', 'late', 'severe_late']),
});

export const classFinancialStatusQuerySchema = z.object({
  class_id: uuidSchema,
  school_year_id: uuidSchema.optional(),
});
