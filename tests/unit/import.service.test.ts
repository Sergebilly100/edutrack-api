import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import ExcelJS from 'exceljs';

import { ImportModuleError, ImportService } from '../../src/modules/import-export/import.service.js';

const repository = {
  listClasses: vi.fn(),
  listTeacherDirectory: vi.fn(),
  listScheduleAssignments: vi.fn(),
  listRooms: vi.fn(),
  listTimeSlots: vi.fn(),
  listSchedulesForImportPeriod: vi.fn(),
  findOrCreateTimeSlot: vi.fn(),
  findActiveSchedulePeriodId: vi.fn(),
  findSchedulePeriodById: vi.fn(),
  findOverlappingSchedulePeriods: vi.fn(),
  findOrCreateSchedulePeriod: vi.fn(),
  listExistingStudents: vi.fn(),
  deactivateStudentsByIds: vi.fn(),
  listExistingTeachers: vi.fn(),
  deactivateTeachersByIds: vi.fn(),
  upsertStudent: vi.fn(),
  upsertTeacher: vi.fn(),
  lockTeacherQuota: vi.fn().mockResolvedValue({ activeTeachers: 0, maxUsers: 1000 }),
  upsertSchedule: vi.fn(),
  deactivateSchedulesByPeriodExcluding: vi.fn(),
  createImportHistory: vi.fn(),
  listImportHistory: vi.fn(),
};

const db = {
  execute: vi.fn(),
  transaction: vi.fn(<T>(fn: (tx: typeof db) => Promise<T>) => fn(db)),
};

const fillSheet = (sheet: ExcelJS.Worksheet, rows: Record<string, string>[]): void => {
  if (rows.length === 0) return;
  const headers = Array.from(
    rows.reduce<Set<string>>((acc, row) => {
      for (const key of Object.keys(row)) acc.add(key);
      return acc;
    }, new Set<string>())
  );
  sheet.columns = headers.map((header) => ({ header, key: header }));
  for (const row of rows) {
    sheet.addRow(row);
  }
};

const toWorkbookBuffer = async (rows: Record<string, string>[], sheetName = 'Sheet1'): Promise<Buffer> => {
  const wb = new ExcelJS.Workbook();
  const sheet = wb.addWorksheet(sheetName);
  fillSheet(sheet, rows);
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
};

const toMultiSheetBuffer = async (
  sheets: { name: string; rows: Record<string, string>[] }[]
): Promise<Buffer> => {
  const wb = new ExcelJS.Workbook();
  for (const { name, rows } of sheets) {
    const sheet = wb.addWorksheet(name);
    fillSheet(sheet, rows);
  }
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
};

