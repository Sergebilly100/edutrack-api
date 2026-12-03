import { civilDateSchema, orderedDateRange, studentBirthDateSchema } from '../../shared/utils/date-validation.js';
import { z } from 'zod';
import { optionalBirthPlaceSchema, optionalNationalitySchema, optionalSexSchema } from '../../shared/utils/identity-schemas.js';

export const PHONE_CI_REGEX = /^225\d{10}$/;
export const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const studentLifecycleStatusSchema = z.enum(['active', 'expelled', 'transferred']);

// ─── Shared validators ────────────────────────────────────────────────────────

const parentPhoneSchema = z
  .string()
  .regex(PHONE_CI_REGEX, 'parent_phone must match 225 followed by 10 digits')
  .nullable();

const parentNameSchema = z.string().trim().min(1).max(255).nullable();

const parentPhone2Schema = z
  .string()
  .regex(PHONE_CI_REGEX, 'parent_phone_2 must match 225 followed by 10 digits')
  .nullable();

// ─── Students CRUD ────────────────────────────────────────────────────────────

export const studentsListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  school_year_id: z.uuid().optional(),
  include_blocked_reenrollments: z.enum(['true', 'false']).optional().transform((value) => value === 'true'),
  /** Profils financiers : ajoute les élèves dont l'inscription attend la caisse (remise / échéancier avant paiement). */
  include_pending_enrollments: z.enum(['true', 'false']).optional().transform((value) => value === 'true'),
  class_id: z.uuid().optional(),
  /** Avec `class_id` : seuls les élèves qui font partie de la période (saisie et calcul des notes). */
  grading_period_id: z.uuid().optional(),
  level_id: z.uuid().optional(),
  is_active: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => {
      if (value === undefined) return undefined;
      return value === 'true';
    }),
  search: z.string().trim().min(1).max(100).optional(),
  sort: z.enum(['name']).optional(),
});

export const studentsExportQuerySchema = studentsListQuerySchema
  .omit({ page: true, limit: true, include_blocked_reenrollments: true, include_pending_enrollments: true, sort: true })
  .extend({ enrollment_status: z.enum(['pending_cashier', 'pending_dossier', 'confirmed', 'blocked_unpaid']).optional() });

export const createStudentBodySchema = z.object({
  class_id: z.uuid().nullable().optional().default(null),
  first_name: z.string().trim().min(1).max(100),
  last_name: z.string().trim().min(1).max(100),
  matricule: z.string().trim().min(1).max(50).nullable().optional().default(null),
  birth_date: studentBirthDateSchema.nullable().optional().default(null),
  sex: optionalSexSchema.default(null),
  nationality: optionalNationalitySchema.default(null),
  birth_place: optionalBirthPlaceSchema.default(null),
  parent_name: parentNameSchema.optional().default(null),
  parent_phone: parentPhoneSchema.default(null),
  parent_email: z.string().trim().email().nullable().optional().default(null),
  parent_name_2: parentNameSchema.optional().default(null),
  parent_phone_2: parentPhone2Schema.optional().default(null),
  notes: z.string().trim().max(5000).nullable().optional().default(null),
  is_active: z.boolean().optional().default(true),
  is_assigned: z.boolean().nullable().optional().default(null),
  lifecycle_status: studentLifecycleStatusSchema.optional().default('active'),
});

export const updateStudentParamsSchema = z.object({
  id: z.uuid(),
});

export const updateStudentBodySchema = z
  .object({
    class_id: z.uuid().optional(),
    first_name: z.string().trim().min(1).max(100).optional(),
    last_name: z.string().trim().min(1).max(100).optional(),
    matricule: z.string().trim().min(1).max(50).nullable().optional(),
    birth_date: studentBirthDateSchema.nullable().optional(),
    sex: optionalSexSchema,
    nationality: optionalNationalitySchema,
    birth_place: optionalBirthPlaceSchema,
    parent_name: parentNameSchema.optional(),
    parent_phone: parentPhoneSchema.optional(),
    parent_email: z.string().trim().email().nullable().optional(),
    parent_name_2: parentNameSchema.optional(),
    parent_phone_2: parentPhone2Schema.optional(),
    notes: z.string().trim().max(5000).nullable().optional(),
    is_active: z.boolean().optional(),
    is_assigned: z.boolean().nullable().optional(),
    lifecycle_status: studentLifecycleStatusSchema.optional(),
  })
  .refine((payload) => Object.keys(payload).length > 0, {
    message: 'Modifiez au moins un champ.',
  });

