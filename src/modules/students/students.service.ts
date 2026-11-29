import { db as defaultGlobalDb } from '../../shared/database/db.js';
import { emit } from '../../shared/events/event-bus.js';
import type { StudentAbsentPayload } from '../../shared/events/events.types.js';
import { isMatriculeUniqueViolation, trimMatricule } from '../../shared/utils/matricule.js';

import { ParentAccountsRepository } from '../parents/parent-accounts.repository.js';
import {
  createTemporaryParentCredentials,
  ParentAccountsService,
} from '../parents/parent-accounts.service.js';
import type { NotificationJobData } from '../notifications/notifications.queue.js';

import { StudentsRepository } from './students.repository.js';
import { buildExportWorkbook, exportFileName, type ExportColumn } from '../../shared/export/xlsx-safe.js';
import { getCountryName } from '../../shared/utils/nationality.js';
import { formatFirstNames, formatLastName } from '../../shared/utils/person-name.js';
import type {
  AbsenceStatsQuery,
  AttendanceHistoryQuery,
  AttendanceStudentRecord,
  CreateStudentInput,
  ExcuseAbsenceInput,
  ExcusedAbsenceRecord,
  PaginationMeta,
  StudentAbsenceDetailRecord,
  StudentAbsenceStatRecord,
  StudentDetailRecord,
  CurrentStudentProfile,
  HistoricalStudentProfile,
  StudentRecord,
  StudentAbsencesQuery,
  StudentsExportQuery,
  StudentsListQuery,
  TodayAbsenceGroup,
  UpdateStudentInput,
} from './students.types.js';
import { logSwallowed } from '../../shared/observability/logger.js';

export class StudentsModuleError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'StudentsModuleError';
  }
}

type EventEmitter = (event: 'student.absent', payload: StudentAbsentPayload) => Promise<void> | void;

type ServiceDependencies = {
  eventEmitter: EventEmitter;
  defaultSchoolPhone: string;
  createParentCredentials: typeof createTemporaryParentCredentials;
  notifyParentAccess: (input: {
    parentId: string;
    phone: string;
    temporaryPassword: string;
  }) => Promise<void>;
  schemaName?: string;
};

const DEFAULT_DEPENDENCIES: ServiceDependencies = {
  eventEmitter: emit,
  // Facultatif (audit T9) : vide → la mention « Contact école » est retirée du SMS.
  defaultSchoolPhone: process.env.DEFAULT_SCHOOL_PHONE?.trim() ?? '',
  createParentCredentials: createTemporaryParentCredentials,
  notifyParentAccess: async () => undefined,
};

const toPaginationMeta = (page: number, limit: number, total: number): PaginationMeta => ({
  page,
  limit,
  total,
  totalPages: total === 0 ? 0 : Math.ceil(total / limit),
});

const isDbConstraintError = (error: unknown, code: string): boolean => {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  return (error as { code?: string }).code === code;
};

type StudentProfileVisibility = { attendance: boolean; documents: boolean };
const fullStudentProfileVisibility: StudentProfileVisibility = { attendance: true, documents: true };

const visibleStudentDetail = (student: StudentDetailRecord, visibility: StudentProfileVisibility): StudentDetailRecord => ({
  ...student,
  ...(!visibility.attendance ? { absenceSummary: { total: 0, excused: 0, thisMonth: 0, thisWeek: 0 }, recentAbsences: [], parentSms: [] } : {}),
  ...(!visibility.documents ? { documents: [] } : {}),
});

export const STUDENT_EXPORT_COLUMNS: readonly ExportColumn[] = [
  { header: 'Matricule', key: 'matricule', width: 16 },
  { header: 'Nom', key: 'lastName', width: 24 },
  { header: 'Prénoms', key: 'firstNames', width: 28 },
  { header: 'Sexe', key: 'sex', width: 8 },
  { header: 'Date de naissance', key: 'birthDate', width: 18 },
  { header: 'Lieu de naissance', key: 'birthPlace', width: 22 },
  { header: 'Nationalité', key: 'nationality', width: 14 },
  { header: 'Niveau', key: 'level', width: 16 },
  { header: 'Classe', key: 'className', width: 16 },
  { header: 'Statut d’inscription', key: 'enrollmentStatus', width: 22 },
  { header: 'Redoublant', key: 'repeating', width: 12 },
  { header: 'Parent 1 : nom', key: 'parent1Name', width: 28 },
  { header: 'Parent 1 : téléphone', key: 'parent1Phone', width: 20 },
  { header: 'Parent 1 : e-mail', key: 'parent1Email', width: 28 },
  { header: 'Parent 2 : nom', key: 'parent2Name', width: 28 },
  { header: 'Parent 2 : téléphone', key: 'parent2Phone', width: 20 },
];

