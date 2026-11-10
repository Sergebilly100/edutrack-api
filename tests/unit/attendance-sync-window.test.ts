import { describe, expect, it } from 'vitest';

import { assessAttendanceSync } from '../../src/modules/attendance/attendance.service.js';

// Mardi 10/11/2026 (ISO 2), cours 08:00-09:00, Africa/Abidjan = UTC.
const schedule = { slotEndTime: '09:00:00', dayOfWeek: 2 };
const at = (iso: string) => new Date(iso);

describe('assessAttendanceSync (audit F-T2-01)', () => {
  it('pointage reçu pendant ou juste après le cours : pas de revue', () => {
    expect(assessAttendanceSync('2026-11-10', schedule, at('2026-11-10T08:05:00Z')).needsReview).toBe(false);
    expect(assessAttendanceSync('2026-11-10', schedule, at('2026-11-10T11:00:00Z')).needsReview).toBe(false);
  });

  it('reçu plus de 2 h après la fin du cours : revue directeur', () => {
    expect(assessAttendanceSync('2026-11-10', schedule, at('2026-11-10T11:01:00Z')).needsReview).toBe(true);
    expect(assessAttendanceSync('2026-11-10', schedule, at('2026-11-16T09:00:00Z')).needsReview).toBe(true);
  });

  it('date différente du jour prévu à l\'EDT : revue directeur', () => {
    expect(assessAttendanceSync('2026-11-11', schedule, at('2026-11-11T08:05:00Z')).needsReview).toBe(true);
  });

  it('au-delà de 7 jours après le cours : refusé', () => {
    expect(() => assessAttendanceSync('2026-11-10', schedule, at('2026-11-17T09:00:01Z')))
      .toThrow(expect.objectContaining({ code: 'ATTENDANCE_SYNC_WINDOW_EXPIRED', statusCode: 409 }));
  });

  it('date future : refusée', () => {
    expect(() => assessAttendanceSync('2026-11-11', schedule, at('2026-11-10T23:00:00Z')))
      .toThrow(expect.objectContaining({ code: 'ATTENDANCE_DATE_IN_FUTURE', statusCode: 400 }));
  });

  it('enregistre l\'heure de réception serveur', () => {
    expect(assessAttendanceSync('2026-11-10', schedule, at('2026-11-10T08:05:00Z')).syncedAt).toBe('2026-11-10T08:05:00.000Z');
  });
});
