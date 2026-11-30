import { deriveRoomManualCode } from '../../src/shared/utils/room-manual-code.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const eventMocks = vi.hoisted(() => ({
  emitStudentAbsent: vi.fn(),
  emitTeacherCheckedIn: vi.fn(),
  emitTeacherLate: vi.fn(),
  emitTeacherQrAlert: vi.fn(),
  emitTeacherQrInvalid: vi.fn(),
  emitTeacherCheckoutCompleted: vi.fn(),
}));

const schedulerMocks = vi.hoisted(() => ({
  scheduleQrMissingScanCheck: vi.fn(),
}));

vi.mock('../../src/modules/attendance/attendance.events.js', () => ({
  emitStudentAbsent: eventMocks.emitStudentAbsent,
  emitTeacherCheckedIn: eventMocks.emitTeacherCheckedIn,
  emitTeacherLate: eventMocks.emitTeacherLate,
  emitTeacherQrAlert: eventMocks.emitTeacherQrAlert,
  emitTeacherQrInvalid: eventMocks.emitTeacherQrInvalid,
  emitTeacherCheckoutCompleted: eventMocks.emitTeacherCheckoutCompleted,
}));

vi.mock('../../src/shared/queue/attendance-queue.js', () => ({
  scheduleQrMissingScanCheck: schedulerMocks.scheduleQrMissingScanCheck,
}));

import {
  AttendanceService,
  computeEffectiveCourseMinutes,
  isBeyondCourseTolerance,
} from '../../src/modules/attendance/attendance.service.js';

describe('isBeyondCourseTolerance', () => {
  const base = {
    slotStart: new Date('2026-04-14T07:30:00.000Z'),
    slotEnd: new Date('2026-04-14T09:00:00.000Z'),
    lateArrivalToleranceMinutes: 10,
    checkoutToleranceMinutes: 5,
  };
  const at = (time: string) => new Date(`2026-04-14T${time}:00.000Z`);

  it('retard exactement égal à la tolérance de retard → toléré', () => {
    expect(isBeyondCourseTolerance({ ...base, checkedInAt: at('07:40'), checkedOutAt: at('09:00') })).toBe(false);
  });

  it('retard au-delà de la tolérance de retard → heures courtes', () => {
    expect(isBeyondCourseTolerance({ ...base, checkedInAt: at('07:41'), checkedOutAt: at('09:00') })).toBe(true);
  });

  it('départ anticipé exactement égal à la tolérance check-out → toléré', () => {
    expect(isBeyondCourseTolerance({ ...base, checkedInAt: at('07:30'), checkedOutAt: at('08:55') })).toBe(false);
  });

  it('départ anticipé au-delà de la tolérance check-out → heures courtes', () => {
    expect(isBeyondCourseTolerance({ ...base, checkedInAt: at('07:30'), checkedOutAt: at('08:54') })).toBe(true);
  });

  it('les deux tolérances ne se cumulent pas : chacune est jugée séparément', () => {
    // 8 min de retard (≤ 10) et 4 min de départ anticipé (≤ 5) : 12 min manquent mais rien ne dépasse.
    expect(isBeyondCourseTolerance({ ...base, checkedInAt: at('07:38'), checkedOutAt: at('08:56') })).toBe(false);
  });
});

describe('computeEffectiveCourseMinutes', () => {
  const slotStart = new Date('2026-04-14T07:30:00.000Z');
  const slotEnd = new Date('2026-04-14T09:00:00.000Z');
  const at = (time: string) => new Date(`2026-04-14T${time}:00.000Z`);

  it('compte de l’arrivée à la sortie quand les deux sont dans le créneau', () => {
    expect(computeEffectiveCourseMinutes({ checkedInAt: at('08:00'), checkedOutAt: at('08:45'), slotStart, slotEnd })).toBe(45);
  });

  it('un retard à l’arrivée réduit le temps effectué', () => {
    expect(computeEffectiveCourseMinutes({ checkedInAt: at('08:17'), checkedOutAt: at('09:00'), slotStart, slotEnd })).toBe(43);
  });

  it('borne l’arrivée au début et la sortie à la fin du créneau', () => {
    expect(computeEffectiveCourseMinutes({ checkedInAt: at('07:00'), checkedOutAt: at('11:00'), slotStart, slotEnd })).toBe(90);
  });

  it('vaut 0 quand l’arrivée est après la fin du créneau', () => {
    expect(computeEffectiveCourseMinutes({ checkedInAt: at('09:10'), checkedOutAt: at('09:20'), slotStart, slotEnd })).toBe(0);
  });
});

