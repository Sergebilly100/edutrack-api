import argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import ExcelJS from 'exceljs';
import { assertWorkbookRowCount, assertWorkbookUncompressedSize, WorkbookLimitError } from '../../shared/import-mapping/workbook-limits.js';

import { weeklyPeriodSchema } from '../../shared/utils/schedule-period.js';
import { birthDateIssue, isCivilDate } from '../../shared/utils/date-validation.js';
import {
  IDENTITY_COLUMN_ALIASES,
  parseBirthPlaceCell,
  parseNationalityCell,
  parseSexCell,
  readColumn,
} from '../../shared/utils/identity-parsing.js';
import { isValidScheduleInterval, parseScheduleTime } from '../../shared/utils/schedule-time.js';
import { emit } from '../../shared/events/event-bus.js';
import { generateUsername } from '../../shared/utils/username.js';
import { generateInitialPassword } from '../../shared/utils/password-generator.js';
import { logger } from '../../shared/observability/logger.js';
import { matriculeKey, trimMatricule } from '../../shared/utils/matricule.js';
import { createTemporaryParentCredentials } from '../parents/parent-accounts.service.js';
import {
  canonicalizeSubject,
  canonicalizeSubjectList,
  normalizeSubjectKey,
} from '../../shared/utils/subject-normalization.js';

import {
  defaultImportRepository,
  type ImportRepository,
  type QueryExecutor,
  type TransactionalQueryExecutor,
} from './import.repository.js';
import type {
  ConfirmReport,
  DiffPreviewItem,
  DryRunReport,
  ImportError,
  ImportMode,
  ImportType,
  SchedulePeriodInput,
  ScheduleImportRow,
  StudentImportRow,
  TeacherImportRow,
} from './import.types.js';
import { IMPORT_PHONE_REGEX } from './import.types.js';
import { formatPersonName } from '../../shared/utils/person-name.js';

const STUDENTS_REQUIRED_HEADERS = ['Prénom*', 'Nom*'] as const;
const TEACHERS_REQUIRED_HEADERS = ['Nom*', 'Prénom*', 'Type*'] as const;
const TEACHER_PROFILE_HEADERS = new Set(['Matricule', 'Nom*', 'Prénom*', 'Type*', 'Téléphone', 'Téléphone*', 'Email', 'Email*', 'Taux horaire FCFA', 'Salaire mensuel FCFA']);
const SCHEDULE_HEADERS = ['Nom professeur*', 'Classe*', 'Matière*', 'Jour*', 'Créneau*', 'Salle'] as const;

const PREVIEW_LIMIT = 5;
const STUDENT_IGNORE_SHEETS = ['README', 'readme', 'Info', 'INSTRUCTIONS', 'Salles (référence)'];
const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

const DAY_MAP: Record<string, number> = {
  lundi: 1,
  mardi: 2,
  mercredi: 3,
  jeudi: 4,
  vendredi: 5,
  samedi: 6,
};

const parseUtcDate = (date: string): Date => new Date(`${date}T00:00:00.000Z`);

const formatUtcDate = (value: Date): string => value.toISOString().slice(0, 10);

const dayOfWeekFromDate = (date: Date): number => {
  const day = date.getUTCDay();
  return day === 0 ? 7 : day;
};

const nextIsoDayOnOrAfter = (base: Date, dayOfWeek: number): Date => {
  const baseIso = dayOfWeekFromDate(base);
  const delta = (dayOfWeek - baseIso + 7) % 7;
  const next = new Date(base);
  next.setUTCDate(next.getUTCDate() + delta);
  return next;
};

const getScheduleOccurrenceState = (input: {
  validFrom: string;
  validTo: string;
  dayOfWeek: number;
  startTime: string;
  now?: Date;
}): { hasPast: boolean; firstFutureDate: string | null } => {
  const now = input.now ?? new Date();
  const periodEnd = parseUtcDate(input.validTo);
  let candidate = nextIsoDayOnOrAfter(parseUtcDate(input.validFrom), input.dayOfWeek);
  let hasPast = false;
  let firstFutureDate: string | null = null;

  while (candidate <= periodEnd) {
    const candidateIso = formatUtcDate(candidate);
    const candidateDateTime = new Date(`${candidateIso}T${input.startTime}.000Z`);
    if (candidateDateTime > now) {
      firstFutureDate ??= candidateIso;
    } else {
      hasPast = true;
    }

    const next = new Date(candidate);
    next.setUTCDate(next.getUTCDate() + 7);
    candidate = next;
  }

  return { hasPast, firstFutureDate };
};

export class ImportModuleError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'ImportModuleError';
  }
}

type ParsedWorkbookRow = {
  sheetName: string;
  line: number;
  values: Record<string, string>;
};

type ParsedWorkbook = {
  rows: ParsedWorkbookRow[];
};

type StudentValidation = {
  report: DryRunReport;
  rows: StudentImportRow[];
};

type TeacherValidation = {
  report: DryRunReport;
  rows: TeacherImportRow[];
};

type ScheduleValidation = {
  report: DryRunReport;
  rows: ScheduleImportRow[];
};

const normalizeCell = (value: unknown): string => {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
};

const makeError = (params: {
  row: number;
  column: string;
  message: string;
  value?: string;
  severity?: ImportError['severity'];
}): ImportError => ({
  row: params.row,
  column: params.column,
  message: params.message,
  value: params.value ?? '',
  ...(params.severity ? { severity: params.severity } : {}),
});

const isBlockingImportIssue = (issue: ImportError): boolean => issue.severity !== 'warning';

const assertFileSizeWithinLimit = (fileBuffer: Buffer): void => {
  if (fileBuffer.length > MAX_FILE_SIZE_BYTES) {
    throw new ImportModuleError(
      `Le fichier dépasse la taille maximale autorisée (${MAX_FILE_SIZE_BYTES / 1024 / 1024} Mo)`,
      400,
      'IMPORT_FILE_TOO_LARGE'
    );
  }
};

const extractCellValue = (value: ExcelJS.CellValue): string => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value instanceof Date) {
    const isoDate = value.toISOString().slice(0, 10);
    return isoDate;
  }
  if (typeof value === 'object') {
    // Hyperlink: { text, hyperlink }
    if ('text' in value && typeof (value as { text?: unknown }).text === 'string') {
      return (value as { text: string }).text;
    }
    // Formula: { result, formula }
    if ('result' in value) {
      const result = (value as { result?: ExcelJS.CellValue }).result;
      if (result !== undefined) {
        return extractCellValue(result);
      }
    }
    // RichText: { richText: [{ text }] }
    if ('richText' in value && Array.isArray((value as { richText?: unknown }).richText)) {
      const parts = (value as { richText: Array<{ text?: string }> }).richText;
      return parts.map((part) => part?.text ?? '').join('');
    }
    // Error cell: { error }
    if ('error' in value) {
      return '';
    }
  }
  return String(value);
};

const parseWorkbook = async (
  fileBuffer: Buffer,
  params?: {
    mode?: 'single-sheet' | 'multi-sheet';
    ignoreSheets?: string[];
  }
): Promise<ParsedWorkbook> => {
  assertFileSizeWithinLimit(fileBuffer);
  // Audit F-T6-01 : taille décompressée contrôlée AVANT le chargement complet.
  try {
    assertWorkbookUncompressedSize(fileBuffer);
  } catch (error) {
    if (error instanceof WorkbookLimitError) {
      throw new ImportModuleError(error.message, error.statusCode, error.code);
    }
    throw error;
  }

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(fileBuffer as unknown as ArrayBuffer);
  } catch {
    throw new ImportModuleError(
      'Le fichier Excel est invalide ou corrompu.',
      400,
      'IMPORT_INVALID_FILE'
    );
  }

  const allSheets: ExcelJS.Worksheet[] = [];
  workbook.eachSheet((sheet) => {
    allSheets.push(sheet);
  });

  if (allSheets.length === 0) {
    throw new ImportModuleError('Le fichier Excel est vide', 400, 'IMPORT_EMPTY_FILE');
  }

  const mode = params?.mode ?? 'single-sheet';
  const ignoreSet = new Set((params?.ignoreSheets ?? []).map((value) => value.toLowerCase()));
  const selectedSheets =
    mode === 'single-sheet'
      ? allSheets.slice(0, 1)
      : allSheets.filter((sheet) => !ignoreSet.has(sheet.name.toLowerCase()));

  if (selectedSheets.length === 0) {
    throw new ImportModuleError(
      'Aucune feuille de données trouvée dans le fichier Excel.',
      400,
      'IMPORT_EMPTY_FILE'
    );
  }

  // Audit F-T6-01 : nombre de lignes plafonné avant le traitement ligne par ligne.
  const declaredDataRows = selectedSheets.reduce(
    (total, sheet) => total + Math.max(0, (sheet.actualRowCount > 0 ? sheet.actualRowCount : sheet.rowCount) - 1),
    0
  );
  try {
    assertWorkbookRowCount(declaredDataRows);
  } catch (error) {
    if (error instanceof WorkbookLimitError) {
      throw new ImportModuleError(error.message, error.statusCode, error.code);
    }
    throw error;
  }

  const rows: ParsedWorkbookRow[] = [];
  for (const sheet of selectedSheets) {
    const headerRow = sheet.getRow(1);
    const headers: string[] = [];
    headerRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      headers[colNumber - 1] = extractCellValue(cell.value).trim();
    });

    const lastRow = sheet.actualRowCount > 0 ? sheet.actualRowCount : sheet.rowCount;
    for (let rowIndex = 2; rowIndex <= lastRow; rowIndex++) {
      const row = sheet.getRow(rowIndex);
      const mapped: Record<string, string> = {};
      for (let colIndex = 0; colIndex < headers.length; colIndex++) {
        const headerKey = headers[colIndex];
        if (!headerKey) continue;
        const cell = row.getCell(colIndex + 1);
        mapped[headerKey] = normalizeCell(extractCellValue(cell.value));
      }

      if (Object.values(mapped).every((value) => value.length === 0)) {
        continue;
      }

      rows.push({
        sheetName: sheet.name,
        line: rowIndex,
        values: mapped,
      });
    }
  }

  return { rows };
};

