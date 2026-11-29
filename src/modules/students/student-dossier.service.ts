import {
  StudentDossierRepository,
  type DossierEvent,
  type StudentDossierProfile,
} from './student-dossier.repository.js';

export type DossierViewerRole = 'director' | 'staff' | 'teacher' | 'super_admin';

export class StudentDossierError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'StudentDossierError';
  }
}

export type StudentDossier = {
  student: StudentDossierProfile;
  events: DossierEvent[];
};

export class StudentDossierService {
  constructor(private readonly repository: StudentDossierRepository) {}

  async getDossier(input: {
    studentId: string;
    role: DossierViewerRole;
    userId: string;
    date: string;
    visibility?: { enrollments: boolean; payments: boolean; reportCards: boolean; enrollmentDocuments: boolean; profileDocuments: boolean };
  }): Promise<StudentDossier> {
    const student = await this.repository.findStudentProfile(input.studentId);
    if (!student) {
      throw new StudentDossierError('Élève introuvable.', 404, 'STUDENT_NOT_FOUND');
    }

    if (input.role === 'teacher') {
      const teacherId = await this.repository.findTeacherIdByUserId(input.userId);
      if (!teacherId || !(await this.repository.teacherCanAccessStudent(teacherId, input.studentId, input.date))) {
        throw new StudentDossierError('Accès refusé.', 403, 'FORBIDDEN');
      }
      return {
        student,
        events: await this.repository.listEvents(input.studentId, teacherId, input.visibility ?? { enrollments: false, payments: false, reportCards: false, enrollmentDocuments: false, profileDocuments: false }),
      };
    }

    return {
      student,
      events: await this.repository.listEvents(input.studentId, null, input.visibility ?? { enrollments: true, payments: true, reportCards: true, enrollmentDocuments: true, profileDocuments: true }),
    };
  }
}
