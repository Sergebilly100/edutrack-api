import { describe, expect, it, vi } from 'vitest';

import type { DashboardActionsRepository } from '../../src/modules/dashboard-actions/dashboard-actions.repository.js';
import { DashboardActionsService, describeClaimAwaitingDirection, describeRoomQrScanAlert, DIRECTOR_ONLY_ACTION_TYPES, reportCardsBlockedHref } from '../../src/modules/dashboard-actions/dashboard-actions.service.js';

const build = (riskCounts: Record<string, number>) => {
  const replaceType = vi.fn().mockResolvedValue(undefined);
  const repository = {
    replaceType,
    countRiskByLevel: vi.fn().mockResolvedValue(riskCounts),
    countTeachersAtRisk: vi.fn().mockResolvedValue(1),
    listBlockedClasses: vi.fn().mockResolvedValue([{ classId: 'c1', className: '6ème A', periodLabel: 'Trimestre 2', gradingPeriodId: 'p1', schoolYearId: 'y1', incomplete: 1 }]),
    listHighSpontaneousGrades: vi.fn().mockResolvedValue([]),
    listClaimsAwaitingDirection: vi.fn().mockResolvedValue([]),
    listRoomsWithQrScanAlert: vi.fn().mockResolvedValue([]),
    listOpen: vi.fn().mockResolvedValue([{ id: 'i1', type: 'report_cards_blocked', referenceId: 'c1', priority: 'medium', message: 'm', generatedAt: '2026-11-19 10:00:00+00' }]),
  };
  return { service: new DashboardActionsService(repository as unknown as DashboardActionsRepository), replaceType, repository };
};
const messagesOf = (replaceType: ReturnType<typeof vi.fn>) =>
  replaceType.mock.calls.flatMap(([, items]) => (items as Array<{ message?: string }>).map((item) => item.message ?? ''));

describe('messages des actions prioritaires', () => {
  it('sont en français lisible : ni jargon technique ni "(s)"', async () => {
    const { service, replaceType } = build({ warning: 3, critical: 2 });
    await service.generateAll({ weeklyAbsenceCount: 5, salaryPendingCount: 1, pendingValidations: 2, commissionOverdueCount: 1 });
    const messages = messagesOf(replaceType);
    expect(messages).toContain('5 élèves à suivre');
    expect(messages).toContain('1 fiche de salaire à terminer');
    expect(messages).toContain('2 décisions à prendre sur les pointages');
    expect(messages).toContain('En 6ème A (Trimestre 2), les moyennes de 1 matière ne sont pas validées : les bulletins ne peuvent pas être générés. Les professeurs doivent clôturer ces matières.');
    for (const message of messages) {
      expect(message).not.toMatch(/warning|critical|\(s\)/i);
    }
  });

  it('accorde le pluriel des fiches de salaire', async () => {
    const { service, replaceType } = build({});
    await service.generateAll({ salaryPendingCount: 27 });
    expect(messagesOf(replaceType)).toContain('27 fiches de salaire à terminer');
  });

  it('accorde le singulier', async () => {
    const { service, replaceType } = build({ warning: 1 });
    await service.generateAll({});
    expect(messagesOf(replaceType)).toContain('1 élève à suivre');
  });
});

const fullConfig = {
  activeYear: true, schoolInfoComplete: true, levels: true, subjects: true, rooms: true, fees: true, teachers: true,
  requiredDocuments: true, scheduleConfigured: true, gradingPeriods: true, calendarConfirmed: true, reminderRules: true, riskRules: true,
  hasLogo: true, hasSeal: true,
  staffAllowed: true, staffAccounts: true, classes: true, teachingAssignments: true, teachersAwaitingCredentials: 0,
  parentAlertsActive: false, parentAlertsConfigured: false,
};
const itemsByType = (replaceType: ReturnType<typeof vi.fn>) =>
  new Map(replaceType.mock.calls.map(([type, items]) => [type as string, items as Array<{ priority: string; message: string }>]));