const ensureRequiredHeaders = (rows: ParsedWorkbookRow[], headers: readonly string[]): void => {
  const first = rows[0]?.values ?? {};
  const missing = headers.filter((header) => !(header in first));

  if (missing.length > 0) {
    throw new ImportModuleError(
      `Colonnes manquantes: ${missing.join(', ')}`,
      400,
      'IMPORT_MISSING_HEADERS'
    );
  }
};

const previewWorkbookRows = (rows: ParsedWorkbookRow[]): Record<string, string>[] => {
  return rows.slice(0, PREVIEW_LIMIT).map((row) => ({
    Feuille: row.sheetName,
    ...row.values,
  }));
};

const normalizeKey = (value: string): string => normalizeCell(value).toLowerCase();

const normalizeHumanKey = (value: string): string =>
  normalizeKey(value)
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '');

const normalizeTimeValue = (hour: string, minute?: string): string | null => {
  const parsedHour = Number(hour);
  const parsedMinute = minute === undefined || minute === '' ? 0 : Number(minute);
  if (
    !Number.isInteger(parsedHour) ||
    !Number.isInteger(parsedMinute) ||
    parsedHour < 0 ||
    parsedHour > 23 ||
    parsedMinute < 0 ||
    parsedMinute > 59
  ) {
    return null;
  }

  const value = `${String(parsedHour).padStart(2, '0')}:${String(parsedMinute).padStart(2, '0')}`;
  return parseScheduleTime(value) === null ? null : `${value}:00`;
};

const parseTimeSlotLabel = (label: string): { startTime: string; endTime: string; label: string } | null => {
  // Preserve the existing 7h30 notation, while requiring the entire cell to
  // contain exactly two complete times and one range separator.
  const match = /^\s*(\d{1,2})\s*(?:h|:)\s*(\d{2})\s*[-–—]\s*(\d{1,2})\s*(?:h|:)\s*(\d{2})\s*$/i.exec(label);
  if (!match) return null;
  const startTime = normalizeTimeValue(match[1], match[2]);
  const endTime = normalizeTimeValue(match[3], match[4]);
  if (!startTime || !endTime || !isValidScheduleInterval(startTime.slice(0, 5), endTime.slice(0, 5))) {
    return null;
  }

  return {
    startTime,
    endTime,
    label: `${startTime.slice(0, 5)} – ${endTime.slice(0, 5)}`,
  };
};

const buildTimeSlotLookupKey = (startTime: string, endTime: string): string =>
  `${startTime.slice(0, 5)}-${endTime.slice(0, 5)}`;

const generateRoomQrToken = (): string => randomBytes(32).toString('hex');

const parseDateToIso = (value: string): string | null => {
  if (!value) {
    return null;
  }

  const normalized = normalizeCell(value);
  if (!normalized) {
    return null;
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    return isCivilDate(normalized) ? normalized : null;
  }

  const slashMatch = normalized.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (slashMatch) {
    const day = slashMatch[1].padStart(2, '0');
    const month = slashMatch[2].padStart(2, '0');
    const year = slashMatch[3];
    const iso = `${year}-${month}-${day}`;
    return isCivilDate(iso) ? iso : null;
  }

  // Avoid Date.parse normalising impossible civil dates or ambiguous local formats.
  return null;
};

const validateSchedulePeriodInput = (period?: SchedulePeriodInput): SchedulePeriodInput => {
  if (!period?.weekStart || !period.weekEnd) {
    throw new ImportModuleError(
      "Sélectionnez les deux dates de la période : du lundi au dimanche.",
      400,
      'IMPORT_INVALID_PERIOD'
    );
  }
  const result = weeklyPeriodSchema.safeParse({ validFrom: period.weekStart, validTo: period.weekEnd });
  if (!result.success) {
    throw new ImportModuleError(result.error.issues[0]!.message, 400, 'IMPORT_INVALID_PERIOD_RANGE');
  }
  return period;
};

// ---------------------------------------------------------------------------
// Identity key helpers - single source of truth for deduplication
// ---------------------------------------------------------------------------

// buildStudentIdentityKey construit une clé d'identité pour un étudiant à partir de ses données. 
// Si le matricule est présent, il est utilisé comme clé unique. Sinon, la combinaison du nom, prénom et classe est utilisée. 
// Cette clé est normalisée pour assurer une comparaison insensible à la casse et aux espaces.
const buildStudentIdentityKey = (params: {
  matricule: string | null;
  firstName: string;
  lastName: string;
  className: string;
}): string => {
  if (params.matricule) {
    return `matricule::${matriculeKey(params.matricule)}`;
  }
  return `name::${normalizeKey(`${params.className}::${params.firstName}::${params.lastName}`)}`;
};

// buildTeacherIdentityKey construit une clé d'identité pour un enseignant à partir de ses données.
const buildTeacherIdentityKey = (params: {
  matricule: string | null;
  firstName: string;
  lastName: string;
}): string => {
  if (params.matricule) {
    return `matricule::${matriculeKey(params.matricule)}`;
  }
  return `name::${normalizeHumanKey(`${params.firstName} ${params.lastName}`)}`;
};

// ---------------------------------------------------------------------------

const resolveTeacherUsername = (
  params: {
    firstName: string;
    lastName: string;
    fullName: string;
  },
  existingByName: Map<string, string[]>,
  knownUsernames: string[]
): string | null => {
  const byName = existingByName.get(normalizeHumanKey(params.fullName));
  if (byName && byName.length > 1) {
    return null;
  }

  if (byName && byName.length === 1) {
    return byName[0];
  }

  const username = generateUsername(params.lastName, params.firstName, knownUsernames);
  knownUsernames.push(username);
  return username;
};

const hasTransaction = (db: QueryExecutor): db is TransactionalQueryExecutor => {
  return 'transaction' in db && typeof (db as TransactionalQueryExecutor).transaction === 'function';
};

const runInTransaction = async <T>(
  db: QueryExecutor,
  run: (executor: QueryExecutor) => Promise<T>,
  options?: { isolationLevel: 'serializable' }
): Promise<T> => {
  if (hasTransaction(db)) {
    return db.transaction(run, options);
  }

  return run(db);
};

// ---------------------------------------------------------------------------
// Row-level validation helpers
// ---------------------------------------------------------------------------

// Ajoute une erreur de ligne par cellule d'identité non reconnue. Ne bloque que cette ligne.
const pushIdentityCellErrors = (
  errors: ImportError[],
  sheetRow: ParsedWorkbookRow,
  cells: Array<[column: string, rawValue: string, error: string | undefined]>
): void => {
  for (const [column, rawValue, error] of cells) {
    if (!error) continue;
    errors.push({ ...makeError({ row: sheetRow.line, column, message: error, value: rawValue }), sheet: sheetRow.sheetName });
  }
};

