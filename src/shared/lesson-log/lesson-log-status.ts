import { sql, type SQL } from 'drizzle-orm';

/**
 * Cahier de textes : règle UNIQUE des statuts d'une séance, partagée par le module cahier de textes
 * et par la carte « Progression pédagogique » du tableau de bord (pas d'import croisé de modules).
 *
 * - Séance « tenue » (= assurée) : un pointage professeur `present` ou `late` sur le créneau ce
 *   jour-là (module de pointage existant, aucun mécanisme nouveau). Le professeur de l'entrée est
 *   celui qui a pointé (un remplaçant rédige sa séance).
 * - À rédiger : séance tenue, aucune entrée envoyée, moins de `seuil` heures depuis la fin du cours.
 * - En retard : même cas, `seuil` heures ou plus.
 * - À valider : entrée envoyée par le professeur, pas encore publiée.
 * - Publiée : visible par les parents.
 * Seules les séances tenues à partir de `tracking_start_date` sont suivies.
 */

export type LessonLogEntryStatus = 'draft' | 'submitted' | 'published';
export type LessonLogSessionStatus = 'to_write' | 'late' | 'to_validate' | 'published';

const HOUR_MS = 3_600_000;

/** Instant à partir duquel une séance non rédigée est « en retard » : fin du cours + seuil. */
export const lessonLogLateCutoff = (now: Date, thresholdHours: number): Date =>
  new Date(now.getTime() - thresholdHours * HOUR_MS);

export const resolveLessonLogStatus = (input: {
  entryStatus: LessonLogEntryStatus | null;
  heldEndAt: Date;
  now: Date;
  thresholdHours: number;
}): LessonLogSessionStatus => {
  if (input.entryStatus === 'published') return 'published';
  if (input.entryStatus === 'submitted') return 'to_validate';
  return input.heldEndAt.getTime() <= lessonLogLateCutoff(input.now, input.thresholdHours).getTime() ? 'late' : 'to_write';
};

/** Heures écoulées depuis la fin du cours (≥ 0), pour les badges « En retard · n j ». */
export const hoursSinceSessionEnd = (heldEndAt: Date, now: Date): number =>
  Math.max(0, Math.floor((now.getTime() - heldEndAt.getTime()) / HOUR_MS));

export type HeldSessionFilters = {
  timeZone: string;
  trackingStartDate: string;
  schoolYearId?: string | null;
  gradingPeriodId?: string | null;
  classId?: string | null;
  classIds?: readonly string[] | null;
  teacherId?: string | null;
  scheduleId?: string | null;
  levelId?: string | null;
  fromDate?: string | null;
  toDate?: string | null;
  /** Instant courant : seules les séances déjà commencées sont tenues. */
  now: Date;
};

/**
 * Corps d'un CTE « séances tenues » : une ligne par (créneau, date) avec un pointage présent/en retard.
 * Colonnes : schedule_id, session_date, teacher_id, checked_in_at, class_id, class_name, level_id,
 * school_year_id, subject_id, subject_name, start_time, end_time, room_id, held_end_at.
 */
export const heldSessionsSql = (filters: HeldSessionFilters): SQL => {
  const conditions: SQL[] = [
    sql`at.status IN ('present', 'late')`,
    sql`at.schedule_id IS NOT NULL`,
    sql`at.date >= ${filters.trackingStartDate}::date`,
    sql`at.date <= (${filters.now.toISOString()}::timestamptz AT TIME ZONE ${filters.timeZone})::date`,
  ];
  if (filters.schoolYearId) conditions.push(sql`c.school_year_id = ${filters.schoolYearId}::uuid`);
  if (filters.classId) conditions.push(sql`s.class_id = ${filters.classId}::uuid`);
  if (filters.classIds) {
    conditions.push(filters.classIds.length > 0
      ? sql`s.class_id IN (${sql.join(filters.classIds.map((id) => sql`${id}::uuid`), sql`, `)})`
      : sql`false`);
  }
  if (filters.teacherId) conditions.push(sql`at.teacher_id = ${filters.teacherId}::uuid`);
  if (filters.scheduleId) conditions.push(sql`at.schedule_id = ${filters.scheduleId}::uuid`);
  if (filters.levelId) conditions.push(sql`c.level_id = ${filters.levelId}::uuid`);
  if (filters.fromDate) conditions.push(sql`at.date >= ${filters.fromDate}::date`);
  if (filters.toDate) conditions.push(sql`at.date <= ${filters.toDate}::date`);
  if (filters.gradingPeriodId) {
    conditions.push(sql`EXISTS (
      SELECT 1 FROM grading_periods held_gp
      WHERE held_gp.id = ${filters.gradingPeriodId}::uuid
        AND at.date BETWEEN held_gp.start_date AND held_gp.end_date
    )`);
  }
  return sql`
    SELECT DISTINCT ON (at.schedule_id, at.date)
      at.schedule_id, at.date AS session_date, at.teacher_id, at.checked_in_at,
      s.class_id, c.name AS class_name, c.level_id, c.school_year_id,
      s.subject_id, COALESCE(subject.name, s.subject) AS subject_name,
      ts.start_time, ts.end_time, s.room_id,
      ((at.date + ts.end_time) AT TIME ZONE ${filters.timeZone}) AS held_end_at
    FROM attendances_teacher at
    INNER JOIN schedules s ON s.id = at.schedule_id
    INNER JOIN time_slots ts ON ts.id = s.time_slot_id
    INNER JOIN classes c ON c.id = s.class_id
    LEFT JOIN subjects subject ON subject.id = s.subject_id
    WHERE ${sql.join(conditions, sql` AND `)}
      AND ((at.date + ts.start_time) AT TIME ZONE ${filters.timeZone}) <= ${filters.now.toISOString()}::timestamptz
    ORDER BY at.schedule_id, at.date, at.checked_in_at ASC NULLS LAST
  `;
};

/** Jointure de l'entrée vivante d'une séance (alias `h` pour les séances, `e` pour l'entrée). */
export const liveEntryJoinSql = sql`LEFT JOIN lesson_log_entries e
  ON e.schedule_id = h.schedule_id
  AND e.session_date = h.session_date
  AND e.deleted_at IS NULL
  AND e.archived_at IS NULL`;

/** Statut SQL d'une séance (alias `h`, `e`) : miroir exact de `resolveLessonLogStatus`. */
export const sessionStatusSql = (lateCutoff: Date): SQL => sql`CASE
  WHEN e.status = 'published' THEN 'published'
  WHEN e.status = 'submitted' THEN 'to_validate'
  WHEN h.held_end_at <= ${lateCutoff.toISOString()}::timestamptz THEN 'late'
  ELSE 'to_write'
END`;
