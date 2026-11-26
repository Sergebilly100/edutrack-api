import { civilMonthSchema } from '../../shared/utils/date-validation.js';
import { z } from 'zod';

import type { TeacherContractType } from '../../shared/attendance/hours-impact.js';

export const attendanceIdParamsSchema = z.object({
  attendanceId: z.string().uuid(),
});

export const approveValidationBodySchema = z.object({
  validated_hours: z.number().min(0).max(24).optional(),
});

export const rejectValidationBodySchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

export const realHoursConfigBodySchema = z.object({
  checkoutToleranceMinutes: z.number().int().min(0).max(30),
});

export type ValidationKind = 'gps_suspicious' | 'short_hours';
/**
 * Critères affichés en badge. `late_sync` (pointage reçu > 2 h après le cours)
 * et `off_schedule` (date ≠ jour prévu à l'EDT) sont rangés dans l'onglet
 * « Présences suspectes » (kind = gps_suspicious) - audit F-T2-01.
 */
export type ValidationCriterion = ValidationKind | 'late_sync' | 'off_schedule';

export type PendingValidationItem = {
  attendanceId: string;
  teacherId: string;
  teacherName: string;
  teacherMatricule: string | null;
  /** Contrat : vacataire (payé à l'heure) ou permanent (salaire fixe, heures sans impact financier). */
  teacherType: TeacherContractType;
  courseName: string;
  /** Abréviation EDT de la matière quand elle existe, sinon le nom complet. */
  courseDisplay: string;
  className: string;
  date: string;
  checkedInAt: string | null;
  checkedOutAt: string | null;
  geoStatus: 'verified' | 'suspicious' | 'unavailable' | 'not_checked' | null;
  checkinDistance: number | null;
  actualMinutes: number | null;
  scheduleDurationMinutes: number;
  validationReason: string | null;
  hourlyRate: number | null;
  /** Onglet où l'item est affiché en priorité (action la plus contraignante). */
  kind: ValidationKind;
  /** Tous les critères déclenchés sur cet item (peut contenir plusieurs valeurs). */
  kinds: ValidationCriterion[];
  /** Heure de réception du pointage par le serveur. */
  syncedAt: string | null;
  slotLabel: string | null;
  roomName: string | null;
};

export type PendingValidationGroups = {
  gps_suspicious: PendingValidationItem[];
  short_hours: PendingValidationItem[];
};

export type PendingValidationCount = {
  gps_suspicious: number;
  short_hours: number;
  missing_end_scan: number;
  total: number;
};

// ── Missing end-scan types ──────────────────────────────────────────────────

export const missingEndScansQuerySchema = z.object({
  month: civilMonthSchema.optional(),
});

export const bulkWarnEndScansBodySchema = z.object({
  teacher_ids: z.array(z.string().uuid()).min(1).max(200),
  month: civilMonthSchema.optional(),
});

export const invalidateSessionBodySchema = z.object({
  attendance_id: z.string().uuid(),
  reason: z.string().trim().min(3).max(500),
});

export const endScanActionBodySchema = z.object({
  attendance_id: z.string().uuid(),
  action: z.enum(['warned', 'sanctioned']),
  reason: z.string().trim().min(3).max(500),
  /**
   * Heures à créditer lorsque action='warned' et que le directeur veut
   * imputer une durée différente de celle prévue par le créneau (ex: cours court).
   * Ignoré pour action='sanctioned' (toujours 0 par définition).
   */
  validated_hours: z.number().min(0).max(24).optional(),
});

export const cancelEndScanSanctionBodySchema = z.object({
  attendance_id: z.string().uuid(),
  reason: z.string().trim().min(3).max(500),
});

/** Annulation de la décision de la direction sur une séance (audit F2-U4-01) : le motif est obligatoire. */
export const cancelDecisionBodySchema = z.object({
  attendance_id: z.string().uuid(),
  reason: z.string().trim().min(3).max(500),
});

export const bulkValidateBodySchema = z.object({
  action: z.enum(['approve', 'reject']),
  items: z.array(
    z.object({
      attendance_id: z.string().uuid(),
      validated_hours: z.number().min(0).max(24).optional(),
    })
  ).min(1).max(100),
  reason: z.string().trim().min(3).max(500).optional(),
});

export type BulkValidateAction = 'approve' | 'reject';

export type BulkValidateItem = {
  attendanceId: string;
  validatedHours?: number;
};

export type BulkValidateResult = {
  success: number;
  failed: number;
  errors: Array<{ attendanceId: string; error: string }>;
};

export const notificationIdParamsSchema = z.object({
  notificationId: z.string().uuid(),
});

export const validationHistoryQuerySchema = z.object({
  kind: z.enum(['short_hours', 'gps_suspicious']).optional(),
  month: civilMonthSchema.optional(),
  status: z.enum(['approved', 'rejected']).optional(),
  approvalType: z.enum(['planned', 'actual']).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export type ValidationHistoryItem = {
  attendanceId: string;
  teacherId: string;
  teacherName: string;
  teacherMatricule: string | null;
  teacherType: TeacherContractType;
  courseName: string;
  /** Abréviation EDT de la matière quand elle existe, sinon le nom complet. */
  courseDisplay: string;
  className: string;
  date: string;
  validationStatus: 'approved' | 'rejected';
  validatedHours: number | null;
  validationReason: string | null;
  validatedAt: string | null;
  kind: ValidationKind;
  kinds: ValidationCriterion[];
  slotLabel: string | null;
  roomName: string | null;
  scheduleDurationMinutes: number;
  actualMinutes: number | null;
  hourlyRate: number | null;
};

export type ValidationHistoryPage = {
  items: ValidationHistoryItem[];
  total: number;
  page: number;
  limit: number;
};

export type TeacherNotificationItem = {
  id: string;
  type: string;
  message: string;
  createdAt: string;
  readAt: string | null;
  metadata: Record<string, unknown> | null;
};

export type EndScanAction = 'warned' | 'sanctioned';

export type MissingEndScanSession = {
  date: string;
  scheduleId: string;
  attendanceId: string;
  subject: string;
  /** Abréviation EDT de la matière quand elle existe, sinon le nom complet. */
  subjectDisplay: string;
  timeSlot: string;
  roomName: string | null;
  startScanAt: string | null;
  endScanAction: EndScanAction | null;
  endScanActionReason: string | null;
  endScanActionAt: string | null;
  endScanActionCancelledAt: string | null;
  scheduleDurationMinutes: number;
  /**
   * Durée estimée du cours en minutes, calculée comme (end_time_prévu - checked_in_at).
   * Sert uniquement à l'aide à la décision : ne crédite rien sur le salaire.
   * null si checked_in_at est absent ou si le calcul n'est pas possible.
   */
  estimatedDurationMinutes: number | null;
  /**
   * True si l'estimation suggère un cours court (estimation < durée prévue - tolérance).
   * N'a de sens qu'en hypothèse "le prof a réellement enseigné jusqu'à l'heure de fin
   * du créneau" - c'est la borne supérieure de ce qui a pu être fait sans scan de fin.
   */
  likelyShortHours: boolean;
};

export type MissingEndScanTeacher = {
  teacherId: string;
  teacherName: string;
  teacherMatricule: string | null;
  teacherType: TeacherContractType;
  hourlyRate: number | null;
  missingEndScanCount: number;
  warningCount: number;
  sanctionCount: number;
  sessions: MissingEndScanSession[];
  /**
   * Vue « tous les mois » : seules les séances les plus récentes sont
   * renvoyées (audit F-T4-03) ; les compteurs restent complets.
   */
  sessionsTruncated: boolean;
};