const IMPORT_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// validateStudentRow valide une ligne du fichier Excel pour les étudiants, en vérifiant la présence des données requises,
// la validité des formats (date, téléphone), et en détectant les doublons de matricule à la fois dans le batch et par rapport à la base de données.
const validateStudentRow = (
  sheetRow: ParsedWorkbookRow,
  classesByName: Map<string, string>,
  existingByMatricule: Map<string, { id: string; key: string; matricule: string | null; firstName: string; lastName: string; className: string; birthDate: string | null; parentName: string | null; parentPhone: string | null; parentEmail: string | null; parentName2: string | null; parentPhone2: string | null; isActive: boolean }>,
  batchStudentMatricules: Map<string, number>,
  errors: ImportError[]
): {
  matricule: string | null;
  firstName: string;
  lastName: string;
  className: string;
  birthDate: string | null;
  sex: 'M' | 'F' | null;
  nationality: string | null;
  birthPlace: string | null;
  parentName: string | null;
  parentPhone: string | null;
  parentEmail: string | null;
  parentName2: string | null;
  parentPhone2: string | null;
} | null => {
  const line = sheetRow.line;
  const matricule = trimMatricule(String(sheetRow.values['Matricule'] ?? '')) ?? '';
  const firstName = normalizeCell(sheetRow.values['Prénom*']);
  const lastName = normalizeCell(sheetRow.values['Nom*']);
  const className = normalizeCell(sheetRow.values['Classe*']) || normalizeCell(sheetRow.sheetName);
  const birthDateRaw = normalizeCell(readColumn(sheetRow.values, IDENTITY_COLUMN_ALIASES.birthDate));
  const birthDate = parseDateToIso(birthDateRaw);
  const sexCell = parseSexCell(readColumn(sheetRow.values, IDENTITY_COLUMN_ALIASES.sex));
  const nationalityCell = parseNationalityCell(readColumn(sheetRow.values, IDENTITY_COLUMN_ALIASES.nationality));
  const birthPlaceCell = parseBirthPlaceCell(readColumn(sheetRow.values, IDENTITY_COLUMN_ALIASES.birthPlace));
  pushIdentityCellErrors(errors, sheetRow, [
    ['Sexe', readColumn(sheetRow.values, IDENTITY_COLUMN_ALIASES.sex), sexCell.error],
    ['Nationalité', readColumn(sheetRow.values, IDENTITY_COLUMN_ALIASES.nationality), nationalityCell.error],
    ['Lieu de naissance', readColumn(sheetRow.values, IDENTITY_COLUMN_ALIASES.birthPlace), birthPlaceCell.error],
  ]);
  const parentName = normalizeCell(sheetRow.values['Nom parent']) || null;
  const parentPhoneRaw = normalizeCell(sheetRow.values['Téléphone parent']);
  const parentEmailRaw = normalizeCell(sheetRow.values['Email parent']) || null;
  const parentName2 = normalizeCell(sheetRow.values['Nom parent 2']) || null;
  const parentPhone2Raw = normalizeCell(sheetRow.values['Téléphone parent 2']);
  const normalizedMatricule = matriculeKey(matricule);
  const existingProfile = normalizedMatricule ? existingByMatricule.get(normalizedMatricule) : null;
  if (existingProfile && (normalizeKey(existingProfile.firstName) !== normalizeKey(firstName) || normalizeKey(existingProfile.lastName) !== normalizeKey(lastName))) {
    errors.push({ ...makeError({ row: line, column: 'Matricule', message: 'MATRICULE_ALREADY_EXISTS : matricule utilisé par un autre élève', value: matricule }), sheet: sheetRow.sheetName });
  }

  if (normalizedMatricule) {
    const existingInBatch = batchStudentMatricules.get(normalizedMatricule);
    if (existingInBatch) {
      errors.push({
        ...makeError({
          row: line,
          column: 'Matricule',
          message: `Matricule dupliqué dans le fichier (déjà utilisé à la ligne ${existingInBatch})`,
          value: matricule,
        }),
        sheet: sheetRow.sheetName,
      });
    } else {
      batchStudentMatricules.set(normalizedMatricule, line);
    }
  }

  if (!firstName) {
    errors.push({
      ...makeError({ row: line, column: 'Prénom*', message: 'Prénom requis' }),
      sheet: sheetRow.sheetName,
    });
  }

  if (!lastName) {
    errors.push({
      ...makeError({ row: line, column: 'Nom*', message: 'Nom requis' }),
      sheet: sheetRow.sheetName,
    });
  }

  if (!className) {
    errors.push({
      ...makeError({ row: line, column: 'Classe*', message: 'Classe requise (ou nom de feuille)' }),
      sheet: sheetRow.sheetName,
    });
  } else if (!classesByName.has(normalizeKey(className))) {
    errors.push({
      ...makeError({
        row: line,
        column: 'Classe*',
        message: `Feuille '${sheetRow.sheetName}' ligne ${line} : classe introuvable`,
        value: className,
      }),
      sheet: sheetRow.sheetName,
    });
  }

  if (birthDateRaw && (!birthDate || birthDateIssue(birthDate))) {
    errors.push({
      ...makeError({
        row: line,
        column: 'Date de naissance',
        message: birthDate ? birthDateIssue(birthDate)! : 'Date de naissance invalide (formats acceptés : YYYY-MM-DD ou JJ/MM/AAAA)',
        value: birthDateRaw,
      }),
      sheet: sheetRow.sheetName,
    });
  }

  // le téléphone parent 1 est obligatoire, donc on génère une erreur s'il est absent ou invalide.
  if (parentPhoneRaw && !IMPORT_PHONE_REGEX.test(parentPhoneRaw)) {
    errors.push({
      ...makeError({
        row: line,
        column: 'Téléphone parent',
        message: 'Format invalide, attendu 225 suivi de 10 chiffres',
        value: parentPhoneRaw,
      }),
      sheet: sheetRow.sheetName,
    });
  }

  // contrairement au téléphone parent 1, le téléphone parent 2 est optionnel, donc on ne génère une erreur que s'il est présent mais invalide.
  if (parentPhone2Raw && !IMPORT_PHONE_REGEX.test(parentPhone2Raw)) {
    errors.push({
      ...makeError({
        row: line,
        column: 'Téléphone parent 2',
        message: 'Format invalide, attendu 225 suivi de 10 chiffres',
        value: parentPhone2Raw,
      }),
      sheet: sheetRow.sheetName,
    });
  }

  if (parentEmailRaw && !IMPORT_EMAIL_REGEX.test(parentEmailRaw)) {
    errors.push({
      ...makeError({
        row: line,
        column: 'Email parent',
        message: 'Format email invalide',
        value: parentEmailRaw,
      }),
      sheet: sheetRow.sheetName,
    });
  }

  const hasRowError = errors.some((e) => e.row === line && e.sheet === sheetRow.sheetName);
  if (hasRowError) {
    return null;
  }

  return {
    matricule: matricule || null,
    firstName,
    lastName,
    className,
    birthDate,
    sex: sexCell.value,
    nationality: nationalityCell.value,
    birthPlace: birthPlaceCell.value,
    parentName,
    parentPhone: parentPhoneRaw || null,
    parentEmail: parentEmailRaw,
    parentName2,
    parentPhone2: parentPhone2Raw || null,
  };
};

// ---------------------------------------------------------------------------

export class ImportService {
  constructor(
    private readonly repository: ImportRepository = defaultImportRepository,
    private readonly createParentCredentials = createTemporaryParentCredentials
  ) {}

  // dryRun effectue une validation des données du fichier Excel pour le type d'import spécifié, sans appliquer de changements en base.
  async dryRun(
    type: ImportType,
    fileBuffer: Buffer,
    db: QueryExecutor,
    options?: {
      mode?: ImportMode;
      schedulePeriod?: SchedulePeriodInput;
    }
  ): Promise<DryRunReport> { 
    // le service doit valider les données du fichier Excel pour le type d'import spécifié, en vérifiant la présence des colonnes requises, 
    // la validité des données (format de date, format de téléphone), et en comparant avec les données existantes dans la base pour détecter les ajouts, 
    // mises à jour et suppressions potentielles. Le rapport de validation doit inclure une liste d'erreurs détectées, ainsi qu'un aperçu des changements 
    // qui seraient appliqués en cas de confirmation de l'import.
    const mode = options?.mode ?? 'merge';
    if (type === 'students') {
      return (await this.validateStudents(fileBuffer, db, mode)).report;
    }

    if (type === 'teachers') {
      return (await this.validateTeachers(fileBuffer, db, mode)).report;
    }

    return (await this.validateSchedule(fileBuffer, db, options?.schedulePeriod)).report;
  }

  // la logique est plus complexe pour la confirmation d'import de planning, 
  // car elle doit gérer les conflits potentiels détectés lors du dry-run et s'assurer que 
  // l'utilisateur a bien pris connaissance de ces conflits avant de procéder à l'import effectif. 
  // C'est pourquoi la validation de la reconnaissance des conflits appartient au service et non au contrôleur.
  async confirm(
    type: ImportType,
    fileBuffer: Buffer,
    db: QueryExecutor,
    options?: {
      mode?: ImportMode;
      schedulePeriod?: SchedulePeriodInput;
      conflictAcknowledged?: boolean;
      tenantContext?: { tenantId: string; schemaName: string; actorUserId?: string; actorRole?: string };
    }
  ): Promise<ConfirmReport> {
    const mode = options?.mode ?? 'merge';
    // pour les étudiants, la confirmation d'import est nécessaire pour permettre à l'utilisateur de prendre connaissance des changements 
    // qui seront appliqués (ajouts, mises à jour, suppressions) et de confirmer qu'il souhaite procéder à ces changements.
    if (type === 'students') {
      const validation = await this.validateStudents(fileBuffer, db, mode);
      return this.confirmStudents(validation, db, mode, options?.tenantContext);
    }

    // pour les enseignants, la logique de confirmation est similaire à celle des étudiants, même si les conflits potentiels sont moins fréquents que pour les plannings.
    if (type === 'teachers') {
      const validation = await this.validateTeachers(fileBuffer, db, mode);
      return this.confirmTeachers(validation, db, mode, options?.tenantContext);
    }

    const validation = await this.validateSchedule(fileBuffer, db, options?.schedulePeriod);

    // le service doit vérifier que l'utilisateur a bien reconnu les conflits avant de procéder à l'import effectif, 
    // afin d'éviter les imports accidentels qui écraseraient des données existantes sans que l'utilisateur en ait conscience.
    const hasConflicts = Array.isArray(validation.report.conflicts) && validation.report.conflicts.length > 0;
    if (hasConflicts && !options?.conflictAcknowledged) {
      throw new ImportModuleError(
        'Conflits EDT détectés. Merci de confirmer le remplacement.',
        400,
        'IMPORT_CONFLICT_ACK_REQUIRED'
      );
    }

    return this.confirmSchedule(validation, db, options?.schedulePeriod, mode, options?.tenantContext, options?.conflictAcknowledged);
  }

  // listHistory retourne les rapports d'import passés pour le tenant, avec pagination et filtres optionnels par mois et type d'import.
  async listHistory(
    db: QueryExecutor,
    filter: { limit: number; page: number; month?: string; type?: ImportType }
  ): Promise<{
      items: Array<{
        id: string;
        imported_at: string;
        type: ImportType;
        imported_count: number;
        updated_count: number;
        schedule_period?: string | null;
        historical_school_year_label: string | null;
        imported_by: string | null;
        imported_by_name: string | null;
        imported_by_role: string | null;
      }>;
    total: number;
    page: number;
    totalPages: number;
  }> {
    const { items, total } = await this.repository.listImportHistory(db, filter);
    return {
      items: items.map((row) => ({
        id: row.id,
        imported_at: row.imported_at,
        type: row.import_type,
        imported_count: row.imported_count,
        updated_count: row.updated_count,
        schedule_period: row.schedule_period,
        historical_school_year_label: row.historical_school_year_label,
        imported_by: row.imported_by,
        imported_by_name: row.imported_by_name,
        imported_by_role: row.imported_by_role,
      })),
      total,
      page: filter.page,
      totalPages: Math.max(1, Math.ceil(total / filter.limit)),
    };
  }