const repository = {
  getTeacherLateToleranceMinutes: vi.fn(),
  findTeacherByUserId: vi.fn(),
  findScheduleContextForTeacher: vi.fn(),
  isScheduleHeldOn: vi.fn(),
  upsertCheckIn: vi.fn(),
  getSchoolFeatureFlags: vi.fn(),
  findRoomByToken: vi.fn(),
  listRoomTokens: vi.fn(),
  logQrInvalidAlert: vi.fn(),
  ensureAttendanceRecord: vi.fn(),
  recordQrScan: vi.fn(),
  incrementRoomQrScanCount: vi.fn(),
  getStartScanRoomToken: vi.fn(),
  listActiveAttendanceForTeacher: vi.fn(),
  listMissingQrScans: vi.fn(),
  markQrAlertSent: vi.fn(),
  listStudentsByClass: vi.fn(),
  bulkUpsertStudentAttendance: vi.fn(),
  listStudentAbsenceNotificationCandidates: vi.fn(),
  listAbsentStudentsForSchedule: vi.fn(),
  getTeacherAttendance: vi.fn(),
  checkOut: vi.fn(),
  listStudentRollCallForSchedule: vi.fn(),
  listTeacherCompliance: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  repository.getTeacherLateToleranceMinutes.mockResolvedValue(15);
  repository.isScheduleHeldOn.mockResolvedValue(true);
  repository.getSchoolFeatureFlags.mockResolvedValue({
    use_real_hours: false,
    geo_check_enabled: false,
  });
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('attendance.service', () => {
  it('getTeacherCompliance expose le nombre de cours et conserve les scores du repository', async () => {
    const row = (teacherId: string, totalScheduled: number, rate: number) => ({
      teacher_id: teacherId,
      teacher_name: teacherId,
      total_scheduled: totalScheduled,
      total_checkins: totalScheduled > 0 && rate === 100 ? 1 : 0,
      total_checkouts: totalScheduled > 0 && rate === 100 ? 1 : 0,
      compliance_rate: String(rate),
      scan_end_rate: String(rate),
      room_correct_rate: String(rate),
      rollcall_rate: String(rate),
      attendance_rate: String(rate),
    });
    repository.listTeacherCompliance.mockResolvedValue([
      row('sans-cours', 0, 100),
      row('complet', 1, 100),
      row('sans-pointage', 1, 0),
    ]);

    const result = await new AttendanceService(repository as never).getTeacherCompliance({ month: '2026-04' });

    expect(result.map(({ teacherId, totalScheduled, hasScheduledLessons, complianceRate, rank }) => ({
      teacherId, totalScheduled, hasScheduledLessons, complianceRate, rank,
    }))).toEqual([
      { teacherId: 'sans-cours', totalScheduled: 0, hasScheduledLessons: false, complianceRate: 100, rank: 1 },
      { teacherId: 'complet', totalScheduled: 1, hasScheduledLessons: true, complianceRate: 100, rank: 2 },
      { teacherId: 'sans-pointage', totalScheduled: 1, hasScheduledLessons: true, complianceRate: 0, rank: 3 },
    ]);
  });

  it('checkIn() en retard (>15min) émet teacher.late et programme le check QR manquant', async () => {
    vi.setSystemTime(new Date('2026-04-14T07:50:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      teacherName: 'Teacher 1',
      className: '3eme A',
      subject: 'Maths',
      plannedRoomId: 'room-1',
      plannedRoomName: 'A1',
      plannedRoomToken: 'expected-token',
      timeSlotId: 'slot-1',
      slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });
    repository.upsertCheckIn.mockResolvedValue({});

    const service = new AttendanceService(repository as never);
    const result = await service.checkIn(
      { scheduleId: 'schedule-1', date: '2026-04-14' },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    );

    expect(result).toMatchObject({
      status: 'late',
      lateMinutes: 20,
      checkedInAt: '2026-04-14T07:50:00.000Z',
    });
    expect(repository.upsertCheckIn).toHaveBeenCalledWith(
      expect.objectContaining({
        teacherId: 'teacher-1',
        scheduleId: 'schedule-1',
        date: '2026-04-14',
        status: 'late',
        lateMinutes: 20,
        checkedInAt: '2026-04-14T07:50:00.000Z',
      })
    );
    expect(eventMocks.emitTeacherLate).toHaveBeenCalledWith(
      expect.objectContaining({
        schemaName: 'school_sainte_marie',
        teacherId: 'teacher-1',
        scheduleId: 'schedule-1',
        date: '2026-04-14',
        checkedInVia: 'app',
        lateMinutes: 20,
      })
    );
    expect(eventMocks.emitTeacherCheckedIn).not.toHaveBeenCalled();
    expect(schedulerMocks.scheduleQrMissingScanCheck).toHaveBeenCalledWith({
      schemaName: 'school_sainte_marie',
      scheduleId: 'schedule-1',
      date: '2026-04-14',
      slotStartTimeUtc: '07:30:00',
    });
  });

  it('checkIn() à l’heure émet teacher.checked_in', async () => {
    vi.setSystemTime(new Date('2026-04-14T07:38:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      teacherName: 'Teacher 1',
      className: '3eme A',
      subject: 'Maths',
      plannedRoomId: 'room-1',
      plannedRoomName: 'A1',
      plannedRoomToken: 'expected-token',
      timeSlotId: 'slot-1',
      slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });
    repository.upsertCheckIn.mockResolvedValue({});

    const service = new AttendanceService(repository as never);
    const result = await service.checkIn(
      { scheduleId: 'schedule-1', date: '2026-04-14' },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    );

    expect(result).toMatchObject({
      status: 'present',
      lateMinutes: 8,
      checkedInAt: '2026-04-14T07:38:00.000Z',
    });
    expect(eventMocks.emitTeacherCheckedIn).toHaveBeenCalledWith(
      expect.objectContaining({
        schemaName: 'school_sainte_marie',
        teacherId: 'teacher-1',
        scheduleId: 'schedule-1',
        date: '2026-04-14',
        checkedInVia: 'app',
      })
    );
    expect(eventMocks.emitTeacherLate).not.toHaveBeenCalled();
  });

  it('qrScan() invalide (mismatch) enregistre roomMismatch=true, qrAlertSent=true et émet teacher.qr_alert', async () => {
    vi.setSystemTime(new Date('2026-04-14T07:35:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      teacherName: 'Teacher 1',
      className: '3eme A',
      subject: 'Maths',
      plannedRoomId: 'room-1',
      plannedRoomName: 'A1',
      plannedRoomToken: 'expected-token',
      timeSlotId: 'slot-1',
      slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });
    repository.findRoomByToken.mockResolvedValue({ id: 'room-2' });
    repository.ensureAttendanceRecord.mockResolvedValue(undefined);
    repository.recordQrScan.mockResolvedValue(undefined);

    const service = new AttendanceService(repository as never);
    const result = await service.qrScan(
      {
        qrToken: 'wrong-token',
        scanType: 'start',
        scheduleId: 'schedule-1',
        date: '2026-04-14',
      },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    );

    expect(result).toEqual({
      valid: false,
      roomMismatch: true,
      alertType: 'teacher_qr_mismatch',
    });
    expect(repository.recordQrScan).toHaveBeenCalledWith(
      expect.objectContaining({
        teacherId: 'teacher-1',
        scheduleId: 'schedule-1',
        date: '2026-04-14',
        scanType: 'start',
        scannedRoomId: 'room-2',
        roomMismatch: true,
        qrAlertSent: true,
      })
    );
    // Le scan compte pour le QR de la salle réellement scannée (pas celle de l'EDT).
    expect(repository.incrementRoomQrScanCount).toHaveBeenCalledTimes(1);
    expect(repository.incrementRoomQrScanCount).toHaveBeenCalledWith('room-2');
    expect(eventMocks.emitTeacherQrAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        schemaName: 'school_sainte_marie',
        teacherId: 'teacher-1',
        scheduleId: 'schedule-1',
        date: '2026-04-14',
        alertType: 'teacher_qr_mismatch',
        roomMismatch: true,
      })
    );
  });

  it('saisie manuelle : le code de secours (8 caractères) est converti en jeton et valide la salle prévue', async () => {
    const roomToken = 'a'.repeat(64);
    const printed = deriveRoomManualCode(roomToken);
    vi.setSystemTime(new Date('2026-04-14T07:35:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1', teacherId: 'teacher-1', teacherName: 'Teacher 1', className: '3eme A', subject: 'Maths',
      plannedRoomId: 'room-1', plannedRoomName: 'A1', plannedRoomToken: roomToken, timeSlotId: 'slot-1', slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00', slotEndTime: '09:00:00',
    });
    repository.listRoomTokens.mockResolvedValue([{ id: 'room-0', name: 'B2', qr_token: 'b'.repeat(64) }, { id: 'room-1', name: 'A1', qr_token: roomToken }]);
    repository.ensureAttendanceRecord.mockResolvedValue(undefined);
    repository.recordQrScan.mockResolvedValue(undefined);

    const service = new AttendanceService(repository as never);
    // Saisie en minuscules avec un tiret, comme un professeur la recopierait.
    const typed = `${printed.slice(0, 4)}-${printed.slice(4)}`.toLowerCase();
    const result = await service.qrScan(
      { qrToken: typed, scanType: 'start', scheduleId: 'schedule-1', date: '2026-04-14' },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    );

    expect(result).toMatchObject({ valid: true, roomMismatch: false });
    expect(repository.recordQrScan).toHaveBeenCalledWith(expect.objectContaining({ scannedRoomId: 'room-1', roomMismatch: false }));
    expect(repository.findRoomByToken).not.toHaveBeenCalled();
  });

  it('saisie manuelle : un code qui ne correspond à aucune salle est refusé', async () => {
    vi.setSystemTime(new Date('2026-04-14T07:35:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1', teacherId: 'teacher-1', teacherName: 'Teacher 1', className: '3eme A', subject: 'Maths',
      plannedRoomId: 'room-1', plannedRoomName: 'A1', plannedRoomToken: 'a'.repeat(64), timeSlotId: 'slot-1', slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00', slotEndTime: '09:00:00',
    });
    repository.listRoomTokens.mockResolvedValue([{ id: 'room-1', name: 'A1', qr_token: 'a'.repeat(64) }]);
    const service = new AttendanceService(repository as never);

    await expect(service.qrScan(
      { qrToken: deriveRoomManualCode('c'.repeat(64)), scanType: 'start', scheduleId: 'schedule-1', date: '2026-04-14' },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    )).rejects.toMatchObject({ code: 'QR_NOT_IN_SCHOOL' });
  });

  it('qrScan() scanType=end dans une salle ≠ EDT mais cohérente avec le début → accepté (room_scan_end_at posé)', async () => {
    // Régression : le scan de fin était bloqué (1) sur l'écart EDT, puis (2) sur la
    // fenêtre horaire. Un prof qui fait cours hors de la salle prévue mais scanne la
    // même salle au début et à la fin doit pouvoir clôturer - y compris APRÈS l'heure
    // de fin du créneau (cas normal : on scanne la fin une fois le cours terminé).
    // 09:20 > slotEnd 09:00 → hors fenêtre horaire, mais doit quand même être accepté.
    vi.setSystemTime(new Date('2026-04-14T09:20:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      teacherName: 'Teacher 1',
      className: '3eme A',
      subject: 'Maths',
      plannedRoomId: 'room-1',
      plannedRoomName: 'A1',
      plannedRoomToken: 'edt-room-token', // salle PRÉVUE dans l'EDT
      timeSlotId: 'slot-1',
      slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });
    // Le prof a fait cours dans la salle B (≠ EDT) : début scanné en 'actual-room-token'
    repository.findRoomByToken.mockResolvedValue({ id: 'room-2' });
    repository.getStartScanRoomToken.mockResolvedValue('actual-room-token');
    repository.ensureAttendanceRecord.mockResolvedValue(undefined);
    repository.recordQrScan.mockResolvedValue(undefined);

    const service = new AttendanceService(repository as never);
    const result = await service.qrScan(
      {
        qrToken: 'actual-room-token', // scan de fin = MÊME salle qu'au début
        scanType: 'end',
        scheduleId: 'schedule-1',
        date: '2026-04-14',
      },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    );

    // Cohérent début↔fin → pas de mismatch renvoyé au front
    expect(result.roomMismatch).toBe(false);
    // recordQrScan reçoit endScanMismatch=false → room_scan_end_at sera posé
    expect(repository.recordQrScan).toHaveBeenCalledWith(
      expect.objectContaining({
        scanType: 'end',
        endScanMismatch: false,
      })
    );
  });

  it('qrScan() scanType=end dans une salle DIFFÉRENTE du début → refusé (endScanMismatch=true)', async () => {
    vi.setSystemTime(new Date('2026-04-14T08:55:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      teacherName: 'Teacher 1',
      className: '3eme A',
      subject: 'Maths',
      plannedRoomId: 'room-1',
      plannedRoomName: 'A1',
      plannedRoomToken: 'edt-room-token',
      timeSlotId: 'slot-1',
      slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });
    repository.findRoomByToken.mockResolvedValue({ id: 'room-3' });
    repository.getStartScanRoomToken.mockResolvedValue('start-room-token');
    repository.ensureAttendanceRecord.mockResolvedValue(undefined);
    repository.recordQrScan.mockResolvedValue(undefined);

    const service = new AttendanceService(repository as never);
    const result = await service.qrScan(
      {
        qrToken: 'other-room-token', // ≠ salle scannée au début
        scanType: 'end',
        scheduleId: 'schedule-1',
        date: '2026-04-14',
      },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    );

    expect(result.roomMismatch).toBe(true);
    expect(repository.recordQrScan).toHaveBeenCalledWith(
      expect.objectContaining({ scanType: 'end', endScanMismatch: true })
    );
  });

  it('detectMissingQrScans() émet teacher_qr_missing_scan, marque qr_alert_sent et retourne le compteur', async () => {
    repository.listMissingQrScans.mockResolvedValue([
      { teacherId: 'teacher-1', scheduleId: 'schedule-1' },
      { teacherId: 'teacher-2', scheduleId: 'schedule-2' },
    ]);
    repository.markQrAlertSent.mockResolvedValue(undefined);

    const service = new AttendanceService(repository as never);
    const detected = await service.detectMissingQrScans({
      schemaName: 'school_sainte_marie',
      date: '2026-04-14',
    });

    expect(detected).toBe(2);
    expect(repository.listMissingQrScans).toHaveBeenCalledWith({ date: '2026-04-14' });
    expect(eventMocks.emitTeacherQrAlert).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        schemaName: 'school_sainte_marie',
        teacherId: 'teacher-1',
        scheduleId: 'schedule-1',
        date: '2026-04-14',
        alertType: 'teacher_qr_missing_scan',
        roomMismatch: false,
      })
    );
    expect(eventMocks.emitTeacherQrAlert).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        schemaName: 'school_sainte_marie',
        teacherId: 'teacher-2',
        scheduleId: 'schedule-2',
        date: '2026-04-14',
        alertType: 'teacher_qr_missing_scan',
        roomMismatch: false,
      })
    );
    expect(repository.markQrAlertSent).toHaveBeenCalledTimes(2);
    expect(repository.markQrAlertSent).toHaveBeenCalledWith({
      teacherId: 'teacher-1',
      scheduleId: 'schedule-1',
      date: '2026-04-14',
    });
    expect(repository.markQrAlertSent).toHaveBeenCalledWith({
      teacherId: 'teacher-2',
      scheduleId: 'schedule-2',
      date: '2026-04-14',
    });
  });

  it('submitStudentAttendance() émet student.absent uniquement pour les absences à notifier (sans queue)', async () => {
    // Temps fixé AVANT la fin du créneau 09:00 + 15 min → pas de ROLLCALL_WINDOW_CLOSED.
    // Les notifications restent différées à 09:20 (fin + 20 min).
    vi.setSystemTime(new Date('2026-04-14T08:30:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      teacherName: 'Teacher 1',
      classId: 'class-1',
      className: '3eme A',
      subject: 'Maths',
      plannedRoomId: 'room-1',
      plannedRoomName: 'A1',
      plannedRoomToken: 'expected-token',
      timeSlotId: 'slot-1',
      slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });
    repository.listStudentsByClass.mockResolvedValue([
      { id: 'student-1' },
      { id: 'student-2' },
      { id: 'student-3' },
    ]);
    repository.bulkUpsertStudentAttendance.mockResolvedValue({ upsertedCount: 3 });
    repository.listStudentAbsenceNotificationCandidates.mockResolvedValue([
      {
        tenantId: 'tenant-1',
        studentId: 'student-1',
        studentFirstName: 'Awa',
        parentPhone: '2250700000001',
        subject: 'Maths',
        schoolPhone: '2250700000099',
      },
    ]);

    const service = new AttendanceService(repository as never);
    const result = await service.submitStudentAttendance(
      {
        scheduleId: 'schedule-1',
        date: '2026-04-14',
        absentStudentIds: ['student-1', 'student-2'],
      },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    );

    expect(result).toMatchObject({ upsertedCount: 3, isLocked: false });
    expect(result.notifSendAfter).toBe(new Date('2026-04-14T09:20:00.000Z').getTime());
    expect(repository.bulkUpsertStudentAttendance).toHaveBeenCalledWith({
      scheduleId: 'schedule-1',
      date: '2026-04-14',
      absentStudentIds: ['student-1', 'student-2'],
      markedByUserId: 'user-1',
      allStudentIds: ['student-1', 'student-2', 'student-3'],
    });
    expect(repository.listStudentAbsenceNotificationCandidates).toHaveBeenCalledWith({
      schemaName: 'school_sainte_marie',
      scheduleId: 'schedule-1',
      date: '2026-04-14',
      absentStudentIds: ['student-1', 'student-2'],
    });
    // Sans queue → émission immédiate
    expect(eventMocks.emitStudentAbsent).toHaveBeenCalledTimes(1);
    expect(eventMocks.emitStudentAbsent).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      schemaName: 'school_sainte_marie',
      studentId: 'student-1',
      scheduleId: 'schedule-1',
      studentFirstName: 'Awa',
      parentPhone: '2250700000001',
      subject: 'Maths',
      date: '2026-04-14',
      schoolPhone: '2250700000099',
    });
  });

  it('refuse une absence demandée pour un élève sans inscription confirmée dans la classe', async () => {
    vi.setSystemTime(new Date('2026-04-14T08:30:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1', classId: 'class-1', slotEndTime: '09:00:00', subject: 'Maths',
    });
    repository.listStudentsByClass.mockResolvedValue([{ id: 'confirmed-student' }]);
    const service = new AttendanceService(repository as never);
    await expect(service.submitStudentAttendance({
      scheduleId: 'schedule-1', date: '2026-04-14', absentStudentIds: ['pending-student'],
    }, { schemaName: 'school_sainte_marie', userId: 'user-1' }))
      .rejects.toMatchObject({ code: 'STUDENT_CLASS_MISMATCH', statusCode: 400 });
    expect(repository.bulkUpsertStudentAttendance).not.toHaveBeenCalled();
  });

  // Décision Serge (Q-T10-2) : appel au plus tard 15 min après la fin du cours (09:00 → 09:15).
  describe('fenêtre d\'appel de 15 min après la fin du cours', () => {
    const arrange = (now: string) => {
      vi.setSystemTime(new Date(now));
      repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
      repository.findScheduleContextForTeacher.mockResolvedValue({
        scheduleId: 'schedule-1', teacherId: 'teacher-1', teacherName: 'Teacher 1', classId: 'class-1',
        className: '3eme A', subject: 'Maths', plannedRoomId: 'room-1', plannedRoomName: 'A1',
        plannedRoomToken: 'expected-token', timeSlotId: 'slot-1', slotLabel: '07h30-09h00',
        slotStartTime: '07:30:00', slotEndTime: '09:00:00',
      });
      repository.listStudentsByClass.mockResolvedValue([{ id: 'student-1' }]);
      repository.bulkUpsertStudentAttendance.mockResolvedValue({ upsertedCount: 1 });
      repository.listStudentAbsenceNotificationCandidates.mockResolvedValue([]);
      return new AttendanceService(repository as never);
    };
    const context = { schemaName: 'school_sainte_marie', userId: 'user-1' };

    it('accepte un appel en ligne 14 min après la fin', async () => {
      const service = arrange('2026-04-14T09:14:00.000Z');
      await expect(service.submitStudentAttendance({ scheduleId: 'schedule-1', date: '2026-04-14', absentStudentIds: [] }, context))
        .resolves.toMatchObject({ upsertedCount: 1 });
    });

    it('refuse un appel en ligne 16 min après la fin : il est considéré comme non fait', async () => {
      const service = arrange('2026-04-14T09:16:00.000Z');
      await expect(service.submitStudentAttendance({ scheduleId: 'schedule-1', date: '2026-04-14', absentStudentIds: [] }, context))
        .rejects.toMatchObject({ code: 'ROLLCALL_WINDOW_CLOSED', statusCode: 409 });
      expect(repository.bulkUpsertStudentAttendance).not.toHaveBeenCalled();
    });

    it('accepte un appel fait hors ligne à temps (09:10) et synchronisé à 11:00', async () => {
      const service = arrange('2026-04-14T11:00:00.000Z');
      await expect(service.submitStudentAttendance(
        { scheduleId: 'schedule-1', date: '2026-04-14', absentStudentIds: [], clientTimestamp: '2026-04-14T09:10:00.000Z' }, context
      )).resolves.toMatchObject({ upsertedCount: 1 });
    });

    it('refuse un appel hors ligne fait trop tard (09:20), même synchronisé aussitôt', async () => {
      const service = arrange('2026-04-14T09:21:00.000Z');
      await expect(service.submitStudentAttendance(
        { scheduleId: 'schedule-1', date: '2026-04-14', absentStudentIds: [], clientTimestamp: '2026-04-14T09:20:00.000Z' }, context
      )).rejects.toMatchObject({ code: 'ROLLCALL_WINDOW_CLOSED' });
    });
  });

  it('submitStudentAttendance() lève ROLLCALL_WINDOW_CLOSED si délai dépassé', async () => {
    // Temps fixé une semaine après le cours : bien au-delà des 15 min (Q-T10-2).
    vi.setSystemTime(new Date('2026-04-21T09:01:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      teacherName: 'Teacher 1',
      classId: 'class-1',
      className: '3eme A',
      subject: 'Maths',
      plannedRoomId: 'room-1',
      plannedRoomName: 'A1',
      plannedRoomToken: 'expected-token',
      timeSlotId: 'slot-1',
      slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });

    const service = new AttendanceService(repository as never);
    await expect(
      service.submitStudentAttendance(
        { scheduleId: 'schedule-1', date: '2026-04-14', absentStudentIds: [] },
        { schemaName: 'school_sainte_marie', userId: 'user-1' }
      )
    ).rejects.toMatchObject({ code: 'ROLLCALL_WINDOW_CLOSED', statusCode: 409 });
    expect(repository.bulkUpsertStudentAttendance).not.toHaveBeenCalled();
    expect(eventMocks.emitStudentAbsent).not.toHaveBeenCalled();
  });

  it('submitStudentAttendance() accepte une sync offline tardive si client_timestamp est dans la fenêtre', async () => {
    vi.setSystemTime(new Date('2026-04-14T10:30:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      teacherName: 'Teacher 1',
      classId: 'class-1',
      className: '3eme A',
      subject: 'Maths',
      plannedRoomId: 'room-1',
      plannedRoomName: 'A1',
      plannedRoomToken: 'expected-token',
      timeSlotId: 'slot-1',
      slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });
    repository.listStudentsByClass.mockResolvedValue([{ id: 'student-1' }]);
    repository.bulkUpsertStudentAttendance.mockResolvedValue({ upsertedCount: 1 });
    repository.listStudentAbsenceNotificationCandidates.mockResolvedValue([]);

    const service = new AttendanceService(repository as never);
    await expect(
      service.submitStudentAttendance(
        {
          scheduleId: 'schedule-1',
          date: '2026-04-14',
          absentStudentIds: [],
          clientTimestamp: '2026-04-14T09:10:00.000Z',
        },
        { schemaName: 'school_sainte_marie', userId: 'user-1' }
      )
    ).resolves.toMatchObject({ upsertedCount: 1, isLocked: false });
    expect(repository.bulkUpsertStudentAttendance).toHaveBeenCalled();
  });

  it('submitStudentAttendance() avec queue : enfile un job différé pour chaque absent candidat', async () => {
    vi.setSystemTime(new Date('2026-04-14T08:30:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      teacherName: 'Teacher 1',
      classId: 'class-1',
      className: '3eme A',
      subject: 'Maths',
      plannedRoomId: 'room-1',
      plannedRoomName: 'A1',
      plannedRoomToken: 'expected-token',
      timeSlotId: 'slot-1',
      slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });
    repository.listStudentsByClass.mockResolvedValue([
      { id: 'student-1' },
      { id: 'student-2' },
    ]);
    repository.bulkUpsertStudentAttendance.mockResolvedValue({ upsertedCount: 2 });
    repository.listStudentAbsenceNotificationCandidates.mockResolvedValue([
      {
        tenantId: 'tenant-1',
        studentId: 'student-1',
        studentFirstName: 'Awa',
        parentPhone: '2250700000001',
        parentEmail: null,
        subject: 'Maths',
        schoolPhone: '2250700000099',
      },
    ]);

    const notifQueue = {
      remove: vi.fn().mockResolvedValue(undefined),
      add: vi.fn().mockResolvedValue(undefined),
    };

    const service = new AttendanceService(repository as never, notifQueue as never);
    const result = await service.submitStudentAttendance(
      {
        scheduleId: 'schedule-1',
        date: '2026-04-14',
        absentStudentIds: ['student-1'],
      },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    );

    expect(result).toMatchObject({ upsertedCount: 2, isLocked: false });
    // Pas d'émission directe - tout passe par la queue
    expect(eventMocks.emitStudentAbsent).not.toHaveBeenCalled();
    // Le job différé est ajouté pour l'absent candidat
    expect(notifQueue.add).toHaveBeenCalledWith(
      'deferred-student-absent',
      expect.objectContaining({
        type: 'deferred-student-absent',
        schemaName: 'school_sainte_marie',
        studentId: 'student-1',
        scheduleId: 'schedule-1',
      }),
      expect.objectContaining({
        jobId: expect.stringContaining('deferred-absent__school_sainte_marie__schedule-1__student-1'),
        delay: new Date('2026-04-14T09:20:00.000Z').getTime() - Date.now(),
      })
    );
    // Annulation du job du présent (student-2)
    expect(notifQueue.remove).toHaveBeenCalledWith(
      expect.stringContaining('student-2')
    );
  });

  it('qrScan() scanType=end avec queue : changeDelay(0) pour chaque job absent', async () => {
    vi.setSystemTime(new Date('2026-04-14T09:05:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      teacherName: 'Teacher 1',
      className: '3eme A',
      subject: 'Maths',
      plannedRoomId: 'room-1',
      plannedRoomName: 'A1',
      plannedRoomToken: 'correct-token',
      timeSlotId: 'slot-1',
      slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });
    repository.findRoomByToken.mockResolvedValue({ id: 'room-1' });
    repository.ensureAttendanceRecord.mockResolvedValue(undefined);
    repository.recordQrScan.mockResolvedValue(undefined);
    repository.getStartScanRoomToken.mockResolvedValue(null); // pas de scan de début → validation dégradée
    repository.listAbsentStudentsForSchedule.mockResolvedValue(['student-1', 'student-2']);

    const mockJob = { changeDelay: vi.fn().mockResolvedValue(undefined) };
    const notifQueue = {
      getJob: vi.fn().mockResolvedValue(mockJob),
    };

    const service = new AttendanceService(repository as never, notifQueue as never);
    await service.qrScan(
      {
        qrToken: 'correct-token',
        scanType: 'end',
        scheduleId: 'schedule-1',
        date: '2026-04-14',
      },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    );

    expect(repository.listAbsentStudentsForSchedule).toHaveBeenCalledWith({
      scheduleId: 'schedule-1',
      date: '2026-04-14',
    });
    expect(notifQueue.getJob).toHaveBeenCalledTimes(2);
    expect(mockJob.changeDelay).toHaveBeenCalledTimes(2);
    expect(mockJob.changeDelay).toHaveBeenCalledWith(0);
  });

  it('checkOut() scanné bien après la fin du créneau → actualMinutes borné à slotEnd (pas de sur-paie)', async () => {
    // Créneau 07:30→09:00 (90 min). Check-in à l'heure, scan de fin à 11:00 (2h
    // après la fin). actual_minutes alimente la paie (use_real_hours) : il doit
    // valoir 90 min (07:30→09:00), PAS 210 min (07:30→11:00).
    vi.setSystemTime(new Date('2026-04-14T11:00:00.000Z'));
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      teacherName: 'Teacher 1',
      className: '3eme A',
      subject: 'Maths',
      plannedRoomId: 'room-1',
      plannedRoomName: 'A1',
      plannedRoomToken: 'token',
      timeSlotId: 'slot-1',
      slotLabel: '07h30-09h00',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });
    repository.getTeacherAttendance.mockResolvedValue({
      checked_in_at: '2026-04-14T07:30:00.000Z',
      checked_out_at: null,
      room_scan_end_at: '2026-04-14T09:00:00.000Z',
    });
    repository.getSchoolFeatureFlags.mockResolvedValue({
      use_real_hours: true,
      geo_check_enabled: false,
      require_end_scan: false,
      checkout_tolerance_minutes: 5,
    });
    repository.checkOut.mockResolvedValue(undefined);

    const service = new AttendanceService(repository as never);
    const result = await service.checkOut(
      { scheduleId: 'schedule-1', date: '2026-04-14' },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    );

    // 90 min = durée du créneau, pas 210 min (07:30 → 11:00)
    expect(result.actualMinutes).toBe(90);
    expect(repository.checkOut).toHaveBeenCalledWith(
      expect.objectContaining({ actualMinutes: 90 })
    );
  });

  describe('heures courtes au check-out (heures réelles actives)', () => {
    // Créneau 07:30→09:00 (90 min), tolérance 5 min : en dessous de 85 min → à valider.
    const runCheckOut = async (checkedInAt: string, checkedOutAt: string) => {
      vi.setSystemTime(new Date(checkedOutAt));
      repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
      repository.findScheduleContextForTeacher.mockResolvedValue({
        scheduleId: 'schedule-1',
        teacherId: 'teacher-1',
        plannedRoomToken: 'token',
        slotStartTime: '07:30:00',
        slotEndTime: '09:00:00',
      });
      repository.getTeacherAttendance.mockResolvedValue({
        checked_in_at: checkedInAt,
        checked_out_at: null,
        room_scan_end_at: checkedOutAt,
      });
      repository.getSchoolFeatureFlags.mockResolvedValue({
        use_real_hours: true,
        geo_check_enabled: false,
        require_end_scan: false,
        checkout_tolerance_minutes: 5,
        late_arrival_tolerance_minutes: 5,
      });
      repository.checkOut.mockResolvedValue(undefined);

      const service = new AttendanceService(repository as never);
      await service.checkOut(
        { scheduleId: 'schedule-1', date: '2026-04-14' },
        { schemaName: 'school_sainte_marie', userId: 'user-1' }
      );
      return repository.checkOut.mock.calls[0]?.[0];
    };

    it('arrivée en retard et sortie à l’heure → heures courtes à valider, rien de payé d’office', async () => {
      // Arrivé à 08:17, sorti à 09:10 : 43 min effectuées sur 90.
      const persisted = await runCheckOut('2026-04-14T08:17:00.000Z', '2026-04-14T09:10:00.000Z');
      expect(persisted).toMatchObject({
        actualMinutes: 43,
        validationStatus: 'pending',
        validatedHours: null,
      });
    });

    it('départ anticipé → heures courtes à valider', async () => {
      const persisted = await runCheckOut('2026-04-14T07:30:00.000Z', '2026-04-14T08:30:00.000Z');
      expect(persisted).toMatchObject({ actualMinutes: 60, validationStatus: 'pending', validatedHours: null });
    });

    it('retard dans la tolérance de retard (5 min) → cours comptabilisé en heures pleines', async () => {
      const persisted = await runCheckOut('2026-04-14T07:35:00.000Z', '2026-04-14T09:00:00.000Z');
      expect(persisted).toMatchObject({ actualMinutes: 85, validationStatus: 'not_required', validatedHours: 1.5 });
    });

    it('arrivée en avance : le temps avant le créneau ne compense pas un départ anticipé', async () => {
      // Arrivé à 07:00 (30 min avant), parti à 08:30 : 60 min dans le créneau.
      const persisted = await runCheckOut('2026-04-14T07:00:00.000Z', '2026-04-14T08:30:00.000Z');
      expect(persisted).toMatchObject({ actualMinutes: 60, validationStatus: 'pending', validatedHours: null });
    });
  });

  it('getStudentRollCall() retourne les statuts élèves pour pré-remplir l\'appel rouvert', async () => {
    repository.findTeacherByUserId.mockResolvedValue({ id: 'teacher-1' });
    repository.findScheduleContextForTeacher.mockResolvedValue({
      scheduleId: 'schedule-1',
      teacherId: 'teacher-1',
      classId: 'class-1',
      slotStartTime: '07:30:00',
      slotEndTime: '09:00:00',
    });
    repository.listStudentRollCallForSchedule.mockResolvedValue([
      { student_id: 'stu-1', status: 'absent' },
      { student_id: 'stu-2', status: 'present' },
      { student_id: 'stu-3', status: 'unmarked' },
    ]);

    const service = new AttendanceService(repository as never);
    const result = await service.getStudentRollCall(
      { scheduleId: 'schedule-1', date: '2026-04-14' },
      { schemaName: 'school_sainte_marie', userId: 'user-1' }
    );

    expect(result).toHaveLength(3);
    expect(result.find((r) => r.student_id === 'stu-1')?.status).toBe('absent');
    // scoping prof : la classe vient du schedule résolu pour CE prof
    expect(repository.listStudentRollCallForSchedule).toHaveBeenCalledWith({
      classId: 'class-1',
      scheduleId: 'schedule-1',
      date: '2026-04-14',
    });
  });
});
