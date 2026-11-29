import { civilMonthSchema } from '../../shared/utils/date-validation.js';
import { z } from 'zod';

export type SubscriptionStatus = 'active' | 'expired' | 'cancelled';
export type PaymentMethod = 'cash' | 'momo_mtn' | 'momo_orange' | 'mobile_money' | 'bank_transfer';
export type NotificationChannel = 'sms' | 'email';

export type CanSendResult =
  | { allowed: true; subscriptionId: string; parentPhone: string | null; parentEmail: string | null }
  | {
      allowed: false;
      reason: 'no_active_subscription' | 'feature_disabled' | 'cap_reached' | 'subscription_expired';
    };

export const paymentMethodSchema = z.enum(['cash', 'momo_mtn', 'momo_orange', 'mobile_money', 'bank_transfer']);
export const durationSchema = z.coerce.number().int().min(1).max(120);
export const ciPhoneSchema = z.string().regex(/^225\d{10}$/);

export const subscriptionClassesQuerySchema = z.object({
  search: z.string().trim().min(1).max(120).optional(),
});

export const subscriptionClassStudentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  class_id: z.string().uuid(),
  search: z.string().trim().min(1).max(120).optional(),
});

export const listParentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().min(1).max(255).optional(),
  status: z.enum(['active', 'expired', 'cancelled']).optional(),
  month: civilMonthSchema.optional(),
  created_by: z.string().uuid().optional(),
});

export const enrolledParentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  search: z.string().trim().min(1).max(255).optional(),
});

export const createParentSubscriptionBodySchema = z.object({
  full_name: z.string().trim().min(2).max(255),
  phone: ciPhoneSchema,
  email: z.string().trim().toLowerCase().email().optional(),
  student_ids: z.array(z.string().uuid()).min(1),
  duration_months: durationSchema,
  payment_method: paymentMethodSchema,
  paid_now: z.boolean().default(true),
});

export const renewParentSubscriptionBodySchema = z.object({
  duration_months: durationSchema,
  payment_method: paymentMethodSchema,
  paid_now: z.boolean().default(true),
});

export const updateParentContactBodySchema = z.object({
  phone: ciPhoneSchema,
  email: z.string().trim().toLowerCase().email().nullable().optional(),
});

export const resetPasswordParamsSchema = z.object({
  parentId: z.string().uuid(),
});

export const resetParentAccessBodySchema = z.object({
  channels: z.array(z.enum(['sms', 'email'])).max(2),
  manual_only: z.boolean().optional(),
}).refine((value) => value.channels.length > 0 || value.manual_only === true, {
  message: 'Choisissez un canal d’envoi ou la remise en main propre.',
});

export const parentAccessStatusParamsSchema = resetPasswordParamsSchema.extend({
  rotationId: z.string().uuid(),
});

export const parentIdParamsSchema = z.object({
  parentId: z.string().uuid(),
});

export const sendParentAccessBodySchema = z.object({
  parent_ids: z.array(z.string().uuid()).min(1).max(100),
});

export const cancelSubscriptionParamsSchema = z.object({
  parentId: z.string().uuid(),
  subscriptionId: z.string().uuid(),
});

export const cancelSubscriptionBodySchema = z.object({
  // Motif obligatoire : toute annulation doit être justifiée (traçabilité audit).
  reason: z.string().trim().min(1, "Le motif d'annulation est obligatoire").max(500),
});

export const revenueSummaryQuerySchema = z.object({
  month: civilMonthSchema.optional(),
});

export const revenueHistoryQuerySchema = z.object({
  months: z.coerce.number().int().min(1).max(24).default(12),
});
export const revenuePaymentsQuerySchema = z.object({
  month: civilMonthSchema,
});

export const updateSmsPriceBodySchema = z.object({
  sms_unit_price_fcfa: z.coerce.number().int().min(1).max(50000),
});
export const parentAlertSettingsBodySchema = z.object({
  sms_unit_price_fcfa: z.coerce.number().int().min(1).max(50000),
  mandatory_at_enrollment: z.boolean(),
  imposed_duration_months: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12)]).nullable(),
  show_on_school_receipt: z.boolean(),
}).strict().superRefine((value, context) => {
  if (value.mandatory_at_enrollment && value.imposed_duration_months === null) {
    context.addIssue({
      code: 'custom',
      path: ['imposed_duration_months'],
      message: 'Choisissez une durée : les alertes parents sont obligatoires.',
    });
  }
});

export type ListParentsQuery = z.infer<typeof listParentsQuerySchema>;
export type CreateParentSubscriptionBody = z.infer<typeof createParentSubscriptionBodySchema>;
export type RenewParentSubscriptionBody = z.infer<typeof renewParentSubscriptionBodySchema>;
export type UpdateParentContactBody = z.infer<typeof updateParentContactBodySchema>;
