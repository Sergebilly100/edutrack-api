import type { CheckedInVia } from '../types/index.js';

export type TeacherCheckedInPayload = {
  tenantId: string;
  schemaName: string;
  teacherId: string;
  scheduleId?: string;
  date: string;
  checkedInAt: string;
  checkedInVia: CheckedInVia;
};

export type TeacherLatePayload = TeacherCheckedInPayload & {
  lateMinutes: number;
};

export type TeacherQrAlertPayload = {
  tenantId: string;
  schemaName: string;
  teacherId: string;
  scheduleId: string;
  date: string;
  alertType:
    | 'teacher_qr_mismatch'
    | 'teacher_qr_missing_scan'
    | 'teacher_qr_scan_out_of_time';
  roomMismatch: boolean;
};

export type TeacherQrInvalidPayload = {
  tenantId: string;
  schemaName: string;
  teacherId: string;
  teacherName: string;
  qrToken: string;
  timestamp: string;
};

export type TeacherAttendanceRejectedPayload = {
  tenantId: string;
  schemaName: string;
  teacherId: string;
  teacherUserId: string;
  teacherName: string;
  teacherPhone?: string | null;
  teacherEmail?: string | null;
  attendanceId: string;
  courseName: string;
  date: string;
  reason: string;
  /** Contrat : adapte le message (paie pour un vacataire, assiduité pour un permanent). */
  teacherType?: 'vacataire' | 'permanent';
  validatedBy: string;
};

export type TeacherAttendanceApprovedPayload = {
  tenantId: string;
  schemaName: string;
  teacherId: string;
  teacherUserId: string;
  teacherName: string;
  teacherPhone?: string | null;
  teacherEmail?: string | null;
  attendanceId: string;
  courseName: string;
  date: string;
  validatedHours: number;
  /** Heures prévues du créneau (pour signaler une réduction). */
  plannedHours?: number;
  /** Contrat : adapte le message (paie pour un vacataire, assiduité pour un permanent). */
  teacherType?: 'vacataire' | 'permanent';
  validatedBy: string;
};

export type TeacherAbsentPayload = {
  tenantId: string;
  schemaName: string;
  teacherId: string;
  teacherName: string;
  subject: string;
  className: string;
  slotLabel: string;
  directorPhone: string;
};

export type StudentAbsentPayload = {
  tenantId: string;
  schemaName: string;
  studentId: string;
  scheduleId: string;
  studentFirstName: string;
  parentPhone: string;
  parentPhone2?: string | null;
  parentEmail?: string | null;
  subject: string;
  date: string;
  schoolPhone: string;
};

export type EnrollmentDocumentsMissingPayload = {
  tenantId: string;
  schemaName: string;
  studentId: string;
  studentFirstName: string;
  parentPhones: string[];
  missingDocumentNames: string[];
};

export type SubscriptionExpiredPayload = {
  tenantId: string;
  schemaName: string;
  schoolName: string;
  periodLabel: string;
  dueDate: string;
  remainingAmountFcfa: number;
  directorPhone: string;
  directorEmail?: string | null;
};

export type SubscriptionRevenuePayoutPayload = {
  tenantId: string;
  schemaName: string;
  schoolName: string;
  amountFcfa: number;
  paymentDate: string;
  provider: 'manual' | 'mtn_momo' | 'orange_money';
  reference?: string | null;
  periodFrom?: string | null;
  periodTo?: string | null;
};

export type RoomCreatedPayload = {
  tenantId: string;
  schemaName: string;
  roomId: string;
  roomName: string;
  createdAt: string;
};

export type RoomUpdatedPayload = {
  tenantId: string;
  schemaName: string;
  roomId: string;
  roomName: string;
  updatedFields: string[];
};

export type RoomDeletedPayload = {
  tenantId: string;
  schemaName: string;
  roomId: string;
  roomName: string;
  deletedAt: string;
};

export type RoomQrRegeneratedPayload = {
  tenantId: string;
  schemaName: string;
  roomId: string;
  roomName: string;
  oldToken: string;
  newToken: string;
  regeneratedAt: string;
};

export type ImportCompletedPayload = {
  tenantId: string;
  schemaName: string;
  importType: 'students' | 'teachers' | 'schedule';
  importedCount: number;
  updatedCount: number;
  deactivatedCount: number;
};

export type TeacherCheckoutCompletedPayload = {
  schemaName: string;
  teacherId: string;
  monthStart: string;
  monthEnd: string;
};

