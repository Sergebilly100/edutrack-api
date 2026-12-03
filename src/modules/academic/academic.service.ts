import { AcademicRepository } from './academic.repository.js';
import {
  getSchoolYearConsistencyIssue,
  getDefaultEndOfYearReviewStartDate,
  type CreateClassInput,
  type CreateLevelInput,
  type CreateSchoolYearInput,
  type SchoolYearConsistencyInput,
  type UpdateClassInput,
  type UpdateLevelInput,
  type UpdateSchoolYearInput,
} from './academic.types.js';

export class AcademicModuleError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'AcademicModuleError';
  }
}

const getDbError = (error: unknown): { code: string; constraint: string } => {
  let current: unknown = error;

  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null) {
      break;
    }

    const code = 'code' in current ? String((current as { code?: unknown }).code ?? '') : '';
    if (code) {
      return {
        code,
        constraint:
          'constraint' in current
            ? String((current as { constraint?: unknown }).constraint ?? '')
            : '',
      };
    }

    current = 'cause' in current ? (current as { cause?: unknown }).cause : undefined;
  }

  return { code: '', constraint: '' };
};

const assertSchoolYearConsistency = (input: SchoolYearConsistencyInput): void => {
  const issue = getSchoolYearConsistencyIssue(input);
  if (issue) {
    throw new AcademicModuleError(issue, 400, 'INVALID_SCHOOL_YEAR');
  }
};

export class AcademicService {
  constructor(private readonly repository: AcademicRepository) {}

  async listSchoolYears() {
    return { schoolYears: (await this.repository.listSchoolYears()).filter((year) => year.status !== 'draft') };
  }

  async createSchoolYear(input: CreateSchoolYearInput) {
    const normalizedInput = {
      ...input,
      endOfYearReviewStartDate:
        input.endOfYearReviewStartDate ?? getDefaultEndOfYearReviewStartDate(input.endDate),
    };
    assertSchoolYearConsistency(normalizedInput);

    try {
      return await this.repository.createSchoolYear(normalizedInput);
    } catch (error) {
      const dbError = getDbError(error);
      if (
        dbError.code === '23505' &&
        dbError.constraint === 'school_years_one_active_idx'
      ) {
        throw new AcademicModuleError(
          'Une seule année scolaire peut être active.',
          409,
          'ACTIVE_SCHOOL_YEAR_CONFLICT'
        );
      }
      if (dbError.code === '23505') {
        throw new AcademicModuleError(
          'Cette année scolaire existe déjà.',
          409,
          'SCHOOL_YEAR_CONFLICT'
        );
      }
      throw error;
    }
  }

