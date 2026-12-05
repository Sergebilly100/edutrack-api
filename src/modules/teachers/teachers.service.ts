import type {
  CreateTeacherInput,
  TeacherAttendanceStatsQuery,
  TeacherTeachingOptionsQuery,
  TeachersExportQuery,
  TeachersListQuery,
  UpdateTeacherInput,
} from './teachers.types.js';
import { TeachersRepository } from './teachers.repository.js';
import { dbErrorMentions, getDbErrorInfo } from '../../shared/utils/db-errors.js';
import { buildExportWorkbook, exportFileName, type ExportColumn } from '../../shared/export/xlsx-safe.js';
import { getCountryName } from '../../shared/utils/nationality.js';
import { getMaxUsersBySchemaName, lockTeacherQuota } from '../../shared/utils/users-limit.js';
import { canonicalizeSubject, canonicalizeSubjectList } from '../../shared/utils/subject-normalization.js';
import { defaultEmailSender } from '../notifications/notifications.service.js';
import { logger } from '../../shared/observability/logger.js';
import { isMatriculeUniqueViolation, trimMatricule } from '../../shared/utils/matricule.js';

export { TeachersModuleError } from './teachers.types.js';
import { TeachersModuleError } from './teachers.types.js';
import { recordPasswordReset } from '../../shared/auth/token-version.js';

// Extrait les champs utiles d'une erreur PostgreSQL (driver pg / DrizzleQueryError).
// L'erreur Drizzle enveloppe l'erreur pg d'origine dans `cause`, qui porte
// code/constraint/detail. On regarde donc l'erreur ET sa cause.
const extractDbError = (error: unknown): { code: string; constraint: string; detail: string } => {
  const fromObject = (e: unknown) => {
    if (typeof e !== 'object' || e === null) return null;
    const { code, constraint, detail } = e as {
      code?: unknown;
      constraint?: unknown;
      detail?: unknown;
    };
    if (code === undefined && constraint === undefined && detail === undefined) return null;
    return {
      code: code === undefined ? '' : String(code),
      constraint: constraint === undefined ? '' : String(constraint),
      detail: detail === undefined ? '' : String(detail),
    };
  };

  const direct = fromObject(error);
  if (direct && direct.code) return direct;

  const cause = typeof error === 'object' && error !== null ? (error as { cause?: unknown }).cause : null;
  return fromObject(cause) ?? direct ?? { code: '', constraint: '', detail: '' };
};

// Traduit une collision phone/email (users_*_unique) en TeachersModuleError 409.
// Le téléphone et l'email sont uniques au sein du schéma tenant, tous rôles
// confondus (directeur, staff, autres profs). Retourne null si l'erreur n'est
// pas une de ces collisions - l'appelant relance alors l'erreur d'origine.
const toUserContactConflict = (error: unknown): TeachersModuleError | null => {
  const { code, constraint, detail } = extractDbError(error);
  if (code !== '23505') return null;

  if (constraint.includes('users_phone_unique') || detail.includes('(phone)')) {
    return new TeachersModuleError('Ce numéro de téléphone est déjà utilisé', 409, 'PHONE_ALREADY_EXISTS');
  }
  if (constraint.includes('users_email_unique') || detail.includes('(email)')) {
    return new TeachersModuleError('Cet email est déjà utilisé', 409, 'EMAIL_ALREADY_EXISTS');
  }
  return null;
};

const HOLDER_ROLE_LABELS: Record<string, string> = { director: 'direction', staff: 'personnel', teacher: 'professeur' };

