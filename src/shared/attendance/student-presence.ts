import { sql, type SQL } from 'drizzle-orm';

/**
 * Présence élève : règle UNIQUE partagée par le tableau de bord école, le
 * portail parent et les statistiques d'absences.
 *
 * Principe : un taux ne se calcule que sur des faits enregistrés.
 * - Un cours dont l'appel n'a pas été fait ne compte ni comme présence ni
 *   comme absence (il n'entre pas dans le dénominateur).
 * - Un cours non assuré (professeur absent) n'est pas une absence de l'élève.
 * - Une absence justifiée (`excused`) reste une absence, jamais une présence.
 */

export type StudentPresenceBreakdown = {
  present: number;
  absent: number;
  excused: number;
};

export type StudentPresenceRates = {
  /** Présents / séances avec appel ; null si aucun appel n'a été fait. */
  attendanceRate: number | null;
  /** (Absents + justifiés) / séances avec appel ; null si aucun appel. */
  absenceRate: number | null;
  /** Nombre de séances où l'appel a été fait. */
  recorded: number;
};

const safeCount = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0);

const percentage = (count: number, total: number): number =>
  Math.min(100, Math.max(0, Math.round((count / total) * 1000) / 10));

export const computeStudentPresenceRates = (breakdown: StudentPresenceBreakdown): StudentPresenceRates => {
  const present = safeCount(breakdown.present);
  const absent = safeCount(breakdown.absent);
  const excused = safeCount(breakdown.excused);
  const recorded = present + absent + excused;
  if (recorded === 0) {
    return { attendanceRate: null, absenceRate: null, recorded: 0 };
  }
  return {
    attendanceRate: percentage(present, recorded),
    absenceRate: percentage(absent + excused, recorded),
    recorded,
  };
};

/**
 * Vrai si le cours (créneau + date) n'a pas été assuré : le professeur est
 * pointé absent (ou absence justifiée) et aucun professeur n'est pointé
 * présent ou en retard sur ce même créneau ce jour-là.
 *
 * Le job `absence-marking` pointe absent tout professeur sans pointage
 * 15 min après la fin du cours : la règle couvre donc aussi l'oubli.
 */
export const courseNotHeldSql = (scheduleId: SQL, date: SQL): SQL => sql`(
  EXISTS (
    SELECT 1 FROM attendances_teacher not_held_at
    WHERE not_held_at.schedule_id = ${scheduleId}
      AND not_held_at.date = ${date}
      AND not_held_at.status IN ('absent', 'excused')
  )
  AND NOT EXISTS (
    SELECT 1 FROM attendances_teacher held_at
    WHERE held_at.schedule_id = ${scheduleId}
      AND held_at.date = ${date}
      AND held_at.status IN ('present', 'late')
  )
)`;

export type TeacherCourseStatus = 'present' | 'absent' | 'late' | 'excused';
export type StudentRecordedStatus = 'present' | 'absent' | 'excused';

/** Statut d'un cours de l'élève tel qu'il est montré au parent. */
export type StudentCourseStatus =
  | 'upcoming'
  | 'present'
  | 'absent'
  | 'excused'
  | 'not_held'
  | 'not_recorded';

/** Vrai si les statuts professeurs du créneau disent « cours non assuré ». */
export const isCourseNotHeld = (teacherStatuses: readonly TeacherCourseStatus[]): boolean =>
  teacherStatuses.some((status) => status === 'absent' || status === 'excused') &&
  !teacherStatuses.some((status) => status === 'present' || status === 'late');

/**
 * Statut d'un cours pour un élève. Un appel enregistré est un fait : il
 * prime toujours. Sans appel, on ne présume rien : le cours est « à venir »
 * tant qu'il n'est pas terminé, puis « non assuré » si le professeur était
 * absent, sinon « appel non fait ».
 */
export const resolveStudentCourseStatus = (input: {
  now: Date;
  startAt: Date;
  endAt: Date;
  studentStatus: StudentRecordedStatus | null;
  teacherStatuses: readonly TeacherCourseStatus[];
}): StudentCourseStatus => {
  if (input.startAt > input.now) return 'upcoming';
  if (input.studentStatus) return input.studentStatus;
  if (isCourseNotHeld(input.teacherStatuses)) return 'not_held';
  if (input.endAt > input.now) return 'upcoming';
  return 'not_recorded';
};
