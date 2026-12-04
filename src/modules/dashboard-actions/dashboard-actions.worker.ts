import { withTenantSchema } from '../../shared/database/db.js';
import { logger } from '../../shared/observability/logger.js';
import { DashboardActionsRepository } from './dashboard-actions.repository.js';
import { buildDashboardActionsService } from './dashboard-actions.service.js';

// Composition des sources migrées : les 4 calculs métier restent la propriété
// de leurs modules d'origine, on se contente de les appeler (voir Tâche 7b :
// "appelle-les depuis le nouveau job de génération").
/**
 * Source isolée (audit F-T7-33) : une erreur est journalisée et rend `null`,
 * ce qui laisse les actions précédentes de ce type en place sans bloquer les autres.
 */
const isolated = async <T>(schemaName: string, source: string, compute: () => Promise<T>): Promise<T | null> => {
  try {
    return await compute();
  } catch (error) {
    logger.warn({ err: error, schemaName, source }, '[dashboard-actions] source en erreur');
    return null;
  }
};

export const runDashboardActionsForSchema = async (params: {
  schemaName: string;
}): Promise<{ generated: number; failed: string[] }> => {
  const { schemaName } = params;
  return withTenantSchema(schemaName, async (tenantDb) => {
    const { buildAttendanceService } = await import('../attendance/attendance.service.js');
    const { buildBillingService } = await import('../billing/billing.service.js');
    const { buildValidationsService } = await import('../validations/validations.service.js');
    const { SubscriptionsRepository } = await import('../subscriptions/subscriptions.repository.js');
    const { SubscriptionsService } = await import('../subscriptions/subscriptions.service.js');
    const { buildRiskService } = await import('../risk/risk.service.js');
    const { OnboardingService } = await import('../school/onboarding.service.js');
    const { OnboardingRepository } = await import('../school/onboarding.repository.js');
    const { buildConductReviewService } = await import('../conduct-review/conduct-review.service.js');

    const now = new Date();
    const referenceMonth = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

    // 1. Absences profs sur 7 jours : même source que getHistoryForDirector.
    const weeklyAbsenceCount = await isolated(schemaName, 'teacher_absences', async () => {
      const history = await buildAttendanceService(tenantDb).getHistoryForDirector(7);
      return history.reduce((sum, day) => sum + Number(day.absent ?? 0), 0);
    });

    // 2. Salaires à terminer
    const salaryPendingCount = await isolated(schemaName, 'salaries', async () =>
      (await buildBillingService(tenantDb).getPastUnpaidSalaryAlerts(referenceMonth))?.count ?? 0);

    // 3. Validations en attente
    const pendingValidations = await isolated(schemaName, 'validations', async () =>
      (await buildValidationsService(tenantDb).countPending()).total);

    // 4. Reversements de commission en retard
    const commissionOverdueCount = await isolated(schemaName, 'commissions', async () => {
      const overdue = await new SubscriptionsService(new SubscriptionsRepository(tenantDb)).commissionOverdueAlerts(schemaName);
      return Array.isArray(overdue) ? overdue.length : 0;
    });

    // 5. Élèves et professeurs à suivre : même requête que les pages « à suivre » (compteur = résultats).
    const riskService = buildRiskService(tenantDb);
    const studentsAtRiskCount = await isolated(schemaName, 'student_risks', async () =>
      (await riskService.listStudentRisks({ page: 1, limit: 1, atRisk: true, includePayments: true })).pagination.total);
    const teachersAtRiskCount = await isolated(schemaName, 'teacher_risks', async () =>
      (await riskService.listTeacherRisks({ page: 1, limit: 1, atRisk: true })).pagination.total);

    // 6. Configuration de l'école : assistant de démarrage + règles et réglages complémentaires.
    const config = await isolated(schemaName, 'configuration', async () => {
      const onboarding = await new OnboardingService(new OnboardingRepository(tenantDb as never)).status(schemaName);
      const extra = await new DashboardActionsRepository(tenantDb).readConfigState();
      return {
        activeYear: onboarding.activeYear, schoolInfoComplete: onboarding.schoolInfoComplete, levels: onboarding.levels,
        subjects: onboarding.subjects, rooms: onboarding.rooms, fees: onboarding.fees, teachers: onboarding.teachers,
        requiredDocuments: onboarding.requiredDocuments, scheduleConfigured: onboarding.scheduleConfigured,
        calendarConfirmed: onboarding.calendarConfirmed, staffAllowed: onboarding.staffAllowed, staffAccounts: onboarding.staffAccounts,
        classes: onboarding.classes, teachingAssignments: onboarding.teachingAssignments,
        teachersAwaitingCredentials: onboarding.teachersAwaitingCredentials,
        parentAlertsActive: onboarding.parentAlertsActive, parentAlertsConfigured: onboarding.parentAlertsConfigured,
        gradingPeriods: extra.gradingPeriods, reminderRules: extra.reminderRules, riskRules: extra.riskRules,
        hasLogo: extra.hasLogo, hasSeal: extra.hasSeal,
      };
    });

    // 7. Décisions de conduite en attente (périmètre complet de la direction).
    const conduct = await isolated(schemaName, 'conduct', async () => {
      const workspace = await buildConductReviewService(tenantDb).getDecisionWorkspace({
        userId: '00000000-0000-0000-0000-000000000000', canFinalize: true,
      });
      const open = workspace.decisionScopes.filter((scope) =>
        scope.schoolYearStatus === 'active' && scope.reviewOpen && !scope.isClosed && scope.studentCount > 0 && scope.pendingCount > 0);
      return {
        students: open.reduce((total, scope) => total + scope.pendingCount, 0),
        classes: new Set(open.map((scope) => scope.classId)).size,
      };
    });

    return buildDashboardActionsService(tenantDb).generateAll({
      weeklyAbsenceCount,
      salaryPendingCount,
      pendingValidations,
      commissionOverdueCount,
      studentsAtRiskCount,
      teachersAtRiskCount,
      conductPendingStudents: conduct === null ? null : conduct.students,
      conductPendingClasses: conduct === null ? null : conduct.classes,
      config,
    });
  });
};