/** « Déjà utilisé » ne suffit pas : on dit quel compte détient le contact, et que les comptes parents n'y sont pour rien. */
const describeContactConflict = async (
  conflict: TeachersModuleError,
  repository: TeachersRepository,
  contact: { phone?: string | null; email?: string | null },
  excludeUserId: string | null
): Promise<TeachersModuleError> => {
  const field = conflict.code === 'PHONE_ALREADY_EXISTS' ? 'phone' : 'email';
  const value = contact[field]?.trim();
  if (!value) return conflict;
  try {
    const holder = await repository.findContactHolder(field, value, excludeUserId);
    if (!holder) return conflict;
    const role = HOLDER_ROLE_LABELS[holder.role];
    const details = [role, holder.is_active ? null : 'compte désactivé'].filter(Boolean).join(', ');
    const subject = field === 'phone' ? 'Ce numéro de téléphone est déjà utilisé' : 'Cet email est déjà utilisé';
    return new TeachersModuleError(
      `${subject} par le compte de ${holder.name}${details ? ` (${details})` : ''}. Deux comptes professeur ou personnel ne peuvent pas le partager ; un compte parent, si.`,
      409,
      conflict.code
    );
  } catch (error) {
    logger.warn({ err: error, code: conflict.code }, '[teachers] Contact holder lookup failed');
    return conflict;
  }
};

// DTO partagé pour toutes les réponses du module teachers.
// Expose les deux dimensions distinctes :
//   • is_active    → accès au compte (table users)
//   • is_blocked   → blocage métier avec motif (table teachers)
type TeacherDTO = {
  id: string;
  name: string;
  first_name: string;
  last_name: string;
  matricule: string | null;
  birth_date: string | null;
  sex: 'M' | 'F' | null;
  nationality: string | null;
  birth_place: string | null;
  phone: string | null;
  email: string | null;
  profile_photo_url: string | null;
  type: 'vacataire' | 'permanent';
  subjects: string[];
  hourly_rate: number | null;
  monthly_salary: number | null;
  is_active: boolean;
  is_blocked: boolean;
  blocked_reason: string | null;
  blocked_at: Date | null;
  username: string;
  updated_at: Date | null;
  updated_by: string | null;
  updated_by_name: string | null;
  teaching_assignments: Array<{
    subjectId: string;
    subjectName: string;
    classId: string;
    className: string;
  }>;
  homeroom_classes: Array<{ id: string; name: string }>;
};

const toDTO = (row: {
  id: string;
  name: string;
  first_name: string;
  last_name: string;
  matricule: string | null;
  birth_date: string | null;
  sex: 'M' | 'F' | null;
  nationality: string | null;
  birth_place: string | null;
  phone: string | null;
  email: string | null;
  profile_photo_url?: string | null;
  type: 'vacataire' | 'permanent';
  subjects: string[];
  hourly_rate: number | null;
  monthly_salary: number | null;
  is_active: boolean;
  is_blocked: boolean;
  blocked_reason: string | null;
  blocked_at: Date | null;
  username: string;
  updated_at?: Date | null;
  updated_by?: string | null;
  updated_by_name?: string | null;
  teaching_assignments?: Array<{
    subjectId: string;
    subjectName: string;
    classId: string;
    className: string;
  }>;
  homeroom_classes?: Array<{ id: string; name: string }>;
}): TeacherDTO => ({
  id: row.id,
  name: row.name,
  first_name: row.first_name,
  last_name: row.last_name,
  matricule: row.matricule,
  birth_date: row.birth_date,
  sex: row.sex,
  nationality: row.nationality,
  birth_place: row.birth_place,
  phone: row.phone,
  email: row.email,
  profile_photo_url: row.profile_photo_url ?? null,
  type: row.type,
  subjects: row.subjects,
  hourly_rate: row.hourly_rate,
  monthly_salary: row.monthly_salary,
  is_active: row.is_active,
  is_blocked: row.is_blocked,
  blocked_reason: row.blocked_reason,
  blocked_at: row.blocked_at,
  username: row.username,
  updated_at: row.updated_at ?? null,
  updated_by: row.updated_by ?? null,
  updated_by_name: row.updated_by_name ?? null,
  teaching_assignments: row.teaching_assignments ?? [],
  homeroom_classes: row.homeroom_classes ?? [],
});