describe('actions de configuration', () => {
  it('école entièrement configurée : aucune action de configuration', async () => {
    const { service, replaceType } = build({});
    await service.generateAll({ config: fullConfig });
    const byType = itemsByType(replaceType);
    for (const [type, items] of byType) if (type.startsWith('config_')) expect(items, type).toEqual([]);
  });

  it('chaque prérequis manquant crée son action avec une priorité et un message clair', async () => {
    const { service, replaceType } = build({});
    await service.generateAll({ config: { ...fullConfig, subjects: false, requiredDocuments: false, reminderRules: false, riskRules: false, scheduleConfigured: false } });
    const byType = itemsByType(replaceType);
    expect(byType.get('config_subjects')).toEqual([expect.objectContaining({ priority: 'high', message: 'Aucune matière n’est configurée.' })]);
    expect(byType.get('config_required_documents')?.[0].priority).toBe('medium');
    expect(byType.get('config_reminder_rules')).toHaveLength(1);
    expect(byType.get('config_risk_rules')).toHaveLength(1);
    expect(byType.get('config_schedule')?.[0].priority).toBe('high');
    expect(byType.get('config_levels')).toEqual([]);
  });

  it('calendrier non confirmé : demande de vérifier les dates tant que les périodes existent', async () => {
    const run = async (gradingPeriods: boolean) => {
      const { service, replaceType } = build({});
      await service.generateAll({ config: { ...fullConfig, gradingPeriods, calendarConfirmed: false } });
      return itemsByType(replaceType).get('config_calendar_dates');
    };
    expect(await run(true)).toEqual([expect.objectContaining({ priority: 'medium', message: expect.stringMatching(/confirmez le calendrier/) })]);
    expect(await run(false)).toEqual([]);
  });

  it("identité visuelle : message selon l'élément manquant", async () => {
    const run = async (hasLogo: boolean, hasSeal: boolean) => {
      const { service, replaceType } = build({});
      await service.generateAll({ config: { ...fullConfig, hasLogo, hasSeal } });
      return itemsByType(replaceType).get('config_document_identity')?.[0]?.message;
    };
    expect(await run(false, false)).toMatch(/logo et le cachet/);
    expect(await run(false, true)).toMatch(/logo de l’école manque/);
    expect(await run(true, false)).toMatch(/cachet de l’école manque/);
    expect(await run(true, true)).toBeUndefined();
  });

  it("sans année active, les actions qui en dépendent (frais, emploi du temps, périodes) ne s'ajoutent pas", async () => {
    const { service, replaceType } = build({});
    await service.generateAll({ config: { ...fullConfig, activeYear: false, fees: false, scheduleConfigured: false, gradingPeriods: false } });
    const byType = itemsByType(replaceType);
    expect(byType.get('config_active_year')).toHaveLength(1);
    expect(byType.get('config_fees')).toEqual([]);
    expect(byType.get('config_schedule')).toEqual([]);
    expect(byType.get('config_grading_periods')).toEqual([]);
  });

  it('décisions de conduite : message accordé', async () => {
    const { service, replaceType } = build({});
    await service.generateAll({ conductPendingStudents: 12, conductPendingClasses: 2 });
    expect(itemsByType(replaceType).get('conduct_decision_pending')?.[0].message).toBe('12 élèves attendent une décision de conduite (2 classes).');
    const second = build({});
    await second.service.generateAll({ conductPendingStudents: 1, conductPendingClasses: 1 });
    expect(itemsByType(second.replaceType).get('conduct_decision_pending')?.[0].message).toBe('1 élève attend une décision de conduite (1 classe).');
  });

  it('le compteur élèves à suivre utilise la source alignée sur la page', async () => {
    const { service, replaceType } = build({ warning: 9, critical: 9 });
    await service.generateAll({ studentsAtRiskCount: 4 });
    expect(itemsByType(replaceType).get('student_at_risk')?.[0].message).toBe('4 élèves à suivre');
  });
});

// Audit F-T7-30 (décision Serge) : au-delà de ±10 points spontanés, la direction est prévenue.
describe('notes spontanées importantes', () => {
  const grade = {
    evaluationId: 'e1', adjustment: -12.5, comment: 'Fraude au devoir', evaluationDate: '2026-11-10',
    studentName: 'KONÉ Awa', classId: 'c1', className: '6ème A', subjectId: 's1', subjectName: 'Maths',
    gradingPeriodId: 'p1', schoolYearId: 'y1', teacherName: 'M. Traoré',
  };

  it('crée une action par note avec le montant, la date, l\'auteur et le justificatif', async () => {
    const { service, replaceType } = build({});
    const repository = (service as unknown as { repository: { listHighSpontaneousGrades: ReturnType<typeof vi.fn> } }).repository;
    repository.listHighSpontaneousGrades.mockResolvedValue([grade]);
    await service.generateAll({});
    const call = replaceType.mock.calls.find(([type]) => type === 'spontaneous_grade_high');
    expect(call?.[1]).toEqual([{
      referenceId: 'e1',
      priority: 'medium',
      message: 'KONÉ Awa (6ème A, Maths) : -12,5 points le 10/11/2026, par M. Traoré. Justificatif : « Fraude au devoir »',
    }]);
    expect(repository.listHighSpontaneousGrades).toHaveBeenCalledWith(10);
  });

  it('le lien ouvre la vue des notes spontanées filtrée sur l\'élève', async () => {
    const { spontaneousGradeHref } = await import('../../src/modules/dashboard-actions/dashboard-actions.service.js');
    const href = spontaneousGradeHref(grade);
    expect(href.startsWith('/academic/evaluations?')).toBe(true);
    const params = new URLSearchParams(href.split('?')[1]);
    expect(Object.fromEntries(params)).toEqual({
      view: 'spontaneous', year: 'y1', period: 'p1', class: 'c1', subject: 's1', q: 'KONÉ Awa',
    });
  });
});

