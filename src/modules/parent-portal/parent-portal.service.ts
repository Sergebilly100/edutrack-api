import argon2 from 'argon2';
import { resolveScheduleSubjectDisplay } from '../../shared/utils/schedule-subject-display.js';
import { resolveParentAlertsSubscriptionStatus } from '../../shared/utils/parent-alerts.js';
import { todayInBusinessTimezone } from '../../shared/utils/business-time.js';
import {
  computeStudentPresenceRates,
  resolveStudentCourseStatus,
  type TeacherCourseStatus,
} from '../../shared/attendance/student-presence.js';

import { retainedScore } from '../../shared/utils/grade-adjustment.js';
import { ParentPortalRepository, type ChildSubscriptionRow, type ParentGradeAdjustmentRow } from './parent-portal.repository.js';
import type { TenantDb } from './parent-portal.repository.js';
import type {
  ParentGradeEvaluation,
  ParentGradeSubject,
  ParentNotification,
  ParentNotificationType,
  ParentStudentSummary,
  ParentSubscriptionStatus,
} from './parent-portal.types.js';

const PARENT_FEED_NOTIFICATION_TYPES: ReadonlySet<string> = new Set([
  'evaluation.planifiee', 'notes.disponibles', 'cahier.publie', 'daily_summary',
]);

/**
 * Bonus / malus d'un élève rangés sous leur matière. Un bonus rattaché à un devoir n'apparaît que si
 * ce devoir est visible du parent, et la note retenue du devoir est alors indiquée.
 */
export const attachGradeAdjustments = (
  subjects: ParentGradeSubject[],
  rows: ParentGradeAdjustmentRow[],
): void => {
  const subjectsById = new Map(subjects.map((subject) => [subject.id, subject]));
  for (const row of rows) {
    const subject = subjectsById.get(row.subjectId);
    if (!subject) continue;
    const status = row.appliesTo === 'average' ? 'average' : row.evaluationId ? 'applied' : 'pending';
    if (status === 'applied' && !subject.evaluations.some((evaluation) => evaluation.id === row.evaluationId)) continue;
    subject.adjustments.push({
      id: row.id,
      date: row.date,
      points: row.points,
      reason: row.reason,
      status,
      evaluationId: row.evaluationId,
    });
  }
  for (const subject of subjects) {
    for (const evaluation of subject.evaluations) {
      const points = subject.adjustments
        .filter((adjustment) => adjustment.status === 'applied' && adjustment.evaluationId === evaluation.id)
        .map((adjustment) => adjustment.points);
      if (points.length > 0) evaluation.retainedScore = retainedScore(evaluation.score, evaluation.maxScore, points);
    }
  }
};

type ServiceContext = {
  parentId: string;
  allowedStudentIds: string[];
};

export class ParentPortalError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'ParentPortalError';
  }
}

const parseWeek = (week: string): { weekStart: string; weekEnd: string; weekLabel: string } => {
  const match = week.match(/^(\d{4})-W(\d{2})$/);
  if (!match) {
    throw new ParentPortalError('Format de semaine invalide.', 400, 'BAD_REQUEST');
  }

  const year = Number(match[1]);
  const weekNumber = Number(match[2]);
  const january4 = new Date(Date.UTC(year, 0, 4));
  const january4Day = january4.getUTCDay() || 7;
  const mondayWeek1 = new Date(january4);
  mondayWeek1.setUTCDate(january4.getUTCDate() - (january4Day - 1));

  const weekStartDate = new Date(mondayWeek1);
  weekStartDate.setUTCDate(mondayWeek1.getUTCDate() + (weekNumber - 1) * 7);
  const weekEndDate = new Date(weekStartDate);
  weekEndDate.setUTCDate(weekStartDate.getUTCDate() + 6);

  return {
    weekStart: weekStartDate.toISOString().slice(0, 10),
    weekEnd: weekEndDate.toISOString().slice(0, 10),
    weekLabel: week,
  };
};