export const TEACHER_EXPORT_COLUMNS: readonly ExportColumn[] = [
  { header: 'Matricule', key: 'matricule', width: 16 },
  { header: 'Nom complet', key: 'name', width: 34 },
  { header: 'Sexe', key: 'sex', width: 8 },
  { header: 'Date de naissance', key: 'birthDate', width: 18 },
  { header: 'Lieu de naissance', key: 'birthPlace', width: 22 },
  { header: 'Nationalité', key: 'nationality', width: 14 },
  { header: 'Type', key: 'type', width: 14 },
  { header: 'Matières', key: 'subjects', width: 34 },
  { header: 'Classes', key: 'classes', width: 34 },
  { header: 'Téléphone', key: 'phone', width: 18 },
  { header: 'E-mail', key: 'email', width: 30 },
  { header: 'Statut', key: 'status', width: 12 },
];

const toFrenchDate = (value: string | null): string => {
  const match = value ? /^(\d{4})-(\d{2})-(\d{2})/.exec(value) : null;
  return match ? `${match[3]}/${match[2]}/${match[1]}` : '';
};

/** Vrai si la nouvelle liste ne fait que retirer des associations déjà détenues. */
const isRemovalOnly = (
  next: Array<{ subject_id: string; class_id: string }>,
  current: Array<{ subjectId: string; classId: string }> | undefined
): boolean => {
  const held = new Set((current ?? []).map((item) => `${item.subjectId}:${item.classId}`));
  return next.length < held.size && next.every((item) => held.has(`${item.subject_id}:${item.class_id}`));
};

// Garde de la base (migration 0087) : une association utilisée par un cours en cours ou à venir ne se retire pas.
const toScheduleAssignmentConflict = (error: unknown): TeachersModuleError | null => {
  if (getDbErrorInfo(error).code !== '23514' || !dbErrorMentions(error, 'Resolve active schedule subjects')) return null;
  return new TeachersModuleError(
    'Cette affectation est utilisée dans l’emploi du temps. Retirez ou réattribuez d’abord les cours de ce professeur pour cette matière et cette classe.',
    409,
    'ASSIGNMENT_USED_IN_SCHEDULE'
  );
};

export class TeachersService {
  constructor(private readonly repository: TeachersRepository) {}

  /**
   * @param holder Professeur modifié : seules les associations qu'il n'a pas encore sont contrôlées contre les autres,
   * pour qu'un doublon hérité n'empêche pas d'enregistrer le reste de sa fiche (ni de le retirer).
   */
  private async assertTeachingAssignments(
    assignments: Array<{ subject_id: string; class_id: string }> | undefined,
    repository = this.repository,
    holder?: { id: string; assignments: Array<{ subjectId: string; classId: string }> }
  ): Promise<void> {
    if (assignments === undefined) return;
    const uniqueAssignments = [...new Map(
      assignments.map((assignment) => [`${assignment.subject_id}:${assignment.class_id}`, assignment])
    ).values()];
    if (uniqueAssignments.length !== assignments.length) {
      throw new TeachersModuleError('Une association matière–classe ne peut apparaître qu’une fois', 400, 'DUPLICATE_TEACHING_ASSIGNMENT');
    }
    const validCount = await repository.countValidTeachingAssignments(uniqueAssignments);
    if (validCount !== uniqueAssignments.length) {
      throw new TeachersModuleError(
        'Chaque matière doit correspondre au niveau d’une classe active de l’année active',
        400,
        'INVALID_TEACHING_ASSIGNMENT'
      );
    }
    const held = new Set((holder?.assignments ?? []).map((item) => `${item.subjectId}:${item.classId}`));
    const added = uniqueAssignments.filter((item) => !held.has(`${item.subject_id}:${item.class_id}`));
    const [taken] = await repository.findTakenAssignments(added, holder?.id ?? null);
    if (taken) {
      throw new TeachersModuleError(
        `${taken.subject_name} en ${taken.class_name} est déjà attribuée à ${taken.teacher_name}`
        + `${taken.teacher_available ? '' : ' (compte bloqué ou désactivé)'}. `
        + 'Retirez cette affectation de sa fiche avant de l’attribuer à un autre professeur.',
        409,
        'TEACHING_ASSIGNMENT_TAKEN'
      );
    }
  }