// Audit F-T7-33 : une source en erreur ne fige plus toute la liste.
describe('recalcul isolé par source', () => {
  it('une source en échec (null) garde ses actions, les autres types sont recalculés', async () => {
    const { service, replaceType } = build({});
    const result = await service.generateAll({ pendingValidations: null, config: null, conductPendingStudents: null, salaryPendingCount: 2 });
    const types = replaceType.mock.calls.map(([type]) => type);
    expect(types).not.toContain('validations_pending');
    expect(types).not.toContain('config_levels');
    expect(types).not.toContain('conduct_decision_pending');
    expect(types).toEqual(expect.arrayContaining(['salary_pending', 'payment_reminder_needed', 'spontaneous_grade_high']));
    expect(result.failed).toEqual(expect.arrayContaining(['validations_pending', 'config_levels', 'conduct_decision_pending']));
  });

  it('une requête interne en erreur n\'empêche pas les types suivants', async () => {
    const { service, replaceType } = build({});
    const repository = (service as unknown as { repository: { listBlockedClasses: ReturnType<typeof vi.fn> } }).repository;
    repository.listBlockedClasses.mockRejectedValue(new Error('relation does not exist'));
    const result = await service.generateAll({});
    const types = replaceType.mock.calls.map(([type]) => type);
    expect(types).not.toContain('report_cards_blocked');
    expect(types).toEqual(expect.arrayContaining(['spontaneous_grade_high', 'payment_reminder_needed', 'dossier_incomplete']));
    expect(result.failed).toEqual(['report_cards_blocked']);
  });
});

describe('describeClaimAwaitingDirection', () => {
  const base = { claimId: 'c', subjectName: 'Anglais', className: '6ème A', periodLabel: 'Trimestre 3', teacherOutcome: null };
  it('formule l’action attendue de la direction selon l’étape', () => {
    expect(describeClaimAwaitingDirection({ ...base, status: 'open', phase: 'before' }))
      .toBe('Réclamation de note en Anglais en 6ème A (Trimestre 3) : décision à prendre.');
    expect(describeClaimAwaitingDirection({ ...base, status: 'corrected', phase: 'generated', teacherOutcome: 'corrected' }))
      .toContain('la note est corrigée. Régénérez les bulletins');
    expect(describeClaimAwaitingDirection({ ...base, status: 'corrected', phase: 'before', teacherOutcome: 'grade_maintained' }))
      .toContain('le professeur maintient la note. Prenez acte puis clôturez-la.');
    expect(describeClaimAwaitingDirection({ ...base, status: 'regenerated', phase: 'published' }))
      .toContain('republiez-les');
  });
});

describe('liens des alertes (notifications et actions prioritaires)', () => {
  it("les bulletins bloqués ouvrent la page Bulletins sur la classe, l'année et la période concernées", async () => {
    const { service } = build({});
    const [item] = await service.listOpen();
    expect(item?.href).toBe('/academic/report-cards?schoolYearId=y1&classId=c1&gradingPeriodId=p1');
  });

  it('reportCardsBlockedHref encode les trois identifiants', () => {
    expect(reportCardsBlockedHref({ classId: 'c', gradingPeriodId: 'p', schoolYearId: 'y' }))
      .toBe('/academic/report-cards?schoolYearId=y&classId=c&gradingPeriodId=p');
  });
});

