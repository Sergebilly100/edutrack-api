import { describe, expect, it } from 'vitest';

import {
  computeStudentPresenceRates,
  isCourseNotHeld,
  resolveStudentCourseStatus,
  type StudentRecordedStatus,
  type TeacherCourseStatus,
} from '../../src/shared/attendance/student-presence.js';

describe('computeStudentPresenceRates', () => {
  it.each([
    [{ present: 0, absent: 0, excused: 0 }, { attendanceRate: null, absenceRate: null, recorded: 0 }],
    [{ present: 20, absent: 0, excused: 0 }, { attendanceRate: 100, absenceRate: 0, recorded: 20 }],
    [{ present: 0, absent: 20, excused: 0 }, { attendanceRate: 0, absenceRate: 100, recorded: 20 }],
    // Une absence justifiée n'est jamais une présence.
    [{ present: 0, absent: 0, excused: 3 }, { attendanceRate: 0, absenceRate: 100, recorded: 3 }],
    [{ present: 2, absent: 1, excused: 0 }, { attendanceRate: 66.7, absenceRate: 33.3, recorded: 3 }],
    [{ present: 1, absent: 1, excused: 1 }, { attendanceRate: 33.3, absenceRate: 66.7, recorded: 3 }],
    // Entrées invalides bornées.
    [{ present: -2, absent: -1, excused: -4 }, { attendanceRate: null, absenceRate: null, recorded: 0 }],
    [{ present: Number.NaN, absent: Number.POSITIVE_INFINITY, excused: 2 }, { attendanceRate: 0, absenceRate: 100, recorded: 2 }],
  ])('%j → %j', (breakdown, expected) => {
    expect(computeStudentPresenceRates(breakdown)).toEqual(expected);
  });
});

describe('isCourseNotHeld', () => {
  it.each<[TeacherCourseStatus[], boolean]>([
    [[], false],
    [['absent'], true],
    [['excused'], true],
    [['present'], false],
    [['late'], false],
    // Un autre professeur présent sur le même créneau : le cours a eu lieu.
    [['absent', 'present'], false],
    [['excused', 'late'], false],
  ])('%j → %s', (statuses, expected) => {
    expect(isCourseNotHeld(statuses)).toBe(expected);
  });
});

describe('resolveStudentCourseStatus', () => {
  const startAt = new Date('2026-01-01T08:00:00.000Z');
  const endAt = new Date('2026-01-01T10:00:00.000Z');
  const before = new Date('2026-01-01T07:59:00.000Z');
  const during = new Date('2026-01-01T09:00:00.000Z');
  const after = new Date('2026-01-01T10:30:00.000Z');

  const resolve = (now: Date, studentStatus: StudentRecordedStatus | null, teacherStatuses: TeacherCourseStatus[] = []) =>
    resolveStudentCourseStatus({ now, startAt, endAt, studentStatus, teacherStatuses });

  it('cours pas encore commencé : à venir, même si un statut existe', () => {
    expect(resolve(before, 'absent')).toBe('upcoming');
  });

  it('un appel enregistré prime toujours, même professeur absent', () => {
    expect(resolve(after, 'present', ['absent'])).toBe('present');
    expect(resolve(during, 'absent')).toBe('absent');
    expect(resolve(after, 'excused')).toBe('excused');
  });

  it('professeur absent sans appel : cours non assuré, jamais absence ni présence', () => {
    expect(resolve(after, null, ['absent'])).toBe('not_held');
    expect(resolve(during, null, ['excused'])).toBe('not_held');
  });

  it('cours terminé sans appel ni absence du professeur : appel non fait, jamais « présent » présumé', () => {
    expect(resolve(after, null, ['present'])).toBe('not_recorded');
    expect(resolve(after, null)).toBe('not_recorded');
  });

  it('cours en cours sans appel : à venir', () => {
    expect(resolve(during, null, ['present'])).toBe('upcoming');
  });

  it('bornes exactes : début = maintenant compte comme commencé, fin = maintenant compte comme terminé', () => {
    expect(resolve(startAt, null)).toBe('upcoming');
    expect(resolve(startAt, 'absent')).toBe('absent');
    expect(resolve(endAt, null)).toBe('not_recorded');
  });
});