  // validateStudents valide les données du fichier Excel pour les étudiants, en vérifiant la présence des colonnes requises, 
  // la validité des données (format de date, format de téléphone), et en comparant avec les données existantes dans la base pour 
  // détecter les ajouts, mises à jour et suppressions potentielles.
  private async validateStudents(
    fileBuffer: Buffer,
    db: QueryExecutor,
    importMode: ImportMode
  ): Promise<StudentValidation> {
    const parsed = await parseWorkbook(fileBuffer, {
      mode: 'multi-sheet',
      ignoreSheets: STUDENT_IGNORE_SHEETS,
    });
    ensureRequiredHeaders(parsed.rows, STUDENTS_REQUIRED_HEADERS);

    const classes = await this.repository.listClasses(db);
    const classesByName = new Map(classes.map((item) => [normalizeKey(item.name), item.id]));
    const existingStudents = await this.repository.listExistingStudents(db);
    const existingByKey = new Map(existingStudents.map((item) => [item.key, item]));
    const existingByMatricule = new Map(
      existingStudents
        .filter((item) => item.matricule)
        .map((item) => [matriculeKey(item.matricule as string)!, item])
    );

    const errors: ImportError[] = [];
    const validRows: StudentImportRow[] = [];
    const parsedIdentitySet = new Set<string>();
    const batchStudentMatricules = new Map<string, number>();
    const toAdd: DiffPreviewItem[] = [];
    const toUpdate: DiffPreviewItem[] = [];

    parsed.rows.forEach((sheetRow) => {
      const fields = validateStudentRow(
        sheetRow,
        classesByName,
        existingByMatricule,
        batchStudentMatricules,
        errors
      );
      if (!fields) return;

      const identityKey = buildStudentIdentityKey(fields);
      parsedIdentitySet.add(identityKey);
      validRows.push(fields);

      const normalizedMatricule = matriculeKey(fields.matricule);
      const rowKey = normalizeKey(`${fields.className}::${fields.firstName}::${fields.lastName}`);
      const existing = normalizedMatricule
        ? existingByMatricule.get(normalizedMatricule) ?? existingByKey.get(rowKey)
        : existingByKey.get(rowKey);

      if (!existing) {
        toAdd.push({ key: identityKey, displayName: `${formatPersonName({ lastName: fields.lastName, firstName: fields.firstName })} (${fields.className})` });
        return;
      }

      const changes: DiffPreviewItem['changes'] = {};
      if ((existing.matricule ?? null) !== (fields.matricule ?? null)) {
        changes.matricule = { before: existing.matricule, after: fields.matricule };
      }
      if (fields.birthDate !== null && (existing.birthDate ?? null) !== fields.birthDate) {
        changes.birthDate = { before: existing.birthDate ?? null, after: fields.birthDate ?? null };
      }
      if (fields.sex !== null && (existing.sex ?? null) !== fields.sex) {
        changes.sex = { before: existing.sex ?? null, after: fields.sex };
      }
      if (fields.nationality !== null && (existing.nationality ?? null) !== fields.nationality) {
        changes.nationality = { before: existing.nationality ?? null, after: fields.nationality };
      }
      if (fields.birthPlace !== null && (existing.birthPlace ?? null) !== fields.birthPlace) {
        changes.birthPlace = { before: existing.birthPlace ?? null, after: fields.birthPlace };
      }
      if ((existing.parentName ?? null) !== (fields.parentName ?? null)) {
        changes.parentName = { before: existing.parentName ?? null, after: fields.parentName ?? null };
      }
      if ((existing.parentPhone ?? null) !== (fields.parentPhone ?? null)) {
        changes.parentPhone = { before: existing.parentPhone ?? null, after: fields.parentPhone ?? null };
      }
      if ((existing.parentEmail ?? null) !== (fields.parentEmail ?? null)) {
        changes.parentEmail = { before: existing.parentEmail ?? null, after: fields.parentEmail ?? null };
      }
      if ((existing.parentName2 ?? null) !== (fields.parentName2 ?? null)) {
        changes.parentName2 = { before: existing.parentName2 ?? null, after: fields.parentName2 ?? null };
      }
      if ((existing.parentPhone2 ?? null) !== (fields.parentPhone2 ?? null)) {
        changes.parentPhone2 = { before: existing.parentPhone2 ?? null, after: fields.parentPhone2 ?? null };
      }
      if (!existing.isActive) {
        changes.isActive = { before: 'false', after: 'true' };
      }

      if (Object.keys(changes).length > 0) {
        toUpdate.push({ key: identityKey, displayName: `${formatPersonName({ lastName: fields.lastName, firstName: fields.firstName })} (${fields.className})`, changes });
      }
    });

    const toDelete =
      importMode === 'replace'
        ? existingStudents
            .filter((item) => {
              const identity = buildStudentIdentityKey({
                matricule: item.matricule,
                firstName: item.firstName,
                lastName: item.lastName,
                className: item.className,
              });
              return !parsedIdentitySet.has(identity) && item.isActive;
            })
            .map((item) => ({
              key: item.key,
              displayName: `${formatPersonName({ lastName: item.lastName, firstName: item.firstName })} (${item.className})`,
            }))
        : [];

    const unchanged = Math.max(0, validRows.length - toAdd.length - toUpdate.length);

    return {
      rows: validRows,
      report: {
        valid: validRows.length,
        errors,
        preview: previewWorkbookRows(parsed.rows),
        toAdd,
        toUpdate,
        toDelete,
        unchanged,
        importMode,
      },
    };
  }

