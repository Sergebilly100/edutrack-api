import { randomBytes } from 'node:crypto';
import { weeklyPeriodSchema } from '../../shared/utils/schedule-period.js';

import {
  createRoom,
  listClassesCatalog,
  listRooms,
  listSchedulesForPeriod,
  listTeachersCatalog,
  listTimeSlotsCatalog,
  type Room,
  type RoomInsertInput,
  type ClassCatalogItem,
  createSchedulePeriod,
  updateSchedulePeriod,
  type PeriodUpdateInput,
  duplicatePeriodWithSchedules,
  listScheduleCopyTargets,
  findActiveSchedulePeriodByDate,
  findActiveSchedulePeriodByWeek,
  findSchedulePeriodById,
  listSchedulesForPeriodAndDay,
  type ActiveSchedule,
  type ScheduleWithSubjectReferences,
  type QueryExecutor,
  type SchedulePeriod,
  type TeacherCatalogItem,
  type TimeSlotCatalogItem,
  findOrCreateTimeSlot,
  hasTeacherSubjectAssignment,
  findAssignedScheduleSubject,
  findActiveScheduleSchoolYear,
  findScheduleSubjectScope,
  repairScheduleSubject,
  isTeacherBlocked,
} from './schedule.repository.js';

export class ScheduleSchoolYearError extends Error {
  constructor(
    message: string,
    public readonly code: 'SCHOOL_YEAR_FINISHED' | 'SCHOOL_YEAR_NOT_OPEN' | 'SCHEDULE_PERIOD_OUTSIDE_SCHOOL_YEAR',
  ) { super(message); }
}

export const recurringScheduleCrossesSchoolYear = (
  schoolYearEndDate: string, periodEndDate: string, dayOfWeek: number,
): boolean => {
  const firstAfterEnd = new Date(`${schoolYearEndDate}T00:00:00.000Z`);
  firstAfterEnd.setUTCDate(firstAfterEnd.getUTCDate() + 1);
  const isoDay = ((firstAfterEnd.getUTCDay() + 6) % 7) + 1;
  firstAfterEnd.setUTCDate(firstAfterEnd.getUTCDate() + ((dayOfWeek - isoDay + 7) % 7));
  return firstAfterEnd.toISOString().slice(0, 10) <= periodEndDate;
};

export const assertScheduleWithinActiveYear = async (
  db: QueryExecutor,
  effectiveFrom: string,
  schedulePeriodId: string,
  occurrence?: { dayOfWeek: number; oneShot: boolean },
): Promise<void> => {
  const [year, period] = await Promise.all([
    findActiveScheduleSchoolYear(db), findSchedulePeriodById(db, schedulePeriodId),
  ]);
  if (!year) throw new ScheduleSchoolYearError('Aucune année scolaire ouverte par le support.', 'SCHOOL_YEAR_NOT_OPEN');
  if (effectiveFrom > year.endDate || new Date().toISOString().slice(0, 10) > year.endDate
    || (period && period.valid_from > year.endDate)) {
    throw new ScheduleSchoolYearError(`Année scolaire ${year.label} terminée.`, 'SCHOOL_YEAR_FINISHED');
  }
  if (new Date().toISOString().slice(0, 10) < year.startDate) {
    throw new ScheduleSchoolYearError('Cette année scolaire n’a pas encore commencé.', 'SCHOOL_YEAR_NOT_OPEN');
  }
  if (effectiveFrom < year.startDate || !period || period.valid_to < year.startDate) {
    throw new ScheduleSchoolYearError(`La période EDT n’appartient pas à l’année scolaire ${year.label}.`, 'SCHEDULE_PERIOD_OUTSIDE_SCHOOL_YEAR');
  }
  if (occurrence && !occurrence.oneShot
    && recurringScheduleCrossesSchoolYear(year.endDate, period.valid_to, occurrence.dayOfWeek)) {
    throw new ScheduleSchoolYearError(`Année scolaire ${year.label} terminée : ce créneau récurrent dépasserait sa date de fin.`, 'SCHOOL_YEAR_FINISHED');
  }
};

export type ActiveSchedulesResult = {
  date: string;
  dayOfWeek: number;
  period: SchedulePeriod | null;
  schedules: ActiveSchedule[];
};