beforeEach(() => {
  vi.clearAllMocks();
  // shouldAdvanceTime=true permet à exceljs (qui utilise setImmediate) de continuer
  // à tourner pendant que setSystemTime fige uniquement les wall-clock checks.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-04-01T08:00:00.000Z'));
  process.env.IMPORT_TEACHER_DEFAULT_PASSWORD = 'edutrack2024';

  repository.listClasses.mockResolvedValue([
    { id: 'class-1', name: '3ème A' },
    { id: 'class-2', name: 'Terminale D1' },
  ]);
  repository.listTeacherDirectory.mockResolvedValue([
    {
      teacher_id: 'teacher-1',
      user_id: 'user-1',
      name: 'Ibrahim Diallo',
      username: 'diallo.ibra',
      subjects: ['Mathématiques'],
      is_blocked: false,
      is_active: true,
    },
  ]);
  repository.listScheduleAssignments.mockResolvedValue(
    ['Mathématiques', 'Physique', 'SVT'].map((subject) => ({ teacher_id: 'teacher-1', class_id: 'class-1', subject }))
  );
  repository.listRooms.mockResolvedValue([{ id: 'room-1', name: 'Salle A1' }]);
  repository.listTimeSlots.mockResolvedValue([
    {
      id: 'slot-1',
      label: '7h30 - 9h00',
      start_time: '07:30:00',
      end_time: '09:00:00',
    },
  ]);
  repository.listSchedulesForImportPeriod.mockResolvedValue([]);
  repository.findOrCreateTimeSlot.mockResolvedValue({
    id: 'slot-created',
    label: '09:00 – 10:30',
    start_time: '09:00:00',
    end_time: '10:30:00',
  });
  repository.findActiveSchedulePeriodId.mockResolvedValue('period-1');
  repository.findSchedulePeriodById.mockResolvedValue({
    id: 'period-1',
    valid_from: '2026-04-01',
    valid_to: '2026-04-30',
  });
  repository.findOverlappingSchedulePeriods.mockResolvedValue([]);
  repository.findOrCreateSchedulePeriod.mockResolvedValue('period-1');
  repository.listExistingStudents.mockResolvedValue([]);
  repository.deactivateStudentsByIds.mockResolvedValue(0);
  repository.listExistingTeachers.mockResolvedValue([]);
  repository.deactivateTeachersByIds.mockResolvedValue(0);
  repository.upsertStudent.mockResolvedValue({ result: 'inserted' });
  repository.upsertTeacher.mockResolvedValue('inserted');
  repository.upsertSchedule.mockResolvedValue({ result: 'inserted', id: 'schedule-new' });
  repository.deactivateSchedulesByPeriodExcluding.mockResolvedValue(0);
  repository.createImportHistory.mockResolvedValue(undefined);
  repository.listImportHistory.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Students - dry-run
// ---------------------------------------------------------------------------

describe('import.service - students dry-run', () => {
  it('20 lignes valides → valid=20, errors=[], preview=5', async () => {
    const service = new ImportService(repository);
    const rows = Array.from({ length: 20 }, (_, i) => ({
      'Prénom*': `Prenom${i + 1}`,
      'Nom*': `Nom${i + 1}`,
      'Classe*': '3ème A',
      'Téléphone parent': `2250700000${String(i + 1).padStart(3, '0')}`,
    }));

    const report = await service.dryRun('students', await toWorkbookBuffer(rows), db);

    expect(report.valid).toBe(20);
    expect(report.errors).toHaveLength(0);
    expect(report.preview).toHaveLength(5);
  });

  it('fichier sans colonnes requises → IMPORT_MISSING_HEADERS', async () => {
    const service = new ImportService(repository);
    const rows = [{ Prenom: 'Awa', Nom: 'Kouassi', Classe: '3ème A' }];

    await expect(service.dryRun('students', await toWorkbookBuffer(rows), db)).rejects.toMatchObject<
      Partial<ImportModuleError>
    >({
      code: 'IMPORT_MISSING_HEADERS',
      statusCode: 400,
    });
  });

  it('lignes malformées → erreurs précises avec numéros de lignes', async () => {
    const service = new ImportService(repository);
    const rows = [
      { 'Prénom*': '', 'Nom*': 'Nom1', 'Classe*': '3ème A', 'Téléphone parent': '2250700000001' },
      { 'Prénom*': 'Awa', 'Nom*': 'Nom2', 'Classe*': 'Classe inconnue', 'Téléphone parent': '2250700000002' },
      { 'Prénom*': 'Yao', 'Nom*': 'Nom3', 'Classe*': '3ème A', 'Téléphone parent': '0700000000' },
    ];

    const report = await service.dryRun('students', await toWorkbookBuffer(rows), db);

    expect(report.valid).toBe(0);
    expect(report.errors).toHaveLength(3);
    expect(report.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ row: 2, column: 'Prénom*' }),
        expect.objectContaining({ row: 3, column: 'Classe*' }),
        expect.objectContaining({ row: 4, column: 'Téléphone parent' }),
      ])
    );
  });

  it('feuilles ignorées (README, Salles référence) ne génèrent pas d\'erreurs de headers', async () => {
    const service = new ImportService(repository);
    const buf = await toMultiSheetBuffer([
      { name: 'README', rows: [{ Note: 'Documentation' }] },
      { name: 'Salles (référence)', rows: [{ Salle: 'A1' }] },
      { name: '3ème A', rows: [{ 'Prénom*': 'Awa', 'Nom*': 'Bah', 'Classe*': '3ème A' }] },
    ]);

    const report = await service.dryRun('students', buf, db);

    expect(report.valid).toBe(1);
    expect(report.errors).toHaveLength(0);
  });

  it('fichier trop grand → IMPORT_FILE_TOO_LARGE', async () => {
    const service = new ImportService(repository);
    const hugeBuf = Buffer.alloc(11 * 1024 * 1024);

    await expect(service.dryRun('students', hugeBuf, db)).rejects.toMatchObject<
      Partial<ImportModuleError>
    >({
      code: 'IMPORT_FILE_TOO_LARGE',
      statusCode: 400,
    });
  });

  it('mode replace → toDelete contient les élèves absents du fichier', async () => {
    repository.listExistingStudents.mockResolvedValue([
      {
        id: 'old-student',
        key: '3ème a::ancien::eleve',
        matricule: null,
        firstName: 'Ancien',
        lastName: 'Eleve',
        className: '3ème A',
        birthDate: null,
        parentName: null,
        parentPhone: null,
        parentName2: null,
        parentPhone2: null,
        isActive: true,
      },
    ]);
    const service = new ImportService(repository);
    const rows = [{ 'Prénom*': 'Awa', 'Nom*': 'Bah', 'Classe*': '3ème A' }];

    const report = await service.dryRun('students', await toWorkbookBuffer(rows), db, { mode: 'replace' });

    expect(report.toDelete).toHaveLength(1);
    expect(report.toDelete?.[0]?.displayName).toContain('Ancien');
  });

  it('une cellule de naissance vide ne propose pas d’effacer la date existante', async () => {
    repository.listExistingStudents.mockResolvedValue([{
      id: 'existing', key: '3ème a::aya::kone', matricule: 'E-001', firstName: 'Aya', lastName: 'Kone',
      className: '3ème A', birthDate: '2010-03-15', parentName: null, parentPhone: null,
      parentEmail: null, parentName2: null, parentPhone2: null, isActive: true,
    }]);
    const service = new ImportService(repository);
    const report = await service.dryRun('students', await toWorkbookBuffer([{
      Matricule: 'E-001', 'Prénom*': 'Aya', 'Nom*': 'Kone', 'Classe*': '3ème A', 'Date de naissance': '',
    }]), db);
    expect(report.errors).toHaveLength(0);
    expect(report.toUpdate).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Students - confirm
// ---------------------------------------------------------------------------

describe('import.service - students confirm', () => {
  it('refuse une variante de matricule portée par un autre élève sans modifier son profil', async () => {
    repository.listExistingStudents.mockResolvedValue([{ id: 'existing', key: '3ème a::aya::kone', matricule: 'E-001', firstName: 'Aya', lastName: 'Kone', className: '3ème A', birthDate: null, parentName: null, parentPhone: null, parentEmail: null, parentName2: null, parentPhone2: null, isActive: true }]);
    const service = new ImportService(repository);
    const file = await toWorkbookBuffer([{ 'Matricule': ' e-001 ', 'Prénom*': 'Ali', 'Nom*': 'Kone', 'Classe*': '3ème A' }]);
    await expect(service.confirm('students', file, db)).rejects.toMatchObject({ code: 'MATRICULE_ALREADY_EXISTS', statusCode: 409 });
    expect(repository.upsertStudent).not.toHaveBeenCalled();
  });
  it('fournit des identifiants temporaires au repository sans déclencher de SMS', async () => {
    const createParentCredentials = vi.fn().mockResolvedValue({
      plainPassword: 'ABCD234567',
      passwordHash: 'argon-hash',
    });
    repository.upsertStudent.mockImplementationOnce(async (_db, _row, factory) => {
      await factory();
      return {
        result: 'inserted',
        parentProvisioning: {
          parentId: 'parent-1',
          fullName: 'Parent Awa',
          phone: '2250700000001',
          created: true,
          temporaryPassword: 'ABCD234567',
        },
      };
    });
    const service = new ImportService(repository, createParentCredentials);
    const rows = [
      {
        'Prénom*': 'Awa',
        'Nom*': 'Kouassi',
        'Classe*': '3ème A',
        'Nom parent': 'Parent Awa',
        'Téléphone parent': '2250700000001',
      },
    ];

    const report = await service.confirm('students', await toWorkbookBuffer(rows), db);

    expect(report.imported).toBe(1);
    expect(report.parentAccountsCreated).toBe(1);
    expect(report.parentAccountsReused).toBe(0);
    expect(report.pendingParentAccess).toEqual([
      {
        parentId: 'parent-1',
        fullName: 'Parent Awa',
        phone: '2250700000001',
      },
    ]);
    expect(createParentCredentials).toHaveBeenCalledOnce();
    expect(repository.upsertStudent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ parentName: 'Parent Awa', parentPhone: '2250700000001' }),
      expect.any(Function)
    );
  });

  it('20 lignes valides → imported=20, upsertStudent appelé 20 fois', async () => {
    const service = new ImportService(repository);
    const rows = Array.from({ length: 20 }, (_, i) => ({
      'Prénom*': `Prenom${i + 1}`,
      'Nom*': `Nom${i + 1}`,
      'Classe*': '3ème A',
      'Téléphone parent': '',
    }));

    const report = await service.confirm('students', await toWorkbookBuffer(rows), db);

    expect(report.imported).toBe(20);
    expect(report.updated).toBe(0);
    expect(report.errors).toHaveLength(0);
    expect(repository.upsertStudent).toHaveBeenCalledTimes(20);
  });

  it('compte séparément le parent créé puis réutilisé par un autre élève', async () => {
    const parentProvisioning = {
      parentId: 'parent-shared',
      fullName: 'Parent commun',
      phone: '2250700000009',
      created: true,
      temporaryPassword: 'ABCD234567',
    };
    repository.upsertStudent
      .mockResolvedValueOnce({ result: 'inserted', parentProvisioning })
      .mockResolvedValueOnce({
        result: 'inserted',
        parentProvisioning: {
          ...parentProvisioning,
          created: false,
          temporaryPassword: undefined,
        },
      });
    const service = new ImportService(repository);
    const rows = [
      {
        'Prénom*': 'Awa',
        'Nom*': 'Kouassi',
        'Classe*': '3ème A',
        'Nom parent': parentProvisioning.fullName,
        'Téléphone parent': parentProvisioning.phone,
      },
      {
        'Prénom*': 'Yao',
        'Nom*': 'Kouassi',
        'Classe*': '3ème A',
        'Nom parent': parentProvisioning.fullName,
        'Téléphone parent': parentProvisioning.phone,
      },
    ];

    const report = await service.confirm('students', await toWorkbookBuffer(rows), db);

    expect(report.parentAccountsCreated).toBe(1);
    expect(report.parentAccountsReused).toBe(1);
    expect(report.pendingParentAccess).toEqual([
      {
        parentId: parentProvisioning.parentId,
        fullName: parentProvisioning.fullName,
        phone: parentProvisioning.phone,
      },
    ]);
  });

  it('invalide → IMPORT_VALIDATION_FAILED, aucun write DB', async () => {
    const service = new ImportService(repository);
    const rows = [{ 'Prénom*': '', 'Nom*': 'Nom1', 'Classe*': '3ème A', 'Téléphone parent': '' }];

    await expect(service.confirm('students', await toWorkbookBuffer(rows), db)).rejects.toMatchObject<
      Partial<ImportModuleError>
    >({
      code: 'IMPORT_VALIDATION_FAILED',
      statusCode: 400,
    });

    expect(repository.upsertStudent).not.toHaveBeenCalled();
  });

  it('mode replace → deactivateStudentsByIds appelé avec les IDs absents', async () => {
    repository.listExistingStudents
      .mockResolvedValueOnce([]) // appel dans validateStudents
      .mockResolvedValueOnce([  // appel dans confirmStudents (replace branch)
        {
          id: 'old-id',
          key: '3ème a::ancien::eleve',
          matricule: null,
          firstName: 'Ancien',
          lastName: 'Eleve',
          className: '3ème A',
          birthDate: null,
          parentName: null,
          parentPhone: null,
          parentName2: null,
          parentPhone2: null,
          isActive: true,
        },
      ]);

    const service = new ImportService(repository);
    const rows = [{ 'Prénom*': 'Nouveau', 'Nom*': 'Eleve', 'Classe*': '3ème A' }];

    const report = await service.confirm('students', await toWorkbookBuffer(rows), db, { mode: 'replace' });

    expect(report.imported).toBe(1);
    expect(repository.deactivateStudentsByIds).toHaveBeenCalledWith(
      expect.anything(),
      ['old-id']
    );
  });
});

