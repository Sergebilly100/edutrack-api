import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { QueryResult, QueryResultRow } from 'pg';

import type {
  EndScanAction,
  MissingEndScanTeacher,
  PendingValidationCount,
  PendingValidationGroups,
  PendingValidationItem,
  TeacherNotificationItem,
  ValidationHistoryPage,
  ValidationCriterion,
  ValidationKind,
} from './validations.types.js';

import { recomputeSalaryRecords } from '../../shared/salary/salary-recompute.js';
import {
  buildApprovedHoursMessage,
  buildRejectedHoursMessage,
  buildSanctionImpactSentence,
  normalizeTeacherContract,
  type TeacherContractType,
} from '../../shared/attendance/hours-impact.js';
import { resolveScheduleSubjectDisplay, type ScheduleSubjectReference } from '../../shared/utils/schedule-subject-display.js';
import { isBeyondCourseToleranceSql, isLateSyncSql, isOffScheduleSql, sessionRealHoursSql } from '../../shared/attendance/review-markers.js';

export type QueryExecutor = NodePgDatabase<Record<string, unknown>>;

/**
 * Matières (nom + abréviation EDT) du niveau de la classe du créneau `s` : même source que l'EDT et le
 * portail parent. Le libellé court est résolu côté service par `resolveScheduleSubjectDisplay`.
 */
const levelSubjectsSql = sql`COALESCE((
  SELECT json_agg(json_build_object('name', sub.name, 'abbreviation', sub.abbreviation) ORDER BY sub.id)
  FROM subjects sub
  INNER JOIN classes lc ON lc.level_id = sub.level_id
  WHERE lc.id = s.class_id
), '[]'::json)`;

const toCourseDisplay = (courseName: string, levelSubjects: ScheduleSubjectReference[] | null | undefined): string =>
  resolveScheduleSubjectDisplay(courseName, levelSubjects ?? []);

type TransactionCallback<T> = (tx: QueryExecutor) => Promise<T>;

type PendingValidationRow = {
  attendance_id: string;
  teacher_id: string;
  teacher_user_id: string;
  teacher_name: string;
  teacher_matricule: string | null;
  /** Contrat : vacataire (payé à l'heure) ou permanent (salaire fixe). */
  teacher_type: TeacherContractType;
  teacher_phone: string | null;
  teacher_email: string | null;
  course_name: string;
  level_subjects?: ScheduleSubjectReference[] | null;
  class_name: string;
  date: string;
  checked_in_at: string | null;
  checked_out_at: string | null;
  geo_status: 'verified' | 'suspicious' | 'unavailable' | 'not_checked' | null;
  checkin_distance: string | number | null;
  actual_minutes: number | null;
  schedule_duration_minutes: string | number;
  validation_reason: string | null;
  hourly_rate: number | null;
  kind: ValidationKind;
  /** Tableau Postgres des critères déclenchés (peut contenir plusieurs valeurs). */
  synced_at?: string | null;
  kinds: ValidationCriterion[] | null;
  slot_label: string | null;
  room_name: string | null;
};

type AttendanceValidationContextRow = PendingValidationRow & {
  period_month: string;
};

const getRows = <TRow extends QueryResultRow>(result: QueryResult<TRow>): TRow[] => result.rows;

