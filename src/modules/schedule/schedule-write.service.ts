import type { z } from 'zod';

import {
  addScheduleException,
  closeScheduleAtDate,
  createSchedule,
  deleteScheduleById,
  ensureScheduleTemporalColumns,
  findScheduleConflicts,
  findScheduleEndDate,
  findSchedulePeriodById,
  findTimeSlotById,
  hasAnyAttendanceForSchedule,
  hasAttendanceForScheduleOnDate,
  hasScheduleOccurrenceBeforeDate,
  lockScheduleWrites,
  updateSchedule,
  type QueryExecutor,
} from './schedule.repository.js';
import {
  assertScheduleWithinActiveYear,
  computeOneShotEndDate,
  hasFutureOccurrenceInPeriod,
  resolveScheduleSubject,
  resolveTimeSlotId,
} from './schedule.service.js';
import type { schedulePayloadSchema } from './schedule.schemas.js';

/**
 * Écriture d'un créneau d'EDT (création, modification avec portée).
 *
 * Audit F-T7-10 : cette logique métier vivait dans `schedule.controller.ts` (règle n° 2), et le
 * préambule de contrôle était recopié entre création et modification. Il est maintenant commun
 * (`prepareScheduleWrite`). Les messages d'erreur sont inchangés : le contrôleur les traduit en
 * codes HTTP comme avant.
 */

type SchedulePayload = z.infer<typeof schedulePayloadSchema>;

export const getTodayIso = (): string => new Date().toISOString().slice(0, 10);

const isIsoDateBefore = (leftIsoDate: string, rightIsoDate: string): boolean =>
  leftIsoDate < rightIsoDate;

// Defense-in-depth : un créneau doit tomber dans la plage de validité de sa
// période. Sans cette garde, un cours créé hors période n'apparaît jamais dans
// la grille (qui ne lit que la période couvrant la semaine) → cours "fantôme".
// La validation existe côté UI mais ne doit pas être la seule (appels API directs).
const assertEffectiveDateWithinPeriod = async (
  db: QueryExecutor,
  params: { schedulePeriodId: string; effectiveFrom: string }
): Promise<void> => {
  const period = await findSchedulePeriodById(db, params.schedulePeriodId);
  if (!period) {
    throw new Error('Période d’emploi du temps introuvable.');
  }
  if (
    isIsoDateBefore(params.effectiveFrom, period.valid_from) ||
    isIsoDateBefore(period.valid_to, params.effectiveFrom)
  ) {
    throw new Error('La date est en dehors de la période d’emploi du temps choisie.');
  }
};

// Même si la date d'effet est dans le futur, le créneau lui-même doit cibler une date/heure future
// (ex. pas de créneau hebdo le lundi 8 h si l'on est mardi et que le lundi 8 h de la semaine est passé).
const assertScheduleTargetsFutureDateTime = async (
  db: QueryExecutor,
  input: { schedulePeriodId: string; dayOfWeek: number; startTime: string }
): Promise<void> => {
  const period = await findSchedulePeriodById(db, input.schedulePeriodId);
  if (!period) {
    throw new Error('Période d’emploi du temps introuvable.');
  }
  const hasFuture = hasFutureOccurrenceInPeriod({
    validFrom: period.valid_from,
    validTo: period.valid_to,
    dayOfWeek: input.dayOfWeek,
    startTime: input.startTime,
  });
  if (!hasFuture) {
    throw new Error('Le cours doit être programmé à une date et une heure futures.');
  }
};

const assertNoScheduleConflict = (conflicts: Awaited<ReturnType<typeof findScheduleConflicts>>): void => {
  if (conflicts.teacherConflict) {
    throw new Error('Ce professeur a déjà un cours sur ce créneau.');
  }
  if (conflicts.roomConflict) {
    throw new Error('Cette salle est déjà occupée sur ce créneau.');
  }
  if (conflicts.classConflict) {
    throw new Error('Cette classe a déjà un cours sur ce créneau.');
  }
};

/**
 * Contrôles communs à la création et à la modification : matière officielle et professeur
 * autorisé, année active, date non passée, date dans la période, créneau horaire, occurrence future.
 */