export type WeeklySchedulesResult = {
  date: string;
  period: SchedulePeriod | null;
  schedules: ActiveSchedule[];
  teachers: TeacherCatalogItem[];
  classes: ClassCatalogItem[];
  rooms: Room[];
  timeSlots: TimeSlotCatalogItem[];
};

export type DuplicatePeriodInput = {
  newName: string;
  newValidFrom: string;
  newValidTo: string;
  createdBy: string | null;
};

/**
 * Input de création d'un créneau avec horaires libres.
 *
 * Deux modes exclusifs :
 * - `timeSlotId` renseigné → on utilise ce time_slot directement (backward compat)
 * - `startTime` + `endTime` renseignés → on cherche ou crée le time_slot
 */
export type CreateScheduleInput = {
  schedulePeriodId: string;
  teacherId: string;
  classId: string;
  roomId: string;
  dayOfWeek: number;
  subject: string;
  isActive?: boolean;
} & (
  | { timeSlotId: string; startTime?: never; endTime?: never }
  | { timeSlotId?: never; startTime: string; endTime: string }
);

const formatDate = (date: Date): string => date.toISOString().slice(0, 10);

// `subjectReferences` est retiré volontairement de la réponse (audit F-T0-04).
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const withSubjectDisplay = ({ subjectReferences: _subjectReferences, subjectAbbreviation, ...schedule }: ScheduleWithSubjectReferences): ActiveSchedule => ({
  ...schedule,
  subjectDisplay: schedule.subjectId ? subjectAbbreviation || schedule.subject : schedule.subject,
});

const parseDateInput = (date: string | Date): Date => {
  if (date instanceof Date) {
    return date;
  }

  const parsed = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('Invalid date');
  }

  return parsed;
};

export const dayOfWeekFromDate = (date: Date): number => {
  const jsDay = date.getUTCDay();
  return jsDay === 0 ? 7 : jsDay;
};

const parseUtcDate = (date: string): Date => new Date(`${date}T00:00:00.000Z`);

const formatUtcDate = (value: Date): string => value.toISOString().slice(0, 10);

/**
 * Calcule la date `end_date` (exclusive) pour un créneau one-shot.
 *
 * Le filtre temporel des queries hebdomadaires utilise `end_date > date_du_jour`,
 * donc pour qu'un créneau n'apparaisse QUE le jour `effectiveFrom`, on pose
 * `end_date = effectiveFrom + 1 jour`.
 */
export const computeOneShotEndDate = (effectiveFromIso: string): string => {
  const base = parseUtcDate(effectiveFromIso);
  base.setUTCDate(base.getUTCDate() + 1);
  return formatUtcDate(base);
};

const toUtcDateTime = (dateIso: string, time: string): Date => {
  const parts = time.split(':');
  const hours = Number(parts[0] ?? 0);
  const minutes = Number(parts[1] ?? 0);
  const seconds = Number(parts[2] ?? 0);
  return new Date(Date.UTC(
    Number(dateIso.slice(0, 4)),
    Number(dateIso.slice(5, 7)) - 1,
    Number(dateIso.slice(8, 10)),
    Number.isFinite(hours) ? hours : 0,
    Number.isFinite(minutes) ? minutes : 0,
    Number.isFinite(seconds) ? seconds : 0
  ));
};

const nextIsoDayOnOrAfter = (base: Date, dayOfWeek: number): Date => {
  const baseIsoDay = dayOfWeekFromDate(base);
  const delta = (dayOfWeek - baseIsoDay + 7) % 7;
  const next = new Date(base);
  next.setUTCDate(next.getUTCDate() + delta);
  return next;
};

export const hasFutureOccurrenceInPeriod = (input: {
  validFrom: string;
  validTo: string;
  dayOfWeek: number;
  startTime: string;
  now?: Date;
}): boolean => {
  const now = input.now ?? new Date();
  const nowDateIso = formatUtcDate(now);
  const baseDateIso = input.validFrom > nowDateIso ? input.validFrom : nowDateIso;
  const periodEnd = parseUtcDate(input.validTo);
  let candidateDate = nextIsoDayOnOrAfter(parseUtcDate(baseDateIso), input.dayOfWeek);

  while (candidateDate <= periodEnd) {
    const candidateIsoDate = formatUtcDate(candidateDate);
    const candidateDateTime = toUtcDateTime(candidateIsoDate, input.startTime);
    if (candidateDateTime > now) {
      return true;
    }

    const nextWeek = new Date(candidateDate);
    nextWeek.setUTCDate(nextWeek.getUTCDate() + 7);
    candidateDate = nextWeek;
  }

  return false;
};