// ─── Attendance / absences ────────────────────────────────────────────────────

export const attendanceHistoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  class_id: z.uuid().optional(),
  student_id: z.uuid().optional(),
  schedule_id: z.uuid().optional(),
  date_from: civilDateSchema.optional(),
  date_to: civilDateSchema.optional(),
}).superRefine(orderedDateRange('date_from', 'date_to'));

// ─── Excuse ───────────────────────────────────────────────────────────────────

export const excuseAbsenceParamsSchema = z.object({
  attendanceId: z.uuid(),
});

export const excuseAbsenceBodySchema = z.object({
  reason: z.string().trim().min(1).max(1000),
});

// ─── Stats ────────────────────────────────────────────────────────────────────

export const absenceStatsQuerySchema = z.object({
  from: civilDateSchema,
  to: civilDateSchema,
  class_id: z.string().uuid().optional(),
  level_id: z.string().uuid().optional(),
  subject: z.string().trim().min(1).optional(),
  sms_status: z.enum(['sent', 'not_sent', 'failed']).optional(),
  min_absences: z.coerce.number().int().min(1).default(1),
}).superRefine(orderedDateRange('from', 'to'));

export const studentAbsencesParamsSchema = z.object({
  studentId: z.string().uuid(),
});

export const studentAbsencesQuerySchema = z.object({
  from: civilDateSchema,
  to: civilDateSchema,
  subject: z.string().trim().min(1).optional(),
  class_id: z.string().uuid().optional(),
  level_id: z.string().uuid().optional(),
}).superRefine(orderedDateRange('from', 'to'));

// ─── Domain types ─────────────────────────────────────────────────────────────

export type UserRole = 'director' | 'staff' | 'teacher' | 'super_admin';

export type PaginationMeta = {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
};

export type StudentRecord = {
  id: string;
  classId: string | null;
  className: string | null;
  schoolYearId?: string;
  schoolYearLabel?: string;
  firstName: string;
  lastName: string;
  matricule: string | null;
  birthDate: string | null;
  // Identité : présent uniquement sur les lectures de fiche (jamais dans les listes).
  sex?: 'M' | 'F' | null;
  nationality?: string | null;
  birthPlace?: string | null;
  parentName?: string | null;
  parentPhone: string | null;
  parentEmail?: string | null;
  parentName2?: string | null;
  parentPhone2: string | null;
  note?: string | null;
  isActive: boolean;
  isAssigned: boolean | null;
  lifecycleStatus: z.infer<typeof studentLifecycleStatusSchema>;
  createdAt: string;
  paymentSchoolYearId?: string;
  paymentSchoolYearLabel?: string;
  blockedReEnrollment?: boolean;
  /** Inscription en attente de caisse pour l'année demandée (profils financiers uniquement). */
  pendingEnrollment?: boolean;
};

export type StudentRecentAbsence = {
  id: string;
  date: string;
  subject: string;
  teacherName: string;
  teacherMatricule: string | null;
  startTime: string | null;
  endTime: string | null;
  roomName: string | null;
  smsStatus: 'sent' | 'failed' | 'not_sent' | null;
  status: 'absent' | 'excused';
  excuseReason: string | null;
};

export type StudentDocumentRecord = {
  id: string;
  fileName: string;
  fileUrl: string;
  uploadedAt: string;
};

export type StudentParentSmsRecord = {
  id: string;
  date: string;
  reason: string;
  recipientPhone: string;
  status: 'queued' | 'sent' | 'failed' | 'delivered';
};

export type StudentDetailRecord = {
  historicalSources?: Array<{ schoolYearLabel: string; oldClassName: string | null }>;
  id: string;
  firstName: string;
  lastName: string;
  matricule: string | null;
  birthDate: string | null;
  sex: 'M' | 'F' | null;
  nationality: string | null;
  birthPlace: string | null;
  className: string | null;
  classId: string | null;
  isActive: boolean;
  isAssigned: boolean | null;
  lifecycleStatus: z.infer<typeof studentLifecycleStatusSchema>;
  parentPhone: string | null;
  parentEmail: string | null;
  parentPhone2: string | null;
  parentName: string | null;
  parentName2: string | null;
  note: string | null;
  createdAt: string;
  absenceSummary: {
    total: number;
    excused: number;
    thisMonth: number;
    thisWeek: number;
  };
  recentAbsences: StudentRecentAbsence[];
  documents: StudentDocumentRecord[];
  parentSms: StudentParentSmsRecord[];
};

