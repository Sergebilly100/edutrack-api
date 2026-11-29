import type { TenantDb } from '../../shared/database/db.js';
import { buildDashboardRepository } from './dashboard.repository.js';
import type { DashboardStats } from './dashboard.types.js';
import { buildProgression, type ProgressionOverview } from './dashboard.progression.js';
import { cacheGet, cacheSet } from '../../shared/cache/redis-cache.js';

export function buildDashboardService(db: TenantDb) {
  const repository = buildDashboardRepository(db);

  /**
   * Récupère toutes les stats dashboard pour une date et un mois donnés
   */
  async function getStats(date: string, month: string): Promise<DashboardStats> {
    const [teacherAttendance, studentAttendance, salaries, subscriptions] = await Promise.all([
      repository.getTeacherAttendanceForDay(date),
      repository.getStudentAttendanceForDay(date),
      repository.getSalaryStatsForMonth(month, date),
      repository.getSubscriptionStatsForMonth(month),
    ]);

    return {
      teacherAttendance,
      studentAttendance,
      salaries,
      subscriptions,
    };
  }

  async function getPilotageOverview(schoolYearId?: string, gradingPeriodId?: string) {
    return repository.getPilotageOverview(schoolYearId, gradingPeriodId);
  }

  /** Carte « Progression pédagogique » : agrégats par niveau, cache court (60 s) par école et période. */
  async function getProgression(schemaName: string, schoolYearId?: string, gradingPeriodId?: string, now = new Date()): Promise<ProgressionOverview> {
    const cacheKey = `dashboard:progression:${schemaName}:${schoolYearId ?? 'active'}:${gradingPeriodId ?? 'current'}`;
    const hit = await cacheGet<ProgressionOverview>(cacheKey).catch(() => undefined);
    if (hit) return hit;
    const current = await repository.getAcademicLevels(schoolYearId, gradingPeriodId);
    const periodId = current[0]?.selected_period_id ?? gradingPeriodId ?? null;
    const period = periodId ? await repository.findPeriodContext(periodId) : null;
    const [previous, lessonLog] = await Promise.all([
      period?.previous_id ? repository.getAcademicLevels(period.school_year_id, period.previous_id) : Promise.resolve([]),
      period ? repository.getLessonLogByLevel(period.school_year_id, period.id, now) : Promise.resolve([]),
    ]);
    const result = buildProgression({
      period: period ? { id: period.id, label: period.label } : null,
      previousPeriod: period?.previous_id ? { id: period.previous_id, label: period.previous_label ?? '' } : null,
      current, previous, lessonLog,
    });
    await cacheSet(cacheKey, result, 60).catch(() => undefined);
    return result;
  }

  return {
    getStats,
    getPilotageOverview,
    getProgression,
  };
}

export type DashboardService = ReturnType<typeof buildDashboardService>;