const monthBounds = (month: string): { monthStart: string; monthEnd: string } => {
  const [yearText, monthText] = month.split('-');
  const year = Number(yearText);
  const monthNumber = Number(monthText);
  const monthStart = `${month}-01`;
  const monthEnd = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  return { monthStart, monthEnd };
};

const toIsoDate = (date: Date): string => date.toISOString().slice(0, 10);

const toDateWithTime = (date: string, time: string): Date => new Date(`${date}T${time}.000Z`);

export class ParentPortalService {
  constructor(private readonly repository: ParentPortalRepository) {}

  async getSchoolConfig(): Promise<{ activeSchoolYear: string | null }> {
    // Finance endpoints require the tenant year's UUID, not the public display label.
    return { activeSchoolYear: await this.repository.getActiveSchoolYearId() };
  }

  private async assertStudentAccess(studentId: string, context: ServiceContext): Promise<void> {
    if (
      !context.allowedStudentIds.includes(studentId) ||
      !(await this.repository.parentCanAccessStudent(context.parentId, studentId))
    ) {
      throw new ParentPortalError('Accès à cet élève refusé.', 403, 'STUDENT_ACCESS_DENIED');
    }
  }

  async loginParent(input: {
    phone: string;
    password: string;
  }): Promise<{ parentId: string; phone: string; full_name: string; email: string | null; studentIds: string[]; mustChangePassword: boolean }> {
    const parent = await this.repository.findParentByPhone(input.phone);
    if (!parent || !parent.is_active) {
      throw new ParentPortalError('Identifiant ou mot de passe incorrect.', 401, 'UNAUTHORIZED');
    }

    const isValid = await argon2.verify(parent.password_hash, input.password);
    if (!isValid) {
      throw new ParentPortalError('Identifiant ou mot de passe incorrect.', 401, 'UNAUTHORIZED');
    }

    const studentIds = await this.repository.listLinkedStudentIds(parent.id);
    if (studentIds.length === 0) {
      throw new ParentPortalError(
        "Accès au portail parent non autorisé. Contactez l'établissement.",
        403,
        'PARENT_PORTAL_ACCESS_DENIED'
      );
    }

    await this.repository.updateParentLastLogin(parent.id);
    return {
      parentId: parent.id,
      phone: parent.phone,
      full_name: parent.full_name,
      email: parent.email,
      studentIds,
      mustChangePassword: parent.must_change_password,
    };
  }

  async restoreSessionByParentId(input: {
    parentId: string;
  }): Promise<{ parentId: string; phone: string; studentIds: string[]; mustChangePassword: boolean }> {
    const parent = await this.repository.findParentById(input.parentId);
    if (!parent || !parent.is_active) {
      throw new ParentPortalError('Identifiant ou mot de passe incorrect.', 401, 'UNAUTHORIZED');
    }

    const studentIds = await this.repository.listLinkedStudentIds(parent.id);
    if (studentIds.length === 0) {
      throw new ParentPortalError(
        "Accès au portail parent non autorisé. Contactez l'établissement.",
        403,
        'PARENT_PORTAL_ACCESS_DENIED'
      );
    }

    return {
      parentId: parent.id,
      phone: parent.phone,
      studentIds,
      mustChangePassword: parent.must_change_password,
    };
  }

  async listStudents(context: ServiceContext): Promise<ParentStudentSummary[]> {
    const allowed = new Set(context.allowedStudentIds);
    return (await this.repository.listStudentsByParent(context.parentId)).filter((student) =>
      allowed.has(student.id)
    );
  }

