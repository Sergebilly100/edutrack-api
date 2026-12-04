import { ROOM_QR_SCAN_ALERT_THRESHOLD } from '../../shared/constants/index.js';
import { logger } from '../../shared/observability/logger.js';
import { DashboardActionsRepository } from './dashboard-actions.repository.js';
import type { ActionItemPriority, ClaimAwaitingDirection, RoomQrScanAlert, SpontaneousGradeAlert } from './dashboard-actions.repository.js';
import type { PermissionKey } from '../../shared/types/index.js';

/** Résultats des sources, injectés depuis le point de composition. */
export type MigratedSources = {
  weeklyAbsenceCount: number;
  salaryPendingCount: number;
  pendingValidations: number;
  commissionOverdueCount: number;
  /** Même définition que la liste « Élèves à suivre » (au moins un signal) : le compteur et la page concordent. */
  studentsAtRiskCount: number;
  teachersAtRiskCount: number;
  conductPendingStudents: number;
  conductPendingClasses: number;
  config: ConfigSources;
};

/**
 * Sources fournies à `generateAll` : absente = valeur par défaut (0 / calcul interne),
 * `null` = la source a échoué, son type d'action est laissé tel quel (audit F-T7-33).
 */
export type SourceInputs = {
  [K in keyof MigratedSources]?: MigratedSources[K] | null;
};

/** Prérequis de configuration : vrai = configuré. Rassemblés par le point de composition. */
export type ConfigSources = {
  activeYear: boolean; schoolInfoComplete: boolean; levels: boolean; subjects: boolean; rooms: boolean;
  fees: boolean; teachers: boolean; requiredDocuments: boolean; scheduleConfigured: boolean;
  gradingPeriods: boolean; calendarConfirmed: boolean; reminderRules: boolean; riskRules: boolean; hasLogo: boolean; hasSeal: boolean;
  staffAllowed: boolean; staffAccounts: boolean; classes: boolean; teachingAssignments: boolean; teachersAwaitingCredentials: number;
  parentAlertsActive: boolean; parentAlertsConfigured: boolean;
};

/**
 * Audit F2-U1-06 : droit(s) du domaine pour chaque type d'action (au moins UN suffit). Avant, un seul droit parmi cinq
 * donnait TOUTES les actions non réservées au directeur (fiches de salaire à terminer, reversements en retard,
 * bulletins bloqués, réclamations, avec classes et matières). Un type absent de cette table n'exige rien de plus que
 * l'accès à la route.
 */
export const ACTION_TYPE_PERMISSIONS: Readonly<Record<string, readonly PermissionKey[]>> = {
  teacher_absences_high: ['teachers.view', 'attendance.view'],
  teacher_at_risk: ['teachers.view', 'attendance.view'],
  student_at_risk: ['students.view', 'attendance.view'],
  salary_pending: ['salary.view'],
  validations_pending: ['validations.view'],
  commission_overdue: ['subscriptions.revenue'],
  payment_reminder_needed: ['payments.view'],
  dossier_incomplete: ['students.view', 'enrollments.view'],
  report_cards_blocked: ['report_cards.view', 'evaluations.view'],
  report_card_claim_action: ['report_cards.view', 'report_cards.publish'],
};

/** Types réservés au directeur (configuration et décisions de conduite). */
export const DIRECTOR_ONLY_ACTION_TYPES: readonly string[] = [
  'conduct_decision_pending', 'spontaneous_grade_high', 'room_qr_regenerate', 'config_active_year', 'config_school_info', 'config_levels', 'config_subjects',
  'config_rooms', 'config_fees', 'config_required_documents', 'config_schedule', 'config_grading_periods',
  'config_calendar_dates', 'config_teachers', 'config_reminder_rules', 'config_risk_rules', 'config_document_identity',
  'config_staff_accounts', 'config_classes', 'config_teaching_assignments', 'config_teacher_credentials', 'config_parent_alerts',
];

/** Accord simple en français : 1 → singulier, sinon pluriel. */
const plural = (count: number, singular: string, pluralForm = `${singular}s`): string =>
  `${count} ${count > 1 ? pluralForm : singular}`;

type ConfigRule = { type: string; missing: (config: ConfigSources) => boolean; priority: ActionItemPriority; message: (config: ConfigSources) => string };

/**
 * L'ordre de ce tableau est l'ordre de mise en route proposé à la direction. Une action qui dépend
 * d'une autre n'apparaît qu'une fois ses prérequis remplis (pas d'emploi du temps sans classe ni affectation).
 * Le message est affiché tel quel à l'utilisateur : français courant, sans terme technique.
 */