  private async getHomeroomReminder(): Promise<Array<{ id: string; name: string }>> {
    try {
      return await this.repository.listClassesWithoutHomeroomTeacher();
    } catch {
      logger.warn({ code: 'HOMEROOM_REMINDER_UNAVAILABLE' }, 'Homeroom reminder unavailable');
      return [];
    }
  }

  async listTeachers(query: TeachersListQuery): Promise<{
    data: TeacherDTO[];
    pagination: { page: number; limit: number; total: number; totalPages: number };
  }> {
    const result = await this.repository.listTeachers(query);
    return {
      data: result.rows.map(toDTO),
      pagination: {
        page: query.page,
        limit: query.limit,
        total: result.total,
        totalPages: Math.ceil(result.total / query.limit) || 1,
      },
    };
  }

  async getTeacherById(teacherId: string): Promise<TeacherDTO> {
    const row = await this.repository.getTeacherById(teacherId);
    if (!row) {
      throw new TeachersModuleError('Professeur introuvable.', 404, 'TEACHER_NOT_FOUND');
    }
    return toDTO(row);
  }

  async createTeacher(input: CreateTeacherInput, context: { schemaName: string }) {
    if (!input.phone?.trim() && !input.email?.trim()) {
      throw new TeachersModuleError(
        'Un téléphone ou un email est requis pour créer un professeur',
        400,
        'TEACHER_CONTACT_REQUIRED'
      );
    }

    await this.assertTeachingAssignments(input.teaching_assignments);

    const [currentCount, maxUsers] = await Promise.all([
      this.repository.countActiveUsers(),
      getMaxUsersBySchemaName(context.schemaName),
    ]);

    if (currentCount >= maxUsers) {
      throw new TeachersModuleError(
        'Limite du plan atteinte',
        403,
        'PLAN_LIMIT_REACHED'
      );
    }

    try {
      const subjectCatalog = await this.repository.listSubjectCatalog();
      const created = await this.repository.createTeacher({
        ...input,
        matricule: trimMatricule(input.matricule),
        subjects: canonicalizeSubjectList(input.subjects, subjectCatalog),
      }, async (repository) => {
        // Audit F-T7-37 : contrôle définitif sous verrou, dans la transaction de création.
        const quota = await lockTeacherQuota(repository.executor);
        if (quota.activeTeachers >= quota.maxUsers) {
          throw new TeachersModuleError('Limite du plan atteinte', 403, 'PLAN_LIMIT_REACHED');
        }
        await this.assertTeachingAssignments(input.teaching_assignments, repository);
      });
      return { ...toDTO(created), classes_without_homeroom_teacher: input.teaching_assignments === undefined ? [] : await this.getHomeroomReminder() };
    } catch (error) {
      if (isMatriculeUniqueViolation(error)) {
        throw new TeachersModuleError(
          'Ce matricule est déjà utilisé par un autre professeur',
          409,
          'MATRICULE_ALREADY_EXISTS'
        );
      }
      const contactConflict = toUserContactConflict(error);
      if (contactConflict) throw await describeContactConflict(contactConflict, this.repository, input, null);
      throw error;
    }
  }