const prepareScheduleWrite = async (
  db: QueryExecutor,
  body: SchedulePayload,
  options: { oneShot: boolean }
): Promise<{ canonicalSubject: string; effectiveFrom: string; timeSlotId: string }> => {
  await ensureScheduleTemporalColumns(db);
  const canonicalSubject = (await resolveScheduleSubject(db, {
    teacherId: body.teacher_id, classId: body.class_id, subjectId: body.subject_id,
  })).name;
  const today = getTodayIso();
  const effectiveFrom = body.effective_from ?? today;
  await assertScheduleWithinActiveYear(db, effectiveFrom, body.schedule_period_id, {
    dayOfWeek: body.day_of_week, oneShot: options.oneShot,
  });

  if (isIsoDateBefore(effectiveFrom, today)) {
    throw new Error('Impossible de modifier l’emploi du temps à une date passée.');
  }

  // On ne valide la couverture que si l'utilisateur a fourni une date explicite (cas one_shot /
  // date précise). Sans date fournie, effective_from défaute à aujourd'hui (« à partir de
  // maintenant ») et l'effet réel est déjà borné à la période côté repo : bloquer ici casserait la
  // modification d'un créneau d'une période future.
  if (body.effective_from) {
    await assertEffectiveDateWithinPeriod(db, {
      schedulePeriodId: body.schedule_period_id,
      effectiveFrom: body.effective_from,
    });
  }

  // Créneau horaire fourni ou déduit des horaires ; il doit exister (sinon grille et conflits cassés).
  const timeSlotId = await resolveTimeSlotId(db, {
    timeSlotId: body.time_slot_id,
    startTime: body.start_time,
    endTime: body.end_time,
  });
  const resolvedStartTime = body.start_time ?? (await findTimeSlotById(db, timeSlotId))?.startTime;
  if (!resolvedStartTime) {
    throw new Error('Créneau introuvable.');
  }

  await assertScheduleTargetsFutureDateTime(db, {
    schedulePeriodId: body.schedule_period_id,
    dayOfWeek: body.day_of_week,
    startTime: resolvedStartTime,
  });

  return { canonicalSubject, effectiveFrom, timeSlotId };
};

export const createScheduleEntry = async (db: QueryExecutor, body: SchedulePayload): Promise<{ id: string }> => {
  const { canonicalSubject, effectiveFrom, timeSlotId } = await prepareScheduleWrite(db, body, {
    oneShot: body.recurrence === 'one_shot',
  });
  const endDate = body.recurrence === 'one_shot' ? computeOneShotEndDate(effectiveFrom) : null;

  // Audit F-T7-04/F-T7-06 : contrôle de conflit sur toute la durée du cours, puis création,
  // dans une même transaction verrouillée.
  return db.transaction(async (tx) => {
    await lockScheduleWrites(tx);
    assertNoScheduleConflict(await findScheduleConflicts(tx, {
      schedulePeriodId: body.schedule_period_id,
      teacherId: body.teacher_id,
      classId: body.class_id,
      roomId: body.room_id,
      timeSlotId,
      dayOfWeek: body.day_of_week,
      subject: canonicalSubject,
      subjectId: body.subject_id,
      startDate: effectiveFrom,
      endDate,
      isActive: body.is_active,
      referenceDate: effectiveFrom,
    }));
    return createSchedule(tx, {
      schedulePeriodId: body.schedule_period_id,
      teacherId: body.teacher_id,
      classId: body.class_id,
      roomId: body.room_id,
      timeSlotId,
      dayOfWeek: body.day_of_week,
      subject: canonicalSubject,
      subjectId: body.subject_id,
      startDate: effectiveFrom,
      endDate,
      isActive: body.is_active,
    });
  });
};

export type ScheduleUpdateOutcome =
  | { kind: 'occurrence'; created: { id: string }; effectiveFrom: string }
  | { kind: 'versioned'; created: { id: string }; effectiveFrom: string }
  | { kind: 'updated'; updated: Awaited<ReturnType<typeof updateSchedule>> | null; effectiveFrom: string };

/**
 * Portée de la modification :
 * - this : seulement cette occurrence → créneau ponctuel à la date d'effet + exception sur l'original ;
 * - all : toutes les occurrences → mise à jour directe, interdite si des présences existent ;
 * - this_and_following (défaut) : s'il y a des occurrences passées, clôture de l'original à la date
 *   d'effet et nouvelle version ; sinon mise à jour directe.
 */