const CONFIG_RULES: ConfigRule[] = [
  { type: 'config_active_year', missing: (c) => !c.activeYear, priority: 'high', message: () => 'Aucune année scolaire n’est active : contactez l’administration IvoirEdu pour l’ouvrir.' },
  { type: 'config_school_info', missing: (c) => !c.schoolInfoComplete, priority: 'medium', message: () => 'Les informations de l’école (nom, adresse, téléphone) sont incomplètes.' },
  { type: 'config_levels', missing: (c) => !c.levels, priority: 'high', message: () => 'Aucun niveau n’est configuré.' },
  { type: 'config_subjects', missing: (c) => c.levels && !c.subjects, priority: 'high', message: () => 'Aucune matière n’est configurée.' },
  { type: 'config_rooms', missing: (c) => !c.rooms, priority: 'low', message: () => 'Aucune salle n’est enregistrée.' },
  { type: 'config_fees', missing: (c) => c.activeYear && c.levels && !c.fees, priority: 'high', message: () => 'Les frais de scolarité ne sont pas configurés pour l’année en cours.' },
  { type: 'config_parent_alerts', missing: (c) => c.parentAlertsActive && !c.parentAlertsConfigured, priority: 'high', message: () => 'Le Service Alertes Parents est activé : fixez son tarif mensuel, sans quoi aucun parent ne peut être abonné.' },
  { type: 'config_grading_periods', missing: (c) => c.activeYear && !c.gradingPeriods, priority: 'medium', message: () => 'Aucune période de notation n’est configurée pour l’année en cours.' },
  { type: 'config_calendar_dates', missing: (c) => c.activeYear && c.gradingPeriods && !c.calendarConfirmed, priority: 'medium', message: () => 'Les dates des périodes et l’ouverture des décisions de fin d’année ont été proposées automatiquement : vérifiez-les puis confirmez le calendrier.' },
  { type: 'config_required_documents', missing: (c) => c.levels && !c.requiredDocuments, priority: 'medium', message: () => 'Aucun document requis n’est défini : choisissez les pièces à demander avant les premières inscriptions.' },
  { type: 'config_staff_accounts', missing: (c) => c.staffAllowed && !c.staffAccounts, priority: 'medium', message: () => 'Aucun compte n’est créé pour le personnel (secrétariat, comptabilité, censeur). Si vous travaillez seul, écartez ce rappel depuis les notifications.' },
  { type: 'config_classes', missing: (c) => c.activeYear && c.levels && !c.classes, priority: 'high', message: () => 'Aucune classe n’est ouverte : créez-en au moins une pour inscrire les élèves et affecter les professeurs.' },
  { type: 'config_teachers', missing: (c) => !c.teachers, priority: 'medium', message: () => 'Aucun professeur n’est enregistré : ajoutez-les avant les affectations et l’emploi du temps.' },
  { type: 'config_teaching_assignments', missing: (c) => c.classes && c.subjects && c.teachers && !c.teachingAssignments, priority: 'high', message: () => 'Aucun professeur n’est affecté à une matière dans une classe : les affectations sont nécessaires avant l’emploi du temps.' },
  { type: 'config_teacher_credentials', missing: (c) => c.teachers && c.teachersAwaitingCredentials > 0, priority: 'medium', message: (c) => `${plural(c.teachersAwaitingCredentials, 'professeur n’a', 'professeurs n’ont')} pas encore reçu ${c.teachersAwaitingCredentials > 1 ? 'leurs' : 'ses'} identifiants de connexion. Sans adresse e-mail, réinitialisez le mot de passe depuis la fiche du professeur.` },
  { type: 'config_schedule', missing: (c) => c.activeYear && c.classes && c.teachingAssignments && !c.scheduleConfigured, priority: 'high', message: () => 'Les classes et les affectations sont prêtes : importez ou saisissez l’emploi du temps.' },
  { type: 'config_reminder_rules', missing: (c) => !c.reminderRules, priority: 'medium', message: () => 'Aucune règle de relance de paiement n’est active.' },
  { type: 'config_risk_rules', missing: (c) => !c.riskRules, priority: 'medium', message: () => 'Aucune règle de suivi des élèves et des professeurs n’est active.' },
  { type: 'config_document_identity', missing: (c) => !c.hasLogo || !c.hasSeal,
    priority: 'low', message: (c) => `${!c.hasLogo && !c.hasSeal ? 'Le logo et le cachet de l’école manquent' : !c.hasLogo ? 'Le logo de l’école manque' : 'Le cachet de l’école manque'} sur les documents (bulletins, reçus).` },
];