  // validateTeachers valide les données du fichier Excel pour les enseignants, en vérifiant la présence des colonnes requises,
  private async validateTeachers(
    fileBuffer: Buffer,
    db: QueryExecutor,
    importMode: ImportMode
  ): Promise<TeacherValidation> {
    const parsed = await parseWorkbook(fileBuffer);
    ensureRequiredHeaders(parsed.rows, TEACHERS_REQUIRED_HEADERS);

    const directory = await this.repository.listTeacherDirectory(db);
    const existingTeachers = await this.repository.listExistingTeachers(db);
    const existingByName = new Map(existingTeachers.map((item) => [normalizeHumanKey(item.name), item]));
    const existingByMatricule = new Map(
      existingTeachers
        .filter((item) => item.matricule)
        .map((item) => [matriculeKey(item.matricule as string)!, item])
    );
    const existingUsernames = directory.map((item) => item.username);
    const byName = new Map<string, string[]>();
    for (const item of directory) {
      const key = normalizeHumanKey(item.name);
      const current = byName.get(key) ?? [];
      current.push(item.username);
      byName.set(key, current);
    }

    const errors: ImportError[] = [];
    const validRows: TeacherImportRow[] = [];
    const batchAssignedUsernames = new Set<string>();
    const parsedTeacherIdentitySet = new Set<string>();
    const batchTeacherMatricules = new Map<string, number>();
    const toAdd: DiffPreviewItem[] = [];
    const toUpdate: DiffPreviewItem[] = [];

    parsed.rows.forEach((sheetRow) => {
      const line = sheetRow.line;
      const matricule = trimMatricule(String(sheetRow.values['Matricule'] ?? '')) ?? '';
      const lastName = normalizeCell(sheetRow.values['Nom*']);
      const firstName = normalizeCell(sheetRow.values['Prénom*']);
      const phone = normalizeCell(sheetRow.values['Téléphone'] ?? sheetRow.values['Téléphone*']);
      const email = normalizeCell(sheetRow.values['Email'] ?? sheetRow.values['Email*']);
      const type = normalizeKey(sheetRow.values['Type*']);
      const hourlyRateRaw = normalizeCell(sheetRow.values['Taux horaire FCFA']);
      const monthlySalaryRaw = normalizeCell(sheetRow.values['Salaire mensuel FCFA']);
      const normalizedMatricule = matriculeKey(matricule);
      const birthDateRaw = normalizeCell(readColumn(sheetRow.values, IDENTITY_COLUMN_ALIASES.birthDate));
      const birthDate = parseDateToIso(birthDateRaw);
      const sexRaw = readColumn(sheetRow.values, IDENTITY_COLUMN_ALIASES.sex);
      const nationalityRaw = readColumn(sheetRow.values, IDENTITY_COLUMN_ALIASES.nationality);
      const birthPlaceRaw = readColumn(sheetRow.values, IDENTITY_COLUMN_ALIASES.birthPlace);
      const sexCell = parseSexCell(sexRaw);
      const nationalityCell = parseNationalityCell(nationalityRaw);
      const birthPlaceCell = parseBirthPlaceCell(birthPlaceRaw);
      if (birthDateRaw && (!birthDate || birthDateIssue(birthDate))) {
        errors.push(makeError({
          row: line,
          column: 'Date de naissance',
          message: birthDate ? birthDateIssue(birthDate)! : 'Date de naissance invalide (formats acceptés : YYYY-MM-DD ou JJ/MM/AAAA)',
          value: birthDateRaw,
        }));
      }
      for (const [column, rawValue, error] of [
        ['Sexe', sexRaw, sexCell.error],
        ['Nationalité', nationalityRaw, nationalityCell.error],
        ['Lieu de naissance', birthPlaceRaw, birthPlaceCell.error],
      ] as const) {
        if (error) errors.push(makeError({ row: line, column, message: error, value: rawValue }));
      }

      if (normalizedMatricule) {
        const existingInBatch = batchTeacherMatricules.get(normalizedMatricule);
        if (existingInBatch) {
          errors.push(
            makeError({
              row: line,
              column: 'Matricule',
              message: `Matricule dupliqué dans le fichier (déjà utilisé à la ligne ${existingInBatch})`,
              value: matricule,
            })
          );
        } else {
          batchTeacherMatricules.set(normalizedMatricule, line);
        }
      }

      if (!lastName) {
        errors.push(makeError({ row: line, column: 'Nom*', message: 'Nom requis' }));
      }

      if (!firstName) {
        errors.push(makeError({ row: line, column: 'Prénom*', message: 'Prénom requis' }));
      }

      if (!phone && !email) {
        errors.push(
          makeError({
            row: line,
            column: 'Téléphone/Email',
            message: 'Téléphone ou email requis pour un professeur',
          })
        );
      }

      if (phone && !IMPORT_PHONE_REGEX.test(phone)) {
        errors.push(
          makeError({
            row: line,
            column: 'Téléphone',
            message: 'Téléphone invalide (format attendu: 225XXXXXXXXXX)',
            value: phone,
          })
        );
      }

      if (email && !IMPORT_EMAIL_REGEX.test(email)) {
        errors.push(
          makeError({
            row: line,
            column: 'Email',
            message: 'Email invalide',
            value: email,
          })
        );
      }

      if (type !== 'vacataire' && type !== 'permanent') {
        errors.push(
          makeError({
            row: line,
            column: 'Type*',
            message: 'Type invalide (vacataire|permanent)',
            value: normalizeCell(sheetRow.values['Type*']),
          })
        );
      }

      let hourlyRate: number | null = null;
      if (hourlyRateRaw) {
        const parsedRate = Number(hourlyRateRaw);
        if (!Number.isInteger(parsedRate) || parsedRate < 0) {
          errors.push(
            makeError({
              row: line,
              column: 'Taux horaire FCFA',
              message: 'Taux horaire invalide',
              value: hourlyRateRaw,
            })
          );
        } else {
          hourlyRate = parsedRate;
        }
      }

      let monthlySalary: number | null = null;
      if (monthlySalaryRaw) {
        const parsedSalary = Number(monthlySalaryRaw);
        if (!Number.isInteger(parsedSalary) || parsedSalary < 0) {
          errors.push(
            makeError({
              row: line,
              column: 'Salaire mensuel FCFA',
              message: 'Salaire mensuel invalide',
              value: monthlySalaryRaw,
            })
          );
        } else {
          monthlySalary = parsedSalary;
        }
      }

      if (type === 'vacataire' && hourlyRate === null) {
        errors.push(makeError({ row: line, column: 'Taux horaire FCFA', message: 'Taux horaire requis pour un professeur vacataire' }));
      }

      if (type === 'permanent' && monthlySalary === null) {
        errors.push(
          makeError({
            row: line,
            column: 'Salaire mensuel FCFA',
            message: 'Salaire mensuel requis pour un professeur permanent',
          })
        );
      }

      if (type === 'vacataire' && monthlySalary !== null) {
        errors.push(
          makeError({
            row: line,
            column: 'Salaire mensuel FCFA',
            message: 'Le salaire mensuel est réservé aux professeurs permanents',
            value: monthlySalaryRaw,
          })
        );
      }

      const fullName = `${firstName} ${lastName}`.trim();
      const existingByMatriculeMatch = normalizedMatricule
        ? existingByMatricule.get(normalizedMatricule)
        : null;
      if (existingByMatriculeMatch && normalizeHumanKey(existingByMatriculeMatch.name) !== normalizeHumanKey(fullName)) {
        errors.push(makeError({ row: line, column: 'Matricule', message: 'MATRICULE_ALREADY_EXISTS : matricule utilisé par un autre professeur', value: matricule }));
      }
      const username =
        existingByMatriculeMatch?.username ??
        resolveTeacherUsername({ firstName, lastName, fullName }, byName, existingUsernames);

      if (!username) {
        errors.push(
          makeError({
            row: line,
            column: 'Nom*',
            message: 'Nom enseignant ambigu, plusieurs profils existants',
            value: fullName,
          })
        );
      }

      const hasRowError = errors.some((error) => error.row === line);
      if (hasRowError || !username) {
        return;
      }

      let resolvedUsername = username;
      if (batchAssignedUsernames.has(resolvedUsername)) {
        resolvedUsername = generateUsername(lastName, firstName, existingUsernames);
        existingUsernames.push(resolvedUsername);
      }

      batchAssignedUsernames.add(resolvedUsername);

      validRows.push({
        matricule: matricule || null,
        birthDate,
        sex: sexCell.value,
        nationality: nationalityCell.value,
        birthPlace: birthPlaceCell.value,
        lastName,
        firstName,
        phone: phone || null,
        email: email || null,
        type: type as 'vacataire' | 'permanent',
        hourlyRate,
        monthlySalary: type === 'permanent' ? monthlySalary : null,
        username: resolvedUsername,
      });

      const teacherIdentity = buildTeacherIdentityKey({ matricule: matricule || null, firstName, lastName });
      parsedTeacherIdentitySet.add(teacherIdentity);

      const existing = existingByMatriculeMatch ?? existingByName.get(normalizeHumanKey(fullName));
      if (!existing) {
        toAdd.push({ key: teacherIdentity, displayName: fullName });
        return;
      }

      const changes: DiffPreviewItem['changes'] = {};
      if ((existing.matricule ?? null) !== (matricule || null)) {
        changes.matricule = { before: existing.matricule ?? null, after: matricule || null };
      }
      if (birthDate !== null && (existing.birthDate ?? null) !== birthDate) {
        changes.birthDate = { before: existing.birthDate ?? null, after: birthDate };
      }
      if (sexCell.value !== null && (existing.sex ?? null) !== sexCell.value) {
        changes.sex = { before: existing.sex ?? null, after: sexCell.value };
      }
      if (nationalityCell.value !== null && (existing.nationality ?? null) !== nationalityCell.value) {
        changes.nationality = { before: existing.nationality ?? null, after: nationalityCell.value };
      }
      if (birthPlaceCell.value !== null && (existing.birthPlace ?? null) !== birthPlaceCell.value) {
        changes.birthPlace = { before: existing.birthPlace ?? null, after: birthPlaceCell.value };
      }
      if ((existing.phone ?? null) !== (phone || null)) {
        changes.phone = { before: existing.phone ?? null, after: phone || null };
      }
      if ((existing.email ?? null) !== (email || null)) {
        changes.email = { before: existing.email ?? null, after: email || null };
      }
      if (existing.type !== (type as 'vacataire' | 'permanent')) {
        changes.type = { before: existing.type, after: type };
      }
      if ((existing.hourlyRate ?? null) !== (hourlyRate ?? null)) {
        changes.hourlyRate = {
          before: existing.hourlyRate === null ? null : String(existing.hourlyRate),
          after: hourlyRate === null ? null : String(hourlyRate),
        };
      }
      if ((existing.monthlySalary ?? null) !== ((type === 'permanent' ? monthlySalary : null) ?? null)) {
        changes.monthlySalary = {
          before: existing.monthlySalary === null ? null : String(existing.monthlySalary),
          after: type === 'permanent' && monthlySalary !== null ? String(monthlySalary) : null,
        };
      }
      if (!existing.isActive) {
        changes.isActive = { before: 'false', after: 'true' };
      }

      if (Object.keys(changes).length > 0) {
        toUpdate.push({ key: teacherIdentity, displayName: fullName, changes });
      }
    });

    const toDelete =
      importMode === 'replace'
        ? existingTeachers
            .filter((teacher) => {
              const identity = buildTeacherIdentityKey({
                matricule: teacher.matricule,
                firstName: teacher.name.split(' ')[0] ?? '',
                lastName: teacher.name.split(' ').slice(1).join(' '),
              });
              return !parsedTeacherIdentitySet.has(identity) && teacher.isActive;
            })
            .map((teacher) => ({ key: teacher.key, displayName: teacher.name }))
        : [];

    const unchanged = Math.max(0, validRows.length - toAdd.length - toUpdate.length);

    return {
      rows: validRows,
      report: {
        valid: validRows.length,
        errors,
        preview: previewWorkbookRows(parsed.rows.map((row) => ({
          ...row,
          values: Object.fromEntries(Object.entries(row.values).filter(([header]) => TEACHER_PROFILE_HEADERS.has(header))),
        }))),
        toAdd,
        toUpdate,
        toDelete,
        unchanged,
        importMode,
      },
    };
  }