export const updateScheduleEntry = async (
  db: QueryExecutor,
  id: string,
  body: SchedulePayload
): Promise<ScheduleUpdateOutcome> => {
  const { canonicalSubject, effectiveFrom, timeSlotId } = await prepareScheduleWrite(db, body, {
    oneShot: body.recurrence === 'one_shot' || body.update_scope === 'this',
  });
  const updateScope = body.update_scope ?? 'this_and_following';
  const scheduleFields = {
    schedulePeriodId: body.schedule_period_id,
    teacherId: body.teacher_id,
    classId: body.class_id,
    roomId: body.room_id,
    timeSlotId,
    dayOfWeek: body.day_of_week,
    subject: canonicalSubject,
    subjectId: body.subject_id,
    isActive: body.is_active,
  };

  // Audit F-T7-04/F-T7-06 : contrôle de conflit sur toute la durée du cours modifié, puis
  // écriture, dans une même transaction verrouillée.
  return db.transaction(async (tx): Promise<ScheduleUpdateOutcome> => {
    await lockScheduleWrites(tx);
    const endDate = updateScope === 'this' || body.recurrence === 'one_shot'
      ? computeOneShotEndDate(effectiveFrom)
      : await findScheduleEndDate(tx, id);
    assertNoScheduleConflict(await findScheduleConflicts(tx, {
      ...scheduleFields,
      startDate: effectiveFrom,
      endDate,
      excludeScheduleId: id,
      referenceDate: effectiveFrom,
    }));

    if (updateScope === 'this') {
      await assertOccurrenceNotAttended(tx, id, effectiveFrom);
      await addScheduleException(tx, id, effectiveFrom);
      const created = await createSchedule(tx, {
        ...scheduleFields,
        startDate: effectiveFrom,
        endDate: computeOneShotEndDate(effectiveFrom),
      });
      return { kind: 'occurrence', created, effectiveFrom };
    }

    if (updateScope === 'all') {
      if (await hasAnyAttendanceForSchedule(tx, id)) {
        throw new Error('Ce cours a déjà eu lieu : il ne peut plus être modifié ni supprimé.');
      }
      return { kind: 'updated', updated: await updateSchedule(tx, id, scheduleFields), effectiveFrom };
    }

    if (await hasScheduleOccurrenceBeforeDate(tx, id, effectiveFrom)) {
      const closed = await closeScheduleAtDate(tx, id, effectiveFrom);
      if (!closed) return { kind: 'updated', updated: null, effectiveFrom };
      const created = await createSchedule(tx, { ...scheduleFields, startDate: effectiveFrom });
      return { kind: 'versioned', created, effectiveFrom };
    }

    return {
      kind: 'updated',
      updated: await updateSchedule(tx, id, { ...scheduleFields, startDate: effectiveFrom }),
      effectiveFrom,
    };
  });
};

/**
 * Audit F2-U4-04 (Q2-U4-4) : supprimer ou déplacer l'occurrence d'un cours que le professeur a déjà pointé ajouterait
 * une exception à l'EDT, et la règle de paie exclut les occurrences en exception : ses heures sortiraient de la paie
 * sans avertissement. Refusé (409) ; la correction passe par une validation de la direction.
 */
export const OCCURRENCE_ALREADY_ATTENDED = 'Ce cours a déjà un pointage.';

const assertOccurrenceNotAttended = async (db: QueryExecutor, scheduleId: string, date: string): Promise<void> => {
  if (await hasAttendanceForScheduleOnDate(db, scheduleId, date)) {
    throw new Error(OCCURRENCE_ALREADY_ATTENDED);
  }
};

/**
 * Suppression avec portée : « this » = exception sur cette occurrence (historique conservé) ;
 * sinon, s'il y a des occurrences passées, clôture à la date d'effet, sinon suppression.
 * Renvoie `false` si le créneau n'existe pas.
 */
export const deleteScheduleEntry = async (
  db: QueryExecutor,
  id: string,
  input: { effectiveFrom?: string; deleteScope?: 'this' | 'this_and_following' | 'all' }
): Promise<boolean> => {
  await ensureScheduleTemporalColumns(db);
  const today = getTodayIso();
  const effectiveFrom = input.effectiveFrom ?? today;
  const deleteScope = input.deleteScope ?? 'this_and_following';

  if (isIsoDateBefore(effectiveFrom, today)) {
    throw new Error('Impossible de modifier l’emploi du temps à une date passée.');
  }

  if (deleteScope === 'this') {
    await assertOccurrenceNotAttended(db, id, effectiveFrom);
    // Supprimer uniquement cette occurrence : créer une exception.
    // L'historique d'attendance reste intact, le récurrent continue ensuite.
    await addScheduleException(db, id, effectiveFrom);
    return true;
  }

  if (await hasScheduleOccurrenceBeforeDate(db, id, effectiveFrom)) {
    return Boolean(await closeScheduleAtDate(db, id, effectiveFrom));
  }

  return Boolean(await deleteScheduleById(db, id));
};
