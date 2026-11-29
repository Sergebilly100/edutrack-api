import { civilDateSchema, orderedDateRange, studentBirthDateSchema } from '../../shared/utils/date-validation.js';
import { optionalBirthPlaceSchema, optionalNationalitySchema, optionalSexSchema } from '../../shared/utils/identity-schemas.js';
import { z } from 'zod';

export class TeachersModuleError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'TeachersModuleError';
  }
}

export const PHONE_CI_REGEX = /^225\d{10}$/;
export const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export const teachersListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(10),
  type: z.enum(['vacataire', 'permanent']).optional(),
  is_active: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => {
      if (value === undefined) return undefined;
      return value === 'true';
    }),
  subject: z.string().trim().min(1).max(100).optional(),
  search: z.string().trim().min(1).max(100).optional(),
  sort: z.enum(['name']).optional(),
});

export const teachersExportQuerySchema = teachersListQuerySchema
  .omit({ page: true, limit: true, sort: true })
  .extend({ school_year_id: z.uuid().optional() });

const teacherTypeSchema = z.enum(['vacataire', 'permanent']);
const teachingAssignmentSchema = z.object({
  subject_id: z.string().uuid(),
  class_id: z.string().uuid(),
});

const optionalPhoneSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z.string().trim().regex(PHONE_CI_REGEX).nullable().optional().default(null)
);

const optionalEmailSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z.string().trim().email().max(255).nullable().optional().default(null)
);

const updatePhoneSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z.string().trim().regex(PHONE_CI_REGEX).nullable().optional()
);

const updateEmailSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z.string().trim().email().max(255).nullable().optional()
);

const hasTeacherContact = (payload: { phone?: string | null; email?: string | null }): boolean =>
  Boolean(payload.phone?.trim() || payload.email?.trim());

const fullPayloadSchema = z
  .object({
    first_name: z.string().trim().min(1).max(100),
    last_name: z.string().trim().min(1).max(100),
    matricule: z.string().trim().min(1).max(50).nullable().optional().default(null),
    birth_date: studentBirthDateSchema.nullable().optional().default(null),
    sex: optionalSexSchema.default(null),
    nationality: optionalNationalitySchema.default(null),
    birth_place: optionalBirthPlaceSchema.default(null),
    phone: optionalPhoneSchema,
    email: optionalEmailSchema,
    type: teacherTypeSchema,
    subjects: z.array(z.string().trim().min(1).max(100)).default([]),
    teaching_assignments: z.array(teachingAssignmentSchema).optional(),
    hourly_rate: z.number().int().min(0).nullable().optional().default(null),
    monthly_salary: z.number().int().min(0).nullable().optional().default(null),
  })
  .superRefine((payload, ctx) => {
    if (!hasTeacherContact(payload)) {
      ctx.addIssue({
        code: "custom",
        path: ['phone'],
        message: 'Indiquez un numéro de téléphone ou un email.',
      });
    }

    if (payload.type === 'vacataire' && payload.hourly_rate === null) {
      ctx.addIssue({
        code: "custom",
        path: ['hourly_rate'],
        message: 'Le taux horaire est obligatoire pour un vacataire.',
      });
    }

    if (payload.type === 'permanent' && payload.monthly_salary === null) {
      ctx.addIssue({
        code: "custom",
        path: ['monthly_salary'],
        message: 'Le salaire mensuel est obligatoire pour un permanent.',
      });
    }
  });

const onboardingPayloadSchema = z.object({
  name: z.string().trim().min(1).max(200),
  phone: optionalPhoneSchema,
  email: optionalEmailSchema,
  type: teacherTypeSchema,
  subjects: z.array(z.string().trim().min(1).max(100)).default([]),
}).refine(hasTeacherContact, {
  path: ['phone'],
  message: 'Indiquez un numéro de téléphone ou un email.',
});

export const createTeacherBodySchema = z.union([fullPayloadSchema, onboardingPayloadSchema]);

export const updateTeacherBodySchema = z
  .object({
    first_name: z.string().trim().min(1).max(100).optional(),
    last_name: z.string().trim().min(1).max(100).optional(),
    matricule: z.string().trim().min(1).max(50).nullable().optional(),
    birth_date: studentBirthDateSchema.nullable().optional(),
    sex: optionalSexSchema,
    nationality: optionalNationalitySchema,
    birth_place: optionalBirthPlaceSchema,
    phone: updatePhoneSchema,
    email: updateEmailSchema,
    type: teacherTypeSchema.optional(),
    subjects: z.array(z.string().trim().min(1).max(100)).optional(),
    teaching_assignments: z.array(teachingAssignmentSchema).optional(),
    hourly_rate: z.number().int().min(0).nullable().optional(),
    monthly_salary: z.number().int().min(0).nullable().optional(),
    // Champ is_active : désactive l'accès au compte (users.is_active) - distinct du blocage
    is_active: z.boolean().optional(),
    // Champ de blocage métier - opère sur teachers.is_blocked + teachers.blocked_reason
    is_blocked: z.boolean().optional(),
    blocked_reason: z.string().trim().max(500).nullable().optional(),
  })
  .refine((payload) => Object.keys(payload).length > 0, {
    message: 'Modifiez au moins un champ.',
  });

export const teacherParamsSchema = z.object({
  id: z.uuid(),
});

export const teacherStatsQuerySchema = z.object({
  date_from: civilDateSchema,
  date_to: civilDateSchema,
}).superRefine(orderedDateRange('date_from', 'date_to'));

export const teacherAttendanceStatsQuerySchema = z.object({
  from: civilDateSchema,
  to: civilDateSchema,
  subject: z.string().trim().min(1).max(100).optional(),
  class_id: z.uuid().optional(),
  teacher_id: z.uuid().optional(),
  status_filter: z.enum(['absent', 'room_mismatch', 'rollcall_missing', 'late']).optional(),
}).refine((value) => value.to >= value.from, {
  message: 'La date de fin doit être postérieure ou égale à la date de début.',
  path: ['to'],
});

export const teacherTeachingOptionsQuerySchema = z.object({
  from: civilDateSchema,
  to: civilDateSchema,
  teacher_id: z.uuid().optional(),
}).refine((value) => value.to >= value.from, {
  message: 'La date de fin doit être postérieure ou égale à la date de début.',
  path: ['to'],
});

export type TeachersExportQuery = z.infer<typeof teachersExportQuerySchema>;
export type TeachersListQuery = z.infer<typeof teachersListQuerySchema>;
export type CreateTeacherInput = z.infer<typeof fullPayloadSchema> & {
  name: string;
};
export type UpdateTeacherInput = z.infer<typeof updateTeacherBodySchema>;
export type TeacherAttendanceStatsQuery = z.infer<typeof teacherAttendanceStatsQuerySchema>;
export type TeacherTeachingOptionsQuery = z.infer<typeof teacherTeachingOptionsQuerySchema>;