// ---------------------------------------------------------------------------
// Teachers - dry-run
// ---------------------------------------------------------------------------

describe('import.service - teachers dry-run', () => {
  it('5 lignes valides vacataire → valid=5, errors=[]', async () => {
    repository.listTeacherDirectory.mockResolvedValueOnce([]);
    const service = new ImportService(repository);

    const rows = Array.from({ length: 5 }, (_, i) => ({
      'Nom*': `Diallo${i + 1}`,
      'Prénom*': `Ibrahim${i + 1}`,
      'Type*': 'vacataire',
      'Matières*': 'Mathématiques, Physique',
      'Taux horaire FCFA': '5000',
      'Téléphone': `2250700000${String(i).padStart(3, '0')}`,
    }));

    const report = await service.dryRun('teachers', await toWorkbookBuffer(rows), db);

    expect(report.valid).toBe(5);
    expect(report.errors).toHaveLength(0);
    expect(report.preview).toHaveLength(5);
  });

  it('collision username même fichier → 2 rows valides avec usernames distincts', async () => {
    repository.listTeacherDirectory.mockResolvedValueOnce([]);
    const service = new ImportService(repository);

    const rows = [
      { 'Nom*': 'Diallo', 'Prénom*': 'Ibrahim', 'Type*': 'vacataire', 'Matières*': 'Mathématiques', 'Taux horaire FCFA': '5000', 'Téléphone': '2250700000001' },
      { 'Nom*': 'Diallo', 'Prénom*': 'Ibrahim', 'Type*': 'vacataire', 'Matières*': 'Physique', 'Taux horaire FCFA': '4500', 'Téléphone': '2250700000002' },
    ];

    const dryRun = await service.dryRun('teachers', await toWorkbookBuffer(rows), db);
    expect(dryRun.valid).toBe(2);
    expect(dryRun.errors).toHaveLength(0);
  });

  it('prof ambigu (plusieurs correspondances en base) → erreur colonne Nom*', async () => {
    // fullName is built as "${firstName} ${lastName}" = "Ibrahim Diallo"
    repository.listTeacherDirectory.mockResolvedValueOnce([
      { teacher_id: 'teacher-1', user_id: 'user-1', name: 'Ibrahim Diallo', username: 'diallo.ibra', subjects: [] },
      { teacher_id: 'teacher-2', user_id: 'user-2', name: 'Ibrahim Diallo', username: 'diallo.ibra2', subjects: [] },
    ]);
    const service = new ImportService(repository);

    const rows = [
      { 'Nom*': 'Diallo', 'Prénom*': 'Ibrahim', 'Type*': 'vacataire', 'Matières*': 'Mathématiques', 'Taux horaire FCFA': '5000' },
    ];

    const report = await service.dryRun('teachers', await toWorkbookBuffer(rows), db);
    expect(report.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ column: 'Nom*', message: expect.stringContaining('ambigu') })])
    );
  });

  it('permanent sans salaire mensuel → erreur', async () => {
    repository.listTeacherDirectory.mockResolvedValueOnce([]);
    const service = new ImportService(repository);

    const rows = [
      { 'Nom*': 'Bah', 'Prénom*': 'Mamadou', 'Type*': 'permanent', 'Matières*': 'Histoire', 'Taux horaire FCFA': '' },
    ];

    const report = await service.dryRun('teachers', await toWorkbookBuffer(rows), db);
    expect(report.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ column: 'Salaire mensuel FCFA' })])
    );
  });
});

