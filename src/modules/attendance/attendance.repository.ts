import { sql } from 'drizzle-orm';
import { confirmedSchoolStudent } from '../../shared/database/confirmed-school-membership.js';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { QueryResult, QueryResultRow } from 'pg';

import type { ActiveAttendanceItem, AttendanceScheduleContext } from './attendance.types.js';
import { ATTENDANCE_STATUS } from '../../shared/constants/index.js';

export type QueryExecutor = NodePgDatabase<Record<string, unknown>>;

type TeacherRow = {
  id: string;
  user_id: string;
  name: string;
};

type ScheduleContextRow = {
  schedule_id: string;
  teacher_id: string;
  teacher_name: string;
  class_id: string;
  class_name: string;
  subject: string;
  planned_room_id: string;
  planned_room_name: string;
  planned_room_token: string;
  planned_room_latitude: string | number | null;
  planned_room_longitude: string | number | null;
  planned_room_geo_radius: number | null;
  time_slot_id: string;
  slot_label: string;
  slot_start_time: string;
  slot_end_time: string;
  day_of_week: number;
};

type RoomTokenRow = {
  id: string;
  name: string;
  qr_token: string;
};

type AttendanceWriteRow = {
  id: string;
  status: 'present' | 'absent' | 'late';
  late_minutes: number | null;
  checked_in_at: string | null;
  checked_out_at: string | null;
};

type ExistingTeacherAttendanceRow = {
  id: string;
  status: 'present' | 'absent' | 'late' | 'excused';
  late_minutes: number | null;
  checked_in_at: string | null;
  checked_out_at: string | null;
  room_scan_end_at: string | null;
  geo_status: 'verified' | 'suspicious' | 'unavailable' | 'not_checked' | null;
  validation_status: 'not_required' | 'pending' | 'approved' | 'rejected';
  /** Règle « heures réelles » en vigueur au pointage (null = inconnue). */
  real_hours_enabled: boolean | null;
};

type ActiveAttendanceRow = {
  schedule_id: string;
  subject: string;
  class_name: string;
  room_name: string;
  time_slot_id: string;
  slot_label: string;
  slot_start_time: string;
  slot_end_time: string;
  attendance_status: 'present' | 'absent' | 'late' | null;
  late_minutes: number | null;
  room_mismatch: boolean | null;
  room_scanned_name: string | null;
  checked_in_at: string | null;
  checked_out_at: string | null;
  actual_minutes: number | null;
  geo_status: 'verified' | 'suspicious' | 'unavailable' | 'not_checked' | null;
};

// ── Type élève minimal pour l'appel ──────────────────────────────────────────
type StudentIdRow = {
  id: string;
};

type StudentAbsenceNotificationCandidateRow = {
  tenant_id: string;
  student_id: string;
  student_first_name: string;
  parent_phone: string;
  parent_email: string | null;
  subject: string;
  school_phone: string | null;
};

// ── Nouveau type pour getTeacherAttendanceByDate ──────────────────────────────
type TeacherAttendanceByDateRow = {
  id: string;
  schedule_id: string;
  status: 'present' | 'absent' | 'late';
  late_minutes: number | null;
  date: string;
  room_scan_start_at: string | null;
  room_scan_end_at: string | null;
  checked_out_at: string | null;
  actual_minutes: number | null;
  geo_status: 'verified' | 'suspicious' | 'unavailable' | 'not_checked' | null;
  validation_status: 'not_required' | 'pending' | 'approved' | 'rejected';
  checked_in_at: string | null;
  student_rollcall_done: boolean;
  student_present_count: number;
  student_absent_count: number;
  student_total_count: number;
};

type DirectorTodayCourseRow = {
  schedule_id: string;
  teacher_name: string;
  teacher_matricule: string | null;
  subject: string;
  class_name: string;
  room_name: string;
  slot_label: string;
  start_time: string;
  end_time: string;
  attendance_status: 'present' | 'absent' | 'late' | null;
  late_minutes: number | null;
  room_mismatch: boolean;
  room_scanned_name: string | null;
  room_scanned_at: string | null;
  room_scan_end_at: string | null;
  checked_in_at: string | null;
  student_rollcall_done: boolean;
  student_present_count: number;
  student_absent_count: number;
  student_total_count: number;
};

type DirectorHistoryRow = {
  date: string;
  present_count: number;
  late_count: number;
  absent_count: number;
  not_checked_count: number;
  total_count: number;
  attendance_rate: number;
};

type DirectorHistoryDetailRow = {
  date: string;
  schedule_id: string;
  teacher_name: string;
  teacher_matricule: string | null;
  subject: string;
  class_name: string;
  room_name: string;
  start_time: string;
  end_time: string;
  attendance_status: 'present' | 'absent' | 'late' | null;
  late_minutes: number | null;
  checked_in_at: string | null;
  room_mismatch: boolean;
  room_scanned_name: string | null;
  room_scanned_at: string | null;
  room_scan_end_at: string | null;
  student_rollcall_done: boolean;
  student_present_count: number;
  student_absent_count: number;
  student_total_count: number;
};

type FeatureFlagsRow = {
  use_real_hours: boolean;
  geo_check_enabled: boolean;
  checkout_tolerance_minutes: number;
  late_arrival_tolerance_minutes: number;
  /** Lorsque true, le checkout API exige que room_scan_end_at soit renseigné. */
  require_end_scan: boolean;
};

type TeacherComplianceRow = {
  teacher_id: string;
  teacher_name: string;
  teacher_matricule: string | null;
  total_scheduled: number;
  total_checkins: number;
  total_checkouts: number;
  compliance_rate: string | number;
  scan_end_rate: string | number;
  room_correct_rate: string | number;
  rollcall_rate: string | number;
  attendance_rate: string | number;
};

type SuspiciousAttendanceRow = {
  attendance_id: string;
  teacher_name: string;
  teacher_matricule: string | null;
  course_name: string;
  date: string;
  checked_in_at: string | null;
  checkin_distance: string | number | null;
  checkin_accuracy: string | number | null;
};

type WeekScheduleRow = {
  id: string;
  class_id: string;
  class_name: string;
  subject: string;
  subject_id: string | null;
  level_subjects: Array<{ name: string; abbreviation: string | null }>;
  room_id: string;
  room_name: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
};

const getRows = <TRow extends QueryResultRow>(result: QueryResult<TRow>): TRow[] => result.rows;

const mapScheduleContext = (row: ScheduleContextRow): AttendanceScheduleContext => ({
  scheduleId: row.schedule_id,
  teacherId: row.teacher_id,
  teacherName: row.teacher_name,
  classId: row.class_id,
  className: row.class_name,
  subject: row.subject,
  plannedRoomId: row.planned_room_id,
  plannedRoomName: row.planned_room_name,
  plannedRoomToken: row.planned_room_token,
  plannedRoomLatitude: row.planned_room_latitude === null ? null : Number(row.planned_room_latitude),
  plannedRoomLongitude: row.planned_room_longitude === null ? null : Number(row.planned_room_longitude),
  plannedRoomGeoRadius: row.planned_room_geo_radius ?? 100,
  timeSlotId: row.time_slot_id,
  slotLabel: row.slot_label,
  slotStartTime: row.slot_start_time,
  slotEndTime: row.slot_end_time,
  dayOfWeek: Number(row.day_of_week),
});

const normalizeSubjectSql = (value: ReturnType<typeof sql>): ReturnType<typeof sql> => sql`
  btrim(
    lower(
      regexp_replace(
        translate(
          ${value}::text,
          'àáâäãåçèéêëìíîïñòóôöõùúûüýÿÀÁÂÄÃÅÇÈÉÊËÌÍÎÏÑÒÓÔÖÕÙÚÛÜÝŸ',
          'aaaaaaceeeeiiiinooooouuuuyyAAAAAACEEEEIIIINOOOOOUUUUYY'
        ),
        '[^a-z0-9]+',
        ' ',
        'g'
      )
    )
  )
`;

export class AttendanceRepository {
  constructor(private readonly db: QueryExecutor) {}

  /** Tolérance de retard du professeur, réglage unique de l'école (paramètres, pointage). */
  async getTeacherLateToleranceMinutes(): Promise<number> {
    const result = await this.db.execute<{ late_minutes: number | null }>(sql`
      SELECT teacher_late_tolerance_minutes AS late_minutes
      FROM public.tenants
      WHERE schema_name = current_schema()
    `);
    return result.rows[0]?.late_minutes ?? 15;
  }