  async updateTeacher(teacherId: string, input: UpdateTeacherInput, actorId?: string | null) {
    const current = await this.repository.getTeacherById(teacherId);
    if (!current) {
      throw new TeachersModuleError('Professeur introuvable.', 404, 'TEACHER_NOT_FOUND');
    }

    if (input.teaching_assignments !== undefined && (current.is_blocked || !current.is_active || input.is_blocked === true || input.is_active === false)
      && !isRemovalOnly(input.teaching_assignments, current.teaching_assignments)) {
      throw new TeachersModuleError('Un professeur bloqué ou inactif ne peut recevoir d’affectation', 409, 'TEACHER_UNAVAILABLE');
    }

    await this.assertTeachingAssignments(input.teaching_assignments, this.repository, { id: teacherId, assignments: current.teaching_assignments ?? [] });

    const nextType = input.type ?? current.type;
    const nextHourlyRate =
      input.hourly_rate !== undefined ? input.hourly_rate : current.hourly_rate;
    const nextMonthlySalary =
      input.monthly_salary !== undefined ? input.monthly_salary : current.monthly_salary;
    const nextPhone = input.phone !== undefined ? input.phone : current.phone;
    const nextEmail = input.email !== undefined ? input.email : current.email;

    if (!nextPhone?.trim() && !nextEmail?.trim()) {
      throw new TeachersModuleError(
        'Un téléphone ou un email est requis pour un professeur',
        400,
        'TEACHER_CONTACT_REQUIRED'
      );
    }

    if (nextType === 'vacataire' && nextHourlyRate === null) {
      throw new TeachersModuleError(
        'Le taux horaire est obligatoire pour un vacataire.',
        400,
        'HOURLY_RATE_REQUIRED'
      );
    }

    if (nextType === 'permanent' && nextMonthlySalary === null) {
      throw new TeachersModuleError(
        'Le salaire mensuel est obligatoire pour un permanent.',
        400,
        'MONTHLY_SALARY_REQUIRED'
      );
    }

    if (input.type !== undefined && input.type !== current.type) {
      const hasOutstandingUnpaidSalaryRecords =
        await this.repository.hasOutstandingUnpaidSalaryRecords(teacherId);
      if (hasOutstandingUnpaidSalaryRecords) {
        throw new TeachersModuleError(
          'Le type de professeur ne peut changer qu’une fois tous ses salaires payés.',
          409,
          'TEACHER_TYPE_CHANGE_BLOCKED'
        );
      }
    }

    // Politique : on conserve toujours hourly_rate et monthly_salary en base,
    // même si le type courant ne les utilise pas. Cela préserve la cohérence
    // historique : les salary_records antérieurs gardent leur référence au taux,
    // et un retour à l'ancien type ne demande pas de re-saisie. Le calcul de
    // salaire (recalculate*ForMonth) lit sr.hourly_rate snapshoté à la création
    // du record, pas t.hourly_rate, donc l'historique reste correct.
    let updated;
    try {
      const subjectCatalog = input.subjects
        ? await this.repository.listSubjectCatalog()
        : undefined;
      updated = await this.repository.updateTeacher(
        teacherId,
        {
          ...input,
          ...(input.matricule !== undefined ? { matricule: trimMatricule(input.matricule) } : {}),
          ...(input.subjects ? { subjects: canonicalizeSubjectList(input.subjects, subjectCatalog) } : {}),
          hourly_rate: nextHourlyRate,
          monthly_salary: nextMonthlySalary,
        },
        actorId ?? null,
        async (repository, lockedTeacher) => {
          if (input.teaching_assignments !== undefined && (lockedTeacher.is_blocked || !lockedTeacher.is_active || input.is_blocked === true || input.is_active === false)
            && !isRemovalOnly(input.teaching_assignments, lockedTeacher.teaching_assignments)) {
            throw new TeachersModuleError('Un professeur bloqué ou inactif ne peut recevoir d’affectation', 409, 'TEACHER_UNAVAILABLE');
          }
          // Plan de l'école : un compte réactivé entre dans le quota de professeurs,
          // comme une création (même verrou, compté avant la réactivation).
          if (input.is_active === true && !lockedTeacher.is_active) {
            const quota = await lockTeacherQuota(repository.executor);
            if (quota.activeTeachers >= quota.maxUsers) {
              throw new TeachersModuleError('Limite du plan atteinte', 403, 'PLAN_LIMIT_REACHED');
            }
          }
          await this.assertTeachingAssignments(input.teaching_assignments, repository, { id: teacherId, assignments: lockedTeacher.teaching_assignments ?? [] });
        }
      );
    } catch (error) {
      const scheduleConflict = toScheduleAssignmentConflict(error);
      if (scheduleConflict) throw scheduleConflict;
      if (isMatriculeUniqueViolation(error)) {
        throw new TeachersModuleError(
          'Ce matricule est déjà utilisé par un autre professeur',
          409,
          'MATRICULE_ALREADY_EXISTS'
        );
      }
      const contactConflict = toUserContactConflict(error);
      if (contactConflict) throw await describeContactConflict(contactConflict, this.repository, input, current.user_id);
      throw error;
    }
    if (!updated) {
      throw new TeachersModuleError('Professeur introuvable.', 404, 'TEACHER_NOT_FOUND');
    }
    return { ...toDTO(updated), classes_without_homeroom_teacher: input.teaching_assignments === undefined ? [] : await this.getHomeroomReminder() };
  }

