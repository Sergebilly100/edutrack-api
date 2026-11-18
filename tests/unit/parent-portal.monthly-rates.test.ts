import { afterEach, describe, expect, it, vi } from 'vitest';

import { ParentPortalService } from '../../src/modules/parent-portal/parent-portal.service.js';

const context = { parentId: 'parent-id', allowedStudentIds: ['student-id'] };

describe('taux du mois côté parent', () => {
  afterEach(() => vi.useRealTimers());

  const statsFor = async (
    breakdown: { present: number; absent: number; excused: number },
    schoolYearStart: string | null = '2026-09-01'
  ) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-05T12:00:00.000Z'));
    const repository = {
      parentCanAccessStudent: vi.fn().mockResolvedValue(true),
      getStudentSchoolYearStart: vi.fn().mockResolvedValue(schoolYearStart),
      countAbsencesForStudentInRange: vi.fn().mockResolvedValue(breakdown.absent),
      countAttendanceBreakdownForStudentMonth: vi.fn().mockResolvedValue(breakdown),
    };
    const service = new ParentPortalService(repository as never);
    const stats = await service.getStudentStats({ studentId: 'student-id' }, context);
    return { stats, repository };
  };

  it('interroge le premier et le dernier jour inclus du mois', async () => {
    const { repository } = await statsFor({ present: 2, absent: 1, excused: 1 });
    expect(repository.countAttendanceBreakdownForStudentMonth).toHaveBeenCalledWith({
      studentId: 'student-id', monthStart: '2026-10-01', monthEnd: '2026-10-31',
    });
  });

  it('calcule sur les seuls appels faits ; une absence justifiée est une absence, pas une présence', async () => {
    const { stats } = await statsFor({ present: 2, absent: 1, excused: 1 });
    expect(stats).toMatchObject({
      absences_this_month: 1,
      excused_this_month: 1,
      recorded_sessions_month: 4,
      attendance_rate_month: 50,
      absence_rate_month: 50,
    });
  });

  it('total de l’année : de la rentrée de l’élève à aujourd’hui, pas du 1er janvier', async () => {
    const { stats, repository } = await statsFor({ present: 0, absent: 2, excused: 0 });
    expect(repository.countAbsencesForStudentInRange).toHaveBeenCalledWith({
      studentId: 'student-id', from: '2026-09-01', to: '2026-10-05',
    });
    expect(stats.total_absences_year).toBe(2);
  });

  it('sans année scolaire connue : total de l’année à 0, sans requête sur une période inventée', async () => {
    const { stats, repository } = await statsFor({ present: 0, absent: 2, excused: 0 }, null);
    expect(repository.countAbsencesForStudentInRange).toHaveBeenCalledTimes(2);
    expect(stats.total_absences_year).toBe(0);
  });

  it('sans appel ce mois : aucun taux inventé (ni 0 % ni 100 %)', async () => {
    const { stats } = await statsFor({ present: 0, absent: 0, excused: 0 });
    expect(stats).toMatchObject({ attendance_rate_month: null, absence_rate_month: null, recorded_sessions_month: 0 });
  });
});