// Rafraîchissement à la lecture. Les lectures simultanées d'une même école partagent un seul calcul.
// Audit F-T8-04 : le calcul complet coûte ≈ 116 requêtes SQL séquentielles ; il n'est plus refait
// à chaque ouverture du tableau de bord mais au plus toutes les DASHBOARD_ACTIONS_REFRESH_TTL_MS
// (60 s par défaut) par école et par processus. Le job planifié du cache financier, lui, recalcule
// toujours. Une action close par le directeur disparaît immédiatement (simple mise à jour).
const inFlight = new Map<string, Promise<unknown>>();
const lastRefreshAt = new Map<string, number>();
const refreshTtlMs = (): number => Number(process.env.DASHBOARD_ACTIONS_REFRESH_TTL_MS ?? 60_000);

/**
 * `force` : l'utilisateur vient d'agir (mutation réussie côté interface) ; le délai de grâce est ignoré
 * pour que l'alerte traitée disparaisse tout de suite. Un calcul déjà en cours est réutilisé s'il n'a
 * pas démarré avant l'action, sinon on en relance un après lui.
 */
export const refreshDashboardActionsForSchema = async (schemaName: string, options: { force?: boolean } = {}): Promise<void> => {
  const running = inFlight.get(schemaName);
  if (running) {
    await running.catch(() => undefined);
    if (!options.force) return;
  }
  const last = lastRefreshAt.get(schemaName);
  if (!options.force && last !== undefined && Date.now() - last < refreshTtlMs()) return;
  const job = runDashboardActionsForSchema({ schemaName })
    .then(() => { lastRefreshAt.set(schemaName, Date.now()); })
    .finally(() => inFlight.delete(schemaName));
  inFlight.set(schemaName, job);
  await job;
};