export type TeacherEndScanActionPayload = {
  tenantId: string;
  schemaName: string;
  teacherId: string;
  teacherUserId: string;
  teacherName: string;
  teacherPhone?: string | null;
  teacherEmail?: string | null;
  attendanceId: string;
  courseName: string;
  date: string;
  action: 'warned' | 'sanctioned';
  reason: string;
  teacherType?: 'vacataire' | 'permanent';
};

export type TeacherSanctionCancelledPayload = {
  tenantId: string;
  schemaName: string;
  teacherId: string;
  teacherUserId: string;
  teacherName: string;
  teacherPhone?: string | null;
  teacherEmail?: string | null;
  attendanceId: string;
  courseName: string;
  date: string;
  cancelReason: string;
};

export type TeacherEndScanWarningPayload = {
  tenantId: string;
  schemaName: string;
  teacherId: string;
  teacherUserId: string;
  teacherName: string;
  teacherPhone?: string | null;
  teacherEmail?: string | null;
  month: string;
  missingCount: number;
};

export type SalaryPaymentRecordedPayload = {
  tenantId: string;
  schemaName: string;
  teacherId: string;
  salaryRecordId: string;
  periodMonth: string;
  amountFcfa: number;
  hoursPaid: number | null;
  paidBy: string;
  /** Indique si le paiement a été synchronisé depuis une queue offline. */
  fromOfflineSync: boolean;
};

/** Réclamation de bulletin confiée au(x) professeur(s) de la matière (création directe ou décision). */
export type ReportCardClaimAssignedPayload = {
  tenantId: string;
  schemaName: string;
  claimId: string;
  teacherUserIds: string[];
  subjectName: string;
  className: string;
  /** Écran du professeur où traiter la réclamation. */
  url: string;
};

/** Éducateur délégué affecté à une classe ou à un niveau pour arrêter la note de conduite. */
export type ConductEducatorAssignedPayload = {
  tenantId: string;
  schemaName: string;
  assignmentId: string;
  educatorUserId: string;
  educatorPhone: string | null;
  educatorEmail: string | null;
  /** Libellé déjà formé : « la classe 6e A » ou « le niveau 6e ». */
  scopeLabel: string;
};

export type EventMap = {
  'teacher.checkout_completed': TeacherCheckoutCompletedPayload;
  'teacher.checked_in': TeacherCheckedInPayload;
  'teacher.late': TeacherLatePayload;
  'teacher.qr_alert': TeacherQrAlertPayload;
  'teacher.qr_invalid': TeacherQrInvalidPayload;
  'teacher.attendance_rejected': TeacherAttendanceRejectedPayload;
  'teacher.attendance_approved': TeacherAttendanceApprovedPayload;
  'teacher.end_scan_action': TeacherEndScanActionPayload;
  'teacher.sanction_cancelled': TeacherSanctionCancelledPayload;
  'teacher.end_scan_warning': TeacherEndScanWarningPayload;
  'teacher.absent': TeacherAbsentPayload;
  'teacher.*':
    | TeacherCheckoutCompletedPayload
    | TeacherCheckedInPayload
    | TeacherLatePayload
    | TeacherQrAlertPayload
    | TeacherQrInvalidPayload
    | TeacherAttendanceRejectedPayload
    | TeacherAttendanceApprovedPayload
    | TeacherEndScanActionPayload
    | TeacherSanctionCancelledPayload
    | TeacherEndScanWarningPayload
    | TeacherAbsentPayload;
  'student.absent': StudentAbsentPayload;
  'enrollment.documents_missing': EnrollmentDocumentsMissingPayload;
  'subscription.expired': SubscriptionExpiredPayload;
  'subscription.revenue_payout': SubscriptionRevenuePayoutPayload;
  'room.created': RoomCreatedPayload;
  'room.updated': RoomUpdatedPayload;
  'room.deleted': RoomDeletedPayload;
  'room.qr_regenerated': RoomQrRegeneratedPayload;
  'room.*':
    | RoomCreatedPayload
    | RoomUpdatedPayload
    | RoomDeletedPayload
    | RoomQrRegeneratedPayload;
  'import.completed': ImportCompletedPayload;
  'salary.payment_recorded': SalaryPaymentRecordedPayload;
  'report_card.claim_assigned': ReportCardClaimAssignedPayload;
  'conduct.educator_assigned': ConductEducatorAssignedPayload;
};

/**
 * Sous-ensemble de EventMap excluant les patterns wildcard.
 * Seuls ces events peuvent être passés à emit().
 */
export type EmittableEventMap = Omit<EventMap, 'teacher.*' | 'room.*'>;
