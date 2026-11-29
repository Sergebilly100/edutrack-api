import { z } from 'zod';

import type { PermissionKey } from '../../shared/types/index.js';

export const PERMISSION_KEYS = [
  'teachers.view',
  'teachers.create',
  'teachers.edit',
  'teachers.block',
  'teachers.documents',
  'teachers.ranking.view',
  'teachers.attendance.view',
  'teachers.password.reset',
  'students.view',
  'students.create',
  'students.edit',
  'students.documents',
  'students.excuse',
  'schedule.view',
  'schedule.edit',
  'attendance.view',
  'salary.view',
  'salary.compute',
  'salary.mark_paid',
  'salary.export',
  'validations.view',
  'validations.approve',
  'validations.reject',
  'rooms.view',
  'rooms.create',
  'rooms.edit',
  'rooms.delete',
  'school_years.view',
  'school_years.edit',
  'class_decisions.view',
  'class_decisions.validate',
  'conduct.finalize',
  'enrollments.view',
  'enrollments.create',
  'enrollments.edit',
  'enrollments.confirm_payment',
  'tuition.view',
  'tuition.edit',
  'tuition.grant_discount',
  'tuition.manage_student_schedule',
  'payments.view',
  'payments.record',
  'payments.cancel',
  'risk_alerts.edit',
  'financial_alerts.edit',
  'classes.view',
  'classes.create',
  'classes.edit',
  'classes.delete',
  'report_cards.view',
  'report_cards.publish',
  'report_cards.published_correction',
  'evaluations.view',
  'import.students',
  'import.teachers',
  'import.schedule',
  'settings.positions',
  'settings.school',
  'settings.sms_templates',
  'subscriptions.view',
  'subscriptions.create',
  'subscriptions.edit',
  'subscriptions.renew',
  'subscriptions.cancel',
  'subscriptions.password.reset',
  'subscriptions.revenue',
  'cahier_textes.consulter',
  'cahier_textes.valider',
  'cahier_textes.relancer',
  'cahier_textes.parametrer',
  'dashboard.progression.consulter',
] as const satisfies readonly PermissionKey[];

/**
 * Droits propres au rôle Professeur : ils ne s'attribuent pas à un poste du personnel (absents du
 * catalogue des postes). Le professeur les reçoit par son rôle, limités à ses propres affectations.
 */
export const TEACHER_ROLE_PERMISSIONS = ['cahier_textes.saisir'] as const satisfies readonly PermissionKey[];

// Les gardes API sont typés avec PermissionKey : toute extension de ce type
// doit aussi être inscrite au catalogue (ou aux droits du rôle Professeur), sinon le build échoue.
type CatalogueCoverage<T extends (typeof PERMISSION_KEYS)[number]> = T;
export type CataloguedPermissionKey = CatalogueCoverage<Exclude<PermissionKey, (typeof TEACHER_ROLE_PERMISSIONS)[number]>>;

const permissionKeySchema = z.enum(PERMISSION_KEYS);

export const createPositionBodySchema = z.object({
  name: z.string().trim().min(1).max(100),
  permissions: z.array(permissionKeySchema),
});

export const updatePositionBodySchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    permissions: z.array(permissionKeySchema).optional(),
  })
  .refine((value) => value.name !== undefined || value.permissions !== undefined, {
    message: 'At least one field must be provided',
  });

export const positionIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const assignPositionBodySchema = z.object({
  userId: z.string().uuid(),
});

export const createAdministrativeUserBodySchema = z
  .object({
    name: z.string().trim().min(2).max(255),
    email: z.string().trim().toLowerCase().email().optional(),
    phone: z.string().trim().min(6).max(20).optional(),
    password: z.string().min(8).max(128),
  })
  .refine((value) => value.email !== undefined || value.phone !== undefined, {
    message: 'Either email or phone is required',
  });

export const updateAdministrativeUserBodySchema = z
  .object({
    name: z.string().trim().min(2).max(255).optional(),
    email: z.string().trim().toLowerCase().email().nullable().optional(),
    phone: z.string().trim().min(6).max(20).nullable().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined || value.email !== undefined || value.phone !== undefined,
    {
      message: 'At least one field must be provided',
    }
  )
  .refine(
    (value) => {
      const email = value.email ?? undefined;
      const phone = value.phone ?? undefined;
      if (email !== undefined && email !== null && email.length > 0) {
        return true;
      }
      if (phone !== undefined && phone !== null && phone.length > 0) {
        return true;
      }
      return value.email === undefined && value.phone === undefined;
    },
    {
      message: 'Either email or phone is required',
    }
  );

export const administrativeUserIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const resetAdministrativeUserPasswordBodySchema = z.object({
  newPassword: z.string().min(8).max(128),
});

export const assignPositionParamsSchema = z.object({
  id: z.string().uuid(),
});

export const removeAssignmentParamsSchema = z.object({
  id: z.string().uuid(),
  userId: z.string().uuid(),
});

export const updateSchoolConfigBodySchema = z
  .object({
    name: z.string().trim().min(2).max(255).optional(),
    city: z.string().trim().min(2).max(255).optional(),
    address: z.string().trim().min(3).max(255).optional(),
    teachingType: z
      .enum(['general', 'technical', 'mixed', 'primaire', 'secondaire', 'superieur', 'mixte'])
      .optional(),
    // Seul le retrait (null) passe par ce PATCH : tout nouveau logo est importé via POST /logo ou /logo/from-url.
    logoUrl: z.null().optional(),
    activeSchoolYear: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{4}$/)
      .nullable()
      .optional(),
    allowTeacherQrSkip: z.boolean().optional(),
    teacherLateToleranceMinutes: z.number().int().min(0).max(60).optional(),
    evaluationGraceDays: z.number().int().min(0).max(365).optional(),
    evaluationLateDays: z.number().int().min(1).max(365).optional(),
    studentAssignmentEnabled: z.boolean().optional(),
  })
  .refine(
    (value) =>
      value.name !== undefined ||
      value.city !== undefined ||
      value.address !== undefined ||
      value.teachingType !== undefined ||
      value.logoUrl !== undefined ||
      value.activeSchoolYear !== undefined ||
      value.allowTeacherQrSkip !== undefined ||
      value.teacherLateToleranceMinutes !== undefined ||
      value.evaluationGraceDays !== undefined ||
      value.evaluationLateDays !== undefined ||
      value.studentAssignmentEnabled !== undefined,
    {
      message: 'At least one field must be provided',
    }
  );

export const STAFF_BASE_PERMISSIONS: readonly PermissionKey[] = [];

// Backward-compatible alias during role transition.