  async markMissingTeacherAttendancesAsAbsent(): Promise<number> {
    const result = await this.db.execute<{ id: string }>(sql`
      WITH now_ctx AS (
        SELECT
          (NOW() AT TIME ZONE 'Africa/Abidjan')::date AS today,
          (NOW() AT TIME ZONE 'Africa/Abidjan') AS now_local,
          EXTRACT(ISODOW FROM (NOW() AT TIME ZONE 'Africa/Abidjan'))::int AS day_of_week
      ),
      active_period AS (
        SELECT id
        FROM schedule_periods
        WHERE is_active = true
          AND valid_from <= (SELECT today FROM now_ctx)
          AND valid_to >= (SELECT today FROM now_ctx)
        ORDER BY created_at DESC
        LIMIT 1
      ),
      due_schedules AS (
        SELECT
          s.teacher_id,
          s.id AS schedule_id,
          (SELECT today FROM now_ctx) AS date
        FROM schedules s
        INNER JOIN active_period ap ON ap.id = s.schedule_period_id
        INNER JOIN time_slots ts ON ts.id = s.time_slot_id
        CROSS JOIN now_ctx
        WHERE s.is_active = true
          AND (s.start_date IS NULL OR s.start_date <= now_ctx.today)
          AND (s.end_date IS NULL OR s.end_date > now_ctx.today)
          AND NOT EXISTS (
            SELECT 1 FROM schedule_exceptions se
            WHERE se.schedule_id = s.id AND se.exception_date = now_ctx.today
          )
          AND s.day_of_week = now_ctx.day_of_week
          AND (now_ctx.today::timestamp + ts.end_time + INTERVAL '15 minute') <= now_ctx.now_local
      )
      INSERT INTO attendances_teacher (
        teacher_id,
        schedule_id,
        date,
        status,
        room_mismatch,
        qr_alert_sent
      )
      SELECT
        ds.teacher_id,
        ds.schedule_id,
        ds.date,
        'absent',
        false,
        false
      FROM due_schedules ds
      ON CONFLICT (teacher_id, schedule_id, date)
      DO UPDATE SET
        status = 'absent',
        late_minutes = NULL
      WHERE attendances_teacher.checked_in_at IS NULL
        AND attendances_teacher.status <> 'excused'
      RETURNING id::text
    `);

    return getRows(result).length;
  }

  async findTeacherByUserId(userId: string): Promise<TeacherRow | null> {
    const result = await this.db.execute<TeacherRow>(sql`
      SELECT t.id, t.user_id, u.name
      FROM teachers t
      INNER JOIN users u ON u.id = t.user_id
      WHERE t.user_id = ${userId}
      LIMIT 1
    `);

    const [row] = getRows(result);
    return row ?? null;
  }

