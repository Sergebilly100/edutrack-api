import argon2 from 'argon2';
import { sql } from 'drizzle-orm';

import { resolveExportSchoolYear } from '../../shared/export/school-year.js';

import { logger } from '../../shared/observability/logger.js';
import { attendanceHoursFromSlotSql, attendanceHoursSql } from '../../shared/salary/salary-recompute.js';
import { toNumber } from '../../shared/utils/numbers.js';
import { generateUsername } from '../../shared/utils/username.js';
import { generateInitialPassword } from '../../shared/utils/password-generator.js';
import { normalizeSubjectKey } from '../../shared/utils/subject-normalization.js';
import { getDbErrorInfo } from '../../shared/utils/db-errors.js';

import type {
  CreateTeacherInput,
  TeacherAttendanceStatsQuery,
  TeacherTeachingOptionsQuery,
  TeachersListQuery,
  UpdateTeacherInput,
} from './teachers.types.js';
import { logSwallowed } from '../../shared/observability/logger.js';

type SqlExecutor = {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
};

export type QueryExecutor = SqlExecutor & {
  // Drizzle node-postgres expose transaction() : la callback reçoit un exécuteur
  // lié au même client PG (BEGIN/COMMIT/ROLLBACK automatiques).
  transaction: <T>(callback: (tx: SqlExecutor) => Promise<T>, config?: { isolationLevel: 'serializable' }) => Promise<T>;
};