  async softDeleteTeacher(teacherId: string) {
    const deleted = await this.repository.softDeleteTeacher(teacherId);
    if (!deleted) {
      throw new TeachersModuleError('Professeur introuvable.', 404, 'TEACHER_NOT_FOUND');
    }
    return toDTO(deleted);
  }

  async getTeacherStats(teacherId: string, dateFrom: string, dateTo: string) {
    const stats = await this.repository.getTeacherStats(teacherId, dateFrom, dateTo);
    if (!stats) {
      throw new TeachersModuleError('Professeur introuvable.', 404, 'TEACHER_NOT_FOUND');
    }
    return stats;
  }

  async getAttendanceStats(params: TeacherAttendanceStatsQuery) {
    if (!params.subject) {
      return this.repository.getAttendanceStats(params);
    }

    const subjectCatalog = await this.repository.listSubjectCatalog();
    return this.repository.getAttendanceStats({
      ...params,
      subject: canonicalizeSubject(params.subject, subjectCatalog),
    });
  }

  async getTeachingOptions(params: TeacherTeachingOptionsQuery) {
    return this.repository.listTeachingOptions(params);
  }

  /**
   * Réinitialise le mot de passe d'un prof : génère un mot de passe temporaire,
   * force must_change_password, marque credentials_sent_at.
   * Si email présent → tentative d'envoi par email (mot de passe non renvoyé dans la réponse).
   * Si pas d'email → renvoie le mot de passe en clair pour transmission manuelle.
   */
  async resetTeacherPassword(teacherId: string, schemaName?: string): Promise<{
    emailSent: boolean;
    email: string | null;
    plainPassword?: string;
  }> {
    const reset = await this.repository.resetTeacherPassword(teacherId);
    if (!reset) {
      throw new TeachersModuleError('Professeur introuvable.', 404, 'TEACHER_NOT_FOUND');
    }
    // Audit F2-U1-04 (Q2-U1-3) : les jetons d'accès déjà émis tombent aussi (les refresh sont révoqués par le dépôt).
    if (schemaName) await recordPasswordReset(schemaName, reset.userId);

    if (!reset.email) {
      return { emailSent: false, email: null, plainPassword: reset.plainPassword };
    }

    const subject = "Vos identifiants IvoirEdu";
    const text = buildCredentialsEmailText({
      fullName: reset.fullName,
      username: reset.username,
      plainPassword: reset.plainPassword,
    });

    try {
      const result = await defaultEmailSender({
        to: reset.email,
        subject,
        text,
        type: 'custom',
        schemaName: 'public',
      });
      if (result.status === 'sent') {
        // TOUJOURS retourner plainPassword pour transmission manuelle si besoin
        return { emailSent: true, email: reset.email, plainPassword: reset.plainPassword };
      }
      logger.warn({ teacherId, error: result.errorMessage }, '[teachers] credentials email failed');
      return { emailSent: false, email: reset.email, plainPassword: reset.plainPassword };
    } catch (error) {
      logger.error({ teacherId, err: error }, '[teachers] credentials email crashed');
      return { emailSent: false, email: reset.email, plainPassword: reset.plainPassword };
    }
  }