describe('QR de salle à régénérer', () => {
  it('une action par salle au seuil de scans, réservée à la direction', async () => {
    const { service, replaceType, repository } = build({});
    repository.listRoomsWithQrScanAlert.mockResolvedValue([
      { roomId: 'r1', roomName: 'Salle 101', scansCount: 2600 },
      { roomId: 'r2', roomName: 'Salle 202', scansCount: 2500 },
    ]);

    await service.generateAll({});

    expect(repository.listRoomsWithQrScanAlert).toHaveBeenCalledWith(2500);
    expect(itemsByTypeAndRef(replaceType).get('room_qr_regenerate')).toEqual([
      { referenceId: 'r1', priority: 'medium', message: describeRoomQrScanAlert({ roomId: 'r1', roomName: 'Salle 101', scansCount: 2600 }) },
      { referenceId: 'r2', priority: 'medium', message: describeRoomQrScanAlert({ roomId: 'r2', roomName: 'Salle 202', scansCount: 2500 }) },
    ]);
    expect(DIRECTOR_ONLY_ACTION_TYPES).toContain('room_qr_regenerate');
  });

  it('aucune salle au seuil : liste vide (l\'action existante est donc clôturée)', async () => {
    const { service, replaceType } = build({});
    await service.generateAll({});
    expect(itemsByTypeAndRef(replaceType).get('room_qr_regenerate')).toEqual([]);
  });

  it('message en français clair avec le nombre de scans', () => {
    const message = describeRoomQrScanAlert({ roomId: 'r1', roomName: 'Salle 101', scansCount: 2600 });
    expect(message).toMatch(/^Le QR de la salle Salle 101 a été scanné 2.600 fois : régénérez-le puis imprimez le nouveau code\.$/);
  });

  it('une source en erreur est isolée : les autres types sont recalculés', async () => {
    const { service, repository } = build({});
    repository.listRoomsWithQrScanAlert.mockRejectedValue(new Error('boom'));
    const result = await service.generateAll({});
    expect(result.failed).toContain('room_qr_regenerate');
    expect(result.failed).not.toContain('student_at_risk');
  });
});

const itemsByTypeAndRef = (replaceType: ReturnType<typeof vi.fn>) =>
  new Map(replaceType.mock.calls.map(([type, items]) => [type as string, items as Array<{ referenceId: string | null; priority: string; message: string }>]));

describe('actions non écartables (validations des pointages)', () => {
  it("un ancien rejet n'empêche pas la réapparition des validations, mais reste honoré pour les autres types", async () => {
    const { service, replaceType } = build({});
    await service.generateAll({ pendingValidations: 5, salaryPendingCount: 2, weeklyAbsenceCount: 9 });
    const optionsOf = (type: string) => replaceType.mock.calls.find(([called]) => called === type)?.[2];
    expect(optionsOf('validations_pending')).toEqual({ honorDismissal: false });
    expect(optionsOf('salary_pending')).toEqual({ honorDismissal: false });
    expect(optionsOf('report_cards_blocked')).toEqual({ honorDismissal: false });
    expect(optionsOf('teacher_absences_high')).toEqual({ honorDismissal: true });
  });

  it('listOpen indique quelles alertes peuvent être écartées', async () => {
    const { service, repository } = build({});
    repository.listOpen.mockResolvedValue([
      { id: 'v1', type: 'validations_pending', referenceId: null, priority: 'high', message: '5 décisions à prendre sur les pointages', generatedAt: '2026-11-23 10:00:00+00' },
      { id: 's1', type: 'salary_pending', referenceId: null, priority: 'medium', message: '2 fiches de salaire à terminer', generatedAt: '2026-11-23 10:00:00+00' },
      { id: 'b1', type: 'report_cards_blocked', referenceId: 'c1', priority: 'medium', message: 'En 6ème A…', generatedAt: '2026-11-23 10:00:00+00' },
      { id: 'a1', type: 'teacher_absences_high', referenceId: null, priority: 'high', message: '9 absences', generatedAt: '2026-11-23 10:00:00+00' },
    ]);
    const items = await service.listOpen();
    expect(items.map((item) => [item.type, item.dismissible])).toEqual([
      ['validations_pending', false], ['salary_pending', false], ['report_cards_blocked', false], ['teacher_absences_high', true],
    ]);
  });

  it("resolve interdit la clôture manuelle des validations, même pour le directeur", async () => {
    const { service, repository } = build({});
    const resolve = vi.fn().mockResolvedValue(false);
    Object.assign(repository, { resolve });
    await service.resolve('v1', 'u1', { isDirector: true });
    const directorExcluded = resolve.mock.calls[0][2] as string[];
    expect(directorExcluded).toEqual(expect.arrayContaining(['validations_pending', 'salary_pending', 'report_cards_blocked']));
    expect(directorExcluded).not.toContain('teacher_absences_high');
    expect(directorExcluded).not.toContain('spontaneous_grade_high');
    await service.resolve('v1', 'u2', { isDirector: false });
    expect(resolve.mock.calls[1][2]).toEqual(expect.arrayContaining(['validations_pending', ...DIRECTOR_ONLY_ACTION_TYPES]));
  });
});

