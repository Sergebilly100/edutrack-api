import { beforeEach, describe, expect, it, vi } from 'vitest';

const usersLimit = vi.hoisted(() => ({
  lockTeacherQuota: vi.fn().mockResolvedValue({ activeTeachers: 0, maxUsers: 1000 }),
}));

vi.mock('../../src/shared/utils/users-limit.js', () => ({
  getMaxUsersBySchemaName: vi.fn().mockResolvedValue(1000),
  lockTeacherQuota: usersLimit.lockTeacherQuota,
}));

import { TeachersModuleError, TeachersService } from '../../src/modules/teachers/teachers.service.js';

// Simule une erreur PostgreSQL telle que renvoyée par le driver pg
// (DrizzleQueryError enveloppe l'erreur pg d'origine dans `cause`).
const makePgError = (constraint: string, detail: string) => {
  const cause = Object.assign(new Error('duplicate key value'), {
    code: '23505',
    constraint,
    detail,
  });
  return Object.assign(new Error('Failed query'), { cause });
};

const repository = {
  listTeachers: vi.fn(),
  getTeacherById: vi.fn(),
  countActiveUsers: vi.fn(),
  listSubjectCatalog: vi.fn(),
  listClassesWithoutHomeroomTeacher: vi.fn().mockResolvedValue([]),
  countValidTeachingAssignments: vi.fn(),
  findTakenAssignments: vi.fn().mockResolvedValue([]),
  createTeacher: vi.fn(),
  updateTeacher: vi.fn(),
  softDeleteTeacher: vi.fn(),
  getTeacherStats: vi.fn(),
  getAttendanceStats: vi.fn(),
  listTeachingOptions: vi.fn(),
  hasOutstandingUnpaidSalaryRecords: vi.fn(),
};

const baseTeacher = {
  id: 'teacher-1',
  user_id: 'user-1',
  name: 'M. Diallo',
  first_name: 'M.',
  last_name: 'Diallo',
  phone: '2250701234567',
  type: 'vacataire' as const,
  subjects: ['Maths'],
  hourly_rate: 5000,
  monthly_salary: null,
  is_active: true,
  is_blocked: false,
  blocked_reason: null,
  blocked_at: null,
  username: 'diallo.m',
  created_at: new Date('2026-01-01T00:00:00.000Z'),
};

const basePermanent = {
  ...baseTeacher,
  id: 'teacher-perm-1',
  name: 'Mme Coulibaly',
  type: 'permanent' as const,
  hourly_rate: null,
  monthly_salary: 400000,
};