  // validateSchedule valide les données du fichier Excel pour le planning, en vérifiant la présence des colonnes requises, 
  // la validité des données (correspondance avec les classes, enseignants et créneaux horaires existants en base), 
  // et en détectant les conflits potentiels avec les données de planning existantes pour la période concernée.
  private async validateSchedule(
    fileBuffer: Buffer,
    db: QueryExecutor,
    schedulePeriod?: SchedulePeriodInput
  ): Promise<ScheduleValidation> {
    const period = validateSchedulePeriodInput(schedulePeriod);
    const parsed = await parseWorkbook(fileBuffer);
    ensureRequiredHeaders(parsed.rows, SCHEDULE_HEADERS);
    const resolvedPeriodBounds = { validFrom: period.weekStart, validTo: period.weekEnd };

    const [classes, teacherDirectory, timeSlots, assignments, existingSchedules] = await Promise.all([
      this.repository.listClasses(db),
      this.repository.listTeacherDirectory(db),
      this.repository.listTimeSlots(db),
      this.repository.listScheduleAssignments(db),
      this.repository.listSchedulesForImportPeriod(db, period.weekStart, period.weekEnd),
    ]);

    const classesByName = new Map(classes.map((item) => [normalizeKey(item.name), item.id]));
    const slotsByLabel = new Map(
      timeSlots.map((item) => [
        normalizeKey(item.label),
        { id: item.id, startTime: item.start_time, endTime: item.end_time },
      ])
    );
    const slotsByTime = new Map(
      timeSlots.map((item) => [
        buildTimeSlotLookupKey(item.start_time, item.end_time),
        { id: item.id, startTime: item.start_time, endTime: item.end_time },
      ])
    );
    const teachersByName = new Map<string, string[]>();
    for (const teacher of teacherDirectory) {
      const key = normalizeHumanKey(teacher.name);
      const list = teachersByName.get(key) ?? [];
      list.push(teacher.teacher_id);
      teachersByName.set(key, list);
    }
    const subjectCatalog = new Set(
      teacherDirectory.flatMap((teacher) => canonicalizeSubjectList(teacher.subjects ?? []))
    );

    const errors: ImportError[] = [];
    const validRows: ScheduleImportRow[] = [];
    const validatedSlots: Array<{
      row: number; dayOfWeek: number; start: number; end: number;
      teacherId: string; classId: string; roomName: string;
    }> = [];

    parsed.rows.forEach((sheetRow) => {
      const line = sheetRow.line;
      const teacherName = normalizeCell(sheetRow.values['Nom professeur*']);
      const className = normalizeCell(sheetRow.values['Classe*']);
      const subjectInput = normalizeCell(sheetRow.values['Matière*']);
      const subject = canonicalizeSubject(subjectInput, subjectCatalog);
      const day = normalizeKey(sheetRow.values['Jour*']);
      const slotLabel = normalizeCell(sheetRow.values['Créneau*']);
      const parsedSlot = slotLabel ? parseTimeSlotLabel(slotLabel) : null;
      const roomName = normalizeCell(sheetRow.values['Salle']);
      const roomBuilding = normalizeCell(sheetRow.values['Bâtiment salle']) || null;
      const roomCapacityRaw = normalizeCell(sheetRow.values['Capacité salle']);
      let roomCapacity: number | null = null;

      if (roomCapacityRaw) {
        const parsedCapacity = Number(roomCapacityRaw);
        if (!Number.isInteger(parsedCapacity) || parsedCapacity < 0) {
          errors.push(
            makeError({
              row: line,
              column: 'Capacité salle',
              message: 'Capacité salle invalide (entier positif attendu)',
              value: roomCapacityRaw,
            })
          );
        } else {
          roomCapacity = parsedCapacity;
        }
      }

      if (!teacherName) {
        errors.push(makeError({ row: line, column: 'Nom professeur*', message: 'Professeur requis' }));
      }

      const teacherMatches = teachersByName.get(normalizeHumanKey(teacherName)) ?? [];
      if (teacherName && teacherMatches.length === 0) {
        errors.push(
          makeError({
            row: line,
            column: 'Nom professeur*',
            message: 'Professeur introuvable en base',
            value: teacherName,
          })
        );
      } else if (teacherMatches.length > 1) {
        errors.push(
          makeError({
            row: line,
            column: 'Nom professeur*',
            message: 'Professeur ambigu (plusieurs correspondances)',
            value: teacherName,
          })
        );
      }

      if (!className) {
        errors.push(makeError({ row: line, column: 'Classe*', message: 'Classe requise' }));
      } else if (!classesByName.has(normalizeKey(className))) {
        errors.push(
          makeError({
            row: line,
            column: 'Classe*',
            message: 'Classe introuvable en base',
            value: className,
          })
        );
      }

      if (!subject) {
        errors.push(makeError({ row: line, column: 'Matière*', message: 'Matière requise' }));
      }

      if (teacherMatches.length === 1) {
        const teacher = teacherDirectory.find((item) => item.teacher_id === teacherMatches[0]);
        if (teacher?.is_blocked || teacher?.is_active === false) {
          errors.push(makeError({ row: line, column: 'Nom professeur*', message: 'Professeur bloqué ou inactif' }));
        } else if (subject && classesByName.has(normalizeKey(className))) {
          const matchingAssignments = assignments.filter((assignment) =>
            assignment.teacher_id === teacherMatches[0]
            && assignment.class_id === classesByName.get(normalizeKey(className))
            && normalizeSubjectKey(assignment.subject) === normalizeSubjectKey(subject)
          );
          if (matchingAssignments.length !== 1) {
            errors.push(makeError({ row: line, column: 'Matière*', message: "Le professeur doit être affecté à cette matière dans cette classe de l'année active" }));
          } else if (matchingAssignments.some((assignment) =>
            assignment.abbreviation
            && normalizeHumanKey(subjectInput) === normalizeHumanKey(assignment.abbreviation)
            && normalizeHumanKey(subjectInput) !== normalizeHumanKey(assignment.subject)
          )) {
            errors.push(makeError({ row: line, column: 'Matière*', message: 'Utilisez le libellé officiel de la matière, pas son abréviation' }));
          }
        }
      }

      if (!day || !(day in DAY_MAP)) {
        errors.push(
          makeError({
            row: line,
            column: 'Jour*',
            message: 'Jour invalide (Lundi..Samedi)',
            value: normalizeCell(sheetRow.values['Jour*']),
          })
        );
      }

      if (!slotLabel) {
        errors.push(makeError({ row: line, column: 'Créneau*', message: 'Créneau requis' }));
      } else if (!slotsByLabel.has(normalizeKey(slotLabel)) && parsedSlot) {
        const timeKey = buildTimeSlotLookupKey(parsedSlot.startTime, parsedSlot.endTime);
        const knownSlot = slotsByTime.get(timeKey) ?? {
          id: '',
          startTime: parsedSlot.startTime,
          endTime: parsedSlot.endTime,
        };
        slotsByTime.set(timeKey, knownSlot);
        slotsByLabel.set(normalizeKey(slotLabel), knownSlot);
      } else if (!slotsByLabel.has(normalizeKey(slotLabel))) {
        errors.push(
          makeError({
            row: line,
            column: 'Créneau*',
            message: 'Créneau invalide (ex: 07:15 - 08:05 ; heures HH:MM, début avant fin)',
            value: slotLabel,
          })
        );
      }

      if (!roomName) {
        errors.push(
          makeError({
            row: line,
            column: 'Salle',
            message: 'Salle requise',
            value: roomName,
          })
        );
      }

      let shouldSkipRow = false;
      let startDate: string | null = null;

      if (resolvedPeriodBounds && day in DAY_MAP && slotLabel) {
        const slotInfo =
          slotsByLabel.get(normalizeKey(slotLabel)) ??
          (parsedSlot
            ? slotsByTime.get(buildTimeSlotLookupKey(parsedSlot.startTime, parsedSlot.endTime))
            : undefined);
        if (slotInfo) {
          const occurrenceState = getScheduleOccurrenceState({
            validFrom: resolvedPeriodBounds.validFrom,
            validTo: resolvedPeriodBounds.validTo,
            dayOfWeek: DAY_MAP[day],
            startTime: slotInfo.startTime,
          });
          startDate = occurrenceState.firstFutureDate;
          if (occurrenceState.hasPast) {
            errors.push(
              makeError({
                row: line,
                column: 'Jour*',
                message:
                  "Créneau sur une date/heure passée: il ne sera pas pris en compte lors de l'import.",
                value: `${sheetRow.values['Jour*']} ${slotLabel}`,
                severity: 'warning',
              })
            );
          }
          if (!occurrenceState.firstFutureDate) {
            shouldSkipRow = true;
          }
        }
      }

      const hasRowError = errors.some((error) => error.row === line && isBlockingImportIssue(error));
      if (hasRowError || shouldSkipRow) {
        return;
      }

      const slot = slotsByLabel.get(normalizeKey(slotLabel));
      const start = slot ? parseScheduleTime(slot.startTime.slice(0, 5)) : null;
      const end = slot ? parseScheduleTime(slot.endTime.slice(0, 5)) : null;
      if (start === null || end === null) return;
      const teacherId = teacherMatches[0];
      const classId = classesByName.get(normalizeKey(className));
      if (!teacherId || !classId) return;
      const assignment = assignments.find((item) => item.teacher_id === teacherId
        && item.class_id === classId
        && normalizeSubjectKey(item.subject) === normalizeSubjectKey(subject));
      if (!assignment) return;
      const overlap = validatedSlots.find((previous) =>
        previous.dayOfWeek === DAY_MAP[day]
        && previous.start < end && start < previous.end
        && (previous.teacherId === teacherId || previous.classId === classId
          || previous.roomName === normalizeKey(roomName))
      );
      if (overlap) {
        errors.push(makeError({
          row: line,
          column: 'Créneau*',
          message: `Chevauchement avec la ligne ${overlap.row} (professeur, classe ou salle)`,
          value: slotLabel,
        }));
        return;
      }
      const existingConflict = existingSchedules.some((previous) => {
        if (startDate && previous.end_date && previous.end_date <= startDate) return false;
        const previousStart = parseScheduleTime(previous.start_time.slice(0, 5));
        const previousEnd = parseScheduleTime(previous.end_time.slice(0, 5));
        if (previousStart === null || previousEnd === null || previous.day_of_week !== DAY_MAP[day]) return false;
        if (previousStart >= end || start >= previousEnd) return false;
        // The import upsert replaces an existing teacher+exact-slot assignment.
        if (previous.teacher_id === teacherId && previousStart === start && previousEnd === end
          && previous.period_from === period.weekStart && previous.period_to === period.weekEnd) return false;
        return previous.teacher_id === teacherId || previous.class_id === classId
          || normalizeKey(previous.room_name) === normalizeKey(roomName);
      });
      if (existingConflict) {
        errors.push(makeError({
          row: line, column: 'Créneau*',
          message: 'Chevauchement avec un cours existant (professeur, classe ou salle)',
          value: slotLabel,
        }));
        return;
      }
      validatedSlots.push({
        row: line, dayOfWeek: DAY_MAP[day], start, end,
        teacherId, classId, roomName: normalizeKey(roomName),
      });

      validRows.push({
        teacherName,
        className,
        subject: assignment.subject,
        subjectId: assignment.subject_id,
        dayOfWeek: DAY_MAP[day],
        slotLabel,
        roomName,
        roomBuilding,
        roomCapacity,
        startDate,
      });
      subjectCatalog.add(subject);
    });

    let conflicts: DryRunReport['conflicts'] = [];
    if (period) {
      const overlapping = await this.repository.findOverlappingSchedulePeriods(
        db,
        period.weekStart,
        period.weekEnd
      );
      conflicts = overlapping.map((item) => ({
        periodName: item.name,
        weekStart: item.valid_from,
        weekEnd: item.valid_to,
        message: `L'EDT "${item.name}" est déjà défini pour la semaine du ${item.valid_from}`,
      }));
    }

    return {
      rows: validRows,
      report: {
        valid: validRows.length,
        errors,
        preview: previewWorkbookRows(parsed.rows),
        conflicts,
      },
    };
  }