export const getActiveSchedulesForDate = async (
  db: QueryExecutor,
  dateInput: string | Date,
  teacherId?: string
): Promise<ActiveSchedulesResult> => {
  const date = parseDateInput(dateInput);
  const isoDate = formatDate(date);
  const dayOfWeek = dayOfWeekFromDate(date);

  const period = await findActiveSchedulePeriodByDate(db, isoDate);
  if (!period || dayOfWeek === 7) {
    return {
      date: isoDate,
      dayOfWeek,
      period,
      schedules: [],
    };
  }

  const schedules = await listSchedulesForPeriodAndDay(db, {
    periodId: period.id,
    dayOfWeek,
    date: isoDate,
    teacherId,
  });

  return {
    date: isoDate,
    dayOfWeek,
    period,
    schedules: schedules.map(withSubjectDisplay),
  };
};

export const getWeeklySchedulesForDate = async (
  db: QueryExecutor,
  dateInput: string | Date
): Promise<WeeklySchedulesResult> => {
  const date = parseDateInput(dateInput);
  const isoDate = formatDate(date);
  const weekStartDate = new Date(date);
  const currentIsoDay = dayOfWeekFromDate(weekStartDate);
  weekStartDate.setUTCDate(weekStartDate.getUTCDate() - (currentIsoDay - 1));
  const weekEndDate = new Date(weekStartDate);
  weekEndDate.setUTCDate(weekEndDate.getUTCDate() + 5);
  const weekStart = formatDate(weekStartDate);
  const weekEnd = formatDate(weekEndDate);

  const [period, teachers, classes, rooms, timeSlots] = await Promise.all([ // 
    findActiveSchedulePeriodByWeek(db, weekStart, weekEnd),
    listTeachersCatalog(db),
    listClassesCatalog(db),
    listRooms(db),
    listTimeSlotsCatalog(db),
  ]);

  if (!period) { // 
    return {
      date: isoDate,
      period: null,
      schedules: [],
      teachers,
      classes,
      rooms: rooms.filter((room) => room.isActive),
      timeSlots,
    };
  }
  // 
  const schedules = await listSchedulesForPeriod(db, {
    periodId: period.id,
    date: isoDate,
    weekStart,
    weekEnd,
  });

  return {
    date: isoDate,
    period,
    schedules: schedules.map(withSubjectDisplay),
    teachers,
    classes,
    rooms: rooms.filter((room) => room.isActive),
    timeSlots,
  };
};

export const duplicatePeriod = async (
  db: QueryExecutor,
  sourcePeriodId: string,
  newPeriod: DuplicatePeriodInput
): Promise<{ period: SchedulePeriod; copiedCount: number }> => {
  const sourcePeriod = await findSchedulePeriodById(db, sourcePeriodId);
  if (!sourcePeriod) {
    throw new Error('Source schedule period not found');
  }

  if (newPeriod.newValidFrom > newPeriod.newValidTo) {
    throw new Error('new_valid_from must be before or equal to new_valid_to');
  }

  weeklyPeriodSchema.parse({ validFrom: newPeriod.newValidFrom, validTo: newPeriod.newValidTo });

  return db.transaction(async (tx) => {
    const executor = tx as unknown as QueryExecutor;
    const schedules = await listScheduleCopyTargets(executor, sourcePeriodId);
    for (const schedule of schedules) {
      if (!schedule.subjectId) throw new Error('Historical schedule subject must be resolved before copying');
      await resolveScheduleSubject(executor, {
        teacherId: schedule.teacherId, classId: schedule.classId, subjectId: schedule.subjectId,
      });
    }
    return duplicatePeriodWithSchedules(executor, sourcePeriodId, {
      name: newPeriod.newName,
      validFrom: newPeriod.newValidFrom,
      validTo: newPeriod.newValidTo,
      createdBy: newPeriod.createdBy,
    });
  }, { isolationLevel: 'serializable' });
};