describe('teachers.service', () => {
  let service: TeachersService;

  beforeEach(() => {
    vi.clearAllMocks();
    repository.listSubjectCatalog.mockResolvedValue([]);
    repository.countValidTeachingAssignments.mockResolvedValue(0);
    service = new TeachersService(repository as never);
  });

  // ── listTeachers ──────────────────────────────────────────────────────────

  describe('listTeachers', () => {
    it('retourne les données paginées', async () => {
      repository.listTeachers.mockResolvedValue({ rows: [baseTeacher], total: 1 });

      const result = await service.listTeachers({ page: 1, limit: 10 });

      expect(result.data).toHaveLength(1);
      expect(result.pagination.total).toBe(1);
      expect(result.pagination.totalPages).toBe(1);
    });

    it('calcule correctement totalPages', async () => {
      repository.listTeachers.mockResolvedValue({ rows: [], total: 25 });

      const result = await service.listTeachers({ page: 1, limit: 10 });

      expect(result.pagination.totalPages).toBe(3);
    });

    it('retourne totalPages=1 si pas de résultat', async () => {
      repository.listTeachers.mockResolvedValue({ rows: [], total: 0 });

      const result = await service.listTeachers({ page: 1, limit: 10 });

      expect(result.pagination.totalPages).toBe(1);
    });
  });

  // ── getTeacherById ────────────────────────────────────────────────────────

  describe('getTeacherById', () => {
    it('retourne le DTO si le prof existe', async () => {
      repository.getTeacherById.mockResolvedValue(baseTeacher);

      const result = await service.getTeacherById('teacher-1');

      expect(result.id).toBe('teacher-1');
      expect(result.type).toBe('vacataire');
    });

    it('expose la photo de profil du compte utilisateur, ou null si absente', async () => {
      repository.getTeacherById.mockResolvedValueOnce({
        ...baseTeacher,
        profile_photo_url: 'data:image/jpeg;base64,AAAA',
      });
      await expect(service.getTeacherById('teacher-1')).resolves.toMatchObject({
        profile_photo_url: 'data:image/jpeg;base64,AAAA',
      });

      repository.getTeacherById.mockResolvedValueOnce(baseTeacher);
      await expect(service.getTeacherById('teacher-1')).resolves.toMatchObject({
        profile_photo_url: null,
      });
    });

    it('leve TEACHER_NOT_FOUND si absent', async () => {
      repository.getTeacherById.mockResolvedValue(null);

      await expect(service.getTeacherById('missing')).rejects.toMatchObject({
        code: 'TEACHER_NOT_FOUND',
        statusCode: 404,
      });
    });
  });


  // ── createTeacher ─────────────────────────────────────────────────────────

  describe('createTeacher', () => {
    const input = {
      name: 'Sahi Armand',
      first_name: 'Armand',
      last_name: 'Sahi',
      phone: '2250787380274',
      email: 'sahi@example.com',
      type: 'vacataire' as const,
      subjects: ['Maths'],
      hourly_rate: 5000,
      monthly_salary: null,
      matricule: null,
    };

    it('crée le professeur quand le dépôt réussit', async () => {
      repository.countActiveUsers.mockResolvedValue(0);
      repository.createTeacher.mockResolvedValue(baseTeacher);

      const result = await service.createTeacher(input as never, { schemaName: 'school_test' });

      expect(result.id).toBe('teacher-1');
    });

    it('enregistre les associations matière-classe valides', async () => {
      repository.countActiveUsers.mockResolvedValue(0);
      repository.countValidTeachingAssignments.mockResolvedValue(1);
      repository.createTeacher.mockResolvedValue(baseTeacher);
      const teaching_assignments = [{ subject_id: 'subject-6e-maths', class_id: 'class-6e-a' }];

      await service.createTeacher(
        { ...input, teaching_assignments } as never,
        { schemaName: 'school_test' }
      );

      expect(repository.countValidTeachingAssignments).toHaveBeenCalledWith(teaching_assignments);
      expect(repository.createTeacher).toHaveBeenCalledWith(expect.objectContaining({ teaching_assignments }), expect.any(Function));
    });

    it('refuse une association matière-classe de niveaux différents', async () => {
      repository.countActiveUsers.mockResolvedValue(0);
      repository.countValidTeachingAssignments.mockResolvedValue(0);

      await expect(service.createTeacher(
        { ...input, teaching_assignments: [{ subject_id: 'subject-6e-maths', class_id: 'class-5e-a' }] } as never,
        { schemaName: 'school_test' }
      )).rejects.toMatchObject({ code: 'INVALID_TEACHING_ASSIGNMENT', statusCode: 400 });
    });

    it('réutilise les matières existantes similaires lors de la création', async () => {
      repository.countActiveUsers.mockResolvedValue(0);
      repository.listSubjectCatalog.mockResolvedValue(['Français']);
      repository.createTeacher.mockResolvedValue({ ...baseTeacher, subjects: ['Français'] });

      await service.createTeacher(
        { ...input, subjects: ['Francais'] } as never,
        { schemaName: 'school_test' }
      );

      expect(repository.createTeacher).toHaveBeenCalledWith(
        expect.objectContaining({ subjects: ['Français'] }), expect.any(Function)
      );
    });

    it('mappe une collision de téléphone en 409 PHONE_ALREADY_EXISTS', async () => {
      repository.countActiveUsers.mockResolvedValue(0);
      repository.createTeacher.mockRejectedValue(
        makePgError('users_phone_unique', 'Key (phone)=(2250787380274) already exists.')
      );

      await expect(
        service.createTeacher(input as never, { schemaName: 'school_test' })
      ).rejects.toMatchObject({ code: 'PHONE_ALREADY_EXISTS', statusCode: 409 });
    });

    it('mappe une collision d\'email en 409 EMAIL_ALREADY_EXISTS', async () => {
      repository.countActiveUsers.mockResolvedValue(0);
      repository.createTeacher.mockRejectedValue(
        makePgError('users_email_unique', 'Key (email)=(sahi@example.com) already exists.')
      );

      await expect(
        service.createTeacher(input as never, { schemaName: 'school_test' })
      ).rejects.toMatchObject({ code: 'EMAIL_ALREADY_EXISTS', statusCode: 409 });
    });

    it('mappe une collision de matricule en 409 MATRICULE_ALREADY_EXISTS', async () => {
      repository.countActiveUsers.mockResolvedValue(0);
      repository.createTeacher.mockRejectedValue(
        makePgError('teachers_matricule_unique', 'Key (matricule)=(M-001) already exists.')
      );

      await expect(
        service.createTeacher(input as never, { schemaName: 'school_test' })
      ).rejects.toMatchObject({ code: 'MATRICULE_ALREADY_EXISTS', statusCode: 409 });
    });

    it('relance une erreur DB non gérée sans la transformer en 409', async () => {
      repository.countActiveUsers.mockResolvedValue(0);
      const dbDown = new Error('connection refused');
      repository.createTeacher.mockRejectedValue(dbDown);

      await expect(
        service.createTeacher(input as never, { schemaName: 'school_test' })
      ).rejects.toBe(dbDown);
    });

    it('lève PLAN_LIMIT_REACHED quand le nombre de profs atteint max_users', async () => {
      // countActiveUsers retourne le nombre de teachers uniquement (après fix)
      repository.countActiveUsers.mockResolvedValue(1000); // max mocké = 1000 en tête de fichier
      // getMaxUsersBySchemaName est mocké à 1000 → 1000 >= 1000 → bloqué

      await expect(
        service.createTeacher(input as never, { schemaName: 'school_test' })
      ).rejects.toMatchObject({ code: 'PLAN_LIMIT_REACHED', statusCode: 403 });
    });

    it('autorise la création même si beaucoup de staff, tant que les profs sont sous le quota', async () => {
      // Seul countActiveUsers (teachers) compte pour la limite profs
      // Si le repo retourne 0 teachers actifs, la création passe même avec 50 staff
      repository.countActiveUsers.mockResolvedValue(0);
      repository.createTeacher.mockResolvedValue(baseTeacher);

      const result = await service.createTeacher(input as never, { schemaName: 'school_test' });

      expect(result.id).toBe('teacher-1');
    });
  });

  // ── updateTeacher ─────────────────────────────────────────────────────────

  describe('updateTeacher', () => {
    it('bloque le changement de type si des salaires ne sont pas payés', async () => {
      repository.getTeacherById.mockResolvedValue(baseTeacher);
      repository.hasOutstandingUnpaidSalaryRecords.mockResolvedValue(true);

      await expect(
        service.updateTeacher(baseTeacher.id, {
          type: 'permanent',
          monthly_salary: 400000,
        })
      ).rejects.toMatchObject<Partial<TeachersModuleError>>({
        code: 'TEACHER_TYPE_CHANGE_BLOCKED',
        statusCode: 409,
      });
    });

    it('autorise le changement de type si tous les salaires sont payés', async () => {
      repository.getTeacherById.mockResolvedValue(baseTeacher);
      repository.hasOutstandingUnpaidSalaryRecords.mockResolvedValue(false);
      repository.updateTeacher.mockResolvedValue({
        ...baseTeacher,
        type: 'permanent',
        hourly_rate: baseTeacher.hourly_rate,
        monthly_salary: 400000,
      });

      const result = await service.updateTeacher(baseTeacher.id, {
        type: 'permanent',
        monthly_salary: 400000,
      });

      // Politique : on conserve hourly_rate après changement de type pour préserver
      // la cohérence des salary_records antérieurs qui peuvent encore le référencer.
      expect(repository.updateTeacher).toHaveBeenCalledWith(
        baseTeacher.id,
        expect.objectContaining({
          type: 'permanent',
          hourly_rate: baseTeacher.hourly_rate,
          monthly_salary: 400000,
        }),
        null,
        expect.any(Function)
      );
      expect(result.type).toBe('permanent');
      expect(result.hourly_rate).toBe(baseTeacher.hourly_rate);
      expect(result.monthly_salary).toBe(400000);
    });

    it('rejette si hourly_rate manquant pour vacataire', async () => {
      repository.getTeacherById.mockResolvedValue({ ...baseTeacher, hourly_rate: null });

      await expect(
        service.updateTeacher(baseTeacher.id, { hourly_rate: null })
      ).rejects.toMatchObject({ code: 'HOURLY_RATE_REQUIRED', statusCode: 400 });
    });

    it('rejette si monthly_salary manquant pour permanent', async () => {
      repository.getTeacherById.mockResolvedValue({ ...basePermanent, monthly_salary: null });

      await expect(
        service.updateTeacher(basePermanent.id, { monthly_salary: null })
      ).rejects.toMatchObject({ code: 'MONTHLY_SALARY_REQUIRED', statusCode: 400 });
    });

    it('leve TEACHER_NOT_FOUND si le prof est absent à la mise à jour', async () => {
      repository.getTeacherById.mockResolvedValue(null);

      await expect(
        service.updateTeacher('missing', { phone: '0102030405' })
      ).rejects.toMatchObject({ code: 'TEACHER_NOT_FOUND', statusCode: 404 });
    });

    it('conserve hourly_rate historique quand le type passe à permanent', async () => {
      repository.getTeacherById.mockResolvedValue(baseTeacher);
      repository.hasOutstandingUnpaidSalaryRecords.mockResolvedValue(false);
      repository.updateTeacher.mockResolvedValue({
        ...baseTeacher,
        type: 'permanent',
        hourly_rate: baseTeacher.hourly_rate,
        monthly_salary: 350000,
      });

      await service.updateTeacher(baseTeacher.id, {
        type: 'permanent',
        monthly_salary: 350000,
      });

      // Politique : on conserve hourly_rate pour préserver la cohérence des
      // salary_records antérieurs qui peuvent encore le référencer.
      expect(repository.updateTeacher).toHaveBeenCalledWith(
        baseTeacher.id,
        expect.objectContaining({
          hourly_rate: baseTeacher.hourly_rate,
          monthly_salary: 350000,
        }),
        null,
        expect.any(Function)
      );
    });

    it('conserve monthly_salary historique quand le type passe à vacataire', async () => {
      repository.getTeacherById.mockResolvedValue(basePermanent);
      repository.hasOutstandingUnpaidSalaryRecords.mockResolvedValue(false);
      repository.updateTeacher.mockResolvedValue({
        ...basePermanent,
        type: 'vacataire',
        hourly_rate: 6000,
        monthly_salary: basePermanent.monthly_salary,
      });

      await service.updateTeacher(basePermanent.id, {
        type: 'vacataire',
        hourly_rate: 6000,
      });

      expect(repository.updateTeacher).toHaveBeenCalledWith(
        basePermanent.id,
        expect.objectContaining({
          monthly_salary: basePermanent.monthly_salary,
          hourly_rate: 6000,
        }),
        null,
        expect.any(Function)
      );
    });
  });

  // ── softDeleteTeacher ─────────────────────────────────────────────────────

  describe('softDeleteTeacher', () => {
    it('retourne le DTO avec is_active=false', async () => {
      const deletedTeacher = { ...baseTeacher, is_active: false };
      repository.softDeleteTeacher.mockResolvedValue(deletedTeacher);

      const result = await service.softDeleteTeacher(baseTeacher.id);

      expect(result.is_active).toBe(false);
    });

    it('leve TEACHER_NOT_FOUND si absent', async () => {
      repository.softDeleteTeacher.mockResolvedValue(null);

      await expect(service.softDeleteTeacher('missing')).rejects.toMatchObject({
        code: 'TEACHER_NOT_FOUND',
        statusCode: 404,
      });
    });
  });

  // ── getTeacherStats ───────────────────────────────────────────────────────

  describe('getTeacherStats', () => {
    it('retourne les stats de présence et montant dû', async () => {
      repository.getTeacherStats.mockResolvedValue({
        attendance_rate: 85,
        hours_worked: 40,
        amount_due: 200000,
      });

      const result = await service.getTeacherStats('teacher-1', '2026-04-01', '2026-04-30');

      expect(result.attendance_rate).toBe(85);
      expect(result.hours_worked).toBe(40);
      expect(result.amount_due).toBe(200000);
    });

    it('leve TEACHER_NOT_FOUND si stats absentes', async () => {
      repository.getTeacherStats.mockResolvedValue(null);

      await expect(service.getTeacherStats('missing', '2026-04-01', '2026-04-30')).rejects.toMatchObject({
        code: 'TEACHER_NOT_FOUND',
        statusCode: 404,
      });
    });
  });
});

