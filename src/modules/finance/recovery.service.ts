import { computeRecoveryRate } from './financial-cache.service.js';
import { RecoveryRepository, type RecoveryClassRow } from './recovery.repository.js';

export class RecoveryError extends Error {
  constructor(message: string, public readonly statusCode: number, public readonly code: string) {
    super(message);
  }
}

export type RecoveryMetrics = {
  studentCount: number; expected: number; paid: number;
  remaining: number; recoveryRate: number; studentsToFollow: number;
};

export const summarizeRecovery = (rows: readonly RecoveryClassRow[]): RecoveryMetrics => {
  const totals = rows.reduce((sum, row) => ({
    studentCount: sum.studentCount + Number(row.student_count),
    expected: sum.expected + Number(row.expected),
    paid: sum.paid + Number(row.paid),
    remaining: sum.remaining + Number(row.remaining),
    studentsToFollow: sum.studentsToFollow + Number(row.students_to_follow),
  }), { studentCount: 0, expected: 0, paid: 0, remaining: 0, studentsToFollow: 0 });
  return { ...totals, recoveryRate: computeRecoveryRate(totals.paid, totals.expected) };
};

export class RecoveryService {
  constructor(private readonly repository: RecoveryRepository) {}

  async getYears() {
    return { years: await this.repository.listYears() };
  }

  private async validate(yearId: string, levelId?: string, classId?: string): Promise<void> {
    if (!(await this.repository.yearExists(yearId))) {
      throw new RecoveryError('Année scolaire introuvable.', 404, 'SCHOOL_YEAR_NOT_FOUND');
    }
    if (levelId && !(await this.repository.levelExists(levelId, yearId))) {
      throw new RecoveryError('Le niveau ne fait pas partie de cette année scolaire.', 400, 'RECOVERY_LEVEL_OUT_OF_SCOPE');
    }
    if (classId && !(await this.repository.classExists(classId, yearId, levelId))) {
      throw new RecoveryError('La classe ne fait pas partie de cette année scolaire ou de ce niveau.', 400, 'RECOVERY_CLASS_OUT_OF_SCOPE');
    }
  }

  async getSummary(yearId: string, levelId?: string, classId?: string) {
    await this.validate(yearId, levelId, classId);
    const allClasses = await this.repository.listClasses(yearId);
    const classes = allClasses.filter((row) =>
      (!levelId || row.level_id === levelId) && (!classId || row.class_id === classId));
    const levels = [...new Set(classes.map((row) => row.level_id))].map((id) => {
      const levelClasses = classes.filter((row) => row.level_id === id);
      return { levelId: id, levelName: levelClasses[0]!.level_name, ...summarizeRecovery(levelClasses) };
    });
    return {
      schoolYearId: yearId,
      school: summarizeRecovery(allClasses),
      selection: summarizeRecovery(classes),
      levels,
      classes: classes.map((row) => ({
        classId: row.class_id, className: row.class_name,
        levelId: row.level_id, levelName: row.level_name,
        ...summarizeRecovery([row]),
      })),
    };
  }

  async getClassStudents(yearId: string, classId: string, levelId: string | undefined, page: number, limit: number, search?: string, status?: 'late' | 'up_to_date') {
    await this.validate(yearId, levelId, classId);
    const term = search?.trim() || undefined;
    const [total, counts] = await Promise.all([
      this.repository.countClassStudents(yearId, classId, term, status),
      this.repository.countClassStudentsByStatus(yearId, classId),
    ]);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const currentPage = Math.min(page, totalPages);
    const students = await this.repository.listClassStudents(yearId, classId, limit, (currentPage - 1) * limit, term, status);
    return {
      students: students.map((row) => ({
        studentId: row.student_id, name: row.full_name, matricule: row.matricule,
        status: row.status, expected: Number(row.expected), paid: Number(row.paid),
        remaining: Number(row.remaining), daysLate: row.days_late,
      })),
      counts,
      pagination: { page: currentPage, limit, total, totalPages },
    };
  }

  /** Recherche globale d'un élève (nom ou matricule) dans le recouvrement d'une année, avec sa classe. */
  async searchStudents(input: { yearId: string; levelId?: string; classId?: string; search: string; status?: 'late' | 'up_to_date'; page: number; limit: number }) {
    await this.validate(input.yearId, input.levelId, input.classId);
    const search = input.search.trim();
    const total = await this.repository.countStudentsSearch({ ...input, search });
    const totalPages = Math.max(1, Math.ceil(total / input.limit));
    const page = Math.min(input.page, totalPages);
    const students = await this.repository.listStudentsSearch({ ...input, search, limit: input.limit, offset: (page - 1) * input.limit });
    return {
      students: students.map((row) => ({
        studentId: row.student_id, name: row.full_name, matricule: row.matricule,
        status: row.status, expected: Number(row.expected), paid: Number(row.paid),
        remaining: Number(row.remaining), daysLate: row.days_late,
        classId: row.class_id, className: row.class_name, levelId: row.level_id, levelName: row.level_name,
      })),
      pagination: { page, limit: input.limit, total, totalPages },
    };
  }
}