/** Position d'une action dans la mise en route (1 = à faire en premier) ; `null` pour les alertes courantes. */
const setupOrderOf = (type: string): number | null => {
  const index = CONFIG_RULES.findIndex((rule) => rule.type === type);
  return index < 0 ? null : index + 1;
};

/**
 * Les actions de mise en route se suivent dans leur ordre logique, quelle que soit leur priorité ;
 * les autres alertes gardent leur place (classement par priorité du dépôt).
 */
const inSetupOrder = <T extends { setupOrder: number | null }>(items: T[]): T[] => {
  const setup = items.filter((item) => item.setupOrder !== null).sort((a, b) => a.setupOrder! - b.setupOrder!);
  let next = 0;
  return items.map((item) => item.setupOrder === null ? item : setup[next++]!);
};

/**
 * Alertes qui appellent une action de la direction (décider, terminer, configurer, régénérer) : elles ne
 * s'écartent pas à la main et disparaissent seules quand le travail est fait. Un rejet ancien est ignoré.
 * Les autres types (absences, élèves ou professeurs à suivre, notes spontanées) sont de la consultation :
 * le directeur peut les marquer comme vues. Tout nouveau type d'action doit être classé ici.
 */
const NON_DISMISSIBLE_ACTION_TYPES: readonly string[] = [
  'validations_pending', 'salary_pending', 'commission_overdue', 'report_cards_blocked',
  'report_card_claim_action', 'conduct_decision_pending', 'room_qr_regenerate',
  // Le rappel « personnel » reste écartable : une petite école peut ne créer aucun compte.
  ...CONFIG_RULES.map((rule) => rule.type).filter((type) => type !== 'config_staff_accounts'),
];

const WEEKLY_ABSENCE_THRESHOLD = 3; // reprend le seuil du bloc "Priorités du jour" remplacé
const STUDENT_RISK_PRIORITY_THRESHOLD = 5; // seuil de priorité dashboard : au-delà de 5 élèves en risque, la carte passe en haut de pile

/** Au-delà de ±10 points, un ajustement spontané est signalé à la direction. */
export const SPONTANEOUS_GRADE_ALERT_THRESHOLD = 10;

const formatPoints = (value: number): string =>
  `${value > 0 ? '+' : ''}${String(value).replace('.', ',')}`;

const formatFrenchDate = (isoDate: string): string => {
  const [year, month, day] = isoDate.slice(0, 10).split('-');
  return `${day}/${month}/${year}`;
};

export const describeSpontaneousGrade = (grade: SpontaneousGradeAlert): string =>
  `${grade.studentName} (${grade.className}, ${grade.subjectName}) : ${formatPoints(grade.adjustment)} points `
  + `le ${formatFrenchDate(grade.evaluationDate)}, par ${grade.teacherName}. `
  + `Justificatif : « ${grade.comment ?? 'aucun'} »`;

/** Page des évaluations, vue « notes spontanées », filtrée sur la classe, la matière et l'élève. */
export const spontaneousGradeHref = (grade: SpontaneousGradeAlert): string => {
  const params = new URLSearchParams({
    view: 'spontaneous',
    year: grade.schoolYearId,
    period: grade.gradingPeriodId,
    class: grade.classId,
    subject: grade.subjectId,
    q: grade.studentName,
  });
  return `/academic/evaluations?${params.toString()}`;
};

/** Page Bulletins ouverte sur la classe, l'année et la période dont les moyennes ne sont pas validées. */
export const reportCardsBlockedHref = (row: { classId: string; gradingPeriodId: string; schoolYearId: string }): string => {
  const params = new URLSearchParams({ schoolYearId: row.schoolYearId, classId: row.classId, gradingPeriodId: row.gradingPeriodId });
  return `/academic/report-cards?${params.toString()}`;
};

/** Ce que la direction doit faire pour un QR de salle très scanné, en une phrase. */
export const describeRoomQrScanAlert = (alert: RoomQrScanAlert): string =>
  `Le QR de la salle ${alert.roomName} a été scanné ${alert.scansCount.toLocaleString('fr-FR')} fois : `
  + 'régénérez-le puis imprimez le nouveau code.';

