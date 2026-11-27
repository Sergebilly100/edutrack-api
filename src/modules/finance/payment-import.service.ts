import { isCivilDate } from '../../shared/utils/date-validation.js';
import {
  resolveMappingByHeaders,
  translateMappedValue,
  type MappingFieldDefinition,
} from '../../shared/import-mapping/engine.js';
import { parseMappingWorkbook } from '../../shared/import-mapping/workbook.js';
import { WorkbookLimitError } from '../../shared/import-mapping/workbook-limits.js';
import { FinanceRepository, type FinanceDb } from './finance.repository.js';
import { FinanceModuleError, FinanceService } from './finance.service.js';
import { PaymentImportRepository } from './payment-import.repository.js';
import { FinancialCacheRepository } from './financial-cache.repository.js';
import { FinancialCacheService } from './financial-cache.service.js';
import type { PaymentMethod } from './finance.types.js';

const PAYMENT_TARGETS = ['matricule', 'montant', 'date', 'reference', 'method'] as const;
type PaymentTarget = typeof PAYMENT_TARGETS[number];
const PAYMENT_METHODS = new Set<PaymentMethod>(['cash', 'mobile_money', 'bank_transfer']);

export class PaymentImportError extends Error {
  constructor(message: string, public readonly statusCode: number, public readonly code: string) {
    super(message);
    this.name = 'PaymentImportError';
  }
}

const stringValue = (value: string | number | undefined): string => String(value ?? '').trim();

const parseAmount = (value: string | number | undefined): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  const compact = stringValue(value).replace(/[\s\u00a0]/g, '').replace(',', '.');
  const parsed = Number(compact);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

const parsePaymentDate = (value: string | number | undefined): string | null => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86_400_000);
    return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
  }
  const text = stringValue(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text) && isCivilDate(text)) return text;
  const french = /^(\d{2})[/-](\d{2})[/-](\d{4})$/.exec(text);
  if (french) {
    const candidate = `${french[3]}-${french[2]}-${french[1]}`;
    return !isCivilDate(candidate) ? null : candidate;
  }
  return null;
};

const assertProfileFields = (fields: MappingFieldDefinition[]): MappingFieldDefinition[] => {
  const targets = fields.map((field) => field.targetField);
  if (new Set(targets).size !== targets.length) {
    throw new PaymentImportError('Chaque champ cible ne peut être mappé qu’une fois', 400, 'MAPPING_TARGET_DUPLICATED');
  }
  if (fields.some((field) => !PAYMENT_TARGETS.includes(field.targetField as PaymentTarget))) {
    throw new PaymentImportError('Le profil contient un champ cible inconnu', 400, 'MAPPING_TARGET_UNKNOWN');
  }
  const missing = PAYMENT_TARGETS.filter((target) => !targets.includes(target));
  if (missing.length > 0) {
    throw new PaymentImportError(`Champs obligatoires non mappés : ${missing.join(', ')}`, 400, 'MAPPING_REQUIRED_FIELDS_MISSING');
  }
  const method = fields.find((field) => field.targetField === 'method')!;
  if (method.translations.length === 0 || method.translations.some((item) => !PAYMENT_METHODS.has(item.targetValue as PaymentMethod))) {
    throw new PaymentImportError('Les valeurs du mode de paiement doivent toutes être traduites', 400, 'MAPPING_METHOD_TRANSLATIONS_INVALID');
  }
  return fields.map((field) => ({ ...field, isRequired: true }));
};

const normalizeReference = (reference: string): string => reference.trim().toLowerCase();

const formatFcfa = (amount: number): string => `${Math.round(amount).toLocaleString('fr-FR')} FCFA`;

/**
 * Reste dû d'un élève, ou motif de refus quand aucun montant n'est attendu
 * (pas de tarif pour son niveau, inscription non confirmée).
 */
const remainingDueOrReason = async (
  finance: FinanceRepository,
  studentId: string,
  schoolYearId: string
): Promise<{ remainingDue: number } | { reason: string }> => {
  try {
    const { remainingDue } = await new FinanceService(finance).getFinancialStatus(studentId, schoolYearId);
    return { remainingDue };
  } catch (error) {
    if (error instanceof FinanceModuleError && error.code === 'TUITION_PLAN_REQUIRED') {
      return { reason: 'aucun tarif de scolarité pour le niveau de l’élève' };
    }
    if (error instanceof FinanceModuleError && error.code === 'CONFIRMED_ENROLLMENT_REQUIRED') {
      return { reason: 'inscription confirmée requise' };
    }
    throw error;
  }
};