const toNumber = (value: string | number | null): number | null => {
  if (value === null) {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const monthBoundsFromDate = (date: string): { monthStart: string; monthEnd: string } => {
  const monthStart = `${date.slice(0, 7)}-01`;
  const [yearRaw, monthRaw] = date.slice(0, 7).split('-');
  const m = Number(monthRaw);
  const y = Number(yearRaw);
  const end = new Date(Date.UTC(
    m === 12 ? y + 1 : y,
    m === 12 ? 0 : m,
    0
  ));
  return { monthStart, monthEnd: end.toISOString().slice(0, 10) };
};

const mapPendingRow = (row: PendingValidationRow): PendingValidationItem => ({
  attendanceId: row.attendance_id,
  teacherId: row.teacher_id,
  teacherName: row.teacher_name,
  teacherMatricule: row.teacher_matricule,
  teacherType: normalizeTeacherContract(row.teacher_type),
  courseName: row.course_name,
  courseDisplay: toCourseDisplay(row.course_name, row.level_subjects),
  className: row.class_name,
  date: row.date,
  checkedInAt: row.checked_in_at,
  checkedOutAt: row.checked_out_at,
  geoStatus: row.geo_status,
  checkinDistance: toNumber(row.checkin_distance),
  actualMinutes: row.actual_minutes,
  scheduleDurationMinutes: toNumber(row.schedule_duration_minutes) ?? 0,
  validationReason: row.validation_reason,
  hourlyRate: row.hourly_rate,
  kind: row.kind,
  kinds: row.kinds && row.kinds.length > 0 ? row.kinds : [row.kind],
  syncedAt: row.synced_at ?? null,
  slotLabel: row.slot_label ?? null,
  roomName: row.room_name ?? null,
});

/**
 * Séances renvoyées par professeur quand aucun mois n'est choisi (audit F-T4-03),
 * pour chacune des deux catégories : cours à traiter / cours déjà actionnés.
 */
export const MISSING_END_SCAN_SESSIONS_WITHOUT_MONTH = 20;

export class ValidationsRepository {
  constructor(private readonly db: QueryExecutor) {}

  transaction<T>(callback: TransactionCallback<T>): Promise<T> {
    return this.db.transaction(callback);
  }

  async listPending(): Promise<PendingValidationGroups> {

    const result = await this.db.execute<PendingValidationRow>(sql`
      WITH feature_flags AS (
        SELECT
          COALESCE(f.use_real_hours, false) AS use_real_hours,
          COALESCE(f.checkout_tolerance_minutes, 5)::int AS checkout_tolerance_minutes,
          COALESCE(t.teacher_late_tolerance_minutes, 15)::int AS late_arrival_tolerance_minutes
        FROM public.tenants t
        LEFT JOIN public.school_sms_features f ON f.tenant_id = t.id
        WHERE t.schema_name = current_schema()
        LIMIT 1
      ),
      base AS (
        SELECT
          at.id AS attendance_id,
          t.id AS teacher_id,
          u.id AS teacher_user_id,
          u.name AS teacher_name,
          t.matricule AS teacher_matricule,
          t.type::text AS teacher_type,
          u.phone AS teacher_phone,
          u.email AS teacher_email,
          s.subject AS course_name,
          ${levelSubjectsSql} AS level_subjects,
          c.name AS class_name,
          at.date,
          at.checked_in_at,
          at.checked_out_at,
          at.geo_status,
          at.checkin_distance,
          COALESCE(
            at.actual_minutes,
            CASE
              WHEN ${sessionRealHoursSql}
                AND at.checked_in_at IS NOT NULL
                AND at.room_scan_end_at IS NOT NULL
              THEN GREATEST(
                0,
                FLOOR(
                  EXTRACT(EPOCH FROM (
                    LEAST(at.room_scan_end_at, at.date::timestamp + ts.end_time) - GREATEST(at.checked_in_at, at.date::timestamp + ts.start_time)
                  )) / 60
                )
              )::int
              ELSE NULL
            END
          ) AS actual_minutes,
          COALESCE(
            at.actual_minutes,
            CASE
              WHEN ${sessionRealHoursSql}
                AND at.checked_in_at IS NOT NULL
                AND at.room_scan_end_at IS NOT NULL
              THEN GREATEST(
                0,
                FLOOR(
                  EXTRACT(EPOCH FROM (
                    LEAST(at.room_scan_end_at, at.date::timestamp + ts.end_time) - GREATEST(at.checked_in_at, at.date::timestamp + ts.start_time)
                  )) / 60
                )
              )::int
              ELSE NULL
            END
          ) AS validation_minutes,
          (EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 60.0)::numeric(8,2) AS schedule_duration_minutes,
          at.validation_reason,
          at.validation_status,
          at.synced_at,
          (at.actual_minutes IS NULL) AS needs_derived_duration,
          (at.validated_hours IS NULL) AS lacks_validated_hours,
          t.hourly_rate,
          ts.label AS slot_label,
          r.name AS room_name,
          (at.geo_status = 'suspicious') AS is_gps_suspicious,
          -- Audit F-T2-01 : pointage reçu plus de 2 h après la fin du cours.
          ${isLateSyncSql} AS is_late_sync,
          -- Audit F-T2-01 : pointage daté d'un autre jour que celui prévu à l'EDT.
          ${isOffScheduleSql} AS is_off_schedule,
          (
            COALESCE(
              at.actual_minutes,
              CASE
                WHEN ${sessionRealHoursSql}
                  AND at.checked_in_at IS NOT NULL
                  AND at.room_scan_end_at IS NOT NULL
                THEN GREATEST(
                  0,
                  FLOOR(
                    EXTRACT(EPOCH FROM (
                      LEAST(at.room_scan_end_at, at.date::timestamp + ts.end_time) - GREATEST(at.checked_in_at, at.date::timestamp + ts.start_time)
                    )) / 60
                  )
                )::int
                ELSE NULL
              END
            ) IS NOT NULL
            AND ${isBeyondCourseToleranceSql}
          ) AS is_short_hours
        FROM attendances_teacher at
        INNER JOIN teachers t ON t.id = at.teacher_id
        INNER JOIN users u ON u.id = t.user_id
        INNER JOIN schedules s ON s.id = at.schedule_id
        INNER JOIN classes c ON c.id = s.class_id
        INNER JOIN time_slots ts ON ts.id = s.time_slot_id
        LEFT JOIN rooms r ON r.id = s.room_id
        WHERE at.validation_status NOT IN ('approved', 'rejected')
          AND at.status IN ('present', 'late', 'excused')
          AND NOT EXISTS (
            SELECT 1 FROM schedule_exceptions se
            WHERE se.schedule_id = s.id AND se.exception_date = at.date
          )
      )
      SELECT
        attendance_id::text AS attendance_id,
        teacher_id::text AS teacher_id,
        teacher_user_id::text AS teacher_user_id,
        teacher_name,
        teacher_matricule,
        teacher_type,
        teacher_phone,
        teacher_email,
        course_name,
        level_subjects,
        class_name,
        date::text AS date,
        checked_in_at::text AS checked_in_at,
        checked_out_at::text AS checked_out_at,
        geo_status,
        checkin_distance,
        actual_minutes,
        schedule_duration_minutes,
        validation_reason,
        to_char(synced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS synced_at,
        hourly_rate,
        -- Onglet primaire : short_hours quand le motif "heures" est présent
        -- (le directeur doit saisir validated_hours), sinon gps_suspicious.
        CASE WHEN is_short_hours THEN 'short_hours' ELSE 'gps_suspicious' END AS kind,
        ARRAY_REMOVE(ARRAY[
          CASE WHEN is_short_hours THEN 'short_hours'::text END,
          CASE WHEN is_gps_suspicious THEN 'gps_suspicious'::text END,
          CASE WHEN is_late_sync THEN 'late_sync'::text END,
          CASE WHEN is_off_schedule THEN 'off_schedule'::text END
        ], NULL) AS kinds,
        slot_label,
        room_name
      FROM base
      -- Une séance « en attente » reste TOUJOURS visible : ses marqueurs (heures courtes, retard de
      -- synchro…) dépendent de réglages relus à chaque lecture (tolérances) ; relever une tolérance
      -- après le pointage la faisait sortir de la liste alors qu'elle restait à 0 h, sans action possible.
      WHERE validation_status = 'pending'
        OR (
          validation_status <> 'pending'
          AND lacks_validated_hours
          AND needs_derived_duration
          AND is_short_hours
        )
      ORDER BY date DESC, checked_in_at DESC NULLS LAST, teacher_name ASC
    `);

    return getRows(result).reduce<PendingValidationGroups>(
      (groups, row) => {
        groups[row.kind].push(mapPendingRow(row));
        return groups;
      },
      { gps_suspicious: [], short_hours: [] }
    );
  }

  async countPending(): Promise<PendingValidationCount> {

    type CountRow = { kind: ValidationKind | 'missing_end_scan'; cnt: string };
    const result = await this.db.execute<CountRow>(sql`
      WITH feature_flags AS (
        SELECT
          COALESCE(f.use_real_hours, false) AS use_real_hours,
          COALESCE(f.checkout_tolerance_minutes, 5)::int AS checkout_tolerance_minutes,
          COALESCE(t.teacher_late_tolerance_minutes, 15)::int AS late_arrival_tolerance_minutes
        FROM public.tenants t
        LEFT JOIN public.school_sms_features f ON f.tenant_id = t.id
        WHERE t.schema_name = current_schema()
        LIMIT 1
      ),
      pending_base AS (
        SELECT
          at.validation_status,
          (at.actual_minutes IS NULL) AS needs_derived_duration,
          (at.validated_hours IS NULL) AS lacks_validated_hours,
          (at.geo_status = 'suspicious') AS is_gps_suspicious,
          -- Audit F-T2-01 : pointage reçu plus de 2 h après la fin du cours.
          ${isLateSyncSql} AS is_late_sync,
          -- Audit F-T2-01 : pointage daté d'un autre jour que celui prévu à l'EDT.
          ${isOffScheduleSql} AS is_off_schedule,
          (
            COALESCE(
              at.actual_minutes,
              CASE
                WHEN ${sessionRealHoursSql}
                  AND at.checked_in_at IS NOT NULL
                  AND at.room_scan_end_at IS NOT NULL
                THEN GREATEST(
                  0,
                  FLOOR(
                    EXTRACT(EPOCH FROM (
                      LEAST(at.room_scan_end_at, at.date::timestamp + ts.end_time) - GREATEST(at.checked_in_at, at.date::timestamp + ts.start_time)
                    )) / 60
                  )
                )::int
                ELSE NULL
              END
            ) IS NOT NULL
            AND ${isBeyondCourseToleranceSql}
          ) AS is_short_hours
        FROM attendances_teacher at
        INNER JOIN schedules s ON s.id = at.schedule_id
        INNER JOIN time_slots ts ON ts.id = s.time_slot_id
        WHERE at.validation_status NOT IN ('approved', 'rejected')
          AND at.status IN ('present', 'late', 'excused')
          AND NOT EXISTS (
            SELECT 1 FROM schedule_exceptions se
            WHERE se.schedule_id = s.id AND se.exception_date = at.date
          )
      )
      -- Onglet primaire identique à listPending : short_hours prioritaire si déclenché,
      -- sinon gps_suspicious. Garantit qu'un cours multi-critères n'est compté qu'une fois.
      SELECT
        CASE WHEN is_short_hours THEN 'short_hours' ELSE 'gps_suspicious' END AS kind,
        COUNT(*)::text AS cnt
      FROM pending_base
      -- Une séance « en attente » reste TOUJOURS visible : ses marqueurs (heures courtes, retard de
      -- synchro…) dépendent de réglages relus à chaque lecture (tolérances) ; relever une tolérance
      -- après le pointage la faisait sortir de la liste alors qu'elle restait à 0 h, sans action possible.
      WHERE validation_status = 'pending'
        OR (
          validation_status <> 'pending'
          AND lacks_validated_hours
          AND needs_derived_duration
          AND is_short_hours
        )
      GROUP BY 1
      UNION ALL
      SELECT
        'missing_end_scan' AS kind,
        COUNT(*)::text AS cnt
      FROM attendances_teacher at
      INNER JOIN schedules s ON s.id = at.schedule_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      WHERE at.checked_in_at IS NOT NULL
        AND at.checked_out_at IS NULL
        AND at.room_scan_end_at IS NULL
        AND at.validation_status NOT IN ('approved', 'rejected')
        -- Une session est "traitée" dès qu'une action scan-de-fin active y est appliquée
        -- (tolérée/sanctionnée et non annulée). On l'exclut du compteur pour qu'il
        -- retombe à 0 quand tous les cas sont traités, cohérent avec countEligibleSessions
        -- côté frontend. Les actions annulées (cancelled_at NOT NULL) restent comptées.
        AND (at.end_scan_action IS NULL OR at.end_scan_action_cancelled_at IS NOT NULL)
        AND at.date <= (NOW() AT TIME ZONE 'Africa/Abidjan')::date
        AND (
          at.date < (NOW() AT TIME ZONE 'Africa/Abidjan')::date
          OR (NOW() AT TIME ZONE 'Africa/Abidjan') > (at.date::timestamp + ts.end_time + INTERVAL '30 minutes')
        )
    `);

    let gps = 0;
    let short = 0;
    let missingEndScan = 0;
    for (const row of getRows(result)) {
      if (row.kind === 'gps_suspicious') gps = Number(row.cnt);
      else if (row.kind === 'short_hours') short = Number(row.cnt);
      else if (row.kind === 'missing_end_scan') missingEndScan = Number(row.cnt);
    }
    return { gps_suspicious: gps, short_hours: short, missing_end_scan: missingEndScan, total: gps + short + missingEndScan };
  }

  async findValidationContext(attendanceId: string, tx?: QueryExecutor): Promise<AttendanceValidationContextRow | null> {
    const db = tx ?? this.db;

    const result = await db.execute<AttendanceValidationContextRow>(sql`
      WITH feature_flags AS (
        SELECT
          COALESCE(f.use_real_hours, false) AS use_real_hours,
          COALESCE(f.checkout_tolerance_minutes, 5)::int AS checkout_tolerance_minutes,
          COALESCE(t.teacher_late_tolerance_minutes, 15)::int AS late_arrival_tolerance_minutes
        FROM public.tenants t
        LEFT JOIN public.school_sms_features f ON f.tenant_id = t.id
        WHERE t.schema_name = current_schema()
        LIMIT 1
      )
      SELECT
        at.id::text AS attendance_id,
        t.id::text AS teacher_id,
        u.id::text AS teacher_user_id,
        u.name AS teacher_name,
        t.matricule AS teacher_matricule,
        t.type::text AS teacher_type,
        u.phone AS teacher_phone,
        u.email AS teacher_email,
        s.subject AS course_name,
        c.name AS class_name,
        at.date::text AS date,
        at.checked_in_at::text AS checked_in_at,
        at.checked_out_at::text AS checked_out_at,
        at.geo_status,
        at.checkin_distance,
        COALESCE(
          at.actual_minutes,
          CASE
            WHEN ${sessionRealHoursSql}
              AND at.checked_in_at IS NOT NULL
              AND at.room_scan_end_at IS NOT NULL
            THEN GREATEST(
              0,
              FLOOR(
                EXTRACT(EPOCH FROM (
                  LEAST(at.room_scan_end_at, at.date::timestamp + ts.end_time) - GREATEST(at.checked_in_at, at.date::timestamp + ts.start_time)
                )) / 60
              )
            )::int
            ELSE NULL
          END
        ) AS actual_minutes,
        (EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 60.0)::numeric(8,2) AS schedule_duration_minutes,
        at.validation_reason,
        t.hourly_rate,
        CASE
          WHEN COALESCE(
            at.actual_minutes,
            CASE
              WHEN ${sessionRealHoursSql}
                AND at.checked_in_at IS NOT NULL
                AND at.room_scan_end_at IS NOT NULL
              THEN GREATEST(
                0,
                FLOOR(
                  EXTRACT(EPOCH FROM (
                    LEAST(at.room_scan_end_at, at.date::timestamp + ts.end_time) - GREATEST(at.checked_in_at, at.date::timestamp + ts.start_time)
                  )) / 60
                )
              )::int
              ELSE NULL
            END
          ) IS NOT NULL
            AND ${isBeyondCourseToleranceSql}
          THEN 'short_hours'
          ELSE 'gps_suspicious'
        END AS kind,
        ARRAY_REMOVE(ARRAY[
          CASE
            WHEN COALESCE(
              at.actual_minutes,
              CASE
                WHEN ${sessionRealHoursSql}
                  AND at.checked_in_at IS NOT NULL
                  AND at.room_scan_end_at IS NOT NULL
                THEN GREATEST(
                  0,
                  FLOOR(
                    EXTRACT(EPOCH FROM (
                      LEAST(at.room_scan_end_at, at.date::timestamp + ts.end_time) - GREATEST(at.checked_in_at, at.date::timestamp + ts.start_time)
                    )) / 60
                  )
                )::int
                ELSE NULL
              END
            ) IS NOT NULL
            AND ${isBeyondCourseToleranceSql}
            THEN 'short_hours'::text
          END,
          CASE WHEN at.geo_status = 'suspicious' THEN 'gps_suspicious'::text END
        ], NULL) AS kinds,
        DATE_TRUNC('month', at.date)::date::text AS period_month,
        ts.label AS slot_label,
        r.name AS room_name
      FROM attendances_teacher at
      INNER JOIN teachers t ON t.id = at.teacher_id
      INNER JOIN users u ON u.id = t.user_id
      INNER JOIN schedules s ON s.id = at.schedule_id
      INNER JOIN classes c ON c.id = s.class_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      AND NOT EXISTS (
        SELECT 1 FROM schedule_exceptions se
        WHERE se.schedule_id = s.id AND se.exception_date = at.date
      )
      LEFT JOIN rooms r ON r.id = s.room_id
      WHERE at.id = ${attendanceId}
      LIMIT 1
    `);

    return getRows(result)[0] ?? null;
  }

  /**
   * Verrouille la présence (`FOR UPDATE`, en première requête de la transaction) et lit son état de décision.
   * Deux décisions simultanées (deux directeurs, double clic, approbation rejouée hors ligne) se sérialisent :
   * la seconde relit l'état validé par la première (audit F2-U4-01).
   */
  async lockAttendanceForDecision(attendanceId: string, tx: QueryExecutor): Promise<{
    validation_status: string;
    end_scan_action: EndScanAction | null;
    end_scan_action_cancelled_at: string | null;
  } | null> {
    const result = await tx.execute<{
      validation_status: string;
      end_scan_action: EndScanAction | null;
      end_scan_action_cancelled_at: string | null;
    }>(sql`
      SELECT validation_status::text AS validation_status, end_scan_action,
             end_scan_action_cancelled_at::text AS end_scan_action_cancelled_at
      FROM attendances_teacher
      WHERE id = ${attendanceId}::uuid
      FOR UPDATE
    `);
    return getRows(result)[0] ?? null;
  }

  /** Des paiements de salaire existent-ils pour le mois de cette date (fiche soldée, partielle ou versée) ? */
  async hasSalaryPaymentForMonth(teacherId: string, date: string, tx: QueryExecutor): Promise<boolean> {
    const { monthStart } = monthBoundsFromDate(date);
    const result = await tx.execute<{ paid: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM salary_records sr
        WHERE sr.teacher_id = ${teacherId}::uuid
          AND sr.period_month = ${monthStart}::date
          AND (
            sr.paid_at IS NOT NULL OR sr.status = 'paid'
            OR EXISTS (SELECT 1 FROM salary_payments sp WHERE sp.salary_record_id = sr.id)
          )
      ) AS paid
    `);
    return Boolean(getRows(result)[0]?.paid);
  }

  async approve(params: {
    attendanceId: string;
    validatedHours: number;
    validatedBy: string;
  }, tx?: QueryExecutor): Promise<void> {
    const db = tx ?? this.db;
    await db.execute(sql`
      UPDATE attendances_teacher
      SET
        validation_status = 'approved',
        validated_hours = ${params.validatedHours}::numeric,
        validation_reason = NULL,
        validated_by = ${params.validatedBy}::uuid,
        validated_at = NOW()
      WHERE id = ${params.attendanceId}
    `);
  }

  async reject(params: {
    attendanceId: string;
    reason: string;
    validatedBy: string;
  }, tx?: QueryExecutor): Promise<void> {
    const db = tx ?? this.db;
    await db.execute(sql`
      UPDATE attendances_teacher
      SET
        validation_status = 'rejected',
        validated_hours = 0,
        validation_reason = ${params.reason},
        validated_by = ${params.validatedBy}::uuid,
        validated_at = NOW(),
        status = 'absent'::attendance_teacher_status
      WHERE id = ${params.attendanceId}
    `);
  }

  async insertRejectedTeacherNotification(params: {
    context: AttendanceValidationContextRow;
    reason: string;
    validatedBy: string;
  }): Promise<void> {
    const contract = normalizeTeacherContract(params.context.teacher_type);
    const message = buildRejectedHoursMessage({
      contract,
      courseName: params.context.course_name,
      date: params.context.date,
      reason: params.reason,
    });
    await this.db.execute(sql`
      INSERT INTO notifications_log (
        type,
        channel,
        recipient_id,
        recipient_phone,
        recipient_email,
        message,
        status,
        related_id,
        metadata
      )
      VALUES (
        'attendance_rejected',
        'email',
        ${params.context.teacher_user_id}::uuid,
        ${params.context.teacher_phone ?? ''},
        ${params.context.teacher_email ?? null},
        ${message},
        'queued',
        ${params.context.attendance_id}::uuid,
        ${JSON.stringify({
          courseName: params.context.course_name,
          date: params.context.date,
          reason: params.reason,
          teacherType: contract,
          validatedBy: params.validatedBy,
        })}::jsonb
      )
    `);
  }

  async insertApprovedTeacherNotification(params: {
    context: AttendanceValidationContextRow;
    validatedHours: number;
    validatedBy: string;
  }): Promise<void> {
    const contract = normalizeTeacherContract(params.context.teacher_type);
    const plannedHours = Number(params.context.schedule_duration_minutes) / 60;
    const message = buildApprovedHoursMessage({
      contract,
      courseName: params.context.course_name,
      date: params.context.date,
      validatedHours: params.validatedHours,
      plannedHours,
    });
    await this.db.execute(sql`
      INSERT INTO notifications_log (
        type,
        channel,
        recipient_id,
        recipient_phone,
        recipient_email,
        message,
        status,
        related_id,
        metadata
      )
      VALUES (
        'attendance_approved',
        'email',
        ${params.context.teacher_user_id}::uuid,
        ${params.context.teacher_phone ?? ''},
        ${params.context.teacher_email ?? null},
        ${message},
        'queued',
        ${params.context.attendance_id}::uuid,
        ${JSON.stringify({
          courseName: params.context.course_name,
          date: params.context.date,
          validatedHours: params.validatedHours,
          plannedHours: Math.round(plannedHours * 100) / 100,
          teacherType: contract,
          validatedBy: params.validatedBy,
        })}::jsonb
      )
    `);
  }

  async auditValidation(params: {
    schemaName: string;
    actorId: string;
    actorRole: string;
    action: 'attendance_validation_approved' | 'attendance_validation_rejected' | 'attendance_validation_cancelled';
    before: AttendanceValidationContextRow;
    after: Record<string, unknown>;
  }, tx?: QueryExecutor): Promise<void> {
    const db = tx ?? this.db;
    const actorResult = await db.execute<{ actor_name: string | null; actor_position: string | null }>(sql`
      SELECT
        u.name AS actor_name,
        (
          SELECT p.name
          FROM position_assignments pa
          INNER JOIN admin_positions p ON p.id = pa.position_id
          WHERE pa.user_id = u.id
          ORDER BY pa.created_at DESC
          LIMIT 1
        ) AS actor_position
      FROM users u
      WHERE u.id = ${params.actorId}::uuid
      LIMIT 1
    `);
    const actor = actorResult.rows[0] ?? { actor_name: null, actor_position: null };

    await db.execute(sql`
      INSERT INTO public.audit_financial_events (
        tenant_id,
        actor_id,
        actor_role,
        action,
        payload_before,
        payload_after
      )
      SELECT
        t.id,
        ${params.actorId}::uuid,
        ${actor.actor_position ?? params.actorRole},
        ${params.action},
        ${JSON.stringify(params.before)}::jsonb,
        ${JSON.stringify({
          ...params.after,
          actorName: actor.actor_name,
          actorRole: actor.actor_position ?? params.actorRole,
        })}::jsonb
      FROM public.tenants t
      WHERE t.schema_name = ${params.schemaName}
      LIMIT 1
    `);
  }

  /** Audit T7c : règles de paie uniques (src/shared/salary/salary-recompute.ts). */
  async recomputeTeacherSalaryForMonth(params: {
    teacherId: string;
    monthStart: string;
    monthEnd: string;
  }, tx?: QueryExecutor): Promise<void> {
    await recomputeSalaryRecords(tx ?? this.db, params);
  }

  async recomputeForAttendanceDate(teacherId: string, date: string, tx?: QueryExecutor): Promise<void> {
    const { monthStart, monthEnd } = monthBoundsFromDate(date);
    await this.recomputeTeacherSalaryForMonth({ teacherId, monthStart, monthEnd }, tx);
  }

  // ── Missing end-scan queries ────────────────────────────────────────────────

  async listMissingEndScans(month?: string): Promise<MissingEndScanTeacher[]> {
    const monthStart = month ? `${month}-01` : null;
    const monthEnd = monthStart ? monthBoundsFromDate(monthStart).monthEnd : null;

    type MissingRow = {
      teacher_id: string;
      teacher_name: string;
      teacher_matricule: string | null;
      teacher_type: TeacherContractType;
      attendance_id: string;
      schedule_id: string;
      date: string;
      subject: string;
      level_subjects: ScheduleSubjectReference[] | null;
      slot_label: string;
      room_name: string | null;
      room_scan_start_at: string | null;
      end_scan_action: EndScanAction | null;
      end_scan_action_reason: string | null;
      end_scan_action_at: string | null;
      end_scan_action_cancelled_at: string | null;
      hourly_rate: number | null;
      schedule_duration_minutes: number;
      estimated_duration_minutes: number | null;
      likely_short_hours: boolean;
      missing_count: number;
      warning_count: number;
      sanction_count: number;
    };
    // Audit F-T4-03 : sans mois, une école qui n'utilise pas le scan de fin
    // accumule des milliers de séances (24 Mo mesurés pour un an). On renvoie
    // les compteurs complets mais seulement les séances les plus récentes.
    const sessionLimit = month ? null : MISSING_END_SCAN_SESSIONS_WITHOUT_MONTH;

    const result = await this.db.execute<MissingRow>(sql`
      WITH feature_flags AS (
        SELECT
          COALESCE(f.use_real_hours, false) AS use_real_hours,
          COALESCE(f.checkout_tolerance_minutes, 5)::int AS checkout_tolerance_minutes,
          COALESCE(t.teacher_late_tolerance_minutes, 15)::int AS late_arrival_tolerance_minutes
        FROM public.tenants t
        LEFT JOIN public.school_sms_features f ON f.tenant_id = t.id
        WHERE t.schema_name = current_schema()
        LIMIT 1
      )
      , missing AS (
      SELECT
        t.id::text AS teacher_id,
        u.name AS teacher_name,
        t.matricule AS teacher_matricule,
        t.type::text AS teacher_type,
        at.id::text AS attendance_id,
        at.schedule_id::text AS schedule_id,
        at.date::text AS date,
        s.subject,
        ${levelSubjectsSql} AS level_subjects,
        ts.label AS slot_label,
        r.name AS room_name,
        at.room_scan_start_at::text AS room_scan_start_at,
        at.end_scan_action,
        at.end_scan_action_reason,
        at.end_scan_action_at::text AS end_scan_action_at,
        at.end_scan_action_cancelled_at::text AS end_scan_action_cancelled_at,
        t.hourly_rate,
        (EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 60)::int AS schedule_duration_minutes,
        -- Estimation : si le prof a réellement enseigné jusqu'à l'heure de fin prévue,
        -- la durée maximale du cours est (end_time - checked_in_at). C'est une borne
        -- supérieure : indication d'aide à la décision, sans impact sur le salaire.
        CASE
          WHEN at.checked_in_at IS NULL THEN NULL
          ELSE GREATEST(
            0,
            EXTRACT(EPOCH FROM ((at.date::timestamp + ts.end_time) - at.checked_in_at)) / 60
          )::int
        END AS estimated_duration_minutes,
        CASE
          WHEN at.checked_in_at IS NULL THEN false
          -- Sans heure de fin, seul le retard à l'arrivée est connu : il suffit à
          -- prévoir des heures courtes s'il dépasse la tolérance de retard.
          ELSE at.checked_in_at > ((at.date::timestamp + ts.start_time) AT TIME ZONE 'Africa/Abidjan')
            + make_interval(mins => (SELECT late_arrival_tolerance_minutes FROM feature_flags))
        END AS likely_short_hours,
        COUNT(*) OVER (PARTITION BY t.id)::int AS missing_count,
        COUNT(*) FILTER (WHERE at.end_scan_action = 'warned' AND at.end_scan_action_cancelled_at IS NULL)
          OVER (PARTITION BY t.id)::int AS warning_count,
        COUNT(*) FILTER (WHERE at.end_scan_action = 'sanctioned' AND at.end_scan_action_cancelled_at IS NULL)
          OVER (PARTITION BY t.id)::int AS sanction_count,
        -- Le plafond s'applique séparément aux cours « à traiter » et aux cours déjà
        -- actionnés (toléré/sanctionné non annulé) : sinon, dans la vue « tous les mois »,
        -- les avertissements plus anciens que les 20 derniers cours disparaissent de
        -- l'Historique alors que le compteur du professeur les affiche toujours.
        ROW_NUMBER() OVER (
          PARTITION BY t.id, (at.end_scan_action IS NOT NULL AND at.end_scan_action_cancelled_at IS NULL)
          ORDER BY at.date DESC, ts.start_time DESC
        ) AS session_rank
      FROM attendances_teacher at
      INNER JOIN teachers t ON t.id = at.teacher_id
      INNER JOIN users u ON u.id = t.user_id
      INNER JOIN schedules s ON s.id = at.schedule_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      LEFT JOIN rooms r ON r.id = s.room_id
      WHERE (${monthStart}::date IS NULL OR at.date BETWEEN ${monthStart}::date AND ${monthEnd}::date)
        AND at.checked_in_at IS NOT NULL
        AND at.checked_out_at IS NULL
        AND at.room_scan_end_at IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM schedule_exceptions se
          WHERE se.schedule_id = s.id AND se.exception_date = at.date
        )
        AND (NOW() AT TIME ZONE 'Africa/Abidjan') >= (at.date::timestamp + ts.end_time + INTERVAL '30 minutes')
      )
      SELECT * FROM missing
      WHERE ${sessionLimit}::int IS NULL OR session_rank <= ${sessionLimit}::int
      ORDER BY teacher_name ASC, date DESC
    `);

    const rows = getRows(result);
    const grouped = new Map<string, MissingEndScanTeacher>();

    for (const row of rows) {
      let entry = grouped.get(row.teacher_id);
      if (!entry) {
        entry = {
          teacherId: row.teacher_id,
          teacherName: row.teacher_name,
          teacherMatricule: row.teacher_matricule,
          teacherType: normalizeTeacherContract(row.teacher_type),
          hourlyRate: row.hourly_rate,
          missingEndScanCount: Number(row.missing_count),
          warningCount: Number(row.warning_count),
          sanctionCount: Number(row.sanction_count),
          sessions: [],
          sessionsTruncated: false,
        };
        grouped.set(row.teacher_id, entry);
      }
      entry.sessions.push({
        date: row.date,
        scheduleId: row.schedule_id,
        attendanceId: row.attendance_id,
        subject: row.subject,
        subjectDisplay: toCourseDisplay(row.subject, row.level_subjects),
        timeSlot: row.slot_label,
        roomName: row.room_name ?? null,
        startScanAt: row.room_scan_start_at ?? null,
        endScanAction: row.end_scan_action ?? null,
        endScanActionReason: row.end_scan_action_reason ?? null,
        endScanActionAt: row.end_scan_action_at ?? null,
        endScanActionCancelledAt: row.end_scan_action_cancelled_at ?? null,
        scheduleDurationMinutes: Number(row.schedule_duration_minutes),
        estimatedDurationMinutes:
          row.estimated_duration_minutes === null
            ? null
            : Number(row.estimated_duration_minutes),
        likelyShortHours: row.likely_short_hours === true,
      });
    }

    for (const entry of grouped.values()) {
      entry.sessionsTruncated = entry.sessions.length < entry.missingEndScanCount;
    }
    return Array.from(grouped.values());
  }

  async invalidateSession(params: {
    attendanceId: string;
    reason: string;
    validatedBy: string;
  }, tx?: QueryExecutor): Promise<void> {
    await (tx ?? this.db).execute(sql`
      UPDATE attendances_teacher
      SET
        validation_status = 'rejected',
        validated_hours = 0,
        validation_reason = ${params.reason},
        validated_by = ${params.validatedBy}::uuid,
        validated_at = NOW(),
        status = 'absent'::attendance_teacher_status
      WHERE id = ${params.attendanceId}
    `);
  }

  // ── End-scan actions (warn / sanction) ───────────────────────────────────

  /**
   * `lock: true` (dans une transaction) verrouille la présence (`FOR UPDATE OF at`)
   * pour qu'une seconde action concurrente attende, puis relise l'état validé.
   */
  async findAttendanceForEndScanAction(
    attendanceId: string,
    options: { tx?: QueryExecutor; lock?: boolean } = {}
  ): Promise<{
    attendance_id: string;
    teacher_id: string;
    teacher_user_id: string;
    teacher_name: string;
    teacher_type: TeacherContractType;
    teacher_phone: string | null;
    teacher_email: string | null;
    course_name: string;
    date: string;
    end_scan_action: EndScanAction | null;
    end_scan_action_cancelled_at: string | null;
    validation_status: string;
  } | null> {
    const db = options.tx ?? this.db;
    const result = await db.execute<{
      attendance_id: string;
      teacher_id: string;
      teacher_user_id: string;
      teacher_name: string;
      teacher_type: TeacherContractType;
      teacher_phone: string | null;
      teacher_email: string | null;
      course_name: string;
      date: string;
      end_scan_action: EndScanAction | null;
      end_scan_action_cancelled_at: string | null;
      validation_status: string;
    }>(sql`
      SELECT
        at.id::text AS attendance_id,
        t.id::text AS teacher_id,
        u.id::text AS teacher_user_id,
        u.name AS teacher_name,
        t.type::text AS teacher_type,
        u.phone AS teacher_phone,
        u.email AS teacher_email,
        s.subject AS course_name,
        at.date::text AS date,
        at.end_scan_action,
        at.end_scan_action_cancelled_at::text AS end_scan_action_cancelled_at,
        at.validation_status::text AS validation_status
      FROM attendances_teacher at
      INNER JOIN teachers t ON t.id = at.teacher_id
      INNER JOIN users u ON u.id = t.user_id
      INNER JOIN schedules s ON s.id = at.schedule_id
      AND NOT EXISTS (
        SELECT 1 FROM schedule_exceptions se
        WHERE se.schedule_id = s.id AND se.exception_date = at.date
      )
      WHERE at.id = ${attendanceId}
      LIMIT 1
      ${options.lock ? sql`FOR UPDATE OF at` : sql``}
    `);
    return getRows(result)[0] ?? null;
  }

  async applyEndScanAction(params: {
    attendanceId: string;
    action: EndScanAction;
    reason: string;
    actorId: string;
  }, tx?: QueryExecutor): Promise<void> {
    await (tx ?? this.db).execute(sql`
      UPDATE attendances_teacher
      SET
        end_scan_action = ${params.action}::end_scan_action_type,
        end_scan_action_reason = ${params.reason},
        end_scan_action_at = NOW(),
        end_scan_action_by = ${params.actorId}::uuid,
        end_scan_action_cancelled_at = NULL,
        end_scan_action_cancel_reason = NULL
      WHERE id = ${params.attendanceId}
    `);
  }

  async setSanctionedAttendanceRejected(params: {
    attendanceId: string;
    reason: string;
    actorId: string;
  }, tx?: QueryExecutor): Promise<void> {
    await (tx ?? this.db).execute(sql`
      UPDATE attendances_teacher
      SET
        validation_status = 'rejected',
        validation_reason = ${params.reason},
        validated_by = ${params.actorId}::uuid,
        validated_at = NOW(),
        validated_hours = 0,
        status = 'absent'::attendance_teacher_status
      WHERE id = ${params.attendanceId}
    `);
  }

  async revertSanctionedAttendance(attendanceId: string, tx?: QueryExecutor): Promise<void> {
    await (tx ?? this.db).execute(sql`
      UPDATE attendances_teacher
      SET
        validation_status = 'pending',
        validation_reason = NULL,
        validated_by = NULL,
        validated_at = NULL,
        validated_hours = NULL,
        -- Audit F-T7-16 : rétablit « en retard » si le retard dépasse la
        -- tolérance de l'école (la sanction avait forcé « absent »).
        status = CASE
          WHEN checked_in_at IS NULL THEN 'absent'::attendance_teacher_status
          WHEN COALESCE(late_minutes, 0) > COALESCE((
            SELECT teacher_late_tolerance_minutes FROM public.tenants
            WHERE schema_name = current_schema()
          ), 15) THEN 'late'::attendance_teacher_status
          ELSE 'present'::attendance_teacher_status
        END
      WHERE id = ${attendanceId}
    `);
  }

  /**
   * Annule la décision de la direction : la séance retourne dans la file où elle était avant (audit F2-U4-01, Q2-U4-1).
   * Un cours sans fin de cours enregistrée retrouve « non requis » (onglet des scans de fin manquants) ; les autres
   * repassent « en attente ». Le statut de présence rétabli est calculé comme pour l'annulation d'une sanction.
   */
  async revertDecisionToQueue(attendanceId: string, tx: QueryExecutor): Promise<void> {
    await tx.execute(sql`
      UPDATE attendances_teacher
      SET
        validation_status = CASE
          WHEN checked_out_at IS NULL AND room_scan_end_at IS NULL THEN 'not_required'::attendance_validation_status
          ELSE 'pending'::attendance_validation_status
        END,
        validation_reason = NULL,
        validated_by = NULL,
        validated_at = NULL,
        validated_hours = NULL,
        status = CASE
          WHEN checked_in_at IS NULL THEN 'absent'::attendance_teacher_status
          WHEN COALESCE(late_minutes, 0) > COALESCE((
            SELECT teacher_late_tolerance_minutes FROM public.tenants
            WHERE schema_name = current_schema()
          ), 15) THEN 'late'::attendance_teacher_status
          ELSE 'present'::attendance_teacher_status
        END
      WHERE id = ${attendanceId}::uuid
    `);
  }

  async cancelEndScanSanction(params: {
    attendanceId: string;
    reason: string;
  }, tx?: QueryExecutor): Promise<void> {
    await (tx ?? this.db).execute(sql`
      UPDATE attendances_teacher
      SET
        end_scan_action_cancelled_at = NOW(),
        end_scan_action_cancel_reason = ${params.reason}
      WHERE id = ${params.attendanceId}
    `);
  }

  /**
   * Applique 'warned' en masse à toutes les sessions sans scan de fin éligibles
   * pour les enseignants donnés sur le mois donné. Ne touche pas aux sessions
   * déjà actionnées (warned/sanctioned actifs) ; ne re-cible que celles avec
   * end_scan_action NULL ou end_scan_action_cancelled_at NOT NULL.
   * Retourne la liste des sessions affectées, groupée par enseignant, pour
   * permettre l'envoi des notifications consolidées.
   */
  async bulkApplyEndScanWarning(params: {
    teacherIds: string[];
    month?: string;
    reason: string;
    actorId: string;
  }, tx?: QueryExecutor): Promise<Array<{
    teacher_id: string;
    user_id: string;
    teacher_name: string;
    phone: string | null;
    email: string | null;
    affected_count: number;
    /** Séances tolérées (pour recalculer les fiches de salaire des mois concernés). */
    sessions: Array<{ attendance_id: string; date: string }>;
  }>> {
    if (params.teacherIds.length === 0) return [];
    const monthStart = params.month ? `${params.month}-01` : null;
    const monthEnd = monthStart ? monthBoundsFromDate(monthStart).monthEnd : null;
    const idList = sql.join(params.teacherIds.map((id) => sql`${id}::uuid`), sql`, `);

    // Audit F2-U4-02 (Q2-U4-2) : tolérer sans préciser d'heures = payer les heures PRÉVUES du créneau. Avant, la séance
    // sortait de la file à 0 h pour toujours alors que l'écran promettait « heures pleines » et « salaire intact ».
    // Les séances déjà décidées (approuvées, rejetées) ne sont jamais retouchées (F2-U4-01).
    const result = await (tx ?? this.db).execute<{
      teacher_id: string;
      user_id: string;
      teacher_name: string;
      phone: string | null;
      email: string | null;
      affected_count: string;
      sessions: Array<{ attendance_id: string; date: string }>;
    }>(sql`
      WITH eligible AS (
        SELECT at.id, t.id AS teacher_id, u.id AS user_id, u.name, u.phone, u.email,
               ROUND((EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 3600.0)::numeric, 2) AS planned_hours
        FROM attendances_teacher at
        INNER JOIN teachers t ON t.id = at.teacher_id
        INNER JOIN users u ON u.id = t.user_id
        INNER JOIN time_slots ts ON ts.id = (
          SELECT s.time_slot_id FROM schedules s WHERE s.id = at.schedule_id 
          AND NOT EXISTS (
            SELECT 1 FROM schedule_exceptions se
            WHERE se.schedule_id = s.id AND se.exception_date = at.date
          )
        )
        WHERE t.id IN (${idList})
          AND (${monthStart}::date IS NULL OR at.date BETWEEN ${monthStart}::date AND ${monthEnd}::date)
          AND at.checked_in_at IS NOT NULL
          AND at.checked_out_at IS NULL
          AND at.room_scan_end_at IS NULL
          AND at.validation_status NOT IN ('approved', 'rejected')
          AND (NOW() AT TIME ZONE 'Africa/Abidjan') >= (at.date::timestamp + ts.end_time + INTERVAL '30 minutes')
          AND (at.end_scan_action IS NULL OR at.end_scan_action_cancelled_at IS NOT NULL)
        FOR UPDATE OF at
      ),
      updated AS (
        UPDATE attendances_teacher at
        SET
          end_scan_action = 'warned'::end_scan_action_type,
          end_scan_action_reason = ${params.reason},
          end_scan_action_at = NOW(),
          end_scan_action_by = ${params.actorId}::uuid,
          end_scan_action_cancelled_at = NULL,
          end_scan_action_cancel_reason = NULL,
          validation_status = 'approved'::attendance_validation_status,
          validated_hours = e.planned_hours,
          validation_reason = NULL,
          validated_by = ${params.actorId}::uuid,
          validated_at = NOW()
        FROM eligible e
        WHERE at.id = e.id
        RETURNING e.teacher_id, e.user_id, e.name, e.phone, e.email, at.id AS attendance_id, at.date::text AS date
      )
      SELECT
        teacher_id::text,
        user_id::text,
        name AS teacher_name,
        phone,
        email,
        COUNT(*)::text AS affected_count,
        json_agg(json_build_object('attendance_id', attendance_id::text, 'date', date)) AS sessions
      FROM updated
      GROUP BY teacher_id, user_id, name, phone, email
    `);

    return getRows(result).map((row) => ({
      teacher_id: row.teacher_id,
      user_id: row.user_id,
      teacher_name: row.teacher_name,
      phone: row.phone,
      email: row.email,
      affected_count: Number(row.affected_count),
      sessions: row.sessions,
    }));
  }

  async insertEndScanActionNotification(params: {
    action: EndScanAction;
    teacherUserId: string;
    teacherPhone: string | null;
    teacherEmail: string | null;
    teacherName: string;
    teacherType?: TeacherContractType;
    courseName: string;
    date: string;
    reason: string;
  }, tx?: QueryExecutor): Promise<void> {
    const isSanction = params.action === 'sanctioned';
    const impact = buildSanctionImpactSentence(normalizeTeacherContract(params.teacherType));
    const message = isSanction
      ? `Sanction pour absence de scan de fin - ${params.courseName} du ${params.date}. Motif : ${params.reason}. ${impact} Présentez-vous à l'administration pour justification.`
      : `Avertissement pour absence de scan de fin - ${params.courseName} du ${params.date}. Motif : ${params.reason}. Rendez-vous à l'administration de l'établissement pour plus d'informations.`;
    await (tx ?? this.db).execute(sql`
      INSERT INTO notifications_log (
        type, channel, recipient_id, recipient_phone, recipient_email, message, status, metadata
      ) VALUES (
        ${isSanction ? 'scan_end_sanction' : 'scan_end_warning'},
        'email',
        ${params.teacherUserId}::uuid,
        ${params.teacherPhone ?? ''},
        ${params.teacherEmail ?? null},
        ${message},
        'queued',
        ${JSON.stringify({ courseName: params.courseName, date: params.date, reason: params.reason, action: params.action })}::jsonb
      )
    `);
  }

  async insertSanctionCancelledNotification(params: {
    teacherUserId: string;
    teacherPhone: string | null;
    teacherEmail: string | null;
    teacherName: string;
    courseName: string;
    date: string;
    cancelReason: string;
  }, tx?: QueryExecutor): Promise<void> {
    const message = `La sanction pour ${params.courseName} du ${params.date} a été annulée. Motif : ${params.cancelReason}. Votre cours est de nouveau pris en compte. Rendez-vous à l'administration de l'établissement pour plus d'informations.`;
    await (tx ?? this.db).execute(sql`
      INSERT INTO notifications_log (
        type, channel, recipient_id, recipient_phone, recipient_email, message, status, metadata
      ) VALUES (
        'scan_end_sanction_cancelled',
        'email',
        ${params.teacherUserId}::uuid,
        ${params.teacherPhone ?? ''},
        ${params.teacherEmail ?? null},
        ${message},
        'queued',
        ${JSON.stringify({ courseName: params.courseName, date: params.date, cancelReason: params.cancelReason })}::jsonb
      )
    `);
  }

  /**
   * Notification interne au professeur : une décision de la direction sur son cours a été annulée (audit F2-U4-01,
   * Q2-U4-1). Type `custom` + `in_app` (comme les relances de notes) : aucun nouveau type d'énumération à migrer.
   */
  async insertDecisionCancelledNotification(params: {
    attendanceId: string;
    teacherUserId: string;
    courseName: string;
    date: string;
    reason: string;
  }, tx?: QueryExecutor): Promise<void> {
    const message = `La décision de la direction sur votre cours ${params.courseName} du ${params.date} a été annulée. Il repasse en attente de validation. Motif : ${params.reason}.`;
    await (tx ?? this.db).execute(sql`
      INSERT INTO notifications_log (type, channel, recipient_id, recipient_phone, message, status, related_id, metadata, sent_at)
      VALUES ('custom', 'in_app', ${params.teacherUserId}::uuid, '', ${message}, 'sent', ${params.attendanceId}::uuid,
        ${JSON.stringify({ kind: 'attendance_decision_cancelled', courseName: params.courseName, date: params.date, reason: params.reason })}::jsonb, NOW())
    `);
  }

  // ── Teacher in-app notifications ─────────────────────────────────────────

  async listTeacherNotifications(userId: string): Promise<TeacherNotificationItem[]> {
    type NotifRow = {
      id: string;
      type: string;
      message: string;
      created_at: string;
      metadata: Record<string, unknown> | null;
    };

    const result = await this.db.execute<NotifRow>(sql`
      SELECT
        id::text,
        type,
        message,
        created_at::text,
        metadata
      FROM notifications_log
      WHERE recipient_id = ${userId}::uuid
        AND (type IN ('attendance_rejected', 'attendance_approved', 'scan_end_warning', 'scan_end_sanction', 'scan_end_sanction_cancelled')
          OR (type = 'custom' AND channel = 'in_app' AND metadata->>'kind' IN ('evaluation_reminder', 'report_card_claim', 'subject_closure_reminder', 'attendance_decision_cancelled', 'lesson_log_reminder', 'lesson_log_correction')))
      ORDER BY created_at DESC
      LIMIT 50
    `);

    return getRows(result).map((row) => ({
      id: row.id,
      type: row.type,
      message: row.message,
      createdAt: row.created_at,
      readAt: (row.metadata as { read_at?: string } | null)?.read_at ?? null,
      metadata: row.metadata,
    }));
  }

  async findTeacherNotification(notificationId: string, userId: string): Promise<{ id: string } | null> {
    const result = await this.db.execute<{ id: string }>(sql`
      SELECT id::text
      FROM notifications_log
      WHERE id = ${notificationId}::uuid
        AND recipient_id = ${userId}::uuid
        AND (type IN ('attendance_rejected', 'attendance_approved', 'scan_end_warning', 'scan_end_sanction', 'scan_end_sanction_cancelled')
          OR (type = 'custom' AND channel = 'in_app' AND metadata->>'kind' IN ('evaluation_reminder', 'report_card_claim', 'subject_closure_reminder', 'attendance_decision_cancelled', 'lesson_log_reminder', 'lesson_log_correction')))
      LIMIT 1
    `);
    return getRows(result)[0] ?? null;
  }

  async markNotificationRead(notificationId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE notifications_log
      SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('read_at', NOW()::text)
      WHERE id = ${notificationId}::uuid
    `);
  }

  async markAllNotificationsRead(userId: string): Promise<void> {
    await this.db.execute(sql`
      UPDATE notifications_log
      SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('read_at', NOW()::text)
      WHERE recipient_id = ${userId}::uuid
        AND (type IN ('attendance_rejected', 'attendance_approved', 'scan_end_warning', 'scan_end_sanction', 'scan_end_sanction_cancelled')
          OR (type = 'custom' AND channel = 'in_app' AND metadata->>'kind' IN ('evaluation_reminder', 'report_card_claim', 'subject_closure_reminder', 'attendance_decision_cancelled', 'lesson_log_reminder', 'lesson_log_correction')))
        AND (metadata->>'read_at' IS NULL)
    `);
  }

  async listValidationHistory(params: {
    kind?: 'short_hours' | 'gps_suspicious';
    month?: string;
    status?: 'approved' | 'rejected';
    approvalType?: 'planned' | 'actual';
    search?: string;
    page: number;
    limit: number;
  }): Promise<ValidationHistoryPage> {

    const offset = (params.page - 1) * params.limit;

    const monthStart = params.month ? `${params.month}-01` : null;
    const monthEnd = params.month ? monthBoundsFromDate(`${params.month}-01`).monthEnd : null;

    type HistoryRow = {
      attendance_id: string;
      teacher_id: string;
      teacher_name: string;
      teacher_matricule: string | null;
      teacher_type: TeacherContractType;
      course_name: string;
      level_subjects: ScheduleSubjectReference[] | null;
      class_name: string;
      date: string;
      validation_status: 'approved' | 'rejected';
      validated_hours: string | null;
      validation_reason: string | null;
      validated_at: string | null;
      kind: ValidationKind;
      kinds: ValidationCriterion[] | null;
      slot_label: string | null;
      room_name: string | null;
      schedule_duration_minutes: string | number;
      actual_minutes: number | null;
      hourly_rate: number | null;
      total_count: string;
    };

    const result = await this.db.execute<HistoryRow>(sql`
      WITH feature_flags AS (
        SELECT
          COALESCE(f.use_real_hours, false) AS use_real_hours,
          COALESCE(f.checkout_tolerance_minutes, 5)::int AS checkout_tolerance_minutes,
          COALESCE(t.teacher_late_tolerance_minutes, 15)::int AS late_arrival_tolerance_minutes
        FROM public.tenants t
        LEFT JOIN public.school_sms_features f ON f.tenant_id = t.id
        WHERE t.schema_name = current_schema()
        LIMIT 1
      ),
      base AS (
        SELECT
          at.id::text AS attendance_id,
          t.id::text AS teacher_id,
          u.name AS teacher_name,
          t.matricule AS teacher_matricule,
          t.type::text AS teacher_type,
          s.subject AS course_name,
          ${levelSubjectsSql} AS level_subjects,
          c.name AS class_name,
          at.date,
          at.validation_status,
          at.validated_hours,
          at.validation_reason,
          at.validated_at,
          ts.label AS slot_label,
          r.name AS room_name,
          (EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 60.0)::numeric(8,2) AS schedule_duration_minutes,
          COALESCE(
            at.actual_minutes,
            CASE
              WHEN ${sessionRealHoursSql}
                AND at.checked_in_at IS NOT NULL
                AND at.room_scan_end_at IS NOT NULL
              THEN GREATEST(
                0,
                FLOOR(
                  EXTRACT(EPOCH FROM (
                    LEAST(at.room_scan_end_at, at.date::timestamp + ts.end_time) - GREATEST(at.checked_in_at, at.date::timestamp + ts.start_time)
                  )) / 60
                )
              )::int
              ELSE NULL
            END
          ) AS actual_minutes,
          t.hourly_rate,
          (at.geo_status = 'suspicious') AS is_gps_suspicious,
          -- Audit F-T2-01 : pointage reçu plus de 2 h après la fin du cours.
          ${isLateSyncSql} AS is_late_sync,
          -- Audit F-T2-01 : pointage daté d'un autre jour que celui prévu à l'EDT.
          ${isOffScheduleSql} AS is_off_schedule,
          (
            COALESCE(
              at.actual_minutes,
              CASE
                WHEN ${sessionRealHoursSql}
                  AND at.checked_in_at IS NOT NULL
                  AND at.room_scan_end_at IS NOT NULL
                THEN GREATEST(
                  0,
                  FLOOR(
                    EXTRACT(EPOCH FROM (
                      LEAST(at.room_scan_end_at, at.date::timestamp + ts.end_time) - GREATEST(at.checked_in_at, at.date::timestamp + ts.start_time)
                    )) / 60
                  )
                )::int
                ELSE NULL
              END
            ) IS NOT NULL
            AND ${isBeyondCourseToleranceSql}
          ) AS is_short_hours
        FROM attendances_teacher at
        INNER JOIN teachers t ON t.id = at.teacher_id
        INNER JOIN users u ON u.id = t.user_id
        INNER JOIN schedules s ON s.id = at.schedule_id
        INNER JOIN classes c ON c.id = s.class_id
        INNER JOIN time_slots ts ON ts.id = s.time_slot_id
        LEFT JOIN rooms r ON r.id = s.room_id
        WHERE at.validation_status IN ('approved', 'rejected')
          AND NOT EXISTS (
            SELECT 1 FROM schedule_exceptions se
            WHERE se.schedule_id = s.id AND se.exception_date = at.date
          )
          ${params.status ? sql`AND at.validation_status = ${params.status}` : sql``}
          ${monthStart && monthEnd ? sql`AND at.date BETWEEN ${monthStart}::date AND ${monthEnd}::date` : sql``}
          ${params.search ? sql`AND (u.name ILIKE ${'%' + params.search + '%'} OR t.matricule ILIKE ${'%' + params.search + '%'})` : sql``}
      )
      SELECT
        attendance_id,
        teacher_id,
        teacher_name,
        teacher_matricule,
        teacher_type,
        course_name,
        level_subjects,
        class_name,
        date::text AS date,
        validation_status::text AS validation_status,
        validated_hours::text AS validated_hours,
        validation_reason,
        validated_at::text AS validated_at,
        CASE WHEN is_short_hours THEN 'short_hours' ELSE 'gps_suspicious' END AS kind,
        ARRAY_REMOVE(ARRAY[
          CASE WHEN is_short_hours THEN 'short_hours'::text END,
          CASE WHEN is_gps_suspicious THEN 'gps_suspicious'::text END,
          CASE WHEN is_late_sync THEN 'late_sync'::text END,
          CASE WHEN is_off_schedule THEN 'off_schedule'::text END
        ], NULL) AS kinds,
        slot_label,
        room_name,
        schedule_duration_minutes,
        actual_minutes,
        hourly_rate,
        COUNT(*) OVER() AS total_count
      FROM base
      WHERE (is_gps_suspicious OR is_late_sync OR is_off_schedule OR is_short_hours)
        ${params.kind === 'gps_suspicious' ? sql`AND (is_gps_suspicious OR is_late_sync OR is_off_schedule)` : params.kind === 'short_hours' ? sql`AND is_short_hours` : sql``}
        ${
          params.kind === 'short_hours' && params.approvalType === 'planned'
            ? sql`AND validation_status = 'approved' AND validated_hours >= (schedule_duration_minutes / 60.0) - 0.01`
            : params.kind === 'short_hours' && params.approvalType === 'actual'
              ? sql`AND validation_status = 'approved' AND validated_hours < (schedule_duration_minutes / 60.0) - 0.01`
              : sql``
        }
      ORDER BY validated_at DESC NULLS LAST, date DESC
      LIMIT ${params.limit} OFFSET ${offset}
    `);

    const rows = getRows(result);
    const total = rows.length > 0 ? Number(rows[0].total_count) : 0;

    return {
      items: rows.map((row) => ({
        attendanceId: row.attendance_id,
        teacherId: row.teacher_id,
        teacherName: row.teacher_name,
        teacherMatricule: row.teacher_matricule,
        teacherType: normalizeTeacherContract(row.teacher_type),
        courseName: row.course_name,
        courseDisplay: toCourseDisplay(row.course_name, row.level_subjects),
        className: row.class_name,
        date: row.date,
        validationStatus: row.validation_status,
        validatedHours: row.validated_hours !== null ? Number(row.validated_hours) : null,
        validationReason: row.validation_reason,
        validatedAt: row.validated_at,
        kind: row.kind,
        kinds: row.kinds && row.kinds.length > 0 ? row.kinds : [row.kind],
        slotLabel: row.slot_label ?? null,
        roomName: row.room_name ?? null,
        scheduleDurationMinutes: toNumber(row.schedule_duration_minutes) ?? 0,
        actualMinutes: row.actual_minutes,
        hourlyRate: row.hourly_rate,
      })),
      total,
      page: params.page,
      limit: params.limit,
    };
  }
} // end class ValidationsRepository