  async listNotifications(input: { limit: number }, context: ServiceContext): Promise<{
    notifications: ParentNotification[];
    unreadCount: number;
  }> {
    const [rows, unreadCount] = await Promise.all([
      this.repository.listNotifications(context.parentId, input.limit),
      this.repository.countUnreadNotifications(context.parentId),
    ]);
    const notifications = rows.map((row) => {
      const metadata = row.metadata && typeof row.metadata === 'object'
        ? row.metadata as Record<string, unknown>
        : {};
      const isFeed = metadata.kind === 'parent_feed';
      const feedType = isFeed && typeof metadata.feedType === 'string' && PARENT_FEED_NOTIFICATION_TYPES.has(metadata.feedType)
        ? metadata.feedType as ParentNotificationType
        : 'payment_reminder';
      return {
        id: row.id,
        type: feedType,
        message: row.message,
        body: isFeed && typeof metadata.body === 'string' ? metadata.body : null,
        link: isFeed && typeof metadata.link === 'string' ? metadata.link : null,
        createdAt: row.created_at,
        readAt: typeof metadata.read_at === 'string' ? metadata.read_at : null,
        studentId: typeof metadata.studentId === 'string' ? metadata.studentId : null,
        studentName: typeof metadata.studentName === 'string'
          ? metadata.studentName
          : typeof metadata.studentFirstName === 'string' ? metadata.studentFirstName : null,
      };
    });
    return {
      notifications,
      unreadCount,
    };
  }

  async markNotificationRead(notificationId: string, context: ServiceContext): Promise<void> {
    if (!(await this.repository.findNotification(notificationId, context.parentId))) {
      throw new ParentPortalError('Notification introuvable', 404, 'NOTIFICATION_NOT_FOUND');
    }
    await this.repository.markNotificationRead(notificationId);
  }

  markAllNotificationsRead(context: ServiceContext): Promise<void> {
    return this.repository.markAllNotificationsRead(context.parentId);
  }

  async getStudentSchedule(input: { studentId: string; week: string }, context: ServiceContext) {
    await this.assertStudentAccess(input.studentId, context);

    const classId = await this.repository.getStudentClassId(input.studentId);
    if (!classId) {
      throw new ParentPortalError('Élève introuvable.', 404, 'STUDENT_NOT_FOUND');
    }

    const { weekStart, weekEnd, weekLabel } = parseWeek(input.week);
    const [schedules, attendances, teacherStatuses] = await Promise.all([
      this.repository.listWeekSchedulesForClass({ classId, weekStart, weekEnd }),
      this.repository.listAttendancesForStudentInRange({ studentId: input.studentId, from: weekStart, to: weekEnd }),
      this.repository.listTeacherStatusesForClassInRange({ classId, from: weekStart, to: weekEnd }),
    ]);

    const attendanceMap = new Map(attendances.map((row) => [`${row.schedule_id}:${row.date}`, row.status]));
    const teacherStatusMap = new Map<string, TeacherCourseStatus[]>();
    for (const row of teacherStatuses) {
      const key = `${row.schedule_id}:${row.date}`;
      teacherStatusMap.set(key, [...(teacherStatusMap.get(key) ?? []), row.status]);
    }

    const now = new Date();
    const days = Array.from({ length: 7 }).map((_, index) => {
      const date = new Date(`${weekStart}T00:00:00.000Z`);
      date.setUTCDate(date.getUTCDate() + index);
      const iso = toIsoDate(date);

      const daySlots = schedules
        .filter((slot) => slot.day_of_week === index + 1)
        .map((slot) => {
          const startAt = toDateWithTime(iso, slot.start_time);
          const endAt = toDateWithTime(iso, slot.end_time);
          const key = `${slot.schedule_id}:${iso}`;
          // Aucun statut présumé : sans appel, le parent voit « appel non fait »
          // ou « cours non assuré » (professeur absent), jamais « présent ».
          const status = resolveStudentCourseStatus({
            now,
            startAt,
            endAt,
            studentStatus: attendanceMap.get(key) ?? null,
            teacherStatuses: teacherStatusMap.get(key) ?? [],
          });

          return {
            time: slot.slot_label,
            subject: slot.subject,
            subjectDisplay: resolveScheduleSubjectDisplay(slot.subject, slot.level_subjects ?? []),
            teacher: slot.teacher_name,
            room: slot.room_name,
            status,
          };
        });

      return {
        day: iso,
        slots: daySlots,
      };
    });

    return {
      week_label: weekLabel,
      days,
    };
  }