describe('C10 assignment guards', () => {
  it.each([{ is_blocked: true }, { is_active: false }])('rejects assignments for an unavailable teacher: %j', async (state) => {
    repository.getTeacherById.mockResolvedValue({ ...baseTeacher, ...state });
    repository.updateTeacher.mockClear();
    const service = new TeachersService(repository as never);
    await expect(service.updateTeacher('teacher-1', { teaching_assignments: [{ subject_id: 'subject', class_id: 'class' }] })).rejects.toMatchObject({ code: 'TEACHER_UNAVAILABLE' });
    expect(repository.updateTeacher).not.toHaveBeenCalled();
  });
  it('rejects duplicate pairs instead of silently deduplicating at confirmation', async () => {
    repository.getTeacherById.mockResolvedValue(baseTeacher);
    const pair = { subject_id: 'subject', class_id: 'class' };
    await expect(new TeachersService(repository as never).updateTeacher('teacher-1', { teaching_assignments: [pair, pair] })).rejects.toMatchObject({ code: 'DUPLICATE_TEACHING_ASSIGNMENT' });
  });
});

it('C10 rechecks availability under the write transaction before assigning a teacher blocked since preview', async () => {
  repository.getTeacherById.mockResolvedValue(baseTeacher);
  repository.countValidTeachingAssignments.mockResolvedValue(1);
  repository.updateTeacher.mockImplementationOnce(async (_id, _input, _actor, validate) => {
    await validate(repository, { ...baseTeacher, is_blocked: true });
    return baseTeacher;
  });
  await expect(new TeachersService(repository as never).updateTeacher('teacher-1', { teaching_assignments: [{ subject_id: 'subject', class_id: 'class' }] })).rejects.toMatchObject({ code: 'TEACHER_UNAVAILABLE' });
});