/** Ce que la direction doit faire pour une réclamation de bulletin, en une phrase. */
export const describeClaimAwaitingDirection = (claim: ClaimAwaitingDirection): string => {
  const scope = `${claim.subjectName} en ${claim.className} (${claim.periodLabel})`;
  if (claim.status === 'open') return `Réclamation de note en ${scope} : décision à prendre.`;
  if (claim.status === 'pending_exceptional_authorization') {
    return `Réclamation de note en ${scope} : les bulletins sont publiés, une autorisation exceptionnelle est nécessaire.`;
  }
  const answer = claim.teacherOutcome === 'grade_maintained' ? 'le professeur maintient la note' : 'la note est corrigée';
  if (claim.status === 'regenerated') return `Réclamation en ${scope} : bulletins régénérés, republiez-les pour les parents.`;
  if (claim.phase !== 'before') return `Réclamation en ${scope} : ${answer}. Régénérez les bulletins de la classe.`;
  return `Réclamation en ${scope} : ${answer}. Prenez acte puis clôturez-la.`;
};

export class DashboardActionsService {
  constructor(private readonly repository: DashboardActionsRepository) {}

  /**
   * Recalcule chaque type d'action isolément (audit F-T7-33) :
   * - une source passée à `null` a échoué au point de composition : son type n'est pas réécrit
   *   (ses actions précédentes restent affichées) ;
   * - une source interne (risques, bulletins, notes spontanées) en erreur est journalisée et
   *   n'empêche pas les autres types d'être recalculés.
   */
  async generateAll(sources: SourceInputs = {}): Promise<{ generated: number; failed: string[] }> {
    let generated = 0;
    const failed: string[] = [];
    const sync = async (
      type: string,
      build: () => Promise<Array<{ referenceId: string | null; priority: ActionItemPriority; message?: string }> | null>
    ): Promise<void> => {
      try {
        const items = await build();
        if (items === null) { failed.push(type); return; }
        await this.repository.replaceType(type, items, { honorDismissal: !NON_DISMISSIBLE_ACTION_TYPES.includes(type) });
        generated += items.length;
      } catch (error) {
        failed.push(type);
        logger.warn({ err: error, type }, '[dashboard-actions] source en erreur, actions précédentes conservées');
      }
    };
    const single = (condition: boolean, priority: ActionItemPriority, message: string) =>
      condition ? [{ referenceId: null, priority, message }] : [];
    const fromSource = <T>(value: T | null | undefined, fallback: T): T | null =>
      value === null ? null : value ?? fallback;

    // Les 4 cartes « Priorités du jour » (logique source conservée)
    await sync('teacher_absences_high', async () => {
      const count = fromSource(sources.weeklyAbsenceCount, 0);
      return count === null ? null : single(count > WEEKLY_ABSENCE_THRESHOLD, 'high',
        `${count} absences de professeurs sur les 7 derniers jours`);
    });
    await sync('salary_pending', async () => {
      const count = fromSource(sources.salaryPendingCount, 0);
      return count === null ? null : single(count > 0, 'medium', `${plural(count, 'fiche de salaire', 'fiches de salaire')} à terminer`);
    });
    await sync('validations_pending', async () => {
      const count = fromSource(sources.pendingValidations, 0);
      return count === null ? null : single(count > 0, 'high', `${plural(count, 'décision')} à prendre sur les pointages`);
    });
    await sync('commission_overdue', async () => {
      const count = fromSource(sources.commissionOverdueCount, 0);
      return count === null ? null : single(count > 0, 'medium', `${plural(count, 'reversement')} de commission en retard`);
    });

    // Types V2 : lus depuis les tables de risque / complétude / cache
    await sync('student_at_risk', async () => {
      if (sources.studentsAtRiskCount === null) return null;
      const atRisk = sources.studentsAtRiskCount ?? await (async () => {
        const riskCounts = await this.repository.countRiskByLevel();
        return (riskCounts['warning'] ?? 0) + (riskCounts['critical'] ?? 0);
      })();
      return single(atRisk > 0, atRisk >= STUDENT_RISK_PRIORITY_THRESHOLD ? 'high' : 'medium', `${plural(atRisk, 'élève')} à suivre`);
    });
    await sync('teacher_at_risk', async () => {
      if (sources.teachersAtRiskCount === null) return null;
      const teachersAtRisk = sources.teachersAtRiskCount ?? await this.repository.countTeachersAtRisk();
      return single(teachersAtRisk > 0, 'high', `${plural(teachersAtRisk, 'professeur')} à suivre pour leur assiduité`);
    });
    await sync('report_cards_blocked', async () => (await this.repository.listBlockedClasses(10)).map((row) => ({
      referenceId: row.classId,
      priority: 'medium' as ActionItemPriority,
      message: `En ${row.className} (${row.periodLabel}), les moyennes de ${plural(row.incomplete, 'matière')} ne sont pas validées : les bulletins ne peuvent pas être générés. Les professeurs doivent clôturer ces matières.`,
    })));

    await sync('report_card_claim_action', async () =>
      (await this.repository.listClaimsAwaitingDirection()).map((claim) => ({
        referenceId: claim.claimId,
        priority: (claim.status === 'corrected' && claim.phase === 'before' ? 'low' : 'medium') as ActionItemPriority,
        message: describeClaimAwaitingDirection(claim),
      })));

    if (sources.config) {
      const config = sources.config;
      for (const rule of CONFIG_RULES) {
        await sync(rule.type, async () => single(rule.missing(config), rule.priority, rule.message(config)));
      }
    } else if (sources.config === null) {
      failed.push(...CONFIG_RULES.map((rule) => rule.type));
    }
    if (sources.conductPendingStudents === null) {
      failed.push('conduct_decision_pending');
    } else if (sources.conductPendingStudents !== undefined) {
      const students = sources.conductPendingStudents;
      const classes = sources.conductPendingClasses ?? 0;
      await sync('conduct_decision_pending', async () => single(students > 0, 'medium',
        `${plural(students, 'élève attend', 'élèves attendent')} une décision de conduite (${plural(classes, 'classe')}).`));
    }

    // Audit F-T7-30 : points spontanés supérieurs à ±10 signalés à la direction
    // (un élément par note, « vu » quand le directeur le clôt).
    await sync('spontaneous_grade_high', async () =>
      (await this.repository.listHighSpontaneousGrades(SPONTANEOUS_GRADE_ALERT_THRESHOLD)).map((grade) => ({
        referenceId: grade.evaluationId,
        priority: 'medium' as ActionItemPriority,
        message: describeSpontaneousGrade(grade),
      })));

    // QR de salle scanné un très grand nombre de fois : régénération conseillée (un élément par salle,
    // il disparaît tout seul quand le QR est régénéré car le compteur repart à 0).
    await sync('room_qr_regenerate', async () =>
      (await this.repository.listRoomsWithQrScanAlert(ROOM_QR_SCAN_ALERT_THRESHOLD)).map((alert) => ({
        referenceId: alert.roomId,
        priority: 'medium' as ActionItemPriority,
        message: describeRoomQrScanAlert(alert),
      })));

    await sync('payment_reminder_needed', async () => []);
    await sync('dossier_incomplete', async () => []);

    return { generated, failed };
  }