  /**
   * Export Excel des professeurs (hors salaires et données financières). Tous les professeurs correspondant
   * aux filtres sont exportés ; seules les classes dépendent de l'année scolaire choisie (active par défaut).
   */
  async exportTeachers(query: TeachersExportQuery): Promise<{ buffer: Buffer; fileName: string }> {
    const year = await this.repository.findExportSchoolYear(query.school_year_id);
    if (!year) throw new TeachersModuleError('Année scolaire introuvable.', 404, 'SCHOOL_YEAR_NOT_FOUND');
    const filters = { ...query, school_year_id: undefined };
    const rows = await this.repository.listTeachersForExport(filters, year.id);
    const buffer = await buildExportWorkbook({
      name: 'Professeurs',
      columns: TEACHER_EXPORT_COLUMNS,
      rows: rows.map((row) => ({
        matricule: row.matricule,
        name: row.name,
        sex: row.sex,
        birthDate: toFrenchDate(row.birth_date),
        birthPlace: row.birth_place,
        nationality: row.nationality ? getCountryName(row.nationality) : '',
        type: row.type === 'permanent' ? 'Permanent' : 'Vacataire',
        subjects: (row.subjects ?? []).join(', '),
        classes: (row.class_names ?? []).join(', '),
        phone: row.phone,
        email: row.email,
        status: !row.is_active ? 'Inactif' : row.is_blocked ? 'Bloqué' : 'Actif',
      })),
    });
    return { buffer, fileName: exportFileName('professeurs', year.label) };
  }

  /**
   * Envoie les credentials aux profs qui n'en ont pas encore reçus.
   * - teacherIds optionnel : restreint à un sous-ensemble.
   * - Pour chaque prof avec email : regénère mot de passe + envoie email.
   * - Pour chaque prof sans email : skip (signalé dans le résultat).
   */
  async sendCredentialsToTeachers(teacherIds?: string[], schemaName?: string): Promise<{
    sentCount: number;
    skippedNoEmailCount: number;
    failedCount: number;
    skippedNoEmail: Array<{ teacherId: string; name: string }>;
  }> {
    const targets = await this.repository.listTeachersWithoutCredentials(teacherIds);

    let sentCount = 0;
    let failedCount = 0;
    const skippedNoEmail: Array<{ teacherId: string; name: string }> = [];

    for (const target of targets) {
      if (!target.email) {
        skippedNoEmail.push({ teacherId: target.teacher_id, name: target.name });
        continue;
      }

      const reset = await this.repository.resetTeacherPassword(target.teacher_id);
      if (!reset) {
        failedCount += 1;
        continue;
      }
      if (schemaName) await recordPasswordReset(schemaName, reset.userId);

      const subject = "Vos identifiants IvoirEdu";
      const text = buildCredentialsEmailText({
        fullName: reset.fullName,
        username: reset.username,
        plainPassword: reset.plainPassword,
      });

      try {
        const result = await defaultEmailSender({
          to: target.email,
          subject,
          text,
          type: 'custom',
          schemaName: 'public',
        });
        if (result.status === 'sent') {
          sentCount += 1;
        } else {
          failedCount += 1;
          logger.warn({ teacherId: target.teacher_id, error: result.errorMessage }, '[teachers] bulk credentials email failed');
        }
      } catch (error) {
        failedCount += 1;
        logger.error({ teacherId: target.teacher_id, err: error }, '[teachers] bulk credentials email crashed');
      }
    }

    return {
      sentCount,
      skippedNoEmailCount: skippedNoEmail.length,
      failedCount,
      skippedNoEmail,
    };
  }
}

const buildCredentialsEmailText = (params: {
  fullName: string;
  username: string;
  plainPassword: string;
}): string => {
  return [
    `Bonjour ${params.fullName},`,
    ``,
    `Voici vos identifiants de connexion IvoirEdu :`,
    `  • Identifiant : ${params.username}`,
    `  • Mot de passe temporaire : ${params.plainPassword}`,
    ``,
    `Pour des raisons de sécurité, vous devrez changer ce mot de passe lors de votre prochaine connexion.`,
    ``,
    `À bientôt,`,
    `L'équipe IvoirEdu`,
  ].join('\n');
};

export const buildTeachersService = (
  db: ConstructorParameters<typeof TeachersRepository>[0]
): TeachersService => new TeachersService(new TeachersRepository(db));
