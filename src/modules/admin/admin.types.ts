import { civilDateSchema, civilMonthSchema, orderedDateRange } from '../../shared/utils/date-validation.js';
import { z } from 'zod';
import type { SchoolPlanView } from './admin.school-plan.js';
import {
  SCHOOL_BILLING_CYCLES,
  SCHOOL_PLAN_LIMITS,
  SCHOOL_SMS_MODES,
  type SchoolBillingCycle,
  type SchoolSmsMode,
} from '../../shared/utils/school-plan.js';
import {
  parsePlatformYearKey,
  type BillingMonth,
  type BillingCalendar,
  type PlanVersion,
} from '../../shared/utils/school-billing.js';

const TENANT_STATUS_VALUES = ['trial', 'active', 'suspended', 'cancelled'] as const;
const TEACHING_TYPE_VALUES = ['primaire', 'secondaire', 'superieur', 'mixte'] as const;
const SMS_PROVIDER_VALUES = ['mock', 'infobip', 'africas_talking', 'twilio', 'smsmode', 'custom'] as const;

export type TenantStatus = (typeof TENANT_STATUS_VALUES)[number];
export type TeachingType = (typeof TEACHING_TYPE_VALUES)[number];
export type SmsProvider = (typeof SMS_PROVIDER_VALUES)[number];

export const listTenantsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  sms_mode: z.enum(SCHOOL_SMS_MODES).optional(),
  status: z.enum(TENANT_STATUS_VALUES).optional(),
  churnRisk: z
    .union([z.boolean(), z.coerce.number().int().min(0).max(1), z.enum(['true', 'false'])])
    .transform((value) => (value === 'true' ? true : value === 'false' ? false : Boolean(value)))
    .optional(),
});

/**
 * Plan personnalisé d'une école (étape 2 de la création, puis modification dans Facturation).
 * La commission n'est exigée qu'en mode « abonnement » ; elle vaut 0 dans les autres modes.
 */
export const schoolPlanConfigSchema = z
  .object({
    amount_fcfa: z.coerce.number().int().min(0).max(SCHOOL_PLAN_LIMITS.maxAmountFcfa),
    billing_cycle: z.enum(SCHOOL_BILLING_CYCLES),
    max_teachers: z.coerce.number().int().min(1).max(SCHOOL_PLAN_LIMITS.maxTeachers),
    max_staff: z.coerce.number().int().min(1).max(SCHOOL_PLAN_LIMITS.maxStaff),
    sms_mode: z.enum(SCHOOL_SMS_MODES),
    commission_pct: z.coerce.number().min(0).max(100).optional(),
    /**
     * Prise d'effet d'une MODIFICATION de plan (Q2-U5-1, décision du 26/11/2026) : le 1er du mois suivant par défaut (un
     * relèvement le 30 ne facture plus le mois entier) ; `today` seulement sur choix explicite du super-admin.
     */
    effective_from: z.enum(['next_month', 'today']).optional(),
  })
  .refine((value) => value.sms_mode !== 'subscription' || value.commission_pct !== undefined, {
    message: 'La commission est requise quand les SMS passent par abonnement',
    path: ['commission_pct'],
  });

export type SchoolPlanConfigBody = z.infer<typeof schoolPlanConfigSchema>;

export const createSchoolBodySchema = z.object({
  name: z.string().trim().min(2).max(255),
  subdomain: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  city: z.string().trim().min(1).max(120),
  address: z.string().trim().min(3).max(255),
  teaching_type: z.enum(TEACHING_TYPE_VALUES),
  director_name: z.string().trim().min(2).max(255),
  director_phone: z.string().regex(/^225\d{10}$/),
  director_email: z.string().email().max(255).optional(),
  trial_days: z.coerce.number().int().min(0).max(365).default(0),
  active_school_year: z
    .string()
    .trim()
    .regex(/^\d{2}\/\d{4} - \d{2}\/\d{4}$/, {
      message: 'Format attendu : MM/YYYY - MM/YYYY (ex: 09/2025 - 06/2026)',
    }),
  // Étape 2 : plan personnalisé (remplace le plan catalogue et monetizeParentAlerts).
  plan_config: schoolPlanConfigSchema,
  midYearOnboarding: z.boolean().default(false),
});

export const tenantParamsSchema = z.object({
  id: z.string().uuid(),
});

export const schoolTenantIdParamsSchema = z.object({
  tenantId: z.string().uuid(),
});

export const schoolUserParamsSchema = z.object({
  tenantId: z.string().uuid(),
  userId: z.string().uuid(),
});