export type CurrentStudentProfile = StudentDetailRecord & {
  isRepeating: boolean | null;
  activeSchoolYear: { id: string; label: string };
};

export type HistoricalStudentProfile = StudentDetailRecord & {
  isRepeating: boolean | null;
  activeSchoolYear: { id: string; label: string } | null;
  latestConfirmedSchoolYear: { id: string; label: string; className: string } | null;
  confirmedInActiveYear: boolean;
};

export type AttendanceStudentRecord = {
  id: string;
  date: string;
  scheduleId: string | null;
  studentId: string;
  studentFirstName: string;
  studentLastName: string;
  classId: string;
  className: string;
  status: 'present' | 'absent' | 'excused';
  markedBy: string | null;
  smsStatus: 'queued' | 'sent' | 'failed' | 'delivered' | null;
  smsNotified: boolean;
  createdAt: string;
};

export type ExcusedAbsenceRecord = {
  id: string;
  studentId: string;
  date: string;
  scheduleId: string | null;
  status: 'excused';
  excuseReason: string;
  excusedAt: string;
};

export type TodayAbsenceRow = {
  classId: string;
  className: string;
  studentId: string;
  studentFirstName: string;
  studentLastName: string;
  studentMatricule: string | null;
  scheduleId: string | null;
  date: string;
  createdAt: string;
  smsStatus: 'queued' | 'sent' | 'failed' | 'delivered' | null;
  smsNotified: boolean;
  status: 'absent' | 'excused';
};

export type TodayAbsenceGroup = {
  classId: string;
  className: string;
  absences: Array<{
    studentId: string;
    studentFirstName: string;
    studentLastName: string;
    studentMatricule: string | null;
    scheduleId: string | null;
    date: string;
    createdAt: string;
    smsStatus: 'queued' | 'sent' | 'failed' | 'delivered' | null;
    smsNotified: boolean;
    status: 'absent' | 'excused';
  }>;
};

export type StudentAbsenceStatRecord = {
  studentId: string;
  studentName: string;
  studentMatricule: string | null;
  className: string;
  classId: string;
  parentPhone: string | null;
  parentPhone2: string | null;
  absenceCount: number;
  excusedCount: number;
  /** Séances où l'appel de l'élève a été fait (nom historique conservé pour compatibilité). */
  totalScheduled: number;
  /** (absences + absences justifiées) / séances avec appel. */
  absenceRate: number;
  smsSummary: 'all_sent' | 'partial' | 'none';
};

export type StudentAbsenceDetailRecord = {
  id: string;
  date: string;
  subject: string;
  teacherName: string;
  teacherMatricule: string | null;
  className: string;
  startTime: string;
  endTime: string;
  status: 'absent' | 'excused';
  excuseReason: string | null;
  smsPhone1: {
    phone: string | null;
    status: 'sent' | 'failed' | 'not_sent';
    sentAt: string | null;
  };
  smsPhone2: {
    phone: string | null;
    status: 'sent' | 'failed' | 'not_sent';
    sentAt: string | null;
  };
};

// ─── Inferred input types ─────────────────────────────────────────────────────

export type StudentsExportQuery = z.infer<typeof studentsExportQuerySchema>;
export type StudentsListQuery = z.infer<typeof studentsListQuerySchema>;
export type CreateStudentInput = z.infer<typeof createStudentBodySchema>;
export type UpdateStudentInput = z.infer<typeof updateStudentBodySchema>;
export type AttendanceHistoryQuery = z.infer<typeof attendanceHistoryQuerySchema>;
export type AbsenceStatsQuery = z.infer<typeof absenceStatsQuerySchema>;
export type StudentAbsencesQuery = z.infer<typeof studentAbsencesQuerySchema>;
export type ExcuseAbsenceInput = z.infer<typeof excuseAbsenceBodySchema>;