  private ensureNoValidationErrors(report: DryRunReport): void {
    if (!report.errors.some(isBlockingImportIssue)) {
      return;
    }

    if (report.errors.some((issue) => issue.column === 'Matricule' && /dupliqué|MATRICULE_ALREADY_EXISTS/i.test(issue.message))) {
      throw new ImportModuleError('Un matricule est déjà utilisé', 409, 'MATRICULE_ALREADY_EXISTS', report);
    }
    throw new ImportModuleError('Validation import échouée', 400, 'IMPORT_VALIDATION_FAILED', report);
  }

  // confirmStudents et confirmTeachers sont responsables de l'exécution de l'import effectif des élève et des profs dans la base de données, 
  // en appliquant les ajouts, mises à jour et suppressions détectés lors de la validation, 
  // et en enregistrant un historique de l'import. Ils émettent également un événement une fois 
  // l'import terminé pour permettre à d'autres parties du système de réagir à ce changement (ex: rafraîchir des caches).
  private async confirmStudents(
    validation: StudentValidation,
    db: QueryExecutor,
    mode: ImportMode,
    tenantContext?: { tenantId: string; schemaName: string; actorUserId?: string; actorRole?: string }
  ): Promise<ConfirmReport> {
    this.ensureNoValidationErrors(validation.report);

    const run = async (executor: QueryExecutor): Promise<ConfirmReport> => {
      let imported = 0;
      let updated = 0;
      let deactivated = 0;
      const createdParentIds = new Set<string>();
      const reusedParentIds = new Set<string>();
      const pendingParentAccess = new Map<
        string,
        { parentId: string; fullName: string; phone: string }
      >();

      for (const row of validation.rows) {
        const result = await this.repository.upsertStudent(
          executor,
          row,
          this.createParentCredentials
        );
        if (result.result === 'inserted') {
          imported += 1;
        } else {
          updated += 1;
        }
        if (result.parentProvisioning?.created) {
          createdParentIds.add(result.parentProvisioning.parentId);
          pendingParentAccess.set(result.parentProvisioning.parentId, {
            parentId: result.parentProvisioning.parentId,
            fullName: result.parentProvisioning.fullName,
            phone: result.parentProvisioning.phone,
          });
        } else if (result.parentProvisioning) {
          reusedParentIds.add(result.parentProvisioning.parentId);
        }
      }

      if (mode === 'replace') {
        const existing = await this.repository.listExistingStudents(executor);
        const importedIdentitySet = new Set(
          validation.rows.map((row) => buildStudentIdentityKey(row))
        );
        const toDeactivateIds = existing
          .filter((item) => {
            const identity = buildStudentIdentityKey({
              matricule: item.matricule,
              firstName: item.firstName,
              lastName: item.lastName,
              className: item.className,
            });
            return !importedIdentitySet.has(identity) && item.isActive;
          })
          .map((item) => item.id);
        deactivated = await this.repository.deactivateStudentsByIds(executor, toDeactivateIds);
      }

      // c'est ici que createImportHistory est appelé pour enregistrer un historique de l'import dans la base de données, avec des informations sur le nombre d'enregistrements 
      // importés, mis à jour, désactivés, ainsi que l'utilisateur qui a effectué l'import et son rôle.
      await this.repository.createImportHistory(executor, {
        importType: 'students',
        importedCount: imported,
        updatedCount: updated,
        schedulePeriod: null,
        importedBy: tenantContext?.actorUserId,
        importedByRole: tenantContext?.actorRole,
      });

      return {
        imported,
        updated,
        errors: [],
        preview: validation.report.preview,
        deactivated,
        importMode: mode,
        parentAccountsCreated: createdParentIds.size,
        parentAccountsReused: reusedParentIds.size,
        pendingParentAccess: Array.from(pendingParentAccess.values()),
      };
    };

    // runInTransaction est utilisé pour exécuter l'ensemble du processus d'import dans une transaction de base de données, 
    // ce qui garantit que toutes les opérations d'import sont atomiques : si une erreur survient à n'importe quelle étape du processus, la transaction sera annulée et 
    // la base de données restera dans un état cohérent.
    const report = await runInTransaction(db, run);

    if (tenantContext) {
      emit('import.completed', {
        tenantId: tenantContext.tenantId,
        schemaName: tenantContext.schemaName,
        importType: 'students',
        importedCount: report.imported,
        updatedCount: report.updated,
        deactivatedCount: report.deactivated ?? 0,
      });
    }

    return report;
  }

  private async confirmTeachers(
    validation: TeacherValidation,
    db: QueryExecutor,
    mode: ImportMode,
    tenantContext?: { tenantId: string; schemaName: string; actorUserId?: string; actorRole?: string }
  ): Promise<ConfirmReport> {
    this.ensureNoValidationErrors(validation.report);

    const configuredPassword = process.env.IMPORT_TEACHER_DEFAULT_PASSWORD?.trim();
    const sharedPasswordHash = configuredPassword && configuredPassword.length >= 8
      ? await argon2.hash(configuredPassword)
      : null;
    if (!sharedPasswordHash) {
      logger.warn(
        '[import] IMPORT_TEACHER_DEFAULT_PASSWORD is missing or too short - generating temporary teacher passwords'
      );
    }

    const run = async (executor: QueryExecutor): Promise<ConfirmReport> => {
      let imported = 0;
      let updated = 0;
      let deactivated = 0;

      for (const row of validation.rows) {
        const displayName = `${row.firstName} ${row.lastName}`.trim();
        const result = await this.repository.upsertTeacher(executor, row, {
          displayName,
          passwordHash: sharedPasswordHash ?? await argon2.hash(generateInitialPassword(10)),
        });

        if (result === 'inserted') {
          imported += 1;
        } else {
          updated += 1;
        }
      }

      if (mode === 'replace') {
        const existing = await this.repository.listExistingTeachers(executor);
        const importedIdentitySet = new Set(
          validation.rows.map((row) => buildTeacherIdentityKey(row))
        );
        const toDeactivateUserIds = existing
          .filter((item) => {
            const identity = buildTeacherIdentityKey({
              matricule: item.matricule,
              firstName: item.name.split(' ')[0] ?? '',
              lastName: item.name.split(' ').slice(1).join(' '),
            });
            return !importedIdentitySet.has(identity) && item.isActive;
          })
          .map((item) => item.userId);
        deactivated = await this.repository.deactivateTeachersByIds(executor, toDeactivateUserIds);
      }

      // Audit F-T7-37 : l'import respecte la limite du plan (professeurs actifs),
      // contrôlée sous verrou après création, réactivation et désactivation.
      const quota = await this.repository.lockTeacherQuota(executor);
      if (quota.activeTeachers > quota.maxUsers) {
        throw new ImportModuleError(
          `Limite du plan atteinte : cet import porterait l'école à ${quota.activeTeachers} professeurs actifs pour ${quota.maxUsers} autorisés. `
            + 'Retirez des lignes du fichier ou contactez IvoirEdu pour augmenter le quota.',
          403,
          'PLAN_LIMIT_REACHED'
        );
      }

      await this.repository.createImportHistory(executor, {
        importType: 'teachers',
        importedCount: imported,
        updatedCount: updated,
        schedulePeriod: null,
        importedBy: tenantContext?.actorUserId,
        importedByRole: tenantContext?.actorRole,
      });

      return {
        imported,
        updated,
        errors: [],
        preview: validation.report.preview,
        deactivated,
        importMode: mode,
      };
    };

    const report = await runInTransaction(db, run);

    if (tenantContext) {
      emit('import.completed', {
        tenantId: tenantContext.tenantId,
        schemaName: tenantContext.schemaName,
        importType: 'teachers',
        importedCount: report.imported,
        updatedCount: report.updated,
        deactivatedCount: report.deactivated ?? 0,
      });
    }

    return report;
  }