// Forme brute renvoyée par PostgreSQL (snake_case).
// is_blocked, blocked_reason et blocked_at sont sur la table teachers.
// is_active est sur la table users (accès au compte).
type TeacherRow = {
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
  user_id: string;
  created_at: Date;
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

type TotalRow = { total: string | number };
type IdRow = { id: string };
type CountRow = { count: string | number };
type SubjectCatalogRow = { subject: string };
type TeachingOptionRow = {
  subject: string;
  class_id: string;
  class_name: string;
};
type TeacherAttendanceStatsRow = {
  teacher_id: string;
  teacher_name: string;
  teacher_matricule: string | null;
  teacher_type: 'vacataire' | 'permanent' | string;
  subjects: string[] | null;
  total_scheduled: string | number;
  present_count: string | number;
  absent_count: string | number;
  late_count: string | number;
  room_mismatch_count: string | number;
  rollcall_done_count: string | number;
  rollcall_missing_count: string | number;
  attendance_rate: string | number | null;
  hours_scheduled: string | number;
  hours_done: string | number;
};

const getRows = <T>(result: unknown): T[] => {
  if (typeof result !== 'object' || result === null || !('rows' in result)) {
    return [];
  }
  const rows = (result as { rows?: T[] }).rows;
  return Array.isArray(rows) ? rows : [];
};

const toTotal = (row: TotalRow | undefined): number => {
  if (!row) return 0;
  const value = typeof row.total === 'string' ? Number(row.total) : row.total;
  return Number.isFinite(value) ? value : 0;
};

const normalizeSubjectSql = (value: ReturnType<typeof sql>): ReturnType<typeof sql> => sql`
  btrim(
    lower(
      regexp_replace(
        translate(
          ${value}::text,
          'àáâäãåçèéêëìíîïñòóôöõùúûüýÿÀÁÂÄÃÅÇÈÉÊËÌÍÎÏÑÒÓÔÖÕÙÚÛÜÝŸ',
          'aaaaaaceeeeiiiinooooouuuuyyAAAAAACEEEEIIIINOOOOOUUUUYY'
        ),
        '[^a-z0-9]+',
        ' ',
        'g'
      )
    )
  )
`;


const buildWhere = (query: TeachersListQuery): ReturnType<typeof sql>[] => {
  const where: ReturnType<typeof sql>[] = [];

  if (query.type) {
    where.push(sql`t.type = ${query.type}`);
  }

  if (typeof query.is_active === 'boolean') {
    where.push(sql`u.is_active = ${query.is_active}`);
  }

  if (query.subject) {
    where.push(
      sql`EXISTS (
        SELECT 1
        FROM unnest(t.subjects) AS subj
        WHERE subj ILIKE ${`%${query.subject}%`}
      )`
    );
  }

  if (query.search) {
    where.push(
      sql`(
        u.name ILIKE ${`%${query.search}%`}
        OR t.username ILIKE ${`%${query.search}%`}
        OR t.matricule ILIKE ${`%${query.search}%`}
      )`
    );
  }

  return where;
};

const makeWhereClause = (conditions: ReturnType<typeof sql>[]): ReturnType<typeof sql> => {
  if (conditions.length === 0) return sql``;
  return sql`WHERE ${sql.join(conditions, sql` AND `)}`;
};

// Fragment SELECT partagé - liste tous les champs utiles de teachers + users.
// Centralise la sélection pour éviter toute désynchronisation entre les méthodes.
const TEACHER_SELECT = sql`
  SELECT
    t.id,
    u.name,
    split_part(u.name, ' ', 1)                                               AS first_name,
    trim(substring(u.name FROM length(split_part(u.name, ' ', 1)) + 1))     AS last_name,
    t.matricule,
    t.birth_date::text AS birth_date,
    t.sex,
    t.nationality,
    t.birth_place,
    u.phone,
    u.email,
    u.profile_photo_url,
    t.type::text                                                              AS type,
    t.subjects,
    t.hourly_rate,
    t.monthly_salary,
    u.is_active,
    t.is_blocked,
    t.blocked_reason,
    t.blocked_at,
    t.username,
    t.user_id,
    t.created_at,
    t.updated_at,
    t.updated_by::text AS updated_by,
    upd.name           AS updated_by_name
    , COALESCE((
      SELECT json_agg(json_build_object(
        'subjectId', tsa.subject_id::text,
        'subjectName', sub.name,
        'classId', tsa.class_id::text,
        'className', c.name
      ) ORDER BY sub.name, c.name)
      FROM teacher_subject_assignments tsa
      INNER JOIN subjects sub ON sub.id = tsa.subject_id
      INNER JOIN classes c ON c.id = tsa.class_id AND c.is_active = true
      INNER JOIN school_years sy ON sy.id = c.school_year_id AND sy.status = 'active'
      WHERE tsa.teacher_id = t.id
    ), '[]'::json) AS teaching_assignments
    , COALESCE((
      SELECT json_agg(json_build_object('id', c.id::text, 'name', c.name) ORDER BY c.name)
      FROM classes c
      WHERE c.homeroom_teacher_id = t.id
        AND c.is_active = true
    ), '[]'::json) AS homeroom_classes
  FROM teachers t
  INNER JOIN users u ON u.id = t.user_id
  LEFT JOIN users upd ON upd.id = t.updated_by
`;

export type TeacherExportRow = {
  matricule: string | null;
  name: string;
  sex: string | null;
  birth_date: string | null;
  birth_place: string | null;
  nationality: string | null;
  type: string;
  subjects: string[] | null;
  class_names: string[] | null;
  phone: string | null;
  email: string | null;
  is_active: boolean;
  is_blocked: boolean;
};

/** Essais d'une transaction sérialisable avant de laisser remonter le conflit. */
const SERIALIZABLE_ATTEMPTS = 3;

export type TakenAssignmentRow = {
  subject_name: string;
  class_name: string;
  teacher_name: string;
  teacher_available: boolean;
};

export class TeachersRepository {
  constructor(private readonly db: QueryExecutor) {}

  /**
   * Transaction sérialisable rejouée sur conflit (40001) : deux écritures simultanées font échouer l'une
   * d'elles, qui doit repasser les contrôles (quota du plan…) au lieu de finir en erreur 500.
   * La callback ne doit toucher que la base.
   */
  private async serializable<T>(work: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.db.transaction(work, { isolationLevel: 'serializable' });
      } catch (error) {
        if (attempt >= SERIALIZABLE_ATTEMPTS || getDbErrorInfo(error).code !== '40001') throw error;
      }
    }
  }

  /** Exécuteur courant (transaction comprise), pour les contrôles partagés (quota du plan). */
  get executor(): SqlExecutor {
    return this.db;
  }

  async countActiveUsers(): Promise<number> {
    const result = await this.db.execute(sql`
      SELECT COUNT(*) AS count
      FROM users
      WHERE is_active = true
        AND role = 'teacher'
    `);
    const [row] = getRows<CountRow>(result);
    return toTotal({ total: row?.count ?? 0 });
  }

  async countValidTeachingAssignments(assignments: Array<{ subject_id: string; class_id: string }>): Promise<number> {
    if (assignments.length === 0) return 0;
    const result = await this.db.execute(sql`
      SELECT COUNT(*)::int AS count
      FROM (VALUES ${sql.join(assignments.map((assignment) => sql`(${assignment.subject_id}::uuid, ${assignment.class_id}::uuid)`), sql`, `)}) AS input(subject_id, class_id)
      INNER JOIN subjects sub ON sub.id = input.subject_id
      INNER JOIN classes c ON c.id = input.class_id AND c.is_active = true AND c.level_id = sub.level_id
      INNER JOIN school_years sy ON sy.id = c.school_year_id AND sy.status = 'active'
    `);
    return Number(getRows<CountRow>(result)[0]?.count ?? 0);
  }

  /** Associations matière-classe demandées qu'un AUTRE professeur détient déjà (une seule personne par matière et par classe). */
  async findTakenAssignments(
    assignments: Array<{ subject_id: string; class_id: string }>,
    teacherId: string | null
  ): Promise<TakenAssignmentRow[]> {
    if (assignments.length === 0) return [];
    const result = await this.db.execute(sql`
      SELECT sub.name AS subject_name, c.name AS class_name, u.name AS teacher_name,
             (u.is_active AND NOT t.is_blocked) AS teacher_available
      FROM (VALUES ${sql.join(assignments.map((assignment) => sql`(${assignment.subject_id}::uuid, ${assignment.class_id}::uuid)`), sql`, `)}) AS input(subject_id, class_id)
      INNER JOIN teacher_subject_assignments tsa ON tsa.subject_id = input.subject_id AND tsa.class_id = input.class_id
      INNER JOIN teachers t ON t.id = tsa.teacher_id
      INNER JOIN users u ON u.id = t.user_id
      INNER JOIN subjects sub ON sub.id = tsa.subject_id
      INNER JOIN classes c ON c.id = tsa.class_id
      WHERE ${teacherId ? sql`tsa.teacher_id <> ${teacherId}::uuid` : sql`TRUE`}
      ORDER BY c.name, sub.name, u.name
    `);
    return getRows<TakenAssignmentRow>(result);
  }

  async listClassesWithoutHomeroomTeacher(): Promise<Array<{ id: string; name: string }>> {
    const result = await this.db.execute(sql`
      SELECT c.id::text, c.name FROM classes c
      JOIN school_years sy ON sy.id = c.school_year_id AND sy.status = 'active'
      WHERE c.is_active = true AND c.homeroom_teacher_id IS NULL ORDER BY c.name
    `);
    return getRows<{ id: string; name: string }>(result);
  }

  async listSubjectCatalog(): Promise<string[]> {
    const result = await this.db.execute(sql`
      SELECT DISTINCT subject
      FROM (
        SELECT unnest(COALESCE(subjects, ARRAY[]::text[])) AS subject
        FROM teachers
        UNION
        SELECT subject
        FROM schedules
      ) catalog
      WHERE btrim(subject) <> ''
      ORDER BY subject ASC
    `);

    return getRows<SubjectCatalogRow>(result).map((row) => row.subject);
  }

  async listTeachingOptions(params: TeacherTeachingOptionsQuery): Promise<{
    subjects: string[];
    classes: Array<{ id: string; name: string }>;
  }> {
    const teacherFilter = params.teacher_id
      ? sql`AND s.teacher_id = ${params.teacher_id}::uuid`
      : sql``;

    const result = await this.db.execute(sql`
      SELECT DISTINCT
        s.subject,
        c.id::text AS class_id,
        c.name AS class_name
      FROM schedules s
      INNER JOIN schedule_periods sp ON sp.id = s.schedule_period_id
      INNER JOIN classes c ON c.id = s.class_id
      WHERE s.is_active = true
        AND sp.is_active = true
        AND sp.valid_from <= ${params.to}::date
        AND sp.valid_to >= ${params.from}::date
        AND (s.start_date IS NULL OR s.start_date <= ${params.to}::date)
        AND (s.end_date IS NULL OR s.end_date > ${params.from}::date)
        ${teacherFilter}
      ORDER BY s.subject ASC, c.name ASC
    `);

    const subjectsByKey = new Map<string, string>();
    const classesById = new Map<string, string>();

    for (const row of getRows<TeachingOptionRow>(result)) {
      const subject = row.subject.trim();
      const subjectKey = normalizeSubjectKey(subject);
      if (subject && !subjectsByKey.has(subjectKey)) {
        subjectsByKey.set(subjectKey, subject);
      }
      classesById.set(row.class_id, row.class_name);
    }

    return {
      subjects: Array.from(subjectsByKey.values()).sort((a, b) => a.localeCompare(b, 'fr')),
      classes: Array.from(classesById.entries())
        .map(([id, name]) => ({ id, name }))
        .sort((a, b) => a.name.localeCompare(b.name, 'fr')),
    };
  }

  async listTeachers(query: TeachersListQuery): Promise<{ rows: TeacherRow[]; total: number }> {
    const offset = (query.page - 1) * query.limit;
    const where = makeWhereClause(buildWhere(query));

    const [items, total] = await Promise.all([
      this.db.execute(sql`
        ${TEACHER_SELECT}
        ${where}
        ORDER BY ${query.sort === 'name' ? sql`lower(u.name), t.id` : sql`t.created_at DESC`}
        LIMIT ${query.limit}
        OFFSET ${offset}
      `),
      this.db.execute(sql`
        SELECT COUNT(*) AS total
        FROM teachers t
        INNER JOIN users u ON u.id = t.user_id
        ${where}
      `),
    ]);

    return {
      rows: getRows<TeacherRow>(items),
      total: toTotal(getRows<TotalRow>(total)[0]),
    };
  }

  findExportSchoolYear(schoolYearId?: string) {
    return resolveExportSchoolYear(this.db, schoolYearId);
  }

  /**
   * Lignes d'export : aucune donnée financière (ni taux horaire ni salaire), aucun identifiant de connexion.
   * Les classes affichées sont celles de l'année choisie (affectations matière-classe).
   */
  async listTeachersForExport(query: Omit<TeachersListQuery, 'page' | 'limit'>, schoolYearId: string): Promise<TeacherExportRow[]> {
    const where = makeWhereClause(buildWhere(query as TeachersListQuery));
    const result = await this.db.execute(sql`
      SELECT
        t.matricule,
        u.name,
        t.sex,
        t.birth_date::text AS birth_date,
        t.birth_place,
        t.nationality,
        t.type::text AS type,
        t.subjects,
        ARRAY(
          SELECT DISTINCT c.name
          FROM teacher_subject_assignments tsa
          INNER JOIN classes c ON c.id = tsa.class_id AND c.school_year_id = ${schoolYearId}::uuid
          WHERE tsa.teacher_id = t.id
          ORDER BY c.name
        ) AS class_names,
        u.phone,
        u.email,
        u.is_active,
        t.is_blocked
      FROM teachers t
      INNER JOIN users u ON u.id = t.user_id
      ${where}
      ORDER BY lower(u.name), t.id
    `);
    return getRows<TeacherExportRow>(result);
  }

  // Route dédiée - ne dépend pas du filtre is_active, retourne toujours le prof
  // qu'il soit actif ou bloqué. Indispensable pour rafraîchir la page de détail
  // après un blocage sans déclencher TEACHER_NOT_FOUND.
  async getTeacherById(teacherId: string): Promise<TeacherRow | null> {
    const result = await this.db.execute(sql`
      ${TEACHER_SELECT}
      WHERE t.id = ${teacherId}
      LIMIT 1
    `);
    return getRows<TeacherRow>(result)[0] ?? null;
  }

  async createTeacher(input: CreateTeacherInput, validate?: (repository: TeachersRepository) => Promise<void>): Promise<TeacherRow> {
    // Only load usernames with the same prefix to avoid loading entire table
    const normalizedLast = (input.last_name || 'user')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'user';
    const normalizedFirst = ((input.first_name || 'user')
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'user').slice(0, 4);
    const baseUsername = `${normalizedLast}.${normalizedFirst}`;
    const existingUsernamesResult = await this.db.execute(sql`
      SELECT username FROM teachers WHERE username LIKE ${baseUsername + '%'}
    `);
    const existingUsernames = getRows<{ username: string }>(existingUsernamesResult).map(
      (row) => row.username
    );

    const username = generateUsername(input.last_name, input.first_name, existingUsernames);
    const configuredPassword = process.env.IMPORT_TEACHER_DEFAULT_PASSWORD?.trim();
    const password = configuredPassword && configuredPassword.length >= 8
      ? configuredPassword
      : generateInitialPassword(10);
    if (!configuredPassword || configuredPassword.length < 8) {
      logger.warn(
        '[teachers] IMPORT_TEACHER_DEFAULT_PASSWORD is missing or too short - generated a random 10-char password for teacher creation'
      );
    }
    const passwordHash = await argon2.hash(password);

    // Array littéral PG via sql.join paramétré (même pattern prouvé que
    // updateTeacher / seed.ts). Interpoler ${input.subjects} directement produit
    // un record `($1, $2)` rejeté par PG (`is of type record`) dès qu'il y a
    // plusieurs matières. Tableau vide => `ARRAY[]::text[]`, valide en PG.
    const subjectsLiteral = sql`ARRAY[${sql.join(
      input.subjects.map((s) => sql`${s}`),
      sql`, `
    )}]::text[]`;

    // Les deux INSERT (users puis teachers) DOIVENT être atomiques : sans
    // transaction, un échec sur l'INSERT teachers (ou matricule en doublon)
    // laissait un user orphelin dont le téléphone/email bloquait toute
    // recréation ultérieure via users_phone_unique / users_email_unique.
    const teacher = await this.serializable(async (tx) => {
      const repository = new TeachersRepository(tx as QueryExecutor);
      await validate?.(repository);
      const userResult = await tx.execute(sql`
        INSERT INTO users (role, name, phone, email, password_hash, is_active, must_change_password)
        VALUES ('teacher', ${input.name}, ${input.phone}, ${input.email ?? null}, ${passwordHash}, true, true)
        RETURNING id
      `);

      const user = getRows<IdRow>(userResult)[0];
      if (!user) throw new Error('Failed to create teacher user');

      const teacherResult = await tx.execute(sql`
        INSERT INTO teachers (
          user_id,
          username,
          matricule,
          birth_date,
          sex,
          nationality,
          birth_place,
          type,
          subjects,
          hourly_rate,
          monthly_salary,
          is_blocked
        )
        VALUES (
          ${user.id},
          ${username},
          ${input.matricule ?? null},
          ${input.birth_date ?? null}::date,
          ${input.sex ?? null},
          ${input.nationality ?? null},
          ${input.birth_place ?? null},
          ${input.type},
          ${subjectsLiteral},
          ${input.hourly_rate},
          ${input.monthly_salary},
          false
        )
        RETURNING id
      `);

      const created = getRows<IdRow>(teacherResult)[0];
      if (!created) throw new Error('Failed to create teacher');
      if (input.teaching_assignments?.length) {
        await tx.execute(sql`
          INSERT INTO teacher_subject_assignments (teacher_id, subject_id, class_id)
          VALUES ${sql.join(input.teaching_assignments.map((assignment) => sql`(
            ${created.id}::uuid,
            ${assignment.subject_id}::uuid,
            ${assignment.class_id}::uuid
          )`), sql`, `)}
          ON CONFLICT (teacher_id, subject_id, class_id) DO NOTHING
        `);
      }
      return created;
    });

    const created = await this.getTeacherById(teacher.id);
    if (!created) throw new Error('Failed to load created teacher');

    return created;
  }

  /** Compte professeur ou personnel qui détient déjà ce contact (les comptes parents sont à part). */
  async findContactHolder(
    field: 'phone' | 'email',
    value: string,
    excludeUserId: string | null
  ): Promise<{ name: string; role: string; is_active: boolean } | null> {
    const column = field === 'phone' ? sql`phone` : sql`email`;
    const result = await this.db.execute(sql`
      SELECT name, role::text AS role, is_active
      FROM users
      WHERE ${column} = ${value}
        AND (${excludeUserId}::uuid IS NULL OR id <> ${excludeUserId}::uuid)
      LIMIT 1
    `);
    return getRows<{ name: string; role: string; is_active: boolean }>(result)[0] ?? null;
  }

  async updateTeacher(
    teacherId: string,
    input: UpdateTeacherInput,
    actorId?: string | null,
    validate?: (repository: TeachersRepository, current: TeacherRow) => Promise<void>
  ): Promise<TeacherRow | null> {
    return this.serializable(async (tx) => {
      const repository = new TeachersRepository(tx as QueryExecutor);
      await tx.execute(sql`SELECT id FROM teachers WHERE id = ${teacherId}::uuid FOR UPDATE`);
      const current = await repository.getTeacherById(teacherId);
      if (!current) return null;
      await validate?.(repository, current);

      // ── Mise à jour users (infos personnelles + is_active) ────────────────────
      const nextFirstName = input.first_name ?? current.first_name;
      const nextLastName = input.last_name ?? current.last_name ?? '';
      const nextFullName = `${nextFirstName} ${nextLastName}`.trim();

      await tx.execute(sql`
        UPDATE users
        SET
          name      = ${nextFullName},
          phone     = ${input.phone === undefined ? current.phone : input.phone},
          email     = ${input.email === undefined ? current.email : input.email},
          is_active = ${input.is_active ?? current.is_active}
        WHERE id = ${current.user_id}
      `);

      // ── Mise à jour teachers (données pédagogiques + blocage métier) ──────────
      //
      // Logique blocage :
      //   is_blocked = true  → stocker blocked_reason + horodatage NOW()
      //   is_blocked = false → effacer blocked_reason et blocked_at
      //   is_blocked absent  → conserver l'état courant
      const nextIsBlocked = input.is_blocked ?? current.is_blocked;

      let blockedReasonSql: ReturnType<typeof sql>;
      let blockedAtSql: ReturnType<typeof sql>;

      if (input.is_blocked === true) {
        // Blocage : persiste le motif (peut être null si absent)
        blockedReasonSql = sql`${input.blocked_reason ?? null}`;
        blockedAtSql = sql`NOW()`;
      } else if (input.is_blocked === false) {
        // Déblocage : efface le motif et l'horodatage
        blockedReasonSql = sql`NULL`;
        blockedAtSql = sql`NULL`;
      } else {
        // Pas de changement de statut de blocage :
        // si blocked_reason est fourni on le met à jour, sinon on conserve
        blockedReasonSql =
          input.blocked_reason !== undefined
            ? sql`${input.blocked_reason}`
            : sql`${current.blocked_reason}`;
        blockedAtSql = current.blocked_at === null ? sql`NULL` : sql`${current.blocked_at}`;
      }
      const subjectsArray = input.subjects ?? current.subjects ?? [];
      // Array littéral PG via sql.join paramétré (pattern prouvé : seed.ts /
      // attendance.repository). Chaque élément est un placeholder bindé - pas
      // d'échappement manuel de quotes, défense en profondeur vs SQLi.
      // Tableau vide => `ARRAY[]::text[]`, valide en PG.
      const subjectsLiteral = sql`ARRAY[${sql.join(
        subjectsArray.map((s) => sql`${s}`),
        sql`, `
      )}]::text[]`;
      // undefined = conserver la valeur courante ; null/valeur = écraser.
      const nextMatricule = input.matricule === undefined ? current.matricule : input.matricule;
      const matriculeSql = nextMatricule === null ? sql`NULL` : sql`${nextMatricule}`;
      const monthlySalaryVal = input.monthly_salary === undefined ? current.monthly_salary : input.monthly_salary;
      const hourlyRateVal = input.hourly_rate === undefined ? current.hourly_rate : input.hourly_rate;
      const monthlySalarySql = monthlySalaryVal === null ? sql`NULL` : sql`${monthlySalaryVal}`;
      const hourlyRateSql = hourlyRateVal === null ? sql`NULL` : sql`${hourlyRateVal}`;

      // Identité : undefined = conserver ; null = remettre à « non renseigné ».
      const nextBirthDate = input.birth_date === undefined ? current.birth_date : input.birth_date;
      const nextSex = input.sex === undefined ? current.sex : input.sex;
      const nextNationality = input.nationality === undefined ? current.nationality : input.nationality;
      const nextBirthPlace = input.birth_place === undefined ? current.birth_place : input.birth_place;

      const updatedBySql = actorId ? sql`${actorId}::uuid` : sql`NULL`;

      await tx.execute(sql`
        UPDATE teachers
        SET
          matricule      = ${matriculeSql},
          birth_date     = ${nextBirthDate}::date,
          sex            = ${nextSex},
          nationality    = ${nextNationality},
          birth_place    = ${nextBirthPlace},
          type           = ${input.type ?? current.type},
          subjects       = ${subjectsLiteral},
          hourly_rate    = ${hourlyRateSql},
          monthly_salary = ${monthlySalarySql},
          is_blocked     = ${nextIsBlocked},
          blocked_reason = ${blockedReasonSql},
          blocked_at     = ${blockedAtSql},
          updated_at     = NOW(),
          updated_by     = ${updatedBySql}
        WHERE id = ${teacherId}
      `);

      // Changement de contrat : les fiches de salaire sans aucun paiement suivent le nouveau
      // contrat ; celles déjà payées (même en partie) gardent le contrat de leur mois.
      if (input.type !== undefined && input.type !== current.type) {
        await tx.execute(sql`
          UPDATE salary_records sr
          SET contract_type = ${input.type}::teacher_type, updated_at = NOW()
          WHERE sr.teacher_id = ${teacherId}::uuid
            AND sr.status <> 'paid'
            AND sr.paid_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM salary_payments sp WHERE sp.salary_record_id = sr.id)
        `);
      }

      if (input.teaching_assignments !== undefined) {
        const teachingAssignments = input.teaching_assignments;
        // On ne supprime que les associations retirées : supprimer puis réinsérer des
        // associations inchangées déclenche protect_schedule_assignment (EDT actif) et
        // empêche toute mise à jour de la fiche d'un professeur déjà planifié.
        const keptAssignments = teachingAssignments.length
          ? sql`AND NOT EXISTS (
              SELECT 1 FROM (VALUES ${sql.join(teachingAssignments.map((assignment) => sql`(
                ${assignment.subject_id}::uuid,
                ${assignment.class_id}::uuid
              )`), sql`, `)}) AS kept(subject_id, class_id)
              WHERE kept.subject_id = a.subject_id AND kept.class_id = a.class_id
            )`
          : sql``;
        await tx.execute(sql`
          DELETE FROM teacher_subject_assignments a USING classes c, school_years sy
          WHERE a.teacher_id = ${teacherId}::uuid AND c.id = a.class_id
            AND sy.id = c.school_year_id AND sy.status = 'active'
            ${keptAssignments}
        `);
        if (teachingAssignments.length) {
          await tx.execute(sql`
            INSERT INTO teacher_subject_assignments (teacher_id, subject_id, class_id)
            VALUES ${sql.join(teachingAssignments.map((assignment) => sql`(
              ${teacherId}::uuid,
              ${assignment.subject_id}::uuid,
              ${assignment.class_id}::uuid
            )`), sql`, `)}
            ON CONFLICT (teacher_id, subject_id, class_id) DO NOTHING
          `);
        }
      }

      return repository.getTeacherById(teacherId);
    });
  }


  /**
   * Génère un nouveau mot de passe temporaire pour le prof, le hashe, met must_change_password=true.
   * Marque credentials_sent_at = NOW() pour indiquer que les credentials viennent d'être (re)générés.
   * Renvoie le mot de passe en clair + l'email du prof (pour transmission).
   * Renvoie null si le prof n'existe pas.
   */
  async resetTeacherPassword(teacherId: string): Promise<{
    plainPassword: string;
    email: string | null;
    fullName: string;
    username: string;
    userId: string;
  } | null> {
    const current = await this.getTeacherById(teacherId);
    if (!current) return null;

    const plainPassword = generateInitialPassword(10);
    const passwordHash = await argon2.hash(plainPassword);

    await this.db.execute(sql`
      UPDATE users
      SET
        password_hash         = ${passwordHash},
        must_change_password  = true,
        credentials_sent_at   = NOW()
      WHERE id = ${current.user_id}
    `);
    // Audit F2-U1-04 : les sessions ouvertes du professeur (refresh de 30 jours) tombent avec l'ancien mot de passe.
    try {
      await this.db.execute(sql`
        UPDATE refresh_tokens
        SET is_active = false, updated_at = NOW(), revoked_at = NOW()
        WHERE user_id = ${current.user_id}::uuid AND is_active = true
      `);
    } catch (error) {
      logSwallowed('teachers.revoke-refresh-tokens', error); // table absente sur une école ancienne : même tolérance que le personnel
    }

    return {
      plainPassword,
      email: current.email,
      fullName: current.name,
      username: current.username,
      userId: String(current.user_id),
    };
  }

  /**
   * Renvoie la liste des profs sans credentials transmis (credentials_sent_at IS NULL),
   * filtrée optionnellement sur un sous-ensemble d'IDs.
   */
  async listTeachersWithoutCredentials(teacherIds?: string[]): Promise<Array<{
    teacher_id: string;
    user_id: string;
    name: string;
    email: string | null;
    username: string;
  }>> {
    type Row = {
      teacher_id: string;
      user_id: string;
      name: string;
      email: string | null;
      username: string;
    };

    // IN (...) via sql.join plutôt que ANY(${array}::uuid[]) : Drizzle éclate un
    // tableau JS en ($1, $2) dans un `sql` brut, ce qui fait échouer le cast en
    // uuid[] ("cannot cast type record to uuid[]").
    const idsFilter =
      teacherIds && teacherIds.length > 0
        ? sql`AND t.id IN (${sql.join(
            teacherIds.map((id) => sql`${id}::uuid`),
            sql`, `
          )})`
        : sql``;

    const result = await this.db.execute(sql`
      SELECT
        t.id::text AS teacher_id,
        u.id::text AS user_id,
        u.name,
        u.email,
        t.username
      FROM teachers t
      INNER JOIN users u ON u.id = t.user_id
      WHERE u.is_active = true
        AND u.credentials_sent_at IS NULL
        ${idsFilter}
    `);

    return getRows<Row>(result);
  }

  async hasOutstandingUnpaidSalaryRecords(teacherId: string): Promise<boolean> {
    const result = await this.db.execute(sql`
      SELECT 1 AS found
      FROM salary_records
      WHERE teacher_id = ${teacherId}
        AND status <> 'paid'::salary_status
        AND total_fcfa > 0
      LIMIT 1
    `);
    return getRows<{ found: number }>(result).length > 0;
  }

  // softDeleteTeacher : désactivation de compte (users.is_active → false).
  // N'est pas la même opération que le blocage métier (teachers.is_blocked).
  async softDeleteTeacher(teacherId: string): Promise<TeacherRow | null> {
    const current = await this.getTeacherById(teacherId);
    if (!current) return null;

    await this.db.execute(sql`
      UPDATE users
      SET is_active = false
      WHERE id = ${current.user_id}
    `);

    return this.getTeacherById(teacherId);
  }

  async getTeacherStats(
    teacherId: string,
    dateFrom: string,
    dateTo: string
  ): Promise<{ attendance_rate: number; hours_worked: number; amount_due: number } | null> {
    const teacher = await this.getTeacherById(teacherId);
    if (!teacher) return null;

    const useRealHoursFromCte = sql`COALESCE((SELECT use_real_hours FROM feature_flags), false)`;
    const result = await this.db.execute(sql`
      WITH feature_flags AS (
        SELECT COALESCE(f.use_real_hours, false) AS use_real_hours
        FROM public.tenants tenant_ctx
        LEFT JOIN public.school_sms_features f ON f.tenant_id = tenant_ctx.id
        WHERE tenant_ctx.schema_name = current_schema()
        LIMIT 1
      )
      SELECT
        COALESCE(
          SUM(CASE WHEN at.status IN ('present', 'late', 'excused') THEN 1 ELSE 0 END),
          0
        )::int AS present_count,
        COUNT(*)::int AS total_count,
        COALESCE(
          SUM(
            CASE
              WHEN at.status IN ('present', 'late', 'excused') THEN
                ${attendanceHoursSql(useRealHoursFromCte)}
              ELSE 0
            END
          ),
          0
        )::float AS hours_worked,
        COALESCE(
          SUM(
            CASE
              WHEN at.status IN ('present', 'late', 'excused') THEN
                (
                  ${attendanceHoursSql(useRealHoursFromCte)}
                )
                * COALESCE(t.hourly_rate, 0)
              ELSE 0
            END
          ),
          0
        )::float AS amount_due
      FROM attendances_teacher at
      INNER JOIN schedules s ON s.id = at.schedule_id
      INNER JOIN time_slots ts ON ts.id = s.time_slot_id
      INNER JOIN teachers t ON t.id = at.teacher_id
      WHERE at.teacher_id = ${teacherId}
        AND at.date >= ${dateFrom}
        AND at.date <= ${dateTo}
        AND NOT EXISTS (
          SELECT 1 FROM schedule_exceptions se
          WHERE se.schedule_id = s.id AND se.exception_date = at.date
        )
    `);

    const row = getRows<{
      present_count: number;
      total_count: number;
      hours_worked: number;
      amount_due: number;
    }>(result)[0];

    const present = row?.present_count ?? 0;
    const total = row?.total_count ?? 0;
    const attendance_rate = total > 0 ? Number(((present / total) * 100).toFixed(2)) : 0;

    return {
      attendance_rate,
      hours_worked: row?.hours_worked ?? 0,
      amount_due: row?.amount_due ?? 0,
    };
  }

  async getAttendanceStats(params: TeacherAttendanceStatsQuery): Promise<
    Array<{
      teacher_id: string;
      teacher_name: string;
      teacher_matricule: string | null;
      teacher_type: 'vacataire' | 'permanent';
      subjects: string[];
      total_scheduled: number;
      present_count: number;
      absent_count: number;
      late_count: number;
      room_mismatch_count: number;
      rollcall_done_count: number;
      rollcall_missing_count: number;
      attendance_rate: number;
      hours_scheduled: number;
      hours_done: number;
    }>
  > {
    const subjectFilter = params.subject
      ? sql`AND ${normalizeSubjectSql(sql`s.subject`)} = ${normalizeSubjectSql(sql`${params.subject}`)}`
      : sql``;
    const classFilter = params.class_id ? sql`AND s.class_id = ${params.class_id}::uuid` : sql``;
    const teacherFilter = params.teacher_id ? sql`AND s.teacher_id = ${params.teacher_id}::uuid` : sql``;
    const statusFilter = params.status_filter ?? null;

    const result = await this.db.execute(sql`
      WITH feature_flags AS (
        SELECT COALESCE(f.use_real_hours, false) AS use_real_hours
        FROM public.tenants tenant_ctx
        LEFT JOIN public.school_sms_features f ON f.tenant_id = tenant_ctx.id
        WHERE tenant_ctx.schema_name = current_schema()
        LIMIT 1
      ),
      dates AS (
        SELECT generate_series(${params.from}::date, ${params.to}::date, INTERVAL '1 day')::date AS date
      ),
      active_period_by_day AS (
        SELECT d.date, sp.id AS period_id
        FROM dates d
        LEFT JOIN LATERAL (
          SELECT id
          FROM schedule_periods
          WHERE is_active = true
            AND valid_from <= d.date
            AND valid_to >= d.date
          ORDER BY created_at DESC
          LIMIT 1
        ) sp ON true
      ),
      scheduled AS (
        SELECT
          t.id AS teacher_id,
          u.name AS teacher_name,
          t.matricule AS teacher_matricule,
          t.type AS teacher_type,
          t.subjects,
          s.id AS schedule_id,
          d.date,
          s.subject,
          s.class_id,
          ts.end_time AS slot_end_time,
          (EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 3600.0)::numeric AS slot_hours
        FROM active_period_by_day d
        INNER JOIN schedules s
          ON s.schedule_period_id = d.period_id
          AND s.day_of_week = EXTRACT(ISODOW FROM d.date)::int
          AND s.is_active = true
          AND (s.start_date IS NULL OR s.start_date <= d.date)
          AND (s.end_date IS NULL OR s.end_date > d.date)
          AND NOT EXISTS (
            SELECT 1 FROM schedule_exceptions se
            WHERE se.schedule_id = s.id AND se.exception_date = d.date
          )
        INNER JOIN teachers t ON t.id = s.teacher_id
        INNER JOIN users u ON u.id = t.user_id
        INNER JOIN time_slots ts ON ts.id = s.time_slot_id
        WHERE 1=1
        ${subjectFilter}
        ${classFilter}
        ${teacherFilter}
      ),
      scored AS (
        SELECT
          sc.*,
          at.id AS attendance_id,
          at.status,
          at.validation_status,
          at.room_mismatch,
          at.checked_in_at,
          rollcall.has_rollcall,
          CASE
            WHEN at.status IN ('present', 'late', 'excused') THEN
              -- Règle unique de paie (shared/salary), identique au salaire et aux cartes.
              ${attendanceHoursFromSlotSql(sql`sc.slot_hours`, sql`COALESCE((SELECT use_real_hours FROM feature_flags), false)`)}
            ELSE 0
          END::numeric AS hours_done_for_slot,
          ((sc.date::timestamp + sc.slot_end_time)::timestamp <= (NOW() AT TIME ZONE 'Africa/Abidjan')) AS slot_has_ended
        FROM scheduled sc
        LEFT JOIN attendances_teacher at
          ON at.schedule_id = sc.schedule_id
          AND at.date = sc.date
        LEFT JOIN LATERAL (
          SELECT true AS has_rollcall
          FROM attendances_student ast
          WHERE ast.schedule_id = sc.schedule_id
            AND ast.date = sc.date
          LIMIT 1
        ) rollcall ON true
      )
      SELECT
        sc.teacher_id::text AS teacher_id,
        sc.teacher_name,
        sc.teacher_matricule,
        sc.teacher_type::text AS teacher_type,
        sc.subjects,
        COUNT(sc.schedule_id)::int AS total_scheduled,
        COUNT(CASE WHEN sc.status IN ('present', 'late', 'excused') THEN 1 END)::int AS present_count,
        COUNT(
          CASE
            WHEN sc.status = 'absent' THEN 1
            WHEN sc.attendance_id IS NULL AND sc.slot_has_ended
            THEN 1
            WHEN sc.validation_status IN ('approved', 'rejected')
              AND sc.slot_has_ended
              AND sc.hours_done_for_slot < sc.slot_hours
            THEN 1
          END
        )::int AS absent_count,
        COUNT(CASE WHEN sc.status = 'late' THEN 1 END)::int AS late_count,
        COUNT(CASE WHEN sc.room_mismatch = true THEN 1 END)::int AS room_mismatch_count,
        COUNT(
          CASE
            WHEN sc.has_rollcall = true
              AND sc.status IN ('present', 'late', 'excused')
            THEN 1
          END
        )::int AS rollcall_done_count,
        COUNT(
          CASE
            WHEN sc.has_rollcall IS DISTINCT FROM true
              AND sc.status IN ('present', 'late', 'excused')
              AND sc.checked_in_at IS NOT NULL
            THEN 1
          END
        )::int AS rollcall_missing_count,
        ROUND(
          100.0 * COUNT(CASE WHEN sc.status IN ('present', 'late', 'excused') THEN 1 END)::numeric
          / NULLIF(COUNT(sc.schedule_id), 0),
          2
        )::float AS attendance_rate,
        ROUND(SUM(sc.slot_hours)::numeric, 2)::float AS hours_scheduled,
        ROUND(
          SUM(sc.hours_done_for_slot)::numeric,
          2
        )::float AS hours_done
      FROM scored sc
      GROUP BY sc.teacher_id, sc.teacher_name, sc.teacher_matricule, sc.teacher_type, sc.subjects
      HAVING
        CASE
          WHEN ${statusFilter} = 'absent'
            THEN COUNT(
              CASE
                WHEN sc.status = 'absent' THEN 1
                WHEN sc.attendance_id IS NULL AND sc.slot_has_ended
                THEN 1
                WHEN sc.validation_status IN ('approved', 'rejected')
                  AND sc.slot_has_ended
                  AND sc.hours_done_for_slot < sc.slot_hours
                THEN 1
              END
            ) > 0
          WHEN ${statusFilter} = 'room_mismatch'
            THEN COUNT(CASE WHEN sc.room_mismatch = true THEN 1 END) > 0
          WHEN ${statusFilter} = 'rollcall_missing'
            THEN COUNT(
              CASE
                WHEN sc.has_rollcall IS DISTINCT FROM true
                  AND sc.checked_in_at IS NOT NULL
                THEN 1
              END
            ) > 0
          WHEN ${statusFilter} = 'late'
            THEN COUNT(CASE WHEN sc.status = 'late' THEN 1 END) > 0
          ELSE true
        END
      ORDER BY sc.teacher_name ASC
    `);

    return getRows<TeacherAttendanceStatsRow>(result).map((row) => ({
      teacher_id: row.teacher_id,
      teacher_name: row.teacher_name,
      teacher_matricule: row.teacher_matricule ?? null,
      teacher_type: row.teacher_type === 'permanent' ? 'permanent' : 'vacataire',
      subjects: Array.isArray(row.subjects) ? row.subjects : [],
      total_scheduled: toNumber(row.total_scheduled),
      present_count: toNumber(row.present_count),
      absent_count: toNumber(row.absent_count),
      late_count: toNumber(row.late_count),
      room_mismatch_count: toNumber(row.room_mismatch_count),
      rollcall_done_count: toNumber(row.rollcall_done_count),
      rollcall_missing_count: toNumber(row.rollcall_missing_count),
      attendance_rate: toNumber(row.attendance_rate),
      hours_scheduled: toNumber(row.hours_scheduled),
      hours_done: toNumber(row.hours_done),
    }));
  }
}