it('C10 never fails a successful assignment update because the homeroom reminder is unavailable', async () => {
  repository.getTeacherById.mockResolvedValue(baseTeacher);
  repository.countValidTeachingAssignments.mockResolvedValue(1);
  repository.updateTeacher.mockResolvedValue(baseTeacher);
  repository.listClassesWithoutHomeroomTeacher.mockRejectedValueOnce(new Error('Reminder unavailable'));
  const result = await new TeachersService(repository as never).updateTeacher('teacher-1', { teaching_assignments: [{ subject_id: 'subject', class_id: 'class' }] });
  expect(result.id).toBe('teacher-1');
  expect(result.classes_without_homeroom_teacher).toEqual([]);
});

describe('plan de l’école : réactivation d’un professeur', () => {
  const reactivate = async (quota: { activeTeachers: number; maxUsers: number }) => {
    usersLimit.lockTeacherQuota.mockResolvedValueOnce(quota);
    repository.getTeacherById.mockResolvedValue({ ...baseTeacher, is_active: false });
    repository.updateTeacher.mockImplementationOnce(async (_id, _input, _actor, validate) => {
      await validate({ ...repository, executor: 'tx' }, { ...baseTeacher, is_active: false });
      return { ...baseTeacher, is_active: true };
    });
    return new TeachersService(repository as never).updateTeacher('teacher-1', { is_active: true });
  };

  it('refuse la réactivation quand le quota de professeurs est atteint (PLAN_LIMIT_REACHED)', async () => {
    await expect(reactivate({ activeTeachers: 10, maxUsers: 10 })).rejects.toMatchObject({ code: 'PLAN_LIMIT_REACHED', statusCode: 403 });
    expect(usersLimit.lockTeacherQuota).toHaveBeenLastCalledWith('tx');
  });

  it('accepte la réactivation sous le quota', async () => {
    await expect(reactivate({ activeTeachers: 9, maxUsers: 10 })).resolves.toMatchObject({ is_active: true });
  });

  it('ne compte pas le quota pour une simple modification d’un professeur déjà actif', async () => {
    usersLimit.lockTeacherQuota.mockClear();
    repository.getTeacherById.mockResolvedValue(baseTeacher);
    repository.updateTeacher.mockImplementationOnce(async (_id, _input, _actor, validate) => {
      await validate({ ...repository, executor: 'tx' }, baseTeacher);
      return baseTeacher;
    });
    await new TeachersService(repository as never).updateTeacher('teacher-1', { is_active: true, phone: '2250701234568' });
    expect(usersLimit.lockTeacherQuota).not.toHaveBeenCalled();
  });
});