/**
 * Audit F-T7-17 / F-T7-18 : une ligne d'import est refusée si sa référence
 * existe déjà (paiement confirmé) ou se répète dans le fichier, ou si son
 * montant - cumulé avec les lignes précédentes du même élève - dépasse le
 * reste dû. `pendingByStudent` porte les montants déjà retenus dans le fichier.
 */
const importRowRefusal = async (input: {
  finance: FinanceRepository;
  schoolYearId: string;
  studentId: string;
  amount: number;
  reference: string;
  seenReferences: Set<string>;
  pendingByStudent: Map<string, number>;
}): Promise<string | null> => {
  const reference = normalizeReference(input.reference);
  if (input.seenReferences.has(reference)) return `référence en double dans le fichier : ${input.reference}`;
  if (await input.finance.hasConfirmedPaymentReference(input.reference)) {
    return `référence déjà importée : ${input.reference}`;
  }
  const due = await remainingDueOrReason(input.finance, input.studentId, input.schoolYearId);
  if ('reason' in due) return due.reason;
  const available = Math.round((due.remainingDue - (input.pendingByStudent.get(input.studentId) ?? 0)) * 100) / 100;
  if (available <= 0) return 'scolarité déjà soldée';
  if (input.amount > available) return `montant supérieur au reste à payer (${formatFcfa(available)})`;
  return null;
};

export class PaymentImportService {
  constructor(private readonly repository: PaymentImportRepository) {}

  getProfile() {
    return this.repository.getActiveProfile('payments');
  }

  saveProfile(input: { label?: string; actorUserId: string; fields: MappingFieldDefinition[] }) {
    return this.repository.saveActiveProfile({
      importType: 'payments',
      label: input.label,
      actorUserId: input.actorUserId,
      fields: assertProfileFields(input.fields),
    });
  }

  async analyze(fileBuffer: Buffer) {
    const workbook = await this.parse(fileBuffer);
    const profile = await this.getProfile();
    const resolution = resolveMappingByHeaders(workbook.headers, profile?.fields ?? []);
    const distinctValuesByColumn = Object.fromEntries(workbook.headers.map((header) => [
      header,
      [...new Set(workbook.rows.map((row) => stringValue(row.values[header])).filter(Boolean))].slice(0, 100),
    ]));
    return {
      sheetName: workbook.sheetName,
      headers: workbook.headers,
      rowCount: workbook.rows.length,
      sampleRows: workbook.rows.slice(0, 10),
      profile,
      matchedFields: resolution.matched,
      unmatchedHeaders: resolution.unmatchedHeaders,
      missingRequiredTargets: profile ? resolution.missingRequiredTargets : [...PAYMENT_TARGETS],
      distinctValuesByColumn,
    };
  }

  async preview(fileBuffer: Buffer) {
    const workbook = await this.parse(fileBuffer);
    const profile = await this.getProfile();
    if (!profile) throw new PaymentImportError('Configurez d’abord le profil de mapping', 409, 'MAPPING_PROFILE_REQUIRED');
    const resolution = resolveMappingByHeaders(workbook.headers, profile.fields);
    if (resolution.missingRequiredTargets.length > 0) {
      throw new PaymentImportError(
        `Colonnes obligatoires introuvables : ${resolution.missingRequiredTargets.join(', ')}`,
        422,
        'MAPPING_COLUMNS_MISSING'
      );
    }
    const activeYear = await this.repository.getActiveSchoolYear();
    if (!activeYear) throw new PaymentImportError('Aucune année scolaire active', 409, 'ACTIVE_SCHOOL_YEAR_REQUIRED');
    const fieldByTarget = new Map(resolution.matched.map((field) => [field.targetField, field] as const));
    const validRows: Array<{
      rowNumber: number; studentId: string; matricule: string; studentName: string; className: string;
      amount: number; paymentDate: string; reference: string; method: PaymentMethod;
    }> = [];
    const errors: Array<{ rowNumber: number; reason: string }> = [];
    const finance = new FinanceRepository(this.repository.db as FinanceDb);
    const seenReferences = new Set<string>();
    const pendingByStudent = new Map<string, number>();

    for (const row of workbook.rows) {
      const valueFor = (target: PaymentTarget) => row.values[fieldByTarget.get(target)!.sourceColumnLabel];
      const matricule = stringValue(valueFor('matricule'));
      const amount = parseAmount(valueFor('montant'));
      const paymentDate = parsePaymentDate(valueFor('date'));
      const reference = stringValue(valueFor('reference'));
      const rawMethod = stringValue(valueFor('method'));
      const translated = translateMappedValue(fieldByTarget.get('method')!, rawMethod);
      const reasons: string[] = [];
      if (!matricule) reasons.push('matricule manquant');
      if (amount === null) reasons.push('montant invalide');
      if (!paymentDate) reasons.push('date de paiement invalide');
      if (!reference) reasons.push('référence de paiement manquante');
      if (!translated || !PAYMENT_METHODS.has(translated as PaymentMethod)) reasons.push(`mode de paiement non traduit : ${rawMethod || 'vide'}`);
      if (paymentDate && (paymentDate < activeYear.start_date || paymentDate > activeYear.end_date)) {
        reasons.push('date hors de l’année scolaire active');
      }
      const student = matricule ? await this.repository.findStudentByMatricule(matricule, activeYear.id) : null;
      if (matricule && !student) reasons.push(`matricule introuvable : ${matricule}`);
      if (reasons.length > 0 || !student || amount === null || !paymentDate || !translated) {
        errors.push({ rowNumber: row.rowNumber, reason: reasons.join(' ; ') });
        continue;
      }
      const refusal = await importRowRefusal({
        finance, schoolYearId: activeYear.id, studentId: student.id, amount, reference,
        seenReferences, pendingByStudent,
      });
      if (refusal) {
        errors.push({ rowNumber: row.rowNumber, reason: refusal });
        continue;
      }
      seenReferences.add(normalizeReference(reference));
      pendingByStudent.set(student.id, (pendingByStudent.get(student.id) ?? 0) + amount);
      validRows.push({
        rowNumber: row.rowNumber,
        studentId: student.id,
        matricule: student.matricule,
        studentName: student.student_name,
        className: student.class_name,
        amount,
        paymentDate,
        reference,
        method: translated as PaymentMethod,
      });
    }
    return { schoolYearId: activeYear.id, validRows, errors, totalRows: workbook.rows.length };
  }