  // confirmSchedule est responsable de l'exécution de l'import effectif du planning dans la base de données, en appliquant les ajouts et mises à jour détectés lors de la validation,
  // et en enregistrant un historique de l'import. Il gère également la création automatique des salles si elles n'existent pas, 
  // et vérifie les références aux classes, enseignants, créneaux horaires pour s'assurer qu'elles sont valides avant de procéder à l'import.
  private async confirmSchedule(
    validation: ScheduleValidation,
    db: QueryExecutor,
    schedulePeriod?: SchedulePeriodInput,
    importMode: ImportMode = 'merge',
    tenantContext?: { tenantId: string; schemaName: string; actorUserId?: string; actorRole?: string },
    conflictAcknowledged = false
  ): Promise<ConfirmReport> {
    this.ensureNoValidationErrors(validation.report);
    const period = validateSchedulePeriodInput(schedulePeriod);
    const periodStart = period.weekStart;
    const periodEnd = period.weekEnd;

    // on charge en parallèle les données de référence nécessaires à l'import du planning : classes, enseignants, créneaux horaires, salles.
    const [classes, teacherDirectory, timeSlots, rooms] = await Promise.all([
      this.repository.listClasses(db),
      this.repository.listTeacherDirectory(db),
      this.repository.listTimeSlots(db),
      this.repository.listRooms(db),
    ]);

    const classIdByName = new Map(classes.map((item) => [normalizeKey(item.name), item.id]));
    const slotByLabel = new Map(
      timeSlots.map((item) => [
        normalizeKey(item.label),
        { id: item.id, startTime: item.start_time, endTime: item.end_time },
      ])
    );
    const slotByTime = new Map(
      timeSlots.map((item) => [
        buildTimeSlotLookupKey(item.start_time, item.end_time),
        { id: item.id, startTime: item.start_time, endTime: item.end_time },
      ])
    );
    const roomIdByName = new Map(rooms.map((item) => [normalizeKey(item.name), item.id]));

    // resolveRoomId est une fonction utilitaire qui prend un nom de salle et tente de trouver l'ID correspondant en base. Si la salle n'existe pas, 
    // elle tente de la créer automatiquement.
    const resolveRoomId = async (
      executor: QueryExecutor,
      row: ScheduleImportRow
    ): Promise<string> => {
      const roomKey = normalizeKey(row.roomName);
      const known = roomIdByName.get(roomKey);
      if (known) {
        return known;
      }

      // c'est ici que l'upsert de la salle est effectué, avec une logique de retry pour gérer les éventuelles conditions de concurrence 
      // (si plusieurs lignes du planning font référence à la même salle qui n'existe pas encore, elles tenteront de la créer en même temps).
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const created = await this.repository.upsertRoom(executor, {
            name: row.roomName,
            qrToken: generateRoomQrToken(),
            building: row.roomBuilding,
            capacity: row.roomCapacity,
          });
          roomIdByName.set(roomKey, created.id);
          return created.id;
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code === '23505' && attempt < 2) {
            continue;
          }
          throw error;
        }
      }

      throw new ImportModuleError('Impossible de créer la salle automatiquement', 500, 'IMPORT_ROOM_CREATE_FAILED');
    };

    const resolveTimeSlotId = async (
      executor: QueryExecutor,
      row: ScheduleImportRow
    ): Promise<string | null> => {
      const labelKey = normalizeKey(row.slotLabel);
      const knownByLabel = slotByLabel.get(labelKey);
      if (knownByLabel) {
        return knownByLabel.id;
      }

      const parsedSlot = parseTimeSlotLabel(row.slotLabel);
      if (!parsedSlot) {
        return null;
      }

      const timeKey = buildTimeSlotLookupKey(parsedSlot.startTime, parsedSlot.endTime);
      const knownByTime = slotByTime.get(timeKey);
      if (knownByTime) {
        slotByLabel.set(labelKey, knownByTime);
        return knownByTime.id;
      }

      const created = await this.repository.findOrCreateTimeSlot(executor, parsedSlot);
      const slotInfo = {
        id: created.id,
        startTime: created.start_time,
        endTime: created.end_time,
      };
      slotByLabel.set(labelKey, slotInfo);
      slotByLabel.set(normalizeKey(created.label), slotInfo);
      slotByTime.set(buildTimeSlotLookupKey(created.start_time, created.end_time), slotInfo);
      return created.id;
    };

    const teacherByName = new Map<string, string>();
    for (const teacher of teacherDirectory) {
      teacherByName.set(normalizeHumanKey(teacher.name), teacher.teacher_id);
    }

    // run est la fonction qui contient la logique principale d'import du planning. Elle itère sur les lignes validées du fichier Excel,
    // résout les références aux classes, enseignants, créneaux horaires, salles, et effectue les opérations d'insertion ou de mise à jour dans la base de données.
    const run = async (executor: QueryExecutor): Promise<ConfirmReport> => {
      // Recontrôler les chevauchements dans la transaction, avant toute écriture.
      const overlapping = await this.repository.findOverlappingSchedulePeriods(executor, periodStart, periodEnd);
      if (overlapping.length > 0 && !conflictAcknowledged) {
        throw new ImportModuleError('Conflits EDT détectés. Merci de confirmer le remplacement.', 400, 'IMPORT_CONFLICT_ACK_REQUIRED');
      }
      const schedulePeriodId = await this.repository.findOrCreateSchedulePeriod(executor, {
        name: `Import EDT ${periodStart} - ${periodEnd}`,
        validFrom: periodStart,
        validTo: periodEnd,
      });
      const assignments = await this.repository.listScheduleAssignments(executor);
      let imported = 0;
      let updated = 0;
      const upsertedScheduleIds: string[] = [];

      // on parcourt les lignes validées du planning, et pour chacune d'elles, on tente de résoudre les références à la classe, l'enseignant, le créneau horaire et la salle.
      for (const row of validation.rows) {
        const classId = classIdByName.get(normalizeKey(row.className));
        const teacherId = teacherByName.get(normalizeHumanKey(row.teacherName));
        const timeSlotId = await resolveTimeSlotId(executor, row);
        const roomId = await resolveRoomId(executor, row);

        if (!classId || !teacherId || !timeSlotId || !roomId) {
          throw new ImportModuleError(
            'Références invalides détectées au moment de la confirmation',
            400,
            'IMPORT_REFERENCE_ERROR'
          );
        }

        if (!assignments.some((assignment) => assignment.teacher_id === teacherId
          && assignment.class_id === classId
          && assignment.subject_id === row.subjectId
          && assignment.subject === row.subject)) {
          throw new ImportModuleError(
            `Le professeur ${row.teacherName} n'est pas affecté à ${row.subject} pour la classe ${row.className}`,
            400,
            'IMPORT_TEACHER_ASSIGNMENT_REQUIRED'
          );
        }

        // upsertSchedule est une fonction qui effectue l'insertion ou la mise à jour d'un créneau de planning dans la base de données,
        // en fonction de l'existence ou non d'un créneau similaire pour la même période, classe, enseignant, créneau horaire.
        const { result, id: scheduleId } = await this.repository.upsertSchedule(executor, row, {
          schedulePeriodId,
          teacherId,
          classId,
          timeSlotId,
          roomId,
          startDate: row.startDate,
          subjectId: row.subjectId,
        });

        if (result === 'history_locked') {
          throw new ImportModuleError(
            'Ce créneau possède des présences. Corrigez les cours futurs sans réécrire son historique.',
            409,
            'IMPORT_SCHEDULE_HISTORY_LOCKED',
          );
        }

        upsertedScheduleIds.push(scheduleId);

        if (result === 'inserted') {
          imported += 1;
        } else {
          updated += 1;
        }
      }

      // Mode replace: deactivate schedules of this period that were not in the import file
      if (importMode === 'replace') {
        await this.repository.deactivateSchedulesByPeriodExcluding(
          executor,
          schedulePeriodId,
          upsertedScheduleIds
        );
      }

      // c'est ici que createImportHistory est appelé pour enregistrer un historique de l'import du planning dans la base de données, 
      // avec des informations sur le nombre d'enregistrements importés, mis à jour, ainsi que l'utilisateur qui a effectué l'import et son rôle.
      await this.repository.createImportHistory(executor, {
        importType: 'schedule',
        importedCount: imported,
        updatedCount: updated,
        schedulePeriod: schedulePeriod?.weekStart && schedulePeriod?.weekEnd
          ? `${schedulePeriod.weekStart} - ${schedulePeriod.weekEnd}`
          : null,
        importedBy: tenantContext?.actorUserId,
        importedByRole: tenantContext?.actorRole,
      });

      return {
        imported,
        updated,
        errors: [],
        preview: validation.report.preview,
        importMode,
      };
    };

    const report = await runInTransaction(db, run, { isolationLevel: 'serializable' });

    if (tenantContext) {
      emit('import.completed', {
        tenantId: tenantContext.tenantId,
        schemaName: tenantContext.schemaName,
        importType: 'schedule',
        importedCount: report.imported,
        updatedCount: report.updated,
        deactivatedCount: 0,
      });
    }

    return report;
  }
}

export const buildImportService = (): ImportService => new ImportService(defaultImportRepository);