export const createPeriodFromInput = async (
  db: QueryExecutor,
  input: {
    name: string;
    validFrom: string;
    validTo: string;
    createdBy: string | null;
  }
): Promise<SchedulePeriod> => {
  if (input.validFrom > input.validTo) {
    throw new Error('valid_from must be before or equal to valid_to');
  }

  weeklyPeriodSchema.parse(input);
  return createSchedulePeriod(db, input);
};

export const createRoomWithQrToken = async (
  db: QueryExecutor,
  input: Omit<RoomInsertInput, 'qrToken'>
): Promise<Room> => {
  const qrToken = randomBytes(32).toString('hex');
  return createRoom(db, { ...input, qrToken });
};

/**
 * Résout l'id du time_slot avec création automatique si nécessaire.
 *
 * Si `timeSlotId` est fourni → utilisation directe.
 * Sinon, on résout via `startTime` + `endTime` :
 *   1. Cherche un time_slot existant avec ces horaires exacts.
 *   2. Si non trouvé, le crée avec le label "HH:MM – HH:MM" et sort_order
 *      calculé depuis startTime (minutes depuis minuit).
 */
export const resolveTimeSlotId = async (
  db: QueryExecutor,
  input: { timeSlotId?: string; startTime?: string; endTime?: string }
): Promise<string> => {
  if (input.timeSlotId) {
    return input.timeSlotId;
  }

  if (!input.startTime || !input.endTime) {
    throw new Error('Either timeSlotId or both startTime and endTime must be provided');
  }

  if (input.startTime >= input.endTime) {
    throw new Error('startTime must be before endTime');
  }

  const timeSlot = await findOrCreateTimeSlot(db, {
    startTime: input.startTime,
    endTime: input.endTime,
  });

  return timeSlot.id;
};

export const assertTeacherCanBeScheduled = async (
  db: QueryExecutor,
  input: { teacherId: string; classId: string; subject: string }
): Promise<void> => {
  if (await isTeacherBlocked(db, input.teacherId)) {
    throw new Error('Teacher is blocked and cannot be scheduled');
  }
  if (!(await hasTeacherSubjectAssignment(db, input))) {
    throw new Error('Teacher must be assigned to this subject and class before scheduling');
  }
};

export const resolveScheduleSubject = async (
  db: QueryExecutor,
  input: { teacherId: string; classId: string; subjectId: string },
): Promise<{ id: string; name: string }> => {
  if (await isTeacherBlocked(db, input.teacherId)) {
    throw new Error('Teacher is blocked and cannot be scheduled');
  }
  const subject = await findAssignedScheduleSubject(db, input);
  if (!subject) throw new Error('Teacher must be assigned to this subject and class before scheduling');
  return subject;
};

export const repairHistoricalScheduleSubject = async (
  db: QueryExecutor, scheduleId: string, subjectId: string,
): Promise<boolean> => db.transaction(async (tx) => {
  const executor = tx as unknown as QueryExecutor;
  const schedule = await findScheduleSubjectScope(executor, scheduleId);
  if (!schedule) return false;
  if (schedule.subjectId) throw new Error('Schedule subject is already resolved');
  await resolveScheduleSubject(executor, {
    teacherId: schedule.teacherId, classId: schedule.classId, subjectId,
  });
  return repairScheduleSubject(executor, scheduleId, subjectId);
}, { isolationLevel: 'serializable' });

/** Valide aussi les bornes conservées lors d'une modification partielle. */
export const updatePeriodFromInput = async (
  db: QueryExecutor,
  periodId: string,
  input: PeriodUpdateInput
): Promise<SchedulePeriod | null> => db.transaction(async (tx) => {
  const executor = tx as unknown as QueryExecutor;
  const current = await findSchedulePeriodById(executor, periodId);
  if (!current) return null;
  if (input.validFrom !== undefined || input.validTo !== undefined) {
    weeklyPeriodSchema.parse({
      validFrom: input.validFrom ?? current.valid_from,
      validTo: input.validTo ?? current.valid_to,
    });
  }
  return updateSchedulePeriod(executor, periodId, input);
}, { isolationLevel: 'serializable' });