export const updateSchoolDirectorBodySchema = z
  .object({
    name: z.string().trim().min(2).max(255).optional(),
    phone: z.string().trim().regex(/^225\d{10}$/).nullable().optional(),
    email: z.string().trim().toLowerCase().email().nullable().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined || value.phone !== undefined || value.email !== undefined,
    {
      message: 'At least one field must be provided',
    }
  )
  .refine(
    (value) => {
      const phone = value.phone ?? undefined;
      const email = value.email ?? undefined;
      if (phone !== undefined && phone !== null && phone.length > 0) {
        return true;
      }
      if (email !== undefined && email !== null && email.length > 0) {
        return true;
      }
      return value.phone === undefined && value.email === undefined;
    },
    {
      message: 'Either phone or email is required',
    }
  );

// Mode SMS et commission : plan de l'école (PUT /admin/schools/:tenantId/plan).
export const smsFeatureConfigBodySchema = z
  .object({
    sms_cap_per_student: z.coerce.number().int().min(0).max(10000).optional(),
    useRealHours: z.boolean().optional(),
    geoCheckEnabled: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.sms_cap_per_student !== undefined ||
      value.useRealHours !== undefined ||
      value.geoCheckEnabled !== undefined,
    {
      message: 'At least one field must be provided',
    }
  );

export const smsFeatureMonthQuerySchema = z.object({
  month: civilMonthSchema.optional(),
});

/** Année plateforme `2025-2026` (1er septembre → 31 août), deux années consécutives. */
const platformSchoolYearKeySchema = z
  .string()
  .refine((key) => parsePlatformYearKey(key) !== null, { message: 'Année scolaire invalide (format attendu : 2025-2026)' });

/** Console (Revenus écoles, tableau de bord) : année plateforme facultative ; sans elle, l'année en cours. */
export const consoleSchoolYearQuerySchema = z.object({
  school_year: platformSchoolYearKeySchema.optional(),
});

/** Revenus SMS : mois ciblé, et année plateforme facultative qui doit contenir ce mois. */
export const smsGlobalStatsQuerySchema = z
  .object({
    month: civilMonthSchema.optional(),
    school_year: platformSchoolYearKeySchema.optional(),
  })
  .refine((query) => {
    if (!query.month || !query.school_year) return true;
    const startYear = parsePlatformYearKey(query.school_year)!;
    return query.month >= `${startYear}-09` && query.month <= `${startYear + 1}-08`;
  }, { message: "Le mois doit appartenir à l'année scolaire choisie", path: ['month'] });

/** Fiche école > Facturation : année scolaire de l'école (identifiant) ou année plateforme. */
export const schoolBillingYearQuerySchema = z.object({
  year: z.union([z.string().uuid(), platformSchoolYearKeySchema]).optional(),
});

export const smsFeatureCommissionPaymentBodySchema = z.object({
  period_month: civilMonthSchema,
  amount_fcfa: z.coerce.number().int().min(1),
  payment_method: z.enum(['cash', 'momo_mtn', 'momo_orange', 'bank_transfer']).optional(),
  notes: z.string().trim().max(1000).optional(),
  idempotency_key: z.string().uuid(),
});

export const listSchoolsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  sms_mode: z.enum(SCHOOL_SMS_MODES).optional(),
  status: z.enum(TENANT_STATUS_VALUES).optional(),
  search: z.string().trim().max(255).optional(),
});