// ---------------------------------------------------------------------------
// Teachers - confirm
// ---------------------------------------------------------------------------

describe('import.service - teachers confirm', () => {
  it('refuse une variante de matricule portée par un autre professeur sans modifier son profil', async () => {
    repository.listExistingTeachers.mockResolvedValue([{ id: 'existing', userId: 'user-1', key: 'aya kone', name: 'Aya Kone', username: 'kone.aya', matricule: 'P-001', phone: null, email: null, type: 'vacataire', subjects: [], hourlyRate: 5000, monthlySalary: null, isActive: true }]);
    const service = new ImportService(repository);
    const file = await toWorkbookBuffer([{ 'Matricule': ' p-001 ', 'Nom*': 'Diallo', 'Prénom*': 'Ibrahim', 'Type*': 'vacataire', 'Taux horaire FCFA': '5000', 'Téléphone': '2250700000001' }]);
    await expect(service.confirm('teachers', file, db)).rejects.toMatchObject({ code: 'MATRICULE_ALREADY_EXISTS', statusCode: 409 });
    expect(repository.upsertTeacher).not.toHaveBeenCalled();
  });
  it('collision username → upsertTeacher appelé 2 fois avec usernames distincts', async () => {
    repository.listTeacherDirectory.mockResolvedValue([]);
    const service = new ImportService(repository);

    const rows = [
      { 'Nom*': 'Diallo', 'Prénom*': 'Ibrahim', 'Type*': 'vacataire', 'Matières*': 'Mathématiques', 'Taux horaire FCFA': '5000', 'Téléphone': '2250700000001' },
      { 'Nom*': 'Diallo', 'Prénom*': 'Ibrahim', 'Type*': 'vacataire', 'Matières*': 'Physique', 'Taux horaire FCFA': '4500', 'Téléphone': '2250700000002' },
    ];

    await service.confirm('teachers', await toWorkbookBuffer(rows), db);

    expect(repository.upsertTeacher).toHaveBeenCalledTimes(2);
    expect(repository.upsertTeacher.mock.calls[0][1]).toMatchObject({ username: 'diallo.ibra' });
    expect(repository.upsertTeacher.mock.calls[1][1]).toMatchObject({ username: 'diallo.ibra2' });
  });
  it('importe les professeurs sans mot de passe configuré avec des secrets temporaires distincts', async () => {
    const configuredPassword = process.env.IMPORT_TEACHER_DEFAULT_PASSWORD;
    delete process.env.IMPORT_TEACHER_DEFAULT_PASSWORD;
    repository.listTeacherDirectory.mockResolvedValue([]);
    const rows = [
      { 'Nom*': 'Diallo', 'Prénom*': 'Ibrahim', 'Type*': 'vacataire', 'Taux horaire FCFA': '5000', 'Téléphone': '2250700000001' },
      { 'Nom*': 'Kone', 'Prénom*': 'Aya', 'Type*': 'vacataire', 'Taux horaire FCFA': '4500', 'Téléphone': '2250700000002' },
    ];

    try {
      const report = await new ImportService(repository).confirm('teachers', await toWorkbookBuffer(rows), db);
      const passwordHashes = repository.upsertTeacher.mock.calls.map((call) => call[2].passwordHash);

      expect(report.imported).toBe(2);
      expect(passwordHashes).toHaveLength(2);
      expect(passwordHashes[0]).toMatch(/^\$argon2/);
      expect(passwordHashes[1]).toMatch(/^\$argon2/);
      expect(passwordHashes[0]).not.toBe(passwordHashes[1]);
      expect(JSON.stringify(report)).not.toContain('password');
    } finally {
      if (configuredPassword === undefined) delete process.env.IMPORT_TEACHER_DEFAULT_PASSWORD;
      else process.env.IMPORT_TEACHER_DEFAULT_PASSWORD = configuredPassword;
    }
  });

  it('mode replace → deactivateTeachersByIds appelé avec les IDs absents', async () => {
    repository.listExistingTeachers
      .mockResolvedValueOnce([]) // validateTeachers
      .mockResolvedValueOnce([  // confirmTeachers replace
        {
          id: 'teacher-old',
          userId: 'user-old',
          key: 'ancien prof',
          name: 'Ancien Prof',
          username: 'ancien.prof',
          matricule: null,
          type: 'vacataire',
          subjects: ['Histoire'],
          hourlyRate: 3000,
          monthlySalary: null,
          isActive: true,
        },
      ]);
    repository.listTeacherDirectory.mockResolvedValue([]);

    const service = new ImportService(repository);
    const rows = [
      { 'Nom*': 'Diallo', 'Prénom*': 'Ibrahim', 'Type*': 'vacataire', 'Matières*': 'Mathématiques', 'Taux horaire FCFA': '5000', 'Téléphone': '2250700000001' },
    ];

    await service.confirm('teachers', await toWorkbookBuffer(rows), db, { mode: 'replace' });

    expect(repository.deactivateTeachersByIds).toHaveBeenCalledWith(
      expect.anything(),
      ['user-old']
    );
  });

  // Audit F-T7-37 : l'import ne dépasse pas le quota de professeurs du plan.
  it('quota dépassé → PLAN_LIMIT_REACHED (transaction annulée, aucun historique)', async () => {
    repository.listExistingTeachers.mockResolvedValue([]);
    repository.listTeacherDirectory.mockResolvedValue([]);
    repository.upsertTeacher.mockResolvedValue('inserted');
    repository.lockTeacherQuota.mockResolvedValueOnce({ activeTeachers: 6, maxUsers: 5 });

    const service = new ImportService(repository);
    const rows = [
      { 'Nom*': 'Diallo', 'Prénom*': 'Ibrahim', 'Type*': 'vacataire', 'Matières*': 'Mathématiques', 'Taux horaire FCFA': '5000', 'Téléphone': '2250700000001' },
    ];

    await expect(service.confirm('teachers', await toWorkbookBuffer(rows), db)).rejects.toMatchObject({
      code: 'PLAN_LIMIT_REACHED', statusCode: 403,
    });
    expect(repository.createImportHistory).not.toHaveBeenCalled();
  });

  it('invalide → IMPORT_VALIDATION_FAILED, aucun write DB', async () => {
    repository.listTeacherDirectory.mockResolvedValueOnce([]);
    const service = new ImportService(repository);
    const rows = [
      { 'Nom*': 'Bah', 'Prénom*': '', 'Type*': 'vacataire', 'Matières*': 'Histoire', 'Taux horaire FCFA': '3000' },
    ];

    await expect(service.confirm('teachers', await toWorkbookBuffer(rows), db)).rejects.toMatchObject<
      Partial<ImportModuleError>
    >({
      code: 'IMPORT_VALIDATION_FAILED',
      statusCode: 400,
    });

    expect(repository.upsertTeacher).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Schedule - dry-run
// ---------------------------------------------------------------------------

describe('import.service - schedule dry-run', () => {
  it('accepts the shipped schedule template once a course row is added (extra INSTRUCTIONS sheet ignored)', async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(path.join(process.cwd(), 'templates', 'schedule.xlsx'));
    workbook.getWorksheet('EDT')!.addRow(['Ibrahim Diallo', '3ème A', 'Mathématiques', 'Lundi', '07:15 - 08:05', 'Salle A1']);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    const report = await new ImportService(repository).dryRun('schedule', buffer, db, {
      schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' },
    });
    expect(report.errors).toEqual([]);
    expect(report.valid).toBe(1);
  });

  it('accepts flexible minutes and rejects malformed, zero or reversed ranges without a partial row', async () => {
    const service = new ImportService(repository);
    const row = (slot: string, day = 'Lundi') => ({
      'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques',
      'Jour*': day, 'Créneau*': slot, Salle: 'Salle A1',
    });
    const report = await service.dryRun('schedule', await toWorkbookBuffer([
      row('07:15 - 08:05'), row('12:20 - 13:10', 'Mardi'),
      row('24:00 - 08:05', 'Mercredi'), row('12:60 - 13:10', 'Jeudi'),
      row('07:15 - 07:15', 'Vendredi'), row('08:05 - 07:45', 'Samedi'),
      row('07:15 - 08:05 rubbish', 'Mercredi'),
    ]), db, { schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' } });
    expect(report.valid).toBe(2);
    expect(report.errors.filter((error) => error.column === 'Créneau*')).toHaveLength(5);
  });

  it('reports partial resource overlaps in the preview', async () => {
    const service = new ImportService(repository);
    const row = (slot: string) => ({
      'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques',
      'Jour*': 'Lundi', 'Créneau*': slot, Salle: 'Salle A1',
    });
    const report = await service.dryRun('schedule', await toWorkbookBuffer([
      row('07:15 - 08:05'), row('07:45 - 08:30'), row('08:05 - 08:30'),
    ]), db, { schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' } });
    expect(report.valid).toBe(2);
    expect(report.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ column: 'Créneau*', message: expect.stringContaining('Chevauchement') }),
    ]));
  });

  it('reports partial overlap against another saved schedule in the tenant', async () => {
    repository.listSchedulesForImportPeriod.mockResolvedValueOnce([{
      teacher_id: 'teacher-1', class_id: 'class-other', room_name: 'Salle B',
      day_of_week: 1, start_time: '07:45:00', end_time: '08:30:00',
    }]);
    const service = new ImportService(repository);
    const report = await service.dryRun('schedule', await toWorkbookBuffer([{
      'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques',
      'Jour*': 'Lundi', 'Créneau*': '07:15 - 08:05', Salle: 'Salle A1',
    }]), db, { schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' } });
    expect(report.valid).toBe(0);
    expect(report.errors[0]?.message).toContain('cours existant');
    expect(repository.listSchedulesForImportPeriod).toHaveBeenCalledWith(db, '2026-04-27', '2026-05-03');
  });
  it('accepte le libellé officiel mais rejette son abréviation seule', async () => {
    repository.listScheduleAssignments.mockResolvedValue([
      { teacher_id: 'teacher-1', class_id: 'class-1', subject: 'Mathématiques', abbreviation: 'Maths' },
    ]);
    const service = new ImportService(repository);
    const row = (subject: string) => ({
      'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': subject,
      'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1',
    });
    const period = { schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' } };

    const official = await service.dryRun('schedule', await toWorkbookBuffer([row('Mathématiques')]), db, period);
    const abbreviated = await service.dryRun('schedule', await toWorkbookBuffer([row('Maths')]), db, period);
    expect(official.valid).toBe(1);
    expect(abbreviated.valid).toBe(0);
    expect(abbreviated.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ column: 'Matière*', message: expect.stringContaining('libellé officiel') }),
    ]));
  });

  it('dates absentes → IMPORT_INVALID_PERIOD', async () => {
    repository.findActiveSchedulePeriodId.mockResolvedValueOnce(null);
    const service = new ImportService(repository);

    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    await expect(service.dryRun('schedule', await toWorkbookBuffer(rows), db)).rejects.toMatchObject<
      Partial<ImportModuleError>
    >({
      code: 'IMPORT_INVALID_PERIOD',
      statusCode: 400,
    });
  });

  it('créneau dans le passé → avertissement et ligne ignorée', async () => {
    // System time = 2026-04-01 08:00 UTC; slot start = 07:30 → already past
    const service = new ImportService(repository);

    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    const report = await service.dryRun('schedule', await toWorkbookBuffer(rows), db, {
      schedulePeriod: { weekStart: '2026-03-23', weekEnd: '2026-03-29' },
    });
    expect(report.valid).toBe(0);
    expect(report.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          column: 'Jour*',
          message: expect.stringContaining('passée'),
          severity: 'warning',
        }),
      ])
    );
  });

  it('créneau avec occurrences passées et futures → avertissement mais ligne valide', async () => {
    const service = new ImportService(repository);

    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    const report = await service.dryRun('schedule', await toWorkbookBuffer(rows), db, {
      schedulePeriod: { weekStart: '2026-03-30', weekEnd: '2026-05-03' },
    });

    expect(report.valid).toBe(1);
    expect(report.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          column: 'Jour*',
          message: expect.stringContaining('passée'),
          severity: 'warning',
        }),
      ])
    );
  });

  it('prof ambigu dans le schedule → erreur', async () => {
    repository.listTeacherDirectory.mockResolvedValueOnce([
      { teacher_id: 't1', user_id: 'u1', name: 'Ibrahim Diallo', username: 'diallo.ibra', subjects: [] },
      { teacher_id: 't2', user_id: 'u2', name: 'Ibrahim Diallo', username: 'diallo.ibra2', subjects: [] },
    ]);
    const service = new ImportService(repository);

    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    const report = await service.dryRun('schedule', await toWorkbookBuffer(rows), db, { schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' } });
    expect(report.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: expect.stringContaining('ambigu') })])
    );
  });

  it('prof avec accent différent → ligne valide', async () => {
    repository.listTeacherDirectory.mockResolvedValueOnce([
      { teacher_id: 'teacher-accent', user_id: 'user-accent', name: 'Jean Traoré', username: 'traore.jean', subjects: ['Mathématiques'], is_blocked: false, is_active: true },
    ]);
    repository.listScheduleAssignments.mockResolvedValue([
      { teacher_id: 'teacher-accent', class_id: 'class-1', subject: 'Mathématiques' },
    ]);
    const service = new ImportService(repository);

    const rows = [
      { 'Nom professeur*': 'Jean Traore', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    const report = await service.dryRun('schedule', await toWorkbookBuffer(rows), db, {
      schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' },
    });

    expect(report.valid).toBe(1);
    expect(report.errors).toHaveLength(0);
  });

  it('créneau avec séparateur et format différents → match par heures', async () => {
    const service = new ImportService(repository);

    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '07:30–09:00', Salle: 'Salle A1' },
    ];

    const report = await service.dryRun('schedule', await toWorkbookBuffer(rows), db, {
      schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' },
    });

    expect(report.valid).toBe(1);
    expect(report.errors).toHaveLength(0);
  });

  it('créneau absent mais parsable → dry-run valide pour création en confirm', async () => {
    repository.listTimeSlots.mockResolvedValueOnce([]);
    const service = new ImportService(repository);

    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '09h00 - 10h30', Salle: 'Salle A1' },
    ];

    const report = await service.dryRun('schedule', await toWorkbookBuffer(rows), db, {
      schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' },
    });

    expect(report.valid).toBe(1);
    expect(report.errors).toHaveLength(0);
  });

  it('weekStart === weekEnd → IMPORT_INVALID_PERIOD_RANGE', async () => {
    const service = new ImportService(repository);
    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    await expect(
      service.dryRun('schedule', await toWorkbookBuffer(rows), db, {
        schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-04-27' },
      })
    ).rejects.toMatchObject<Partial<ImportModuleError>>({
      code: 'IMPORT_INVALID_PERIOD_RANGE',
      statusCode: 400,
    });
  });
});