  /** Éléments ouverts ; chaque alerte renvoie directement à son résultat (réclamation, bulletins d'une classe, note spontanée). */
  async listOpen() {
    const items = inSetupOrder((await this.repository.listOpen()).map((item) => ({
      ...item,
      setupOrder: setupOrderOf(item.type),
      dismissible: !NON_DISMISSIBLE_ACTION_TYPES.includes(item.type),
      // Une réclamation de bulletin ouvre directement son détail.
      href: item.type === 'report_card_claim_action' && item.referenceId
        ? `/academic/report-card-claims?claimId=${item.referenceId}` : null as string | null,
    })));
    if (items.some((item) => item.type === 'report_cards_blocked')) {
      // Bulletins bloqués : la page Bulletins s'ouvre sur la classe et la période concernées (complétude visible).
      const blocked = new Map((await this.repository.listBlockedClasses(10)).map((row) => [row.classId, row]));
      for (const item of items) {
        const row = item.type === 'report_cards_blocked' && item.referenceId ? blocked.get(item.referenceId) : undefined;
        if (row) item.href = reportCardsBlockedHref(row);
      }
    }
    if (!items.some((item) => item.type === 'spontaneous_grade_high')) return items;
    const grades = new Map(
      (await this.repository.listHighSpontaneousGrades(SPONTANEOUS_GRADE_ALERT_THRESHOLD))
        .map((grade) => [grade.evaluationId, grade])
    );
    return items.map((item) => {
      const grade = item.type === 'spontaneous_grade_high' && item.referenceId ? grades.get(item.referenceId) : undefined;
      return grade ? { ...item, href: spontaneousGradeHref(grade) } : item;
    });
  }

  /**
   * Seul le directeur clôt les actions qui lui sont réservées (audit F-T7-39) ;
   * les actions non écartables ne se clôturent jamais à la main.
   */
  resolve(id: string, userId: string, options: { isDirector: boolean } = { isDirector: false }) {
    const excluded = options.isDirector ? NON_DISMISSIBLE_ACTION_TYPES : [...NON_DISMISSIBLE_ACTION_TYPES, ...DIRECTOR_ONLY_ACTION_TYPES];
    return this.repository.resolve(id, userId, excluded);
  }
}

export const buildDashboardActionsService = (
  db: ConstructorParameters<typeof DashboardActionsRepository>[0]
) => new DashboardActionsService(new DashboardActionsRepository(db));