describe('classement des alertes : action (non masquable) ou consultation (masquable)', () => {
  it('toute alerte qui appelle une action est non masquable ; seules les alertes de consultation se masquent', async () => {
    const { service, repository } = build({});
    const actionTypes = [
      'validations_pending', 'salary_pending', 'commission_overdue', 'report_cards_blocked', 'report_card_claim_action',
      'conduct_decision_pending', 'room_qr_regenerate', 'config_active_year', 'config_school_info', 'config_levels',
      'config_subjects', 'config_rooms', 'config_fees', 'config_required_documents', 'config_schedule',
      'config_grading_periods', 'config_calendar_dates', 'config_teachers', 'config_reminder_rules', 'config_risk_rules', 'config_document_identity',
      'config_classes', 'config_teaching_assignments', 'config_teacher_credentials', 'config_parent_alerts',
    ];
    const consultationTypes = ['teacher_absences_high', 'student_at_risk', 'teacher_at_risk', 'spontaneous_grade_high', 'config_staff_accounts'];
    repository.listOpen.mockResolvedValue([...actionTypes, ...consultationTypes].map((type) => (
      { id: type, type, referenceId: null, priority: 'medium', message: 'm', generatedAt: '2026-11-23 10:00:00+00' })));
    const items = await service.listOpen();
    for (const item of items) expect(item.dismissible, item.type).toBe(consultationTypes.includes(item.type));
  });
});

describe('mise en route : ordre et dépendances', () => {
  const emptySchool = {
    ...fullConfig, levels: false, subjects: false, rooms: false, fees: false, teachers: false, requiredDocuments: false,
    classes: false, teachingAssignments: false, scheduleConfigured: false, staffAccounts: false, calendarConfirmed: false,
  };
  const openTypes = async (config: typeof fullConfig) => {
    const { service, replaceType } = build({});
    await service.generateAll({ config });
    return [...itemsByType(replaceType)].filter(([type, items]) => type.startsWith('config_') && items.length > 0).map(([type]) => type);
  };

  it('école neuve : ni emploi du temps, ni affectation, ni classe avant les niveaux', async () => {
    expect(await openTypes(emptySchool)).toEqual(['config_levels', 'config_rooms', 'config_calendar_dates', 'config_staff_accounts', 'config_teachers']);
  });

  it('une classe et un professeur : l’affectation est demandée avant l’emploi du temps', async () => {
    const types = await openTypes({ ...fullConfig, teachingAssignments: false, scheduleConfigured: false, teachersAwaitingCredentials: 2 });
    expect(types).toEqual(['config_teaching_assignments', 'config_teacher_credentials']);
    expect(await openTypes({ ...fullConfig, scheduleConfigured: false })).toEqual(['config_schedule']);
  });

  it('accorde le rappel des identifiants', async () => {
    const { service, replaceType } = build({});
    await service.generateAll({ config: { ...fullConfig, teachersAwaitingCredentials: 1 } });
    expect(itemsByType(replaceType).get('config_teacher_credentials')?.[0].message).toMatch(/^1 professeur n’a pas encore reçu ses identifiants/);
  });

  it('Alertes Parents : à configurer seulement si le service payant est activé sans tarif', async () => {
    expect(await openTypes({ ...fullConfig, parentAlertsActive: false, parentAlertsConfigured: false })).toEqual([]);
    expect(await openTypes({ ...fullConfig, parentAlertsActive: true, parentAlertsConfigured: false })).toEqual(['config_parent_alerts']);
    expect(await openTypes({ ...fullConfig, parentAlertsActive: true, parentAlertsConfigured: true })).toEqual([]);
  });

  it('pas de rappel personnel quand le plan n’autorise aucun compte', async () => {
    expect(await openTypes({ ...fullConfig, staffAllowed: false, staffAccounts: false })).toEqual([]);
  });

  it('range la mise en route dans son ordre sans déplacer les autres alertes ; seul le rappel personnel s’écarte', async () => {
    const { service, repository } = build({});
    const row = (type: string, priority: string) => ({ id: type, type, referenceId: null, priority, message: 'm', generatedAt: '' });
    repository.listOpen.mockResolvedValue([
      row('config_schedule', 'high'), row('validations_pending', 'high'), row('salary_pending', 'medium'),
      row('config_staff_accounts', 'medium'), row('config_levels', 'high'),
    ]);
    const items = await service.listOpen();
    expect(items.map((item) => item.type)).toEqual(['config_levels', 'validations_pending', 'salary_pending', 'config_staff_accounts', 'config_schedule']);
    expect(items.filter((item) => item.dismissible).map((item) => item.type)).toEqual(['config_staff_accounts']);
    expect(items[1].setupOrder).toBeNull();
  });
});