// ---------------------------------------------------------------------------
// Schedule - confirm
// ---------------------------------------------------------------------------

describe('import.service - schedule confirm', () => {
  it('3 lignes valides → imported=3, updated=0', async () => {
    const service = new ImportService(repository);
    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Physique', 'Jour*': 'Mardi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'SVT', 'Jour*': 'Mercredi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    const workbook = await toWorkbookBuffer(rows);
    const dryRun = await service.dryRun('schedule', workbook, db, {
      schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' },
    });
    expect(dryRun.errors).toEqual([]);

    const report = await service.confirm('schedule', workbook, db, {
      schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' },
    });

    expect(report.imported).toBe(3);
    expect(report.updated).toBe(0);
    expect(repository.upsertSchedule).toHaveBeenCalledTimes(3);
  });

  it('invalide (prof introuvable) → IMPORT_VALIDATION_FAILED', async () => {
    const service = new ImportService(repository);
    const rows = [
      { 'Nom professeur*': 'Prof Inconnu', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    await expect(service.confirm('schedule', await toWorkbookBuffer(rows), db, { schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' } })).rejects.toMatchObject<
      Partial<ImportModuleError>
    >({
      code: 'IMPORT_VALIDATION_FAILED',
      statusCode: 400,
    });
  });

  it('conflits non acknowledges → IMPORT_CONFLICT_ACK_REQUIRED', async () => {
    repository.findOverlappingSchedulePeriods.mockResolvedValueOnce([
      { id: 'period-existing', name: 'EDT S15', valid_from: '2026-04-13', valid_to: '2026-04-19' },
    ]);
    const service = new ImportService(repository);
    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    await expect(
      service.confirm('schedule', await toWorkbookBuffer(rows), db, {
        schedulePeriod: { weekStart: '2026-04-13', weekEnd: '2026-04-19' },
        conflictAcknowledged: false,
      })
    ).rejects.toMatchObject<Partial<ImportModuleError>>({
      code: 'IMPORT_CONFLICT_ACK_REQUIRED',
      statusCode: 400,
    });
  });

  it('conflits avec conflictAcknowledged=true → import réussi', async () => {
    repository.findOverlappingSchedulePeriods.mockResolvedValueOnce([
      { id: 'period-existing', name: 'EDT S15', valid_from: '2026-04-13', valid_to: '2026-04-19' },
    ]);
    const service = new ImportService(repository);
    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    const report = await service.confirm('schedule', await toWorkbookBuffer(rows), db, {
      schedulePeriod: { weekStart: '2026-04-13', weekEnd: '2026-04-19' },
      conflictAcknowledged: true,
    });

    expect(report.imported).toBe(1);
  });

  it('mode replace → deactivateSchedulesByPeriodExcluding appelé', async () => {
    const service = new ImportService(repository);
    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    await service.confirm('schedule', await toWorkbookBuffer(rows), db, {
      schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' },
      mode: 'replace',
    });

    expect(repository.deactivateSchedulesByPeriodExcluding).toHaveBeenCalledWith(
      expect.anything(),
      'period-1',
      expect.any(Array)
    );
  });

  it('créneau absent en base → créé automatiquement puis utilisé', async () => {
    repository.listTimeSlots.mockResolvedValue([]);
    const service = new ImportService(repository);
    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '09h00 - 10h30', Salle: 'Salle A1' },
    ];

    const report = await service.confirm('schedule', await toWorkbookBuffer(rows), db, {
      schedulePeriod: { weekStart: '2026-04-27', weekEnd: '2026-05-03' },
    });

    expect(report.imported).toBe(1);
    expect(repository.findOrCreateTimeSlot).toHaveBeenCalledWith(expect.anything(), {
      label: '09:00 – 10:30',
      startTime: '09:00:00',
      endTime: '10:30:00',
    });
    expect(repository.upsertSchedule).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ timeSlotId: 'slot-created' })
    );
  });

  it('créneaux passés en confirm → ignorés sans bloquer les créneaux valides', async () => {
    repository.listTimeSlots.mockResolvedValue([
      {
        id: 'slot-1',
        label: '7h30 - 9h00',
        start_time: '07:30:00',
        end_time: '09:00:00',
      },
      {
        id: 'slot-2',
        label: '09h00 - 10h30',
        start_time: '09:00:00',
        end_time: '10:30:00',
      },
    ]);
    const service = new ImportService(repository);
    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Physique', 'Jour*': 'Mercredi', 'Créneau*': '09h00 - 10h30', Salle: 'Salle A1' },
    ];

    const report = await service.confirm('schedule', await toWorkbookBuffer(rows), db, { schedulePeriod: { weekStart: '2026-03-30', weekEnd: '2026-04-05' } });

    expect(report.imported).toBe(1);
    expect(report.updated).toBe(0);
    expect(repository.upsertSchedule).toHaveBeenCalledTimes(1);
    expect(repository.upsertSchedule).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ subject: 'Physique' }),
      expect.objectContaining({ startDate: '2026-04-01' })
    );
  });

  it('confirm sans dates → IMPORT_INVALID_PERIOD', async () => {
    repository.findActiveSchedulePeriodId.mockResolvedValue(null);
    const service = new ImportService(repository);

    const rows = [
      { 'Nom professeur*': 'Ibrahim Diallo', 'Classe*': '3ème A', 'Matière*': 'Mathématiques', 'Jour*': 'Lundi', 'Créneau*': '7h30 - 9h00', Salle: 'Salle A1' },
    ];

    await expect(service.confirm('schedule', await toWorkbookBuffer(rows), db)).rejects.toMatchObject<
      Partial<ImportModuleError>
    >({
      code: 'IMPORT_INVALID_PERIOD',
    });
  });
});