describe('teachers.service — une seule personne par matière et par classe', () => {
  const held = { subjectId: 'subject-maths', subjectName: 'Mathématiques', classId: 'class-6a', className: '6ème A' };
  const pair = { subject_id: 'subject-maths', class_id: 'class-6a' };
  const taken = { subject_name: 'Mathématiques', class_name: '6ème A', teacher_name: 'KONÉ Awa', teacher_available: true };
  let service: TeachersService;

  beforeEach(() => {
    vi.clearAllMocks();
    repository.listSubjectCatalog.mockResolvedValue([]);
    repository.countValidTeachingAssignments.mockResolvedValue(1);
    repository.findTakenAssignments.mockResolvedValue([]);
    service = new TeachersService(repository as never);
  });

  it('refuse d’attribuer une matière déjà tenue par un autre professeur et le nomme', async () => {
    repository.getTeacherById.mockResolvedValue({ ...baseTeacher, teaching_assignments: [] });
    repository.findTakenAssignments.mockResolvedValue([taken]);

    await expect(service.updateTeacher('teacher-1', { teaching_assignments: [pair] } as never)).rejects.toMatchObject({
      code: 'TEACHING_ASSIGNMENT_TAKEN', statusCode: 409, message: expect.stringContaining('déjà attribuée à KONÉ Awa'),
    });
    expect(repository.updateTeacher).not.toHaveBeenCalled();
  });

  it('ne recontrôle pas ce que le professeur détient déjà (doublon hérité)', async () => {
    repository.getTeacherById.mockResolvedValue({ ...baseTeacher, teaching_assignments: [held] });
    repository.updateTeacher.mockResolvedValue(baseTeacher);

    await service.updateTeacher('teacher-1', { teaching_assignments: [pair] } as never);

    expect(repository.findTakenAssignments).toHaveBeenCalledWith([], 'teacher-1');
  });

  it('permet de retirer une affectation à un professeur désactivé, jamais d’en ajouter', async () => {
    repository.getTeacherById.mockResolvedValue({ ...baseTeacher, is_active: false, teaching_assignments: [held] });
    repository.updateTeacher.mockResolvedValue(baseTeacher);
    repository.countValidTeachingAssignments.mockResolvedValue(0);

    await expect(service.updateTeacher('teacher-1', { teaching_assignments: [] } as never)).resolves.toBeDefined();
    await expect(service.updateTeacher('teacher-1', { teaching_assignments: [{ ...pair, class_id: 'class-6b' }] } as never))
      .rejects.toMatchObject({ code: 'TEACHER_UNAVAILABLE' });
  });

  it('explique qu’une affectation utilisée dans l’emploi du temps ne se retire pas', async () => {
    repository.getTeacherById.mockResolvedValue({ ...baseTeacher, teaching_assignments: [held] });
    repository.countValidTeachingAssignments.mockResolvedValue(0);
    repository.updateTeacher.mockRejectedValue(Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('Resolve active schedule subjects before changing this assignment'), { code: '23514' }),
    }));

    await expect(service.updateTeacher('teacher-1', { teaching_assignments: [] } as never))
      .rejects.toMatchObject({ code: 'ASSIGNMENT_USED_IN_SCHEDULE', statusCode: 409 });
  });
});