const ENROLLMENT_STATUS_LABELS: Record<string, string> = {
  confirmed: 'Inscrit',
  pending_cashier: 'En attente de caisse',
  pending_dossier: 'Dossier à compléter',
  blocked_unpaid: 'Bloqué (impayé)',
};

const toFrenchDate = (value: string | null): string => {
  const match = value ? /^(\d{4})-(\d{2})-(\d{2})/.exec(value) : null;
  return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
};

export class StudentsService {
  private readonly deps: ServiceDependencies;

  constructor(
    private readonly repository: StudentsRepository,
    deps: Partial<ServiceDependencies> = {}
  ) {
    this.deps = { ...DEFAULT_DEPENDENCIES, ...deps };
  }

  async listStudents(query: StudentsListQuery): Promise<{
    data: StudentRecord[];
    pagination: PaginationMeta;
  }> {
    const { rows, total } = await this.repository.listStudents(query);
    return { data: rows, pagination: toPaginationMeta(query.page, query.limit, total) };
  }

  /** Export Excel des élèves de l'année choisie (active par défaut), sans aucune donnée financière. */
  async exportStudents(query: StudentsExportQuery): Promise<{ buffer: Buffer; fileName: string }> {
    const year = await this.repository.findExportSchoolYear(query.school_year_id);
    if (!year) throw new StudentsModuleError('Année scolaire introuvable.', 404, 'SCHOOL_YEAR_NOT_FOUND');
    const filters = { ...query, school_year_id: undefined };
    const rows = await this.repository.listStudentsForExport(filters, year.id);
    const buffer = await buildExportWorkbook({
      name: 'Élèves',
      columns: STUDENT_EXPORT_COLUMNS,
      rows: rows.map((row) => ({
        matricule: row.matricule,
        lastName: formatLastName(row.last_name),
        firstNames: formatFirstNames(row.first_name),
        sex: row.sex,
        birthDate: toFrenchDate(row.birth_date),
        birthPlace: row.birth_place,
        nationality: row.nationality ? getCountryName(row.nationality) : '',
        level: row.level_name,
        className: row.class_name,
        enrollmentStatus: ENROLLMENT_STATUS_LABELS[row.enrollment_status] ?? row.enrollment_status,
        repeating: row.is_repeating === null ? '' : row.is_repeating ? 'Oui' : 'Non',
        parent1Name: row.parent_name,
        parent1Phone: row.parent_phone,
        parent1Email: row.parent_email,
        parent2Name: row.parent_name_2,
        parent2Phone: row.parent_phone_2,
      })),
    });
    return { buffer, fileName: exportFileName('eleves', year.label) };
  }

  async listFinancialProfiles(query: StudentsListQuery): Promise<{
    data: StudentRecord[];
    pagination: PaginationMeta;
  }> {
    const { rows, total } = await this.repository.listStudents(query, 'financial');
    return { data: rows, pagination: toPaginationMeta(query.page, query.limit, total) };
  }

  async listHistoryProfiles(query: StudentsListQuery): Promise<{
    data: StudentRecord[];
    pagination: PaginationMeta;
  }> {
    const { rows, total } = await this.repository.listStudents(query, 'history');
    return { data: rows, pagination: toPaginationMeta(query.page, query.limit, total) };
  }

  async teacherCanAccessClass(input: {
    teacherUserId: string;
    classId: string;
  }): Promise<boolean> {
    return this.repository.teacherHasClassAccess(input);
  }