  async listStudentAbsences(input: { studentId: string; month: string }, context: ServiceContext) {
    await this.assertStudentAccess(input.studentId, context);

    const { monthStart, monthEnd } = monthBounds(input.month);
    return this.repository.listAbsencesByStudentAndMonth({
      studentId: input.studentId,
      monthStart,
      monthEnd,
    });
  }

  async getStudentGrades(input: {
    studentId: string;
    gradingPeriodId?: string;
  }, context: ServiceContext) {
    await this.assertStudentAccess(input.studentId, context);

    const gradeContext = await this.repository.getStudentActiveGradeContext(input.studentId);
    if (!gradeContext) {
      throw new ParentPortalError('Élève introuvable.', 404, 'STUDENT_NOT_FOUND');
    }

    const periods = await this.repository.listGradePeriods(gradeContext.schoolYearId);
    if (input.gradingPeriodId && !periods.some((period) => period.id === input.gradingPeriodId)) {
      throw new ParentPortalError('Période de notes introuvable.', 404, 'GRADING_PERIOD_NOT_FOUND');
    }

    const selectedPeriod = input.gradingPeriodId
      ? periods.find((period) => period.id === input.gradingPeriodId) ?? null
      : periods.find((period) => period.isCurrent) ?? periods[0] ?? null;

    if (!selectedPeriod) {
      return {
        schoolYear: { id: gradeContext.schoolYearId, label: gradeContext.schoolYearLabel },
        periods: [],
        selectedGradingPeriodId: null,
        subjects: [],
        conductGrade: null,
        resultsInRevision: false,
      };
    }

    const [subjectRows, conductGrade, resultsInRevision, adjustmentRows] = await Promise.all([
      this.repository.listAvailableSubjectGrades({
        studentId: input.studentId,
        classId: gradeContext.classId,
        schoolYearId: gradeContext.schoolYearId,
        gradingPeriodId: selectedPeriod.id,
      }),
      this.repository.getStudentConductGrade({
        studentId: input.studentId,
        classId: gradeContext.classId,
        schoolYearId: gradeContext.schoolYearId,
        gradingPeriodId: selectedPeriod.id,
      }),
      this.repository.hasApprovedGradeRevision({
        classId: gradeContext.classId,
        gradingPeriodId: selectedPeriod.id,
      }),
      this.repository.listStudentGradeAdjustments({
        studentId: input.studentId,
        classId: gradeContext.classId,
        gradingPeriodId: selectedPeriod.id,
      }),
    ]);

    const subjectsById = new Map<string, ParentGradeSubject>();
    for (const row of subjectRows) {
      let subject = subjectsById.get(row.id);
      if (!subject) {
        subject = {
          id: row.id,
          name: row.name,
          average: row.average,
          evaluations: [],
          adjustments: [],
        };
        subjectsById.set(row.id, subject);
      }

      if (
        row.evaluationId &&
        row.evaluationLabel &&
        row.evaluationType &&
        row.coefficient !== null &&
        row.score !== null &&
        row.maxScore !== null
      ) {
        const evaluation: ParentGradeEvaluation = {
          id: row.evaluationId,
          label: row.evaluationLabel,
          date: row.evaluationDate,
          type: row.evaluationType,
          coefficient: row.coefficient,
          score: row.score,
          maxScore: row.maxScore,
          ...(row.evaluationType === 'spontaneous' && row.spontaneousReason
            ? { reason: row.spontaneousReason }
            : {}),
        };
        subject.evaluations.push(evaluation);
      }
    }

    attachGradeAdjustments([...subjectsById.values()], adjustmentRows);

    return {
      schoolYear: { id: gradeContext.schoolYearId, label: gradeContext.schoolYearLabel },
      periods: periods.map(({ id, label, isCurrent }) => ({ id, label, isCurrent })),
      selectedGradingPeriodId: selectedPeriod.id,
      subjects: [...subjectsById.values()],
      conductGrade,
      resultsInRevision,
    };
  }