  async updateSchoolYear(id: string, input: UpdateSchoolYearInput) {
    const current = await this.repository.findSchoolYearById(id);
    if (!current) {
      throw new AcademicModuleError('Année scolaire introuvable.', 404, 'SCHOOL_YEAR_NOT_FOUND');
    }
    if (current.status !== 'active') {
      throw new AcademicModuleError('L’année scolaire doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
    }

    assertSchoolYearConsistency({
      label: current.label,
      startDate: current.startDate,
      endDate: current.endDate,
      endOfYearReviewStartDate: input.endOfYearReviewStartDate,
    });

    try {
      const updated = await this.repository.updateSchoolYear(id, input);
      if (!updated) {
        throw new AcademicModuleError('Année scolaire introuvable.', 404, 'SCHOOL_YEAR_NOT_FOUND');
      }
      return updated;
    } catch (error) {
      if (error instanceof AcademicModuleError) {
        throw error;
      }

      const dbError = getDbError(error);
      if (
        dbError.code === '23505' &&
        dbError.constraint === 'school_years_one_active_idx'
      ) {
        throw new AcademicModuleError(
          'Une seule année scolaire peut être active.',
          409,
          'ACTIVE_SCHOOL_YEAR_CONFLICT'
        );
      }
      if (dbError.code === '23505') {
        throw new AcademicModuleError(
          'Cette année scolaire existe déjà.',
          409,
          'SCHOOL_YEAR_CONFLICT'
        );
      }
      throw error;
    }
  }

  async deleteSchoolYear(id: string) {
    const current = await this.repository.findSchoolYearById(id);
    if (!current) {
      throw new AcademicModuleError('Année scolaire introuvable.', 404, 'SCHOOL_YEAR_NOT_FOUND');
    }
    if (current.status === 'active') {
      throw new AcademicModuleError(
        'Une année scolaire active ne peut pas être supprimée.',
        409,
        'ACTIVE_SCHOOL_YEAR_DELETE_FORBIDDEN'
      );
    }

    try {
      const deleted = await this.repository.deleteSchoolYear(id);
      if (!deleted) {
        throw new AcademicModuleError(
          'Une année scolaire active ne peut pas être supprimée.',
          409,
          'ACTIVE_SCHOOL_YEAR_DELETE_FORBIDDEN'
        );
      }
      return deleted;
    } catch (error) {
      if (error instanceof AcademicModuleError) {
        throw error;
      }
      if (getDbError(error).code === '23503') {
        throw new AcademicModuleError(
          'Cette année scolaire est utilisée par des classes : suppression impossible.',
          409,
          'SCHOOL_YEAR_IN_USE'
        );
      }
      throw error;
    }
  }

  async confirmSchoolYearCalendar(id: string) {
    const schoolYear = await this.repository.confirmSchoolYearCalendar(id);
    if (!schoolYear) {
      throw new AcademicModuleError(
        'Seul le calendrier de l’année active, avec toutes ses périodes, peut être confirmé.',
        409,
        'SCHOOL_YEAR_CALENDAR_NOT_CONFIRMABLE'
      );
    }
    return schoolYear;
  }

  async listLevels() {
    const activeSchoolYear = await this.repository.getActiveSchoolYear();
    if (activeSchoolYear) {
      await this.repository.adoptLegacyClassesForSchoolYear(activeSchoolYear.id);
    }
    return { levels: await this.repository.listLevels() };
  }

  async createLevel(input: CreateLevelInput) {
    try {
      return await this.repository.createLevel(input);
    } catch (error) {
      if (getDbError(error).code === '23505') {
        throw new AcademicModuleError('Ce niveau existe déjà.', 409, 'LEVEL_CONFLICT');
      }
      throw error;
    }
  }

  async updateLevel(id: string, input: UpdateLevelInput) {
    try {
      const level = await this.repository.updateLevel(id, input);
      if (!level) {
        throw new AcademicModuleError('Niveau introuvable.', 404, 'LEVEL_NOT_FOUND');
      }
      return level;
    } catch (error) {
      if (error instanceof AcademicModuleError) {
        throw error;
      }
      if (getDbError(error).code === '23505') {
        throw new AcademicModuleError('Ce niveau existe déjà.', 409, 'LEVEL_CONFLICT');
      }
      throw error;
    }
  }

  async deleteLevel(id: string) {
    try {
      const level = await this.repository.deleteLevel(id);
      if (!level) {
        throw new AcademicModuleError('Niveau introuvable.', 404, 'LEVEL_NOT_FOUND');
      }
      return level;
    } catch (error) {
      if (error instanceof AcademicModuleError) {
        throw error;
      }
      if (getDbError(error).code === '23503') {
        throw new AcademicModuleError(
          'Ce niveau est utilisé par des classes : suppression impossible.',
          409,
          'LEVEL_IN_USE'
        );
      }
      throw error;
    }
  }

  private async assertClassReferences(input: {
    levelId?: string;
    homeroomTeacherId?: string | null;
  }): Promise<void> {
    if (input.levelId) {
      const level = await this.repository.findLevelById(input.levelId);
      if (!level) {
        throw new AcademicModuleError('Niveau introuvable.', 400, 'CLASS_LEVEL_NOT_FOUND');
      }
    }

    if (input.homeroomTeacherId) {
      const exists = await this.repository.teacherExists(input.homeroomTeacherId);
      if (!exists) {
        throw new AcademicModuleError(
          'Professeur principal introuvable.',
          400,
          'HOMEROOM_TEACHER_NOT_FOUND'
        );
      }
    }
  }

  async listClasses(schoolYearId?: string) {
    const [activeSchoolYear, requestedSchoolYear] = await Promise.all([
      this.repository.getActiveSchoolYear(),
      schoolYearId ? this.repository.findSchoolYearById(schoolYearId) : Promise.resolve(null),
    ]);

    if (schoolYearId && !requestedSchoolYear) {
      throw new AcademicModuleError('Année scolaire introuvable.', 404, 'SCHOOL_YEAR_NOT_FOUND');
    }
    if (requestedSchoolYear?.status === 'draft') {
      throw new AcademicModuleError('L’année scolaire doit être ouverte par le support.', 409, 'SCHOOL_YEAR_NOT_OPEN');
    }

    if (activeSchoolYear) {
      await this.repository.adoptLegacyClassesForSchoolYear(activeSchoolYear.id);
    }

    const schoolYear = requestedSchoolYear ?? activeSchoolYear;
    const classes = schoolYear
      ? await this.repository.listClassesBySchoolYear(schoolYear.id)
      : [];

    return { schoolYear, activeSchoolYear, classes };
  }

  async createClass(input: CreateClassInput) {
    await this.assertClassReferences(input);

    try {
      const created = await this.repository.createClassForActiveYear(input);
      if (!created) {
        if (input.expectedSchoolYearId) {
          throw new AcademicModuleError(
            'L’année scolaire active a changé. Revenez à l’inscription pour vérifier le dossier.',
            409,
            'ACTIVE_SCHOOL_YEAR_CHANGED'
          );
        }
        throw new AcademicModuleError(
          'Aucune année scolaire active n’est configurée.',
          409,
          'ACTIVE_SCHOOL_YEAR_REQUIRED'
        );
      }
      return created;
    } catch (error) {
      if (error instanceof AcademicModuleError) {
        throw error;
      }
      const dbError = getDbError(error);
      if (dbError.code === '23505') {
        throw new AcademicModuleError(
          'Une classe active porte déjà ce nom pour cette année scolaire.',
          409,
          'CLASS_CONFLICT'
        );
      }
      if (dbError.code === '23503') {
        throw new AcademicModuleError('Classe invalide.', 400, 'INVALID_CLASS_REFERENCE');
      }
      throw error;
    }
  }

  async updateClass(id: string, input: UpdateClassInput) {
    const activeSchoolYear = await this.repository.getActiveSchoolYear();
    if (!activeSchoolYear) {
      throw new AcademicModuleError(
        'Aucune année scolaire active n’est configurée.',
        409,
        'ACTIVE_SCHOOL_YEAR_REQUIRED'
      );
    }
    await this.assertClassReferences(input);

    try {
      const updated = await this.repository.updateClassForActiveYear(id, input);
      if (!updated) {
        throw new AcademicModuleError(
          'Classe active introuvable pour l’année scolaire en cours.',
          404,
          'CLASS_NOT_FOUND'
        );
      }
      return updated;
    } catch (error) {
      if (error instanceof AcademicModuleError) {
        throw error;
      }
      const dbError = getDbError(error);
      if (dbError.code === '23505') {
        throw new AcademicModuleError(
          'Une classe active porte déjà ce nom pour cette année scolaire.',
          409,
          'CLASS_CONFLICT'
        );
      }
      if (dbError.code === '23503') {
        throw new AcademicModuleError('Classe invalide.', 400, 'INVALID_CLASS_REFERENCE');
      }
      throw error;
    }
  }

  async archiveClass(id: string) {
    const activeSchoolYear = await this.repository.getActiveSchoolYear();
    if (!activeSchoolYear) {
      throw new AcademicModuleError(
        'Aucune année scolaire active n’est configurée.',
        409,
        'ACTIVE_SCHOOL_YEAR_REQUIRED'
      );
    }

    const archived = await this.repository.archiveClassForActiveYear(id);
    if (!archived) {
      throw new AcademicModuleError(
        'Classe active introuvable pour l’année scolaire en cours.',
        404,
        'CLASS_NOT_FOUND'
      );
    }
    return archived;
  }
}

export const buildAcademicService = (
  db: ConstructorParameters<typeof AcademicRepository>[0]
): AcademicService => new AcademicService(new AcademicRepository(db));