// ---------------------------------------------------------------------------
// parseDateToIso - edge cases
// ---------------------------------------------------------------------------

describe('import.service - parseDateToIso (via dry-run students)', () => {
  it('format JJ/MM/AAAA accepté', async () => {
    const service = new ImportService(repository);
    const rows = [
      { 'Prénom*': 'Awa', 'Nom*': 'Bah', 'Classe*': '3ème A', 'Date de naissance': '15/03/2010' },
    ];

    const report = await service.dryRun('students', await toWorkbookBuffer(rows), db);
    expect(report.errors).toHaveLength(0);
  });

  it('format DD-MM-AAAA accepté', async () => {
    const service = new ImportService(repository);
    const rows = [
      { 'Prénom*': 'Awa', 'Nom*': 'Bah', 'Classe*': '3ème A', 'Date de naissance': '15-03-2010' },
    ];

    const report = await service.dryRun('students', await toWorkbookBuffer(rows), db);
    expect(report.errors).toHaveLength(0);
  });

  it('date invalide → erreur Date de naissance', async () => {
    const service = new ImportService(repository);
    const rows = [
      { 'Prénom*': 'Awa', 'Nom*': 'Bah', 'Classe*': '3ème A', 'Date de naissance': 'not-a-date' },
    ];

    const report = await service.dryRun('students', await toWorkbookBuffer(rows), db);
    expect(report.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ column: 'Date de naissance' })])
    );
  });

  it.each(['2026-02-30', '9999-12-31'])('date de naissance %s refusée sur sa ligne', async (birthDate) => {
    const service = new ImportService(repository);
    const report = await service.dryRun('students', await toWorkbookBuffer([
      { 'Prénom*': 'Awa', 'Nom*': 'Bah', 'Classe*': '3ème A', 'Date de naissance': birthDate },
    ]), db);
    expect(report.valid).toBe(0);
    expect(report.errors).toEqual(expect.arrayContaining([expect.objectContaining({ row: 2, column: 'Date de naissance' })]));
  });
});