  /** Vue d'ensemble enrichie (17b) : finances + dernier bulletin publié, par enfant. */
  async getStudentOverview(input: { studentId: string }, context: ServiceContext) {
    await this.assertStudentAccess(input.studentId, context);
    return this.repository.getParentOverview(input.studentId);
  }

  async getStudentStats(input: { studentId: string }, context: ServiceContext) {
    await this.assertStudentAccess(input.studentId, context);

    const now = new Date();
    const day = now.getUTCDay() || 7;
    const weekStartDate = new Date(now);
    weekStartDate.setUTCDate(now.getUTCDate() - (day - 1));
    const weekEndDate = new Date(weekStartDate);
    weekEndDate.setUTCDate(weekStartDate.getUTCDate() + 6);

    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const { monthStart, monthEnd } = monthBounds(month);
    const today = toIsoDate(now);
    // L'année se compte depuis la rentrée de l'élève, pas depuis le 1er janvier.
    const schoolYearStart = await this.repository.getStudentSchoolYearStart(input.studentId);

    const [weekAbsences, monthAbsences, yearAbsences, monthBreakdown] = await Promise.all([
      this.repository.countAbsencesForStudentInRange({
        studentId: input.studentId,
        from: toIsoDate(weekStartDate),
        to: toIsoDate(weekEndDate),
      }),
      this.repository.countAbsencesForStudentInRange({
        studentId: input.studentId,
        from: monthStart,
        to: monthEnd,
      }),
      schoolYearStart
        ? this.repository.countAbsencesForStudentInRange({
          studentId: input.studentId,
          from: schoolYearStart,
          to: today,
        })
        : Promise.resolve(0),
      this.repository.countAttendanceBreakdownForStudentMonth({
        studentId: input.studentId,
        monthStart,
        monthEnd,
      }),
    ]);

    // Taux calculés sur les seuls appels faits : un cours non assuré ou sans
    // appel ne fait ni monter ni baisser la présence de l'élève.
    const rates = computeStudentPresenceRates(monthBreakdown);
    return {
      absences_this_week: weekAbsences,
      absences_this_month: monthAbsences,
      excused_this_month: monthBreakdown.excused,
      recorded_sessions_month: rates.recorded,
      attendance_rate_month: rates.attendanceRate,
      absence_rate_month: rates.absenceRate,
      total_absences_year: yearAbsences,
    };
  }