  async confirm(fileBuffer: Buffer, actorUserId: string) {
    const preview = await this.preview(fileBuffer);
    const errors = [...preview.errors];
    let createdCount = 0;
    await this.repository.db.transaction(async (tx) => {
      const finance = new FinanceRepository(tx as FinanceDb);
      const touchedStudents = new Set<string>();
      // Les paiements insérés sont visibles dans la transaction : le reste dû et
      // les références déjà utilisées sont relus en base à chaque ligne.
      for (const row of preview.validRows) {
        if (!(await finance.hasConfirmedEnrollment(row.studentId, preview.schoolYearId))) {
          throw new PaymentImportError('Inscription confirmée requise pour chaque paiement', 409, 'CONFIRMED_ENROLLMENT_REQUIRED');
        }
        // Audit F-T7-18 : même verrou que la caisse, puis nouveau contrôle - la
        // prévisualisation a pu être faite avant un autre encaissement ou import.
        if (!touchedStudents.has(row.studentId)) {
          await finance.lockStudentYearPayments(row.studentId, preview.schoolYearId);
        }
        const refusal = await importRowRefusal({
          finance, schoolYearId: preview.schoolYearId, studentId: row.studentId, amount: row.amount,
          reference: row.reference, seenReferences: new Set(), pendingByStudent: new Map(),
        });
        if (refusal) {
          errors.push({ rowNumber: row.rowNumber, reason: refusal });
          continue;
        }
        await finance.insertPayment({
          studentId: row.studentId,
          schoolYearId: preview.schoolYearId,
          amount: row.amount,
          method: row.method,
          source: 'bulk_import',
          confirmedByUserId: actorUserId,
          providerReference: row.reference,
          receiptNumber: await finance.nextReceiptNumber(),
          paymentDate: row.paymentDate,
        });
        touchedStudents.add(row.studentId);
        createdCount += 1;
      }
      // F2-U2-06 : un seul recalcul de l'année en fin d'import (un passage SQL + un rafraîchissement des
      // totaux) au lieu d'un recalcul complet par élève importé (42 s pour 200 lignes à 3 000 élèves).
      if (touchedStudents.size > 0) {
        await new FinancialCacheService(new FinancialCacheRepository(tx as FinanceDb)).recalcAll(preview.schoolYearId);
      }
    });
    errors.sort((left, right) => left.rowNumber - right.rowNumber);
    return { createdCount, errors, totalRows: preview.totalRows };
  }

  private async parse(fileBuffer: Buffer) {
    try {
      return await parseMappingWorkbook(fileBuffer);
    } catch (error) {
      if (error instanceof PaymentImportError) throw error;
      if (error instanceof WorkbookLimitError) throw new PaymentImportError(error.message, error.statusCode, error.code);
      const code = error instanceof Error ? error.message : 'IMPORT_FILE_INVALID';
      throw new PaymentImportError('Le fichier Excel est vide ou illisible', 400, code);
    }
  }
}

export const buildPaymentImportService = (db: FinanceDb): PaymentImportService =>
  new PaymentImportService(new PaymentImportRepository(db));