  async createStudent(input: CreateStudentInput): Promise<StudentRecord> {
    if (input.class_id && !(await this.repository.classIsInOpenSchoolYear(input.class_id))) {
      throw new StudentsModuleError('L’année scolaire de la classe doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
    }
    if (input.is_assigned !== null && this.deps.schemaName && !(await this.repository.isStudentAssignmentEnabled(this.deps.schemaName))) {
      throw new StudentsModuleError('Le statut affecté est désactivé pour cette école', 409, 'STUDENT_ASSIGNMENT_DISABLED');
    }
    try {
      const result = await this.repository.createStudent(
        { ...input, matricule: trimMatricule(input.matricule) },
        this.deps.createParentCredentials
      );
      const parent = result.parentProvisioning;
      if (parent?.created && parent.temporaryPassword) {
        try {
          await this.deps.notifyParentAccess({
            parentId: parent.parentId,
            phone: parent.phone,
            temporaryPassword: parent.temporaryPassword,
          });
        } catch (error) {
          logSwallowed('students.parent-access-sms', error);
          // La création élève/parent est validée même si le fournisseur ou la
          // file SMS est indisponible. access_sent_at reste NULL pour un retry.
        }
      }
      return result.student;
    } catch (error) {
      if (error instanceof Error && error.message === 'Classe introuvable.') {
        throw new StudentsModuleError('Classe introuvable.', 404, 'CLASS_NOT_FOUND');
      }
      if (isMatriculeUniqueViolation(error)) {
        throw new StudentsModuleError(
          'Ce matricule est déjà utilisé par un autre élève',
          409,
          'MATRICULE_ALREADY_EXISTS'
        );
      }
      if (isDbConstraintError(error, '23503')) {
        throw new StudentsModuleError('Classe introuvable.', 404, 'CLASS_NOT_FOUND');
      }
      throw error;
    }
  }

  async updateStudent(studentId: string, input: UpdateStudentInput): Promise<StudentRecord> {
    if (input.class_id && !(await this.repository.classIsInOpenSchoolYear(input.class_id))) {
      throw new StudentsModuleError('L’année scolaire de la classe doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
    }
    if (input.is_assigned !== undefined && input.is_assigned !== null && this.deps.schemaName && !(await this.repository.isStudentAssignmentEnabled(this.deps.schemaName))) {
      throw new StudentsModuleError('Le statut affecté est désactivé pour cette école', 409, 'STUDENT_ASSIGNMENT_DISABLED');
    }
    try {
      const result = await this.repository.updateStudent(
        studentId,
        { ...input, ...(input.matricule !== undefined ? { matricule: trimMatricule(input.matricule) } : {}) },
        this.deps.createParentCredentials
      );
      if (!result) throw new StudentsModuleError('Élève introuvable.', 404, 'STUDENT_NOT_FOUND');
      const parent = result.parentProvisioning;
      if (parent?.created && parent.temporaryPassword) {
        try {
          await this.deps.notifyParentAccess({
            parentId: parent.parentId,
            phone: parent.phone,
            temporaryPassword: parent.temporaryPassword,
          });
        } catch (error) {
          logSwallowed('students.parent-access-sms', error);
          // Non-bloquant : le compte reste identifiable par access_sent_at NULL.
        }
      }
      return result.student;
    } catch (error) {
      if (error instanceof StudentsModuleError) throw error;
      if (error instanceof Error && error.message === 'Cette classe a des inscriptions : action impossible.') {
        throw new StudentsModuleError('Modifiez la classe depuis l’inscription de l’élève', 409, 'ENROLLMENT_CLASS_MANAGED');
      }
      if (isMatriculeUniqueViolation(error)) {
        throw new StudentsModuleError(
          'Ce matricule est déjà utilisé par un autre élève',
          409,
          'MATRICULE_ALREADY_EXISTS'
        );
      }
      if (isDbConstraintError(error, '23503')) {
        throw new StudentsModuleError('Classe introuvable.', 404, 'CLASS_NOT_FOUND');
      }
      throw error;
    }
  }

  async softDeleteStudent(studentId: string): Promise<StudentRecord> {
    // Audit F-T7-28 / Q-T7f-1 : la suppression est réservée aux fiches créées
    // par erreur ; un élève inscrit ou ayant payé garde son historique.
    if (await this.repository.hasConfirmedHistory(studentId)) {
      throw new StudentsModuleError(
        'Cet élève a une inscription confirmée ou des paiements : sa fiche ne peut pas être supprimée.',
        409,
        'STUDENT_HAS_HISTORY'
      );
    }
    const student = await this.repository.softDeleteStudent(studentId);
    if (!student) throw new StudentsModuleError('Élève introuvable.', 404, 'STUDENT_NOT_FOUND');
    return student;
  }

  async getStudentDetail(studentId: string, visibility: StudentProfileVisibility = fullStudentProfileVisibility): Promise<StudentDetailRecord> {
    const student = await this.repository.findStudentDetailById(studentId);
    if (!student) throw new StudentsModuleError('Élève introuvable.', 404, 'STUDENT_NOT_FOUND');
    return visibleStudentDetail(student, visibility);
  }

  async getCurrentStudentProfile(studentId: string, visibility: StudentProfileVisibility = fullStudentProfileVisibility): Promise<CurrentStudentProfile> {
    const activeSchoolYear = await this.repository.findCurrentConfirmedSchoolYear(studentId);
    if (!activeSchoolYear) {
      throw new StudentsModuleError('L’élève n’est pas inscrit pour l’année scolaire active.', 404, 'STUDENT_NOT_CURRENTLY_ENROLLED');
    }
    const student = await this.repository.findStudentDetailById(studentId);
    if (!student) throw new StudentsModuleError('Élève introuvable.', 404, 'STUDENT_NOT_FOUND');
    const isRepeating = await this.repository.findEnrollmentRepeating(studentId, activeSchoolYear.id);
    return { ...visibleStudentDetail(student, visibility), activeSchoolYear, isRepeating };
  }

  async getHistoricalStudentProfile(studentId: string, visibility: StudentProfileVisibility = fullStudentProfileVisibility): Promise<HistoricalStudentProfile> {
    const [student, activeSchoolYear, confirmedInActiveYear, latestConfirmedSchoolYear] = await Promise.all([
      this.repository.findStudentDetailById(studentId),
      this.repository.findActiveSchoolYear(),
      this.repository.hasConfirmedEnrollmentInActiveSchoolYear(studentId),
      this.repository.findLatestHistoricalConfirmedSchoolYear(studentId),
    ]);
    if (!student) throw new StudentsModuleError('Élève introuvable.', 404, 'STUDENT_NOT_FOUND');
    const isRepeating = await this.repository.findEnrollmentRepeating(studentId, latestConfirmedSchoolYear?.id);
    return { ...visibleStudentDetail(student, visibility), activeSchoolYear, latestConfirmedSchoolYear, confirmedInActiveYear, isRepeating };
  }

  async excuseAbsence(
    attendanceId: string,
    input: ExcuseAbsenceInput,
    excusedBy: string
  ): Promise<ExcusedAbsenceRecord> {
    // Check the absence exists first
    const absence = await this.repository.findAbsenceById(attendanceId);
    if (!absence) {
      throw new StudentsModuleError('Absence introuvable.', 404, 'ABSENCE_NOT_FOUND');
    }
    if (absence.status === 'excused') {
      throw new StudentsModuleError('Cette absence est déjà justifiée.', 409, 'ALREADY_EXCUSED');
    }
    if (absence.status !== 'absent') {
      throw new StudentsModuleError(
        'Seules les absences peuvent être justifiées.',
        422,
        'INVALID_STATUS_FOR_EXCUSE'
      );
    }

    const excused = await this.repository.excuseAbsence(attendanceId, input.reason, excusedBy);
    if (!excused) {
      // Race condition: another request excused it between the check and the UPDATE
      throw new StudentsModuleError('Cette absence est déjà justifiée.', 409, 'ALREADY_EXCUSED');
    }
    return excused;
  }

  async listAttendanceHistory(query: AttendanceHistoryQuery): Promise<{
    data: AttendanceStudentRecord[];
    pagination: PaginationMeta;
  }> {
    const { rows, total } = await this.repository.listAttendanceHistory(query);
    return { data: rows, pagination: toPaginationMeta(query.page, query.limit, total) };
  }

  async listTodayAbsences(date?: string): Promise<TodayAbsenceGroup[]> {
    const rows = await this.repository.listTodayAbsences(date);

    const grouped = new Map<string, TodayAbsenceGroup>();
    for (const row of rows) {
      const key = `${row.classId}:${row.className}`;
      const existing = grouped.get(key);
      const entry = {
        studentId: row.studentId,
        studentFirstName: row.studentFirstName,
        studentLastName: row.studentLastName,
        studentMatricule: row.studentMatricule,
        scheduleId: row.scheduleId,
        date: row.date,
        createdAt: row.createdAt,
        smsStatus: row.smsStatus,
        smsNotified: row.smsNotified,
        status: row.status,
      };

      if (existing) {
        existing.absences.push(entry);
      } else {
        grouped.set(key, { classId: row.classId, className: row.className, absences: [entry] });
      }
    }

    return Array.from(grouped.values());
  }

  async getAbsenceStats(query: AbsenceStatsQuery): Promise<StudentAbsenceStatRecord[]> {
    return this.repository.getStudentAbsenceStats(query);
  }

  async getLevelName(levelId: string): Promise<string | null> {
    return this.repository.getLevelName(levelId);
  }

  async getStudentAbsences(
    studentId: string,
    query: StudentAbsencesQuery
  ): Promise<StudentAbsenceDetailRecord[]> {
    return this.repository.getStudentAbsenceDetails(studentId, query);
  }
}

export const buildStudentsService = (
  tenantDb: ConstructorParameters<typeof StudentsRepository>[0],
  globalDb: ConstructorParameters<typeof StudentsRepository>[1] = defaultGlobalDb,
  options: {
    schemaName?: string;
    smsQueue?: {
      add: (
        name: string,
        data: NotificationJobData,
        options?: Record<string, unknown>
      ) => Promise<unknown>;
    };
  } = {}
) => {
  const parentAccounts = new ParentAccountsService(
    new ParentAccountsRepository(tenantDb),
    { smsQueue: options.smsQueue }
  );

  return new StudentsService(new StudentsRepository(tenantDb, globalDb), {
    schemaName: options.schemaName,
    notifyParentAccess: async (input) => {
      if (!options.schemaName) return;
      await parentAccounts.queuePreparedAccess({ schemaName: options.schemaName, ...input });
    },
  });
};