  async getSubscriptionStatus(context: ServiceContext): Promise<{
    subscription: {
      status: ParentSubscriptionStatus;
      starts_at: string;
      ends_at: string;
      days_remaining: number;
      student_count: number;
      monthly_amount_fcfa: number;
      total_amount_fcfa: number;
      duration_months: number;
      auto_renew_alert: boolean;
    } | null;
    offer: { available: boolean; unit_price_fcfa: number | null; billing: 'per_child_per_month' };
    children: Array<{ student_id: string; student_name: string; status: ParentSubscriptionStatus; ends_at: string; days_remaining: number }>;
  }> {
    const today = todayInBusinessTimezone();
    const daysUntil = (endsAt: string) => Math.max(0, Math.round(
      (new Date(`${endsAt}T00:00:00.000Z`).getTime() - new Date(`${today}T00:00:00.000Z`).getTime()) / 86_400_000
    ));
    const childRows = await this.repository.listChildSubscriptions(context.parentId);
    const children = childRows.map((child) => ({
      student_id: child.student_id,
      student_name: child.student_name,
      // Revue du 14/11 : un abonnement échu reste « actif » jusqu'à l'expiration nocturne.
      status: resolveParentAlertsSubscriptionStatus(child.status, child.ends_at, today),
      ends_at: child.ends_at,
      days_remaining: daysUntil(child.ends_at),
    }));
    const row = childRows.length > 0
      ? summarizeChildSubscriptions(childRows, today)
      : await this.repository.getActiveOrLatestSubscription(context.parentId);
    const feature = await this.repository.getSmsOfferSettings();
    const unitPrice = feature?.sms_unit_price_fcfa ?? null;
    const available = feature?.is_enabled === true && feature.monetize_parent_alerts === true
      && unitPrice !== null && unitPrice > 0;
    const offer = {
      available,
      unit_price_fcfa: available ? unitPrice : null,
      billing: 'per_child_per_month' as const,
    };
    if (!row) {
      return { subscription: null, offer, children };
    }

    const status = resolveParentAlertsSubscriptionStatus(row.status, row.ends_at, today);
    return {
      offer,
      children,
      subscription: {
        status,
        starts_at: row.starts_at,
        ends_at: row.ends_at,
        days_remaining: status === 'active' ? daysUntil(row.ends_at) : 0,
        student_count: row.student_count,
        monthly_amount_fcfa: 'monthly_amount_fcfa' in row
          ? row.monthly_amount_fcfa
          : Math.round(row.total_amount_fcfa / Math.max(1, row.duration_months)),
        total_amount_fcfa: row.total_amount_fcfa,
        duration_months: row.duration_months,
        auto_renew_alert: row.auto_renew_alert,
      },
    };
  }

  async changePassword(input: { currentPassword: string; newPassword: string }, context: ServiceContext): Promise<void> {
    const profile = await this.repository.findParentById(context.parentId);

    if (!profile || !profile.is_active) {
      throw new ParentPortalError('Identifiant ou mot de passe incorrect.', 401, 'UNAUTHORIZED');
    }

    const ok = await argon2.verify(profile.password_hash, input.currentPassword);
    if (!ok) {
      throw new ParentPortalError('Le mot de passe actuel est incorrect.', 401, 'UNAUTHORIZED');
    }

    const hash = await argon2.hash(input.newPassword);
    await this.repository.updateParentPassword(context.parentId, hash);
  }
}

/**
 * Synthèse des abonnements des enfants : les enfants couverts s'il y en a (échéance
 * la plus proche, tarif mensuel cumulé), sinon les derniers abonnements échus.
 */
const summarizeChildSubscriptions = (rows: ChildSubscriptionRow[], today: string) => {
  const active = rows.filter((row) => resolveParentAlertsSubscriptionStatus(row.status, row.ends_at, today) === 'active');
  const scope = active.length > 0 ? active : rows.filter((row) => row.status !== 'cancelled');
  const selected = scope.length > 0 ? scope : rows;
  const reference = active.length > 0
    ? selected.reduce((soonest, row) => (row.ends_at < soonest.ends_at ? row : soonest))
    : selected.reduce((latest, row) => (row.ends_at > latest.ends_at ? row : latest));
  const distinct = [...new Map(selected.map((row) => [row.id, row])).values()];
  return {
    status: reference.status,
    starts_at: reference.starts_at,
    ends_at: reference.ends_at,
    student_count: selected.length,
    monthly_amount_fcfa: selected.reduce((sum, row) => sum + row.unit_price_fcfa, 0),
    total_amount_fcfa: distinct.reduce((sum, row) => sum + row.total_amount_fcfa, 0),
    duration_months: Math.max(...selected.map((row) => row.duration_months)),
    auto_renew_alert: selected.some((row) => row.auto_renew_alert),
  };
};

export const buildParentPortalService = (db: TenantDb): ParentPortalService => {
  return new ParentPortalService(new ParentPortalRepository(db));
};