export const updateSchoolConfigBodySchema = z
  .object({
    // Quotas profs / staff : plan de l'école (PUT /admin/schools/:tenantId/plan).
    name: z.string().trim().min(2).max(255).optional(),
    max_sms_per_month: z.coerce.number().int().min(0).max(200000).optional(),
    city: z.string().trim().min(1).max(120).optional(),
    address: z.string().trim().min(3).max(255).optional(),
    teaching_type: z.enum(TEACHING_TYPE_VALUES).optional(),
    student_label: z.string().trim().min(1).max(120).optional(),
    director_title: z.string().trim().min(1).max(120).optional(),
    can_edit_sms_template: z.boolean().optional(),
    can_export_data: z.boolean().optional(),
    active_school_year: z
      .string()
      .trim()
      .regex(/^\d{2}\/\d{4} - \d{2}\/\d{4}$/, {
        message: 'Format attendu : MM/YYYY - MM/YYYY (ex: 09/2025 - 06/2026)',
      })
      .optional(),
    logo_url: z.string().trim().max(2_000_000).nullable().optional(),
    status: z.enum(TENANT_STATUS_VALUES).optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.max_sms_per_month !== undefined ||
      value.city !== undefined ||
      value.address !== undefined ||
      value.teaching_type !== undefined ||
      value.student_label !== undefined ||
      value.director_title !== undefined ||
      value.can_edit_sms_template !== undefined ||
      value.can_export_data !== undefined ||
      value.active_school_year !== undefined ||
      value.logo_url !== undefined ||
      value.status !== undefined,
    {
      message: 'At least one field must be provided',
    }
  );

export type ListTenantsQuery = z.infer<typeof listTenantsQuerySchema>;

export type CreateSchoolBody = z.infer<typeof createSchoolBodySchema>;
export type ListSchoolsQuery = z.infer<typeof listSchoolsQuerySchema>;
export type UpdateSchoolConfigBody = z.infer<typeof updateSchoolConfigBodySchema>;
export type UpdateSchoolDirectorBody = z.infer<typeof updateSchoolDirectorBodySchema>;

export type TenantListItem = {
  id: string;
  name: string;
  subdomain: string;
  schemaName: string;
  smsMode: SchoolSmsMode;
  status: TenantStatus;
  activeUsers48h: number;
  activeTeachers: number;
  attendanceRate7d: number;
  lastAttendanceAt: string | null;
  estimatedMrrFcfa: number;
  churnRisk: boolean;
  /**
   * Métriques indisponibles : schéma PostgreSQL absent (école orpheline) ou
   * requête en échec. L'école reste listée pour pouvoir être nettoyée.
   */
  metricsUnavailable: boolean;
};

export type TenantListResult = {
  tenants: TenantListItem[];
  summary: {
    activeTenants: number;
    trialTenants: number;
    totalMrrFcfa: number;
    churnRiskTenants: number;
  };
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
};

export type TenantStatsResult = {
  tenantId: string;
  dau: number;
  wau: number;
  mau: number;
  smsSent30d: number;
  attendanceRateByDay: Array<{
    date: string;
    attendanceRate: number;
    total: number;
  }>;
  topTeachersByAbsence: Array<{
    teacherId: string;
    teacherName: string;
    absenceCount: number;
  }>;
};

export type SchoolListItem = {
  tenantId: string;
  name: string;
  city: string | null;
  smsMode: SchoolSmsMode;
  status: TenantStatus;
  nbUsers: number;
  lastConnection: string | null;
  mrrFcfa: number;
};

export type SchoolListResult = {
  schools: SchoolListItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
};

export type SchoolDetailsResult = {
  tenantId: string;
  metadata: {
    name: string;
    subdomain: string;
    schemaName: string;
    status: TenantStatus;
    city: string | null;
    address: string | null;
    teachingType: TeachingType | null;
    maxAdminPositions: number;
    maxUsers: number;
    maxSmsPerMonth: number;
    studentLabel: string | null;
    directorTitle: string | null;
    canEditSmsTemplate: boolean;
    canExportData: boolean;
    midYearOnboarding: boolean;
    activeSchoolYear: string | null;
    logoUrl: string | null;
    createdAt: string;
    updatedAt: string;
  };
  usageStats: {
    nbUsers: number;
    activeUsers7d: number;
    teachersCount: number;
    studentsCount: number;
    attendanceRecords30d: number;
    mrrFcfa: number;
    amountPerPeriodFcfa: number;
    subscriptionStartedAt: string | null;
    currentPeriodStart: string | null;
    currentPeriodEnd: string | null;
    billingCycle: SchoolBillingCycle | null;
    paidCurrentPeriodFcfa: number;
    remainingCurrentPeriodFcfa: number;
    nextDueDate: string | null;
    lastPaymentReminderAt: string | null;
    lastConnection: string | null;
  };
  connectionHistory30d: Array<{
    date: string;
    uniqueUsers: number;
  }>;
  plan: SchoolPlanView;
};

export type SchoolPaymentReminderResult = {
  sentAt: string;
  recipientPhone: string;
};

/** Année plateforme lue par la console, renvoyée quand le paramètre `school_year` est fourni. */
export type ConsoleSchoolYear = {
  key: string;
  label: string;
  isCurrent: boolean;
  /** Mois des cartes « ce mois » : mois en cours, ou août pour une année passée. */
  referenceMonth: string;
  /** Année N-1 comparée (même période à date pour l'année en cours). */
  previousKey: string;
};

export type ConsoleSchoolYearsResult = {
  currentKey: string;
  years: Array<{ key: string; label: string }>;
};

export type AdminMetricsResult = {
  totalSchools: number;
  activeSchools: number;
  mrrTotalFcfa: number;
  dauLast7d: Array<{
    date: string;
    uniqueUsers: number;
  }>;
  schoolsBySmsMode: Array<{
    smsMode: SchoolSmsMode;
    count: number;
  }>;
  schoolYear?: ConsoleSchoolYear;
  /** false pour une année passée : l'activité sur 7 jours n'a pas d'historique. */
  activityAvailable?: boolean;
  comparison?: {
    totalSchools: number;
    mrrTotalFcfa: number;
    schoolsBySmsMode: Array<{ smsMode: SchoolSmsMode; count: number }>;
  };
};

export type SchoolBillingYearItem = {
  /** Identifiant de l'année scolaire de l'école, ou clé d'année plateforme `2025-2026`. */
  key: string;
  label: string;
  startDate: string;
  endDate: string;
  status: 'draft' | 'active' | 'closed';
  isDefault: boolean;
  isReadOnly: boolean;
};

export type SchoolBillingYearsResult = {
  source: 'school_years' | 'platform';
  defaultKey: string | null;
  years: SchoolBillingYearItem[];
};

export type SchoolBillingYearResult = {
  source: 'school_years' | 'platform';
  year: SchoolBillingYearItem;
  months: BillingMonth[];
  totals: BillingCalendar['totals'] & { collectedFcfa: number };
  plans: Array<PlanVersion & { effectiveTo: string | null; planNumber: 1 | 2 | 3 }>;
  payments: Array<{
    id: string;
    date: string;
    amountFcfa: number;
    provider: string;
    reference: string | null;
    status: string;
    periodFrom: string | null;
    periodTo: string | null;
  }>;
};

export type RevenueMetricsResult = Array<{
  month: string;
  mrr_fcfa: number;
  payments_count: number;
}>;

export type RevenueSummaryResult = {
  cards: {
    mrrTotalFcfa: number;
    arrFcfa: number;
    totalCollectedThisYearFcfa: number;
    totalCollectedThisMonthFcfa: number;
    schoolsWithOverdue: number;
    totalOverdueFcfa: number;
    newSubscriptionsThisMonth: number;
    churnThisMonth: number;
  };
  monthly: Array<{
    month: string;
    mrr_fcfa: number;
    collected_fcfa: number;
    new_fcfa: number;
    churn_fcfa: number;
  }>;
  schools: Array<{
    tenantId: string;
    school: string;
    smsMode: SchoolSmsMode;
    status: TenantStatus;
    mrrFcfa: number;
    billingCycle: SchoolBillingCycle;
    amountPerPeriodFcfa: number;
    effectiveMrr: number;
    collectedThisYearFcfa: number;
    overdueMonths: number;
    overdueFcfa: number;
    lastPaymentDate: string | null;
    lastPaymentAmount: number;
    paymentMode: string | null;
  }>;
  schoolYear?: ConsoleSchoolYear;
  comparison?: {
    mrrTotalFcfa: number;
    totalCollectedThisYearFcfa: number;
    totalCollectedThisMonthFcfa: number;
    schoolsWithOverdue: number;
    totalOverdueFcfa: number;
  };
};

export type SmsTemplateType =
  | 'teacher_absent_director'
  | 'student_absent_parent'
  | 'payment_reminder'
  | 'teacher_late_director'
  | 'custom';

export type SmsTemplateItem = {
  id: string;
  tenantId: string | null;
  type: SmsTemplateType;
  messageTemplate: string;
  variables: string[];
  updatedAt: string;
};

export type SmsDashboardResult = {
  sentThisMonth: number;
  deliveryRate: number;
  activeSchools: number;
  estimatedCostFcfa: number;
  bySchool: Array<{
    tenantId: string;
    school: string;
    smsMode: SchoolSmsMode;
    sent: number;
    quota: number;
    usedPct: number;
  }>;
  history: Array<{
    id: string;
    tenantId: string;
    date: string;
    school: string;
    type: string;
    recipientMasked: string;
    status: string;
    message: string;
  }>;
};

export const smsTemplateTypeSchema = z.enum([
  'teacher_absent_director',
  'student_absent_parent',
  'payment_reminder',
  'teacher_late_director',
  'custom',
]);

export const updateSmsTemplateBodySchema = z.object({
  message_template: z.string().trim().min(5).max(2000),
  variables: z
    .array(z.string().trim().max(60))
    .default([])
    .transform((items) => Array.from(new Set(items.filter((item) => item.length > 0)))),
});

export const maintenanceConfigSchema = z.object({
  maintenance_mode: z.boolean(),
  maintenance_message: z.string().trim().min(3).max(500),
});

export const updateSmsPlatformConfigBodySchema = z
  .object({
    provider: z.enum(SMS_PROVIDER_VALUES).optional(),
    api_base_url: z.string().trim().url().max(255).optional(),
    api_key: z.string().trim().min(8).max(1000).optional(),
    sender_id: z.string().trim().min(3).max(20).optional(),
    fallback_sender_id: z.string().trim().max(20).nullable().optional(),
    default_country_code: z.string().trim().regex(/^\+\d{1,4}$/).optional(),
    alert_quota_threshold_pct: z.coerce.number().int().min(1).max(100).optional(),
    alert_failure_threshold_count: z.coerce.number().int().min(1).max(5000).optional(),
    alert_email: z.string().trim().email().max(255).nullable().optional(),
    sms_maintenance_mode: z.boolean().optional(),
    sms_maintenance_message: z.string().trim().min(3).max(500).optional(),
  })
  .refine(
    (value) =>
      value.provider !== undefined ||
      value.api_base_url !== undefined ||
      value.api_key !== undefined ||
      value.sender_id !== undefined ||
      value.fallback_sender_id !== undefined ||
      value.default_country_code !== undefined ||
      value.alert_quota_threshold_pct !== undefined ||
      value.alert_failure_threshold_count !== undefined ||
      value.alert_email !== undefined ||
      value.sms_maintenance_mode !== undefined ||
      value.sms_maintenance_message !== undefined,
    {
      message: 'At least one field must be provided',
    }
  );

export const smsPlatformAuditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export type UpdateSmsTemplateBody = z.infer<typeof updateSmsTemplateBodySchema>;
export type MaintenanceConfigBody = z.infer<typeof maintenanceConfigSchema>;
export type UpdateSmsPlatformConfigBody = z.infer<typeof updateSmsPlatformConfigBodySchema>;
export type SmsPlatformAuditQuery = z.infer<typeof smsPlatformAuditQuerySchema>;

export type SchoolUserItem = {
  id: string;
  role: 'director' | 'staff' | 'teacher';
  name: string;
  phone: string | null;
  email: string | null;
  username: string | null;
  positions: string[];
  lastLoginAt: string | null;
  isActive: boolean;
};

export type SchoolUsersResult = {
  director: SchoolUserItem | null;
  staff: SchoolUserItem[];
  teachers: SchoolUserItem[];
};

export type SmsPlatformConfigResult = {
  provider: SmsProvider;
  hasApiKey: boolean;
  apiBaseUrl: string | null;
  apiKeyLast4: string | null;
  apiKeyUpdatedAt: string | null;
  senderId: string;
  fallbackSenderId: string | null;
  defaultCountryCode: string;
  alertQuotaThresholdPct: number;
  alertFailureThresholdCount: number;
  alertEmail: string | null;
  smsMaintenanceMode: boolean;
  smsMaintenanceMessage: string;
  updatedAt: string;
};

export type SmsPlatformAuditItem = {
  id: string;
  action: string;
  adminId: string | null;
  createdAt: string;
  details: Record<string, unknown>;
};

// ── Année scolaire (action super admin) ─────────────────────────────────────

export const openSchoolYearBodySchema = z.object({
  label: z.string().trim().min(1).max(25),
  start_date: civilDateSchema,
  end_date: civilDateSchema,
  end_of_year_review_start_date: civilDateSchema.optional(),
  period_type: z.enum(['trimester', 'semester']).default('trimester'),
}).superRefine(orderedDateRange('start_date', 'end_date', false))
  .superRefine(orderedDateRange('end_of_year_review_start_date', 'end_date', false));

export type OpenSchoolYearBody = z.infer<typeof openSchoolYearBodySchema>;

export type SchoolYearStatusResult = {
  hasActiveYear: boolean;
  activeYear: {
    id: string;
    label: string;
    startDate: string;
    endDate: string;
    endOfYearReviewStartDate: string | null;
    gradingPeriodType: 'trimester' | 'semester';
  } | null;
  isEndOfYearWindowOpen: boolean;
};

export type OpenedSchoolYear = {
  id: string;
  label: string;
  startDate: string;
  endDate: string;
  endOfYearReviewStartDate: string | null;
  gradingPeriodType: 'trimester' | 'semester';
  status: 'active';
  closedPreviousLabel: string | null;
};

/** Erreur métier du module admin, renvoyée telle quelle (statut et code) au client. */
export class AdminModuleError extends Error {
  constructor(message: string, readonly statusCode: number, readonly code: string) {
    super(message);
    this.name = 'AdminModuleError';
  }
}