  /**
   * Audit F-T7-05 : le créneau a-t-il lieu à cette date ? Même règle que la
   * grille du jour (`listSchedulesForPeriodAndDay`) : créneau actif, dans ses
   * dates, sans exception ce jour-là, période active couvrant la date. Le jour
   * de la semaine n'est pas vérifié ici : un pointage hors jour prévu part en
   * revue directeur (règle F-T2-01).
   */
  async isScheduleHeldOn(scheduleId: string, date: string): Promise<boolean> {
    const result = await this.db.execute<{ held: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1
        FROM schedules s
        JOIN schedule_periods sp ON sp.id = s.schedule_period_id
        WHERE s.id = ${scheduleId}::uuid
          AND s.is_active = true
          AND (s.start_date IS NULL OR s.start_date <= ${date}::date)
          AND (s.end_date IS NULL OR s.end_date > ${date}::date)
          AND sp.is_active = true
          AND ${date}::date BETWEEN sp.valid_from AND sp.valid_to
          AND NOT EXISTS (
            SELECT 1 FROM schedule_exceptions se
            WHERE se.schedule_id = s.id AND se.exception_date = ${date}::date
          )
      ) AS held
    `);
    return getRows(result)[0]?.held === true;
  }

  async findScheduleContextForTeacher(
    scheduleId: string,
    teacherId: string
  ): Promise<AttendanceScheduleContext | null> {

    const result = await this.db.execute<ScheduleContextRow>(sql`
      SELECT
        s.id AS schedule_id,
        s.teacher_id,
        u.name AS teacher_name,
        c.id AS class_id,
        c.name AS class_name,
        s.subject,
        s.room_id AS planned_room_id,
        r.name AS planned_room_name,
        r.qr_token AS planned_room_token,
        r.latitude AS planned_room_latitude,
        r.longitude AS planned_room_longitude,
        COALESCE(r.geo_radius, 100)::int AS planned_room_geo_radius,
        s.time_slot_id,
        ts.label AS slot_label,
        ts.start_time::text AS slot_start_time,
        ts.end_time::text AS slot_end_time,
        s.day_of_week
      FROM schedules s
      INNER JOIN teachers t ON t.id = s.teacher_id
      INNER JOIN users u ON u.id = t.user_id
      INNER JOIN classes c ON c.id = s.class_id
      INNER JOIN rooms r ON r.id = s.room_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      WHERE s.id = ${scheduleId}
        AND s.teacher_id = ${teacherId}
      LIMIT 1
    `);

    const [row] = getRows(result);
    return row ? mapScheduleContext(row) : null;
  }

  async findRoomByToken(token: string): Promise<RoomTokenRow | null> {
    const result = await this.db.execute<RoomTokenRow>(sql`
      SELECT id, name, qr_token
      FROM rooms
      WHERE qr_token = ${token}
      LIMIT 1
    `);

    const [row] = getRows(result);
    return row ?? null;
  }

  /** Salles actives : le code de secours est dérivé du jeton, la comparaison se fait donc côté service. */
  async listRoomTokens(): Promise<RoomTokenRow[]> {
    const result = await this.db.execute<RoomTokenRow>(sql`
      SELECT id, name, qr_token
      FROM rooms
      WHERE is_active = true
    `);
    return getRows(result);
  }

  async getTeacherAttendance(params: {
    teacherId: string;
    scheduleId: string;
    date: string;
  }): Promise<ExistingTeacherAttendanceRow | null> {

    const result = await this.db.execute<ExistingTeacherAttendanceRow>(sql`
      SELECT
        id::text AS id,
        status::text AS status,
        late_minutes,
        checked_in_at::text AS checked_in_at,
        checked_out_at::text AS checked_out_at,
        room_scan_end_at::text AS room_scan_end_at,
        geo_status,
        validation_status::text AS validation_status,
        real_hours_enabled
      FROM attendances_teacher
      WHERE teacher_id = ${params.teacherId}
        AND schedule_id = ${params.scheduleId}
        AND date = ${params.date}
      LIMIT 1
    `);

    const [row] = getRows(result);
    return row ?? null;
  }

  async isTeacherQrSkipAllowed(schemaName: string): Promise<boolean> {
    const result = await this.db.execute<{ allow_teacher_qr_skip: boolean }>(sql`
      SELECT COALESCE(allow_teacher_qr_skip, false) AS allow_teacher_qr_skip
      FROM public.tenants
      WHERE schema_name = ${schemaName}
      LIMIT 1
    `);

    const [row] = getRows(result);
    return row?.allow_teacher_qr_skip ?? false;
  }

  async upsertCheckIn(params: {
    teacherId: string;
    scheduleId: string;
    date: string;
    status: 'present' | 'absent' | 'late';
    lateMinutes: number | null;
    checkedInAt: string;
    checkinLatitude?: number | null;
    checkinLongitude?: number | null;
    checkinAccuracy?: number | null;
    checkinDistance?: number | null;
    geoStatus?: 'verified' | 'suspicious' | 'unavailable' | 'not_checked';
    validationStatus?: 'not_required' | 'pending' | 'approved' | 'rejected';
    /** Heure de réception par le serveur (audit F-T2-01). */
    syncedAt?: string;
    /** Règle « heures réelles » en vigueur à ce pointage, mémorisée pour la paie. */
    realHoursEnabled: boolean;
  }): Promise<AttendanceWriteRow | null> {

    const result = await this.db.execute<AttendanceWriteRow>(sql`
      INSERT INTO attendances_teacher (
        teacher_id,
        schedule_id,
        date,
        status,
        checked_in_at,
        late_minutes,
        checkin_latitude,
        checkin_longitude,
        checkin_accuracy,
        checkin_distance,
        geo_status,
        validation_status,
        synced_at,
        real_hours_enabled,
        room_mismatch,
        qr_alert_sent
      )
      VALUES (
        ${params.teacherId},
        ${params.scheduleId},
        ${params.date},
        ${params.status},
        ${params.checkedInAt}::timestamptz,
        ${params.lateMinutes},
        ${params.checkinLatitude ?? null}::numeric,
        ${params.checkinLongitude ?? null}::numeric,
        ${params.checkinAccuracy ?? null}::numeric,
        ${params.checkinDistance ?? null}::numeric,
        ${params.geoStatus ?? 'not_checked'},
        ${params.validationStatus ?? 'not_required'}::attendance_validation_status,
        COALESCE(${params.syncedAt ?? null}::timestamptz, NOW()),
        ${params.realHoursEnabled},
        false,
        false
      )
      ON CONFLICT (teacher_id, schedule_id, date)
      DO UPDATE SET
        status = EXCLUDED.status,
        checked_in_at = EXCLUDED.checked_in_at,
        late_minutes = EXCLUDED.late_minutes,
        checkin_latitude = COALESCE(EXCLUDED.checkin_latitude, attendances_teacher.checkin_latitude),
        checkin_longitude = COALESCE(EXCLUDED.checkin_longitude, attendances_teacher.checkin_longitude),
        checkin_accuracy = COALESCE(EXCLUDED.checkin_accuracy, attendances_teacher.checkin_accuracy),
        checkin_distance = COALESCE(EXCLUDED.checkin_distance, attendances_teacher.checkin_distance),
        geo_status = CASE
          WHEN EXCLUDED.geo_status = 'not_checked' AND attendances_teacher.geo_status IS NOT NULL
            THEN attendances_teacher.geo_status
          ELSE EXCLUDED.geo_status
        END,
        validation_status = EXCLUDED.validation_status,
        synced_at = EXCLUDED.synced_at,
        real_hours_enabled = EXCLUDED.real_hours_enabled
      -- Audit F-T2-02 : un pointage existant ou une décision (validée, rejetée,
      -- excusée) n'est jamais réécrit par un nouveau check-in.
      WHERE attendances_teacher.checked_in_at IS NULL
        AND attendances_teacher.validation_status NOT IN ('approved', 'rejected')
        AND attendances_teacher.status <> 'excused'
      RETURNING id, status, late_minutes, checked_in_at::text, checked_out_at::text
    `);

    // null : la ligne existait déjà et n'a pas été modifiée (voir garde ci-dessus).
    return getRows(result)[0] ?? null;
  }

  async ensureAttendanceRecord(params: {
    teacherId: string;
    scheduleId: string;
    date: string;
  }): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO attendances_teacher (
        teacher_id,
        schedule_id,
        date,
        status,
        room_mismatch,
        qr_alert_sent
      )
      VALUES (
        ${params.teacherId},
        ${params.scheduleId},
        ${params.date},
        'absent',
        false,
        false
      )
      ON CONFLICT (teacher_id, schedule_id, date)
      DO NOTHING
    `);
  }

  /** Compte un scan du QR de la salle (suivi d'usure du QR, cf. rooms.qr_scan_count). */
  async incrementRoomQrScanCount(roomId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE rooms
      SET qr_scan_count = qr_scan_count + 1
      WHERE id = ${roomId}
    `);
  }

  async getStartScanRoomToken(params: {
    teacherId: string;
    scheduleId: string;
    date: string;
  }): Promise<string | null> {
    const result = await this.db.execute<{ qr_token: string | null }>(sql`
      SELECT r.qr_token
      FROM attendances_teacher at
      JOIN rooms r ON r.id = at.room_scanned_id
      WHERE at.teacher_id = ${params.teacherId}
        AND at.schedule_id = ${params.scheduleId}
        AND at.date = ${params.date}
        AND at.room_scan_start_at IS NOT NULL
      LIMIT 1
    `);
    const [row] = getRows(result);
    return row?.qr_token ?? null;
  }

  async recordQrScan(params: {
    teacherId: string;
    scheduleId: string;
    date: string;
    scanType: 'start' | 'end';
    scannedRoomId: string | null;
    roomMismatch: boolean;
    /** Au scan de fin : incohérence début↔fin (salle ≠ celle scannée au début). */
    endScanMismatch?: boolean;
    qrAlertSent: boolean;
    scannedAtIso: string;
  }): Promise<void> {
    if (params.scanType === 'start') {
      await this.db.execute(sql`
        UPDATE attendances_teacher
        SET
          room_scanned_id = ${params.scannedRoomId},
          room_scan_start_at = ${params.scannedAtIso}::timestamptz,
          room_scan_end_at = NULL,
          room_mismatch = ${params.roomMismatch},
          qr_alert_sent = ${params.qrAlertSent}
        WHERE teacher_id = ${params.teacherId}
          AND schedule_id = ${params.scheduleId}
          AND date = ${params.date}
      `);
      return;
    }

    // Scan de fin : ce qui bloque l'enregistrement de room_scan_end_at, c'est la
    // COHÉRENCE début↔fin (endScanMismatch), pas l'écart à l'EDT. Un prof qui fait
    // cours dans une salle ≠ EDT mais scanne la même salle au début et à la fin doit
    // pouvoir clôturer. room_mismatch (EDT, info/alerte) n'est pas réécrit ici pour
    // préserver la valeur posée au scan de début.
    const endMismatch = params.endScanMismatch ?? false;
    await this.db.execute(sql`
      UPDATE attendances_teacher
      SET
        room_scanned_id = COALESCE(${params.scannedRoomId}, room_scanned_id),
        room_scan_end_at = CASE WHEN ${endMismatch} THEN NULL ELSE ${params.scannedAtIso}::timestamptz END,
        qr_alert_sent = ${params.qrAlertSent}
      WHERE teacher_id = ${params.teacherId}
        AND schedule_id = ${params.scheduleId}
        AND date = ${params.date}
    `);
  }

  async markQrAlertSent(params: {
    teacherId: string;
    scheduleId: string;
    date: string;
  }): Promise<void> {
    await this.db.execute(sql`
      UPDATE attendances_teacher
      SET qr_alert_sent = true
      WHERE teacher_id = ${params.teacherId}
        AND schedule_id = ${params.scheduleId}
        AND date = ${params.date}
    `);
  }

  // ── NOUVEAU - statuts de pointage prof pour une date (TeacherSchedulePage) ──
  async getTeacherAttendanceByDate(params: {
    teacherId: string;
    date: string;
  }): Promise<TeacherAttendanceByDateRow[]> {

    const result = await this.db.execute<TeacherAttendanceByDateRow>(sql`
      SELECT
        at.id::text AS id,
        at.schedule_id::text AS schedule_id,
        at.status::text AS status,
        at.late_minutes,
        at.date::text AS date,
        at.room_scan_start_at::text AS room_scan_start_at,
        at.room_scan_end_at::text AS room_scan_end_at,
        at.checked_out_at::text AS checked_out_at,
        at.actual_minutes,
        at.geo_status,
        at.validation_status::text AS validation_status,
        at.checked_in_at::text AS checked_in_at,
        CASE WHEN COUNT(ast.id) > 0 THEN true ELSE false END AS student_rollcall_done,
        COUNT(CASE WHEN ast.status = 'present' THEN 1 END)::int AS student_present_count,
        COUNT(CASE WHEN ast.status = 'absent' THEN 1 END)::int AS student_absent_count,
        COUNT(ast.id)::int AS student_total_count
      FROM attendances_teacher at
      LEFT JOIN attendances_student ast
        ON ast.schedule_id = at.schedule_id
       AND ast.date = at.date
      WHERE at.teacher_id = ${params.teacherId}
        AND at.date = ${params.date}
      GROUP BY at.id
    `);

    return getRows(result);
  }

  async getSchoolFeatureFlags(schemaName: string): Promise<FeatureFlagsRow> {

    const result = await this.db.execute<FeatureFlagsRow>(sql`
      SELECT
        COALESCE(f.use_real_hours, false) AS use_real_hours,
        COALESCE(f.geo_check_enabled, false) AS geo_check_enabled,
        COALESCE(f.checkout_tolerance_minutes, 5)::int AS checkout_tolerance_minutes,
        COALESCE(t.teacher_late_tolerance_minutes, 15)::int AS late_arrival_tolerance_minutes,
        COALESCE(f.require_end_scan, false) AS require_end_scan
      FROM public.tenants t
      LEFT JOIN public.school_sms_features f ON f.tenant_id = t.id
      WHERE t.schema_name = ${schemaName}
      LIMIT 1
    `);

    return getRows(result)[0] ?? {
      use_real_hours: false,
      geo_check_enabled: false,
      checkout_tolerance_minutes: 5,
      late_arrival_tolerance_minutes: 15,
      require_end_scan: false,
    };
  }

  async checkOut(params: {
    teacherId: string;
    scheduleId: string;
    date: string;
    checkedOutAtIso: string;
    actualMinutes: number;
    checkoutLatitude?: number | null;
    checkoutLongitude?: number | null;
    checkoutAccuracy?: number | null;
    checkoutGeoStatus: 'verified' | 'suspicious' | 'unavailable' | 'not_checked';
    validationStatus: 'not_required' | 'pending' | 'approved' | 'rejected';
    validatedHours?: number | null;
  }): Promise<{ actual_minutes: number; checkout_geo_status: string }> {

    const result = await this.db.execute<{ actual_minutes: number; checkout_geo_status: string }>(sql`
      UPDATE attendances_teacher
      SET
        checked_out_at = ${params.checkedOutAtIso}::timestamptz,
        actual_minutes = ${params.actualMinutes},
        checkout_latitude = COALESCE(${params.checkoutLatitude ?? null}::numeric, checkout_latitude),
        checkout_longitude = COALESCE(${params.checkoutLongitude ?? null}::numeric, checkout_longitude),
        checkout_accuracy = COALESCE(${params.checkoutAccuracy ?? null}::numeric, checkout_accuracy),
        checkout_geo_status = CASE
          WHEN ${params.checkoutGeoStatus} = 'not_checked' AND checkout_geo_status IS NOT NULL
            THEN checkout_geo_status
          ELSE ${params.checkoutGeoStatus}
        END,
        -- Audit F-T7-01 : la fin de cours ne remplace jamais une décision du
        -- directeur (validée, rejetée) ni une revue déjà ouverte (GPS suspect,
        -- synchronisation tardive, jour hors EDT).
        validation_status = CASE
          WHEN validation_status IN ('pending', 'approved', 'rejected')
            THEN validation_status
          ELSE ${params.validationStatus}::attendance_validation_status
        END,
        validated_hours = CASE
          WHEN validation_status IN ('pending', 'approved', 'rejected')
            THEN validated_hours
          ELSE ${params.validatedHours ?? null}::numeric
        END,
        room_scan_end_at = COALESCE(room_scan_end_at, ${params.checkedOutAtIso}::timestamptz)
      WHERE teacher_id = ${params.teacherId}
        AND schedule_id = ${params.scheduleId}
        AND date = ${params.date}::date
        AND checked_in_at IS NOT NULL
        AND checked_out_at IS NULL
      RETURNING actual_minutes, checkout_geo_status
    `);

    const row = getRows(result)[0];
    if (!row) {
      throw new Error('Failed to persist check-out');
    }

    return row;
  }

  // Conformité mensuelle : fin de cours 30 %, salle correcte 25 %, appel 25 %, présence 20 %.
  // Les professeurs sans cours restent dans le résultat avec 100 % et total_scheduled = 0.
  // Dès qu'un cours est programmé, les quatre composantes gardent leurs dénominateurs habituels.
  async listTeacherCompliance(params: {
    monthStart: string;
    monthEnd: string;
    subject?: string;
    teacherId?: string;
  }): Promise<TeacherComplianceRow[]> {
    const teacherFilter = params.teacherId
      ? sql`AND t.id = ${params.teacherId}::uuid`
      : sql``;
    const scheduleTeacherFilter = params.teacherId
      ? sql`AND s.teacher_id = ${params.teacherId}::uuid`
      : sql``;
    const subjectFilter = params.subject
      ? sql`AND ${normalizeSubjectSql(sql`s.subject`)} = ${normalizeSubjectSql(sql`${params.subject}`)}`
      : sql``;
    const result = await this.db.execute<TeacherComplianceRow>(sql`
      WITH month_days AS (
        SELECT generate_series(${params.monthStart}::date, ${params.monthEnd}::date, interval '1 day')::date AS date
      ),
      active_period_by_day AS (
        SELECT md.date, sp.id AS period_id
        FROM month_days md
        LEFT JOIN LATERAL (
          SELECT id
          FROM schedule_periods
          WHERE is_active = true
            AND valid_from <= md.date
            AND valid_to >= md.date
          ORDER BY created_at DESC
          LIMIT 1
        ) sp ON true
      ),
      scheduled AS (
        SELECT
          apd.date,
          s.id AS schedule_id,
          s.teacher_id,
          s.subject
        FROM active_period_by_day apd
        INNER JOIN schedules s
          ON s.schedule_period_id = apd.period_id
         AND s.is_active = true
         AND s.day_of_week = EXTRACT(ISODOW FROM apd.date)::int
         AND (s.start_date IS NULL OR s.start_date <= apd.date)
         AND (s.end_date IS NULL OR s.end_date > apd.date)
         AND NOT EXISTS (
           SELECT 1 FROM schedule_exceptions se
           WHERE se.schedule_id = s.id AND se.exception_date = apd.date
         )
        ${subjectFilter}
        ${scheduleTeacherFilter}
      ),
      scored AS (
        SELECT
          sc.*,
          at.id AS attendance_id,
          at.status,
          at.checked_in_at,
          at.checked_out_at,
          at.room_scan_start_at,
          at.room_scan_end_at,
          at.room_mismatch,
          rollcall.has_rollcall
        FROM scheduled sc
        LEFT JOIN attendances_teacher at
          ON at.schedule_id = sc.schedule_id
         AND at.date = sc.date
        LEFT JOIN LATERAL (
          SELECT true AS has_rollcall
          FROM attendances_student ast
          WHERE ast.schedule_id = sc.schedule_id
            AND ast.date = sc.date
          LIMIT 1
        ) rollcall ON true
      ),
      aggregated AS (
        SELECT
          t.id AS teacher_id,
          u.name AS teacher_name,
          t.matricule AS teacher_matricule,
          COUNT(sc.schedule_id)::int AS total_scheduled,
          COUNT(sc.attendance_id) FILTER (
            WHERE sc.checked_in_at IS NOT NULL
              OR sc.room_scan_start_at IS NOT NULL
              OR sc.status IN ('present', 'late')
          )::int AS total_checkins,
          COUNT(sc.attendance_id) FILTER (
            WHERE sc.checked_out_at IS NOT NULL
              OR sc.room_scan_end_at IS NOT NULL
          )::int AS total_checkouts,
          COUNT(sc.attendance_id) FILTER (
            WHERE sc.checked_in_at IS NOT NULL
          )::int AS checkins_with_time,
          COUNT(sc.attendance_id) FILTER (
            WHERE sc.room_mismatch = false
              AND sc.checked_in_at IS NOT NULL
          )::int AS room_correct_count,
          COUNT(sc.attendance_id) FILTER (
            WHERE sc.status IN ('present', 'late', 'excused')
          )::int AS present_like_count,
          COUNT(sc.attendance_id) FILTER (
            WHERE sc.status IN ('present', 'late')
          )::int AS present_count,
          COUNT(sc.attendance_id) FILTER (
            WHERE sc.status IN ('present', 'late', 'excused')
              AND sc.has_rollcall = true
          )::int AS rollcall_done_count
        FROM teachers t
        INNER JOIN users u ON u.id = t.user_id
        LEFT JOIN scored sc ON sc.teacher_id = t.id
        WHERE 1=1
          ${teacherFilter}
        GROUP BY t.id, t.matricule, u.name
      )
      SELECT
        teacher_id::text AS teacher_id,
        teacher_name,
        teacher_matricule,
        total_scheduled,
        total_checkins,
        total_checkouts,
        CASE WHEN total_scheduled = 0 THEN 100 ELSE LEAST(100, GREATEST(0,
          COALESCE(ROUND(total_checkouts::numeric / NULLIF(total_checkins, 0) * 100, 1), 0)
        )) END AS scan_end_rate,
        CASE WHEN total_scheduled = 0 THEN 100 ELSE LEAST(100, GREATEST(0,
          COALESCE(ROUND(room_correct_count::numeric / NULLIF(checkins_with_time, 0) * 100, 1), 0)
        )) END AS room_correct_rate,
        CASE WHEN total_scheduled = 0 THEN 100 ELSE LEAST(100, GREATEST(0,
          COALESCE(ROUND(rollcall_done_count::numeric / NULLIF(present_like_count, 0) * 100, 1), 0)
        )) END AS rollcall_rate,
        CASE WHEN total_scheduled = 0 THEN 100 ELSE LEAST(100, GREATEST(0,
          COALESCE(ROUND(present_count::numeric / NULLIF(total_scheduled, 0) * 100, 1), 0)
        )) END AS attendance_rate,
        CASE WHEN total_scheduled = 0 THEN 100 ELSE LEAST(100, GREATEST(0, COALESCE(
          ROUND(
            COALESCE(total_checkouts::numeric / NULLIF(total_checkins, 0) * 30, 0)
            + COALESCE(room_correct_count::numeric / NULLIF(checkins_with_time, 0) * 25, 0)
            + COALESCE(rollcall_done_count::numeric / NULLIF(present_like_count, 0) * 25, 0)
            + COALESCE(present_count::numeric / NULLIF(total_scheduled, 0) * 20, 0),
            1
          ),
          0
        ))) END AS compliance_rate
      FROM aggregated
      WHERE ${params.subject ? sql`total_scheduled > 0 OR EXISTS (
        SELECT 1
        FROM unnest(COALESCE((SELECT subjects FROM teachers WHERE id = aggregated.teacher_id), ARRAY[]::text[])) AS subj(subject)
        WHERE ${normalizeSubjectSql(sql`subj.subject`)} = ${normalizeSubjectSql(sql`${params.subject}`)}
      )` : sql`true`}
      ORDER BY compliance_rate DESC, teacher_name ASC
    `);

    return getRows(result);
  }

  async listSuspiciousAttendances(params: {
    monthStart: string;
    monthEnd: string;
  }): Promise<SuspiciousAttendanceRow[]> {

    const result = await this.db.execute<SuspiciousAttendanceRow>(sql`
      SELECT
        at.id::text AS attendance_id,
        u.name AS teacher_name,
        t.matricule AS teacher_matricule,
        s.subject AS course_name,
        at.date::text AS date,
        at.checked_in_at::text AS checked_in_at,
        at.checkin_distance,
        at.checkin_accuracy
      FROM attendances_teacher at
      INNER JOIN teachers t ON t.id = at.teacher_id
      INNER JOIN users u ON u.id = t.user_id
      LEFT JOIN schedules s ON s.id = at.schedule_id
      WHERE at.geo_status = 'suspicious'
        AND at.date BETWEEN ${params.monthStart}::date AND ${params.monthEnd}::date
      ORDER BY at.date DESC, at.checked_in_at DESC
    `);

    return getRows(result);
  }

  async reviewGeoAttendance(params: {
    attendanceId: string;
    decision: 'validated' | 'rejected';
  }): Promise<void> {

    await this.db.execute(sql`
      UPDATE attendances_teacher
      SET
        geo_status = CASE
          WHEN ${params.decision} = 'validated' THEN 'verified'
          ELSE geo_status
        END,
        status = CASE
          WHEN ${params.decision} = 'rejected' THEN 'absent'::attendance_teacher_status
          ELSE status
        END,
        actual_minutes = CASE
          WHEN ${params.decision} = 'rejected' THEN 0
          ELSE actual_minutes
        END
      WHERE id = ${params.attendanceId}
    `);
  }

  async logQrInvalidAlert(params: {
    teacherId: string;
    teacherName: string;
    qrToken: string;
    timestamp: string;
  }): Promise<void> {
    const result = await this.db.execute<{
      director_phone: string | null;
      director_email: string | null;
    }>(sql`
      SELECT u.phone AS director_phone, u.email AS director_email
      FROM users u
      INNER JOIN teachers t ON t.user_id = u.id
      WHERE u.role = 'director'
        AND u.is_active = true
        AND (u.phone IS NOT NULL OR u.email IS NOT NULL)
        AND EXISTS (
          SELECT 1
          FROM teachers t_check
          WHERE t_check.id = ${params.teacherId}
        )
      ORDER BY u.created_at ASC
      LIMIT 1
    `);
    const director = getRows(result)[0];
    const message = `[IvoirEdu] ${params.teacherName} a tenté de scanner un QR inconnu à ${params.timestamp}. Accès refusé.`;

    await this.db.execute(sql`
      INSERT INTO notifications_log (
        type,
        channel,
        recipient_phone,
        recipient_email,
        message,
        status,
        related_id,
        metadata
      )
      VALUES (
        'qr_invalid_alert',
        'sms',
        ${director?.director_phone ?? ''},
        ${director?.director_email ?? null},
        ${message},
        'queued',
        ${params.teacherId}::uuid,
        ${JSON.stringify({
          teacherId: params.teacherId,
          qrToken: params.qrToken,
          timestamp: params.timestamp,
        })}::jsonb
      )
    `);
  }

  // ── NOUVEAU - appel élèves en masse par le prof ───────────────────────────
  async bulkUpsertStudentAttendance(params: {
    scheduleId: string;
    date: string;
    absentStudentIds: string[];
    markedByUserId: string;
    allStudentIds: string[];
  }): Promise<{ upsertedCount: number }> {
    if (params.allStudentIds.length === 0) {
      return { upsertedCount: 0 };
    }

    const absentSet = new Set(params.absentStudentIds);
    const studentIds = params.allStudentIds;
    const statuses = studentIds.map((id) =>
      absentSet.has(id) ? ATTENDANCE_STATUS.ABSENT : ATTENDANCE_STATUS.PRESENT
    );

    // Construction des array literals via sql.join - pattern obligatoire avec
    // drizzle + node-postgres pour les arrays passés à `unnest()`. Si on
    // interpole directement `${jsArray}::uuid[]`, drizzle expand chaque élément
    // en placeholder séparé, ce qui transforme l'array JS en un tuple PG
    // (`($1, $2, …)::uuid[]`) - PG refuse alors avec "function unnest(record,
    // record) does not exist". Le ARRAY[...]::T[] est interprété comme un
    // littéral array correct.
    //
    // status est cast vers l'enum `attendance_student_status` (résolu via
    // search_path tenant). Sans ce cast, PG refuse l'INSERT text → enum
    // ("column is of type attendance_student_status but expression is of
    // type text") → 500 sur tout pointage élève.
    //
    // unnest(arr1, arr2) (forme multi-arguments) garantit l'alignement
    // ligne-à-ligne entre student_id et status - sans risque de produit
    // cartésien comme avec deux `unnest()` séparés dans le SELECT.
    const studentIdsArray = sql`ARRAY[${sql.join(
      studentIds.map((id) => sql`${id}::uuid`),
      sql`, `
    )}]`;
    const statusesArray = sql`ARRAY[${sql.join(
      statuses.map((s) => sql`${s}::attendance_student_status`),
      sql`, `
    )}]`;

    const result = await this.db.execute<{ id: string }>(sql`
      INSERT INTO attendances_student (student_id, schedule_id, date, status, marked_by)
      SELECT
        u.student_id,
        ${params.scheduleId}::uuid,
        ${params.date}::date,
        u.status,
        ${params.markedByUserId}::uuid
      FROM unnest(
        ${studentIdsArray},
        ${statusesArray}
      ) AS u(student_id, status)
      ON CONFLICT (student_id, schedule_id, date)
      DO UPDATE SET
        -- Audit F-T7-02 : une absence justifiée par la vie scolaire reste
        -- justifiée quand le professeur renvoie son appel.
        status    = CASE
          WHEN attendances_student.status = 'excused' THEN attendances_student.status
          ELSE EXCLUDED.status
        END,
        marked_by = EXCLUDED.marked_by
      RETURNING id::text
    `);

    return { upsertedCount: getRows(result).length };
  }

  async listStudentAbsenceNotificationCandidates(params: {
    schemaName: string;
    scheduleId: string;
    date: string;
    absentStudentIds: string[];
  }): Promise<
    Array<{
      tenantId: string;
      studentId: string;
      studentFirstName: string;
      parentPhone: string;
      parentEmail: string | null;
      subject: string;
      schoolPhone: string | null;
    }>
  > {
    if (params.absentStudentIds.length === 0) {
      return [];
    }

    const ids = Array.from(new Set(params.absentStudentIds));
    const placeholders = sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `
    );

    const result = await this.db.execute<StudentAbsenceNotificationCandidateRow>(sql`
      WITH tenant_ctx AS (
        SELECT id::text AS tenant_id
        FROM public.tenants
        WHERE schema_name = ${params.schemaName}
        LIMIT 1
      ),
      school_phone_ctx AS (
        SELECT phone AS school_phone
        FROM users
        WHERE role = 'director'
          AND is_active = true
          AND phone IS NOT NULL
        ORDER BY created_at ASC
        LIMIT 1
      )
      SELECT
        tc.tenant_id,
        st.id::text AS student_id,
        st.first_name AS student_first_name,
        st.parent_phone,
        parent_contact.email AS parent_email,
        s.subject,
        sp.school_phone
      FROM attendances_student ast
      INNER JOIN students st ON st.id = ast.student_id
      INNER JOIN schedules s ON s.id = ast.schedule_id
      INNER JOIN classes c ON c.id = s.class_id
      CROSS JOIN tenant_ctx tc
      LEFT JOIN school_phone_ctx sp ON true
      LEFT JOIN LATERAL (
        SELECT p.email
        FROM parent_student_links psl
        INNER JOIN parent_subscriptions ps ON ps.id = psl.subscription_id
        INNER JOIN parents p ON p.id = psl.parent_id
        WHERE psl.student_id = st.id
          AND ps.status = 'active'
          AND p.email IS NOT NULL
        ORDER BY ps.ends_at DESC
        LIMIT 1
      ) parent_contact ON true
      WHERE ast.schedule_id = ${params.scheduleId}
        AND ast.date = ${params.date}::date
        AND ast.status = 'absent'
        AND ast.student_id IN (${placeholders})
        AND ${confirmedSchoolStudent(sql`st.id`, sql`c.school_year_id`, sql`c.id`)}
        AND st.parent_phone IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM notifications_log n
          WHERE n.type = 'student_absent_parent'
            AND n.related_id = ast.schedule_id
            AND n.recipient_phone = st.parent_phone
            -- F2-U8-03 : borne sargable sur l'index (recipient_phone, type, created_at) ; la règle exacte reste la ligne suivante.
            AND n.created_at >= ast.date::date - 7 AND n.created_at < ast.date::date + 3
            AND COALESCE(n.sent_at::date, n.created_at::date) = ast.date::date
            AND n.status <> 'failed'
        )
      ORDER BY st.last_name ASC, st.first_name ASC
    `);

    return getRows(result).map((row) => ({
      tenantId: row.tenant_id,
      studentId: row.student_id,
      studentFirstName: row.student_first_name,
      parentPhone: row.parent_phone,
      parentEmail: row.parent_email,
      subject: row.subject,
      schoolPhone: row.school_phone,
    }));
  }

  // ── NOUVEAU - liste des IDs élèves d'une classe ───────────────────────────
  async listStudentsByClass(classId: string): Promise<StudentIdRow[]> {
    const result = await this.db.execute<StudentIdRow>(sql`
      SELECT st.id::text AS id
      FROM students st
      INNER JOIN classes c ON c.id = ${classId}::uuid
      WHERE ${confirmedSchoolStudent(sql`st.id`, sql`c.school_year_id`, sql`c.id`)}
    `);

    return getRows(result);
  }

  /**
   * Statut de présence de chaque élève (actif) de la classe pour un schedule+date.
   * Sert à pré-remplir l'appel quand le prof le rouvre pour corriger. `unmarked`
   * si l'élève n'a pas de ligne attendances_student ce jour-là.
   */
  async listStudentRollCallForSchedule(params: {
    classId: string;
    scheduleId: string;
    date: string;
  }): Promise<Array<{ student_id: string; status: 'present' | 'absent' | 'excused' | 'unmarked' }>> {
    const result = await this.db.execute<{
      student_id: string;
      status: 'present' | 'absent' | 'excused' | 'unmarked';
    }>(sql`
      SELECT
        st.id::text AS student_id,
        COALESCE(ast.status::text, 'unmarked') AS status
      FROM students st
      INNER JOIN classes c ON c.id = ${params.classId}::uuid
      LEFT JOIN attendances_student ast
        ON ast.student_id = st.id
       AND ast.schedule_id = ${params.scheduleId}::uuid
       AND ast.date = ${params.date}::date
      WHERE ${confirmedSchoolStudent(sql`st.id`, sql`c.school_year_id`, sql`c.id`)}
      ORDER BY st.last_name ASC, st.first_name ASC
    `);

    return getRows(result);
  }

  /** Retourne les IDs des élèves marqués absents pour un schedule+date donné */
  async listAbsentStudentsForSchedule(params: {
    scheduleId: string;
    date: string;
  }): Promise<string[]> {
    const result = await this.db.execute<{ student_id: string }>(sql`
      SELECT student_id::text AS student_id
      FROM attendances_student
      WHERE schedule_id = ${params.scheduleId}::uuid
        AND date = ${params.date}::date
        AND status = 'absent'
    `);
    return getRows(result).map((r) => r.student_id);
  }

  async getWeekScheduleForTeacher(userId: string, date: string): Promise<WeekScheduleRow[]> {
    const subjectColumn = await this.db.execute<{ present: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'schedules' AND column_name = 'subject_id'
      ) AS present
    `);
    const hasOfficialSubjectColumn = subjectColumn.rows[0]?.present === true;
    const result = await this.db.execute<WeekScheduleRow>(sql`
          WITH week_ctx AS (
            SELECT (
              ${date}::date
              - ((EXTRACT(ISODOW FROM ${date}::date)::int - 1) * INTERVAL '1 day')
            )::date AS week_start
          ),
          active_period AS (
            -- Résolution de la période active POUR LA DATE DEMANDÉE,
            -- pas pour aujourd'hui. Si aucune période ne couvre cette date,
            -- le CTE est vide et la query retourne [].
            SELECT id
            FROM schedule_periods
            WHERE is_active = true
              AND valid_from <= ${date}::date
              AND valid_to   >= ${date}::date
            ORDER BY created_at DESC
            LIMIT 1
          )
          SELECT
            s.id::text          AS id,
            s.class_id::text    AS class_id,
            c.name              AS class_name,
            s.subject,
            ${hasOfficialSubjectColumn ? sql`COALESCE(s.subject_id, inferred_subject.id)::text` : sql`NULL::text`} AS subject_id,
            COALESCE((
              SELECT json_agg(json_build_object('name', sub.name, 'abbreviation', sub.abbreviation) ORDER BY sub.id)
              FROM subjects sub WHERE sub.level_id = c.level_id
            ), '[]'::json) AS level_subjects,
            s.room_id::text     AS room_id,
            r.name              AS room_name,
            s.day_of_week,
            ts.start_time::text AS start_time,
            ts.end_time::text   AS end_time
          FROM schedules s
          INNER JOIN active_period ap ON ap.id = s.schedule_period_id
          INNER JOIN teachers t  ON t.id  = s.teacher_id
          INNER JOIN classes  c  ON c.id  = s.class_id
          LEFT JOIN LATERAL (
            SELECT CASE WHEN COUNT(DISTINCT sub.id) = 1 THEN MIN(sub.id::text)::uuid END AS id
            FROM teacher_subject_assignments tsa
            INNER JOIN subjects sub ON sub.id = tsa.subject_id AND sub.level_id = c.level_id
            WHERE tsa.teacher_id = s.teacher_id AND tsa.class_id = s.class_id
              AND sub.name = s.subject
          ) inferred_subject ON ${hasOfficialSubjectColumn ? sql`s.subject_id IS NULL` : sql`false`}
          INNER JOIN rooms    r  ON r.id  = s.room_id
          INNER JOIN time_slots ts ON ts.id = s.time_slot_id
          CROSS JOIN week_ctx wc
          WHERE t.user_id = ${userId}
            AND s.is_active = true
            AND (
              s.start_date IS NULL
              OR s.start_date <= (wc.week_start + ((s.day_of_week - 1) * INTERVAL '1 day'))::date
            )
            AND (
              s.end_date IS NULL
              OR s.end_date > (wc.week_start + ((s.day_of_week - 1) * INTERVAL '1 day'))::date
            )
            AND NOT EXISTS (
              SELECT 1 FROM schedule_exceptions se
              WHERE se.schedule_id = s.id
                AND se.exception_date = (wc.week_start + ((s.day_of_week - 1) * INTERVAL '1 day'))::date
            )
          ORDER BY s.day_of_week ASC, ts.sort_order ASC, ts.start_time ASC
    `);

    return result.rows.map((row) => ({
      id: row.id,
      class_id: row.class_id,
      class_name: row.class_name,
      subject: row.subject,
      subject_id: row.subject_id,
      level_subjects: row.level_subjects ?? [],
      room_id: row.room_id,
      room_name: row.room_name,
      day_of_week: Number(row.day_of_week),
      start_time: row.start_time,
      end_time: row.end_time,
    }));
  }

  async listActiveAttendanceForTeacher(params: {
    teacherId: string;
    date: string;
    dayOfWeek: number;
  }): Promise<ActiveAttendanceItem[]> {
    const result = await this.db.execute<ActiveAttendanceRow>(sql`
      WITH active_period AS (
        SELECT id
        FROM schedule_periods
        WHERE is_active = true
          AND valid_from <= ${params.date}::date
          AND valid_to >= ${params.date}::date
        ORDER BY created_at DESC
        LIMIT 1
      )
      SELECT
        s.id AS schedule_id,
        s.subject,
        c.name AS class_name,
        r.name AS room_name,
        ts.id AS time_slot_id,
        ts.label AS slot_label,
        ts.start_time::text AS slot_start_time,
        ts.end_time::text AS slot_end_time,
        at.status::text AS attendance_status,
        at.late_minutes,
        at.room_mismatch,
        rs.name AS room_scanned_name,
        at.checked_in_at::text AS checked_in_at
      FROM schedules s
      INNER JOIN active_period ap ON ap.id = s.schedule_period_id
      INNER JOIN classes c ON c.id = s.class_id
      INNER JOIN rooms r ON r.id = s.room_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      LEFT JOIN attendances_teacher at
        ON at.schedule_id = s.id
       AND at.teacher_id = ${params.teacherId}
       AND at.date = ${params.date}::date
      LEFT JOIN rooms rs ON rs.id = at.room_scanned_id
      WHERE s.teacher_id = ${params.teacherId}
        AND s.day_of_week = ${params.dayOfWeek}
        AND s.is_active = true
      AND NOT EXISTS (
        SELECT 1 FROM schedule_exceptions se
        WHERE se.schedule_id = s.id AND se.exception_date = ${params.date}::date
      )
      ORDER BY ts.sort_order ASC, ts.start_time ASC
    `);

    return getRows(result).map((row) => ({
      scheduleId: row.schedule_id,
      subject: row.subject,
      className: row.class_name,
      roomName: row.room_name,
      timeSlot: {
        id: row.time_slot_id,
        label: row.slot_label,
        startTime: row.slot_start_time,
        endTime: row.slot_end_time,
      },
      attendance: {
        status: row.attendance_status,
        lateMinutes: row.late_minutes,
        roomMismatch: row.room_mismatch ?? false,
        roomScannedName: row.room_scanned_name,
        checkedInAt: row.checked_in_at,
      },
    }));
  }

  async listMissingQrScans(params: { date: string }): Promise<
    Array<{
      teacherId: string;
      scheduleId: string;
    }>
  > {
    const result = await this.db.execute<{
      teacher_id: string;
      schedule_id: string;
    }>(sql`
      SELECT teacher_id, schedule_id
      FROM attendances_teacher
      WHERE date = ${params.date}
        AND checked_in_at IS NOT NULL
        AND room_scan_start_at IS NULL
        AND qr_alert_sent = false
    `);

    return getRows(result).map((row) => ({
      teacherId: row.teacher_id,
      scheduleId: row.schedule_id,
    }));
  }

  async listTodayForDirector(): Promise<{
    date: string;
    courses: DirectorTodayCourseRow[];
    presentCount: number;
    absentCount: number;
    unmarkedCount: number;
  }> {
    const dateResult = await this.db.execute<{ date: string; day_of_week: number }>(sql`
      SELECT
        (NOW() AT TIME ZONE 'Africa/Abidjan')::date::text AS date,
        EXTRACT(ISODOW FROM (NOW() AT TIME ZONE 'Africa/Abidjan'))::int AS day_of_week
    `);
    const dateRow = getRows(dateResult)[0];
    const today = dateRow?.date;
    const dayOfWeek = dateRow?.day_of_week;

    if (!today || !dayOfWeek) {
      return {
        date: new Date().toISOString().slice(0, 10),
        courses: [],
        presentCount: 0,
        absentCount: 0,
        unmarkedCount: 0,
      };
    }

    const coursesResult = await this.db.execute<DirectorTodayCourseRow>(sql`
      WITH active_period AS (
        SELECT id
        FROM schedule_periods
        WHERE is_active = true
          AND valid_from <= ${today}
          AND valid_to >= ${today}
        ORDER BY created_at DESC
        LIMIT 1
      )
      SELECT
        s.id::text AS schedule_id,
        u.name AS teacher_name,
        t.matricule AS teacher_matricule,
        s.subject,
        c.name AS class_name,
        r.name AS room_name,
        ts.label AS slot_label,
        ts.start_time::text AS start_time,
        ts.end_time::text AS end_time,
        at.status::text AS attendance_status,
        at.late_minutes,
        COALESCE(at.room_mismatch, false) AS room_mismatch,
        scanned_room.name AS room_scanned_name,
        at.room_scan_start_at::text AS room_scanned_at,
        at.room_scan_end_at::text AS room_scan_end_at,
        at.checked_in_at::text AS checked_in_at,
        CASE
          WHEN COUNT(ast.id) > 0 THEN true
          ELSE false
        END AS student_rollcall_done,
        COUNT(CASE WHEN ast.status = 'present' THEN 1 END)::int AS student_present_count,
        COUNT(CASE WHEN ast.status = 'absent' THEN 1 END)::int AS student_absent_count,
        COUNT(ast.id)::int AS student_total_count
      FROM schedules s
      INNER JOIN active_period ap ON ap.id = s.schedule_period_id
      INNER JOIN teachers t ON t.id = s.teacher_id
      INNER JOIN users u ON u.id = t.user_id
      INNER JOIN classes c ON c.id = s.class_id
      INNER JOIN rooms r ON r.id = s.room_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      LEFT JOIN attendances_teacher at
        ON at.schedule_id = s.id
       AND at.date = ${today}
      LEFT JOIN rooms scanned_room ON scanned_room.id = at.room_scanned_id
      LEFT JOIN attendances_student ast
        ON ast.schedule_id = s.id
       AND ast.date = ${today}
      WHERE s.day_of_week = ${dayOfWeek}
        AND s.is_active = true
        AND (s.start_date IS NULL OR s.start_date <= ${today}::date)
        AND (s.end_date IS NULL OR s.end_date > ${today}::date)
        AND NOT EXISTS (
          SELECT 1 FROM schedule_exceptions se
          WHERE se.schedule_id = s.id AND se.exception_date = ${today}::date
        )
      GROUP BY
        s.id,
        u.name,
        t.matricule,
        s.subject,
        c.name,
        r.name,
        ts.label,
        ts.start_time,
        ts.end_time,
        ts.sort_order,
        at.status,
        at.late_minutes,
        at.room_mismatch,
        scanned_room.name,
        at.room_scan_start_at,
        at.room_scan_end_at,
        at.checked_in_at
      ORDER BY ts.sort_order ASC, ts.start_time ASC, c.name ASC
    `);

    const courses = getRows(coursesResult);
    let presentCount = 0;
    let absentCount = 0;
    let unmarkedCount = 0;
    for (const course of courses) {
      if (
        course.attendance_status === ATTENDANCE_STATUS.PRESENT ||
        course.attendance_status === ATTENDANCE_STATUS.LATE
      ) {
        presentCount += 1;
        continue;
      }

      if (course.attendance_status === ATTENDANCE_STATUS.ABSENT) {
        absentCount += 1;
        continue;
      }

      unmarkedCount += 1;
    }

    return {
      date: today,
      courses,
      presentCount,
      absentCount,
      unmarkedCount,
    };
  }

  async listHistoryForDirector(days: number): Promise<DirectorHistoryRow[]> {
    const safeDays = Math.max(1, Math.min(days, 30));

    const result = await this.db.execute<DirectorHistoryRow>(sql`
      WITH params AS (
        SELECT
          (NOW() AT TIME ZONE 'Africa/Abidjan')::date AS today,
          ${safeDays}::int AS days
      ),
      dates AS (
        SELECT generate_series(
          (SELECT today - ((days - 1) * INTERVAL '1 day') FROM params),
          (SELECT today FROM params),
          INTERVAL '1 day'
        )::date AS date
      ),
      active_period_by_day AS (
        SELECT d.date, sp.id AS period_id
        FROM dates d
        LEFT JOIN LATERAL (
          SELECT id
          FROM schedule_periods
          WHERE is_active = true
            AND d.date BETWEEN valid_from AND valid_to
          ORDER BY created_at DESC
          LIMIT 1
        ) sp ON true
      ),
      schedules_by_date AS (
        SELECT
          d.date,
          s.id AS schedule_id
        FROM active_period_by_day d
        LEFT JOIN schedules s
         ON s.schedule_period_id = d.period_id
         AND s.day_of_week = EXTRACT(ISODOW FROM d.date)::int
         AND s.is_active = true
         AND (s.start_date IS NULL OR s.start_date <= d.date)
         AND (s.end_date IS NULL OR s.end_date > d.date)
         AND NOT EXISTS (
           SELECT 1
           FROM schedule_exceptions se
           WHERE se.schedule_id = s.id
             AND se.exception_date = d.date
         )
      )
      SELECT
        sbd.date::text AS date,
        COALESCE(
          SUM(CASE WHEN at.status = 'present' THEN 1 ELSE 0 END),
          0
        )::int AS present_count,
        COALESCE(
          SUM(CASE WHEN at.status = 'late' THEN 1 ELSE 0 END),
          0
        )::int AS late_count,
        COALESCE(
          SUM(CASE WHEN at.status = 'absent' THEN 1 ELSE 0 END),
          0
        )::int AS absent_count,
        COALESCE(
          SUM(CASE WHEN sbd.schedule_id IS NOT NULL AND at.id IS NULL THEN 1 ELSE 0 END),
          0
        )::int AS not_checked_count,
        COUNT(sbd.schedule_id)::int AS total_count,
        COALESCE(
          ROUND(
            100.0 * SUM(CASE WHEN at.status IN ('present', 'late') THEN 1 ELSE 0 END)::numeric
            / NULLIF(COUNT(sbd.schedule_id), 0),
            2
          ),
          0
        )::float AS attendance_rate
      FROM schedules_by_date sbd
      LEFT JOIN attendances_teacher at
        ON at.schedule_id = sbd.schedule_id
       AND at.date = sbd.date
      GROUP BY sbd.date
      ORDER BY sbd.date ASC
    `);

    return getRows(result);
  }

  async listHistoryForTeacher(params: {
    teacherId: string;
    from: string;
    to: string;
  }): Promise<DirectorHistoryDetailRow[]> {
    const result = await this.db.execute<DirectorHistoryDetailRow>(sql`
      WITH active_period AS (
        SELECT id
        FROM schedule_periods
        WHERE is_active = true
          AND valid_from <= ${params.to}::date
          AND valid_to   >= ${params.from}::date
        ORDER BY created_at DESC
        LIMIT 1
      ),
      dates AS (
        SELECT generate_series(
          ${params.from}::date,
          ${params.to}::date,
          INTERVAL '1 day'
        )::date AS date
      )
      SELECT
        d.date::text,
        s.id::text AS schedule_id,
        u.name AS teacher_name,
        t.matricule AS teacher_matricule,
        s.subject,
        c.name AS class_name,
        r.name AS room_name,
        ts.start_time::text,
        ts.end_time::text,
        at.status::text AS attendance_status,
        at.late_minutes,
        at.checked_in_at::text,
        COALESCE(at.room_mismatch, false) AS room_mismatch,
        scanned_room.name AS room_scanned_name,
        at.room_scan_start_at::text AS room_scanned_at,
        at.room_scan_end_at::text AS room_scan_end_at,
        CASE WHEN COUNT(ast.id) > 0 THEN true ELSE false END AS student_rollcall_done,
        COUNT(CASE WHEN ast.status = 'present' THEN 1 END)::int AS student_present_count,
        COUNT(CASE WHEN ast.status = 'absent'  THEN 1 END)::int AS student_absent_count,
        COUNT(ast.id)::int AS student_total_count
      FROM dates d
      INNER JOIN active_period ap ON true
      INNER JOIN schedules s
        ON s.schedule_period_id = ap.id
       AND s.day_of_week = EXTRACT(ISODOW FROM d.date)::int
       AND s.is_active = true
       AND s.teacher_id = ${params.teacherId}
       AND (s.start_date IS NULL OR s.start_date <= d.date)
       AND (s.end_date IS NULL OR s.end_date > d.date)
        AND NOT EXISTS (
          SELECT 1 FROM schedule_exceptions se
          WHERE se.schedule_id = s.id AND se.exception_date = d.date
        )
      INNER JOIN teachers t    ON t.id = s.teacher_id
      INNER JOIN users u       ON u.id = t.user_id
      INNER JOIN classes c     ON c.id = s.class_id
      INNER JOIN rooms r       ON r.id = s.room_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      LEFT JOIN attendances_teacher at
        ON at.schedule_id = s.id AND at.date = d.date
      LEFT JOIN rooms scanned_room ON scanned_room.id = at.room_scanned_id
      LEFT JOIN attendances_student ast
        ON ast.schedule_id = s.id AND ast.date = d.date
      GROUP BY
        d.date, s.id, u.name, t.matricule, s.subject, c.name, r.name,
        ts.start_time, ts.end_time,
        at.status, at.late_minutes, at.checked_in_at,
        at.room_mismatch, scanned_room.name, at.room_scan_start_at, at.room_scan_end_at
      ORDER BY d.date DESC, ts.start_time ASC
    `);

    return getRows(result);
  }

  async listHistoryDetailForDirector(params: {
    from: string;
    to: string;
  }): Promise<DirectorHistoryDetailRow[]> {
    const result = await this.db.execute<DirectorHistoryDetailRow>(sql`
      WITH active_period AS (
        SELECT id
        FROM schedule_periods
        WHERE is_active = true
          AND valid_from <= ${params.to}::date
          AND valid_to   >= ${params.from}::date
        ORDER BY created_at DESC
        LIMIT 1
      ),
      dates AS (
        SELECT generate_series(
          ${params.from}::date,
          ${params.to}::date,
          INTERVAL '1 day'
        )::date AS date
      )
      SELECT
        d.date::text,
        s.id::text AS schedule_id,
        u.name AS teacher_name,
        t.matricule AS teacher_matricule,
        s.subject,
        c.name AS class_name,
        r.name AS room_name,
        ts.start_time::text,
        ts.end_time::text,
        at.status::text AS attendance_status,
        at.late_minutes,
        at.checked_in_at::text,
        COALESCE(at.room_mismatch, false) AS room_mismatch,
        scanned_room.name AS room_scanned_name,
        at.room_scan_start_at::text AS room_scanned_at,
        at.room_scan_end_at::text AS room_scan_end_at,
        CASE WHEN COUNT(ast.id) > 0 THEN true ELSE false END AS student_rollcall_done,
        COUNT(CASE WHEN ast.status = 'present' THEN 1 END)::int AS student_present_count,
        COUNT(CASE WHEN ast.status = 'absent'  THEN 1 END)::int AS student_absent_count,
        COUNT(ast.id)::int AS student_total_count
      FROM dates d
      INNER JOIN active_period ap ON true
      INNER JOIN schedules s
        ON s.schedule_period_id = ap.id
       AND s.day_of_week = EXTRACT(ISODOW FROM d.date)::int
       AND s.is_active = true
       AND (s.start_date IS NULL OR s.start_date <= d.date)
       AND (s.end_date IS NULL OR s.end_date > d.date)
       AND NOT EXISTS (
        SELECT 1 FROM schedule_exceptions se
        WHERE se.schedule_id = s.id AND se.exception_date = d.date
       )
      INNER JOIN teachers t    ON t.id = s.teacher_id
      INNER JOIN users u       ON u.id = t.user_id
      INNER JOIN classes c     ON c.id = s.class_id
      INNER JOIN rooms r       ON r.id = s.room_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      LEFT JOIN attendances_teacher at
        ON at.schedule_id = s.id AND at.date = d.date
      LEFT JOIN rooms scanned_room ON scanned_room.id = at.room_scanned_id
      LEFT JOIN attendances_student ast
        ON ast.schedule_id = s.id AND ast.date = d.date
      GROUP BY
        d.date, s.id, u.name, t.matricule, s.subject, c.name, r.name,
        ts.start_time, ts.end_time,
        at.status, at.late_minutes, at.checked_in_at,
        at.room_mismatch, scanned_room.name, at.room_scan_start_at, at.room_scan_end_at
      ORDER BY d.date DESC, ts.start_time ASC
    `);

    return getRows(result);
  }
}
