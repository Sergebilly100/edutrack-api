import { civilDateSchema } from '../../shared/utils/date-validation.js';
import { normalizeRoomManualCode } from '../../shared/utils/room-manual-code.js';
import { z } from 'zod';

export const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

// Horodatage client capturé au moment réel de l'action (ex: pointage offline
// puis synchronisé plus tard). Le backend l'utilise quand fourni pour calculer
// retard / présence sur le temps réel et non l'heure de la sync.
// La validation anti-tricherie (fenêtre 7 jours passé / 5min futur) est faite
// dans le service via resolveActualOccurredAt().
export const clientTimestampSchema = z
  .string()
  .datetime({ message: 'Horodatage invalide (format ISO 8601 UTC attendu).' })
  .optional();

export const checkInBodySchema = z.object({
  schedule_id: z.string().uuid(),
  date: civilDateSchema.optional(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  accuracy: z.number().min(0).max(10000).optional(),
  client_timestamp: clientTimestampSchema,
});

export const checkOutBodySchema = z.object({
  schedule_id: z.string().uuid(),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  accuracy: z.number().min(0).max(10000).optional(),
  date: civilDateSchema.optional(),
  client_timestamp: clientTimestampSchema,
});

/**
 * Trois formats seulement : jeton du QR (64 caractères), jeton UUID des salles créées par la reprise
 * en cours d'année, ou code de secours imprimé sous le QR (8 caractères, espaces et tirets tolérés).
 * Toute autre saisie est refusée ici, avant le journal des QR invalides et l'alerte au directeur.
 */
const isRoomQrInput = (value: string): boolean =>
  value.length === 64 || z.string().uuid().safeParse(value).success || normalizeRoomManualCode(value) !== null;

export const qrScanBodySchema = z.object({
  qr_token: z.string().trim().max(64).refine(isRoomQrInput, 'QR code ou code de secours au format non reconnu.'),
  scan_type: z.enum(['start', 'end']),
  schedule_id: z.string().uuid(),
  date: civilDateSchema.optional(),
  client_timestamp: clientTimestampSchema,
});

export const qrSkipBodySchema = z.object({
  scan_type: z.enum(['start', 'end']),
  schedule_id: z.string().uuid(),
  date: civilDateSchema.optional(),
  client_timestamp: clientTimestampSchema,
});

// ── NOUVEAU ──────────────────────────────────────────────────────────────────
export const bulkStudentsBodySchema = z.object({
  schedule_id: z.string().uuid(),
  date: civilDateSchema,
  absent_student_ids: z.array(z.string().uuid()),
  client_timestamp: clientTimestampSchema,
});

export const teacherAttendanceDateQuerySchema = z.object({
  date: civilDateSchema,
});
// ─────────────────────────────────────────────────────────────────────────────

export type AttendanceScheduleContext = {
  scheduleId: string;
  teacherId: string;
  teacherName: string;
  classId: string;        // ← ajouté (nécessaire pour submitStudentAttendance)
  className: string;
  subject: string;
  plannedRoomId: string;
  plannedRoomName: string;
  plannedRoomToken: string;
  plannedRoomLatitude: number | null;
  plannedRoomLongitude: number | null;
  plannedRoomGeoRadius: number;
  timeSlotId: string;
  slotLabel: string;
  slotStartTime: string;
  slotEndTime: string;
  /** Jour ISO du créneau (1 = lundi … 7 = dimanche). */
  dayOfWeek: number;
};

export type ActiveAttendanceItem = {
  scheduleId: string;
  subject: string;
  className: string;
  roomName: string;
  timeSlot: {
    id: string;
    label: string;
    startTime: string;
    endTime: string;
  };
  attendance: {
    status: 'present' | 'absent' | 'late' | null;
    lateMinutes: number | null;
    roomMismatch: boolean;
    roomScannedName: string | null;
    checkedInAt: string | null;
  };
};

export type CheckInResult = {
  status: 'present' | 'absent' | 'late';
  lateMinutes: number | null;
  checkedInAt: string;
  geoStatus?: 'verified' | 'suspicious' | 'unavailable' | 'not_checked';
};