describe('C10 initial teacher import', () => {
  it('accepts profile/contract only and ignores legacy subjects and classes on reimport', async () => {
    const file = await toWorkbookBuffer([{ 'Matricule': 'P-001', 'Nom*': 'Diallo', 'Prénom*': 'Ibrahim', 'Téléphone': '2250700000001', 'Type*': 'vacataire', 'Taux horaire FCFA': '5000', 'Matières*': 'Inventée', 'Classes': 'Inventée' }]);
    const service = new ImportService(repository);
    const preview = await service.dryRun('teachers', file, db);
    expect(preview.errors).toEqual([]);
    expect(preview.toUpdate?.some((row) => row.changes?.subjects)).toBe(false);
    await service.confirm('teachers', file, db);
    expect(repository.upsertTeacher.mock.calls[0][1]).not.toHaveProperty('subjects');
    expect(repository.upsertTeacher.mock.calls[0][1]).not.toHaveProperty('teaching_assignments');
  });
  it('rejects a vacataire contract without its hourly rate', async () => {
    const file = await toWorkbookBuffer([{ 'Nom*': 'Diallo', 'Prénom*': 'Ibrahim', 'Téléphone': '2250700000001', 'Type*': 'vacataire' }]);
    const report = await new ImportService(repository).dryRun('teachers', file, db);
    expect(report.errors).toContainEqual(expect.objectContaining({ column: 'Taux horaire FCFA' }));
  });
});
