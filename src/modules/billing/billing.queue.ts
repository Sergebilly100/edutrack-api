import { buildTenantStorageKey, STORAGE_FOLDERS } from '../../shared/storage/storage-keys.js';
import { createWriteStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { ZipArchive } from 'archiver';
import { Queue, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';

import { logger as appLogger } from '../../shared/observability/logger.js';
import {
  fetchSchoolBranding,
  fetchSchoolPhone,
  loadChiefSealsForDocument,
  loadSchoolSealsForBulletin,
  renderPaymentHistory,
  renderReportCard,
  renderRevenueReport,
  renderSchoolSalaryBilan,
  renderStudentAbsencesReport,
  renderTeacherAttendanceReport,
  renderTeacherHoursReport,
  renderTeacherMultiPeriodBilan,
  renderTeacherSalaryBilan,
  renderTuitionReceipt,
  renderCashJournal,
  type DocumentBranding,
  type TeacherSalaryDetails,
} from '../../shared/pdf/index.js';
import { withTenantSchema } from '../../shared/database/db.js';
import { isR2Configured, uploadBuffer } from '../../shared/storage/r2.js';
import { buildAttendanceService } from '../attendance/attendance.service.js';
import { buildStudentsService } from '../students/students.service.js';
import { SubscriptionsRepository } from '../subscriptions/subscriptions.repository.js';
import { SubscriptionsService } from '../subscriptions/subscriptions.service.js';
import { buildTeachersService } from '../teachers/teachers.service.js';
import { buildFinanceService } from '../finance/finance.service.js';

import { buildBillingService } from './billing.service.js';
import { buildReportCardsService } from '../report-cards/report-cards.service.js';
import { workerRunOptions } from '../../shared/queue/process-role.js';

/** Journal des incidents d'images PDF : identifiants techniques uniquement, jamais de donnée personnelle. */
const pdfLogger = { warn: (msg: string, meta?: Record<string, unknown>) => appLogger.warn({ ...meta }, msg) };

export const BILLING_PDF_QUEUE_NAME = 'pdf-exports';

// Configurable via variable d'environnement (fallback: /tmp pour dev local)
// En production Railway, utiliser un volume persistant ou un stockage cloud (R2/S3)
export const BILLING_EXPORT_DIR = process.env.BILLING_EXPORT_DIR ?? '/tmp/edutrack-exports';

const toSafeFilePart = (value: string): string => value.replace(/[^a-zA-Z0-9_-]+/g, '_');

const toMonthDateUtc = (month: string): Date => {
  const [yearRaw, monthRaw] = month.split('-');
  const year = Number(yearRaw);
  const monthValue = Number(monthRaw);

  if (!Number.isInteger(year) || !Number.isInteger(monthValue) || monthValue < 1 || monthValue > 12) {
    throw new Error(`Invalid month value: ${month}`);
  }

  return new Date(Date.UTC(year, monthValue - 1, 1));
};

const iterateMonths = (periodFrom: string, periodTo: string): string[] => {
  const start = toMonthDateUtc(periodFrom);
  const end = toMonthDateUtc(periodTo);
  const months: string[] = [];
  const cursor = new Date(start);

  while (cursor <= end) {
    const year = cursor.getUTCFullYear();
    const month = String(cursor.getUTCMonth() + 1).padStart(2, '0');
    months.push(`${year}-${month}`);
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }

  return months;
};

type TeacherExportPayload = Awaited<ReturnType<ReturnType<typeof buildBillingService>['getExportTeacherPayload']>>;

/**
 * Adapte le payload du service billing à la forme attendue par le template PDF.
 * Garde le module billing et le toolkit PDF découplés (pas d'import croisé de types).
 */
const toTeacherDetails = (payload: TeacherExportPayload): TeacherSalaryDetails => ({
  month: payload.month,
  teacher: {
    id: payload.teacher.id,
    name: payload.teacher.name,
    type: payload.teacher.type,
    hourlyRate: payload.teacher.hourlyRate,
    monthlySalary: payload.teacher.monthlySalary,
  },
  summary: {
    hoursPlanned: payload.summary.hoursPlanned,
    hoursDone: payload.summary.hoursDone,
    totalFcfa: payload.summary.totalFcfa,
    status: payload.summary.status,
    absenceHours: payload.summary.absenceHours,
    amountAlreadyPaid: payload.summary.amountAlreadyPaid,
    amountRemainingToPayNow: payload.summary.amountRemainingToPayNow,
  },
  payment: {
    paidAt: payload.payment.paidAt,
    paidByName: payload.payment.paidByName,
    notes: payload.payment.notes,
  },
  rows: payload.rows.map((row) => ({
    date: row.date,
    slotLabel: row.slotLabel,
    subject: row.subject,
    className: row.className,
    attendanceStatus: row.attendanceStatus,
    lateMinutes: row.lateMinutes,
    hoursDone: row.hoursDone,
  })),
});

type ExportArtifact = {
  filePath: string;
  fileName: string;
  generatedAt: string;
  r2Key?: string;
};

// Les exports vivent dans le dossier de l'école (<école>/exports-facturation/) : aucun mélange entre écoles.
const buildR2Key = (schemaName: string, fileName: string): string =>
  buildTenantStorageKey(schemaName, STORAGE_FOLDERS.billingExports, fileName);

const persistPdf = async (schemaName: string, bytes: Uint8Array, fileName: string): Promise<ExportArtifact> => {
  const generatedAt = new Date().toISOString();

  if (isR2Configured()) {
    const r2Key = buildR2Key(schemaName, fileName);
    await uploadBuffer(r2Key, Buffer.from(bytes), 'application/pdf');
    // filePath kept empty-ish for the legacy return type; the download endpoint
    // checks r2Key first and only falls back to filePath when R2 is off.
    return { filePath: '', fileName, generatedAt, r2Key };
  }

  await mkdir(BILLING_EXPORT_DIR, { recursive: true });
  const filePath = path.join(BILLING_EXPORT_DIR, fileName);
  await writeFile(filePath, bytes);
  return { filePath, fileName, generatedAt };
};

export const writeZipArchive = async (params: {
  schemaName: string;
  fileName: string;
  entries: Array<{ fileName: string; bytes: Uint8Array }>;
}): Promise<ExportArtifact> => {
  const generatedAt = new Date().toISOString();

  if (isR2Configured()) {
    // Build the archive in-memory then upload - avoids needing disk space at all.
    const archiveBuffer = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const archive = new ZipArchive({ zlib: { level: 9 } });
      archive.on('data', (chunk: Buffer) => chunks.push(chunk));
      archive.on('end', () => resolve(Buffer.concat(chunks)));
      archive.on('error', (error: Error) => reject(error));

      for (const entry of params.entries) {
        archive.append(Buffer.from(entry.bytes), { name: entry.fileName });
      }
      void archive.finalize();
    });

    const r2Key = buildR2Key(params.schemaName, params.fileName);
    await uploadBuffer(r2Key, archiveBuffer, 'application/zip');
    return { filePath: '', fileName: params.fileName, generatedAt, r2Key };
  }

  await mkdir(BILLING_EXPORT_DIR, { recursive: true });
  const filePath = path.join(BILLING_EXPORT_DIR, params.fileName);

  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(filePath);
    const archive = new ZipArchive({ zlib: { level: 9 } });

    output.on('close', () => resolve());
    output.on('error', (error: Error) => reject(error));
    archive.on('error', (error: Error) => reject(error));
    archive.pipe(output);

    for (const entry of params.entries) {
      archive.append(Buffer.from(entry.bytes), { name: entry.fileName });
    }

    void archive.finalize();
  });

  return { filePath, fileName: params.fileName, generatedAt };
};

export type BillingPdfJobData =
  | {
      type: 'salary-export-teacher';
      schemaName: string;
      month: string;
      teacherId: string;
      /** Option d'export « Ajouter le visa du chef de l'établissement ». */
      includeChiefBox?: boolean;
    }
  | {
      type: 'salary-export-school';
      schemaName: string;
      month: string;
      includeChiefBox?: boolean;
    }
  | {
      type: 'salary-export-bulk';
      schemaName: string;
      periodFrom: string;
      periodTo: string;
      teacherId: string | null;
      includeChiefBox?: boolean;
    }
  | {
      type: 'salary-export-payment-history';
      schemaName: string;
      teacherId: string;
      periodFrom: string;
      periodTo: string;
    }
  | {
      type: 'attendance-hours-export';
      schemaName: string;
      teacherId: string;
      teacherName: string;
      from: string;
      to: string;
    }
  | {
      type: 'student-absences-export';
      schemaName: string;
      studentLabel: string;
      classId: string | undefined;
      levelId: string | undefined;
      subject: string | undefined;
      from: string;
      to: string;
      minAbsences: number;
      smsStatus: 'sent' | 'not_sent' | 'failed' | undefined;
    }
  | {
      type: 'teacher-attendance-export';
      schemaName: string;
      from: string;
      to: string;
      statusFilter: 'absent' | 'room_mismatch' | 'rollcall_missing' | 'late' | undefined;
      teacherId: string | undefined;
      subject: string | undefined;
      classId: string | undefined;
    }
  | {
      type: 'revenue-export';
      schemaName: string;
      periodFrom: string;
      periodTo: string;
      /** Option d'export « Ajouter le visa du chef de l'établissement ». */
      includeChiefBox?: boolean;
    }
  | {
      type: 'tuition-receipt';
      schemaName: string;
      paymentId: string;
      parentId?: string;
    }
  | {
      type: 'report-card';
      schemaName: string;
      reportCardId: string;
      parentId?: string;
    }
  | {
      type: 'cash-journal';
      schemaName: string;
      schoolYearId?: string;
      from?: string;
      to?: string;
      classId?: string;
      method?: 'cash' | 'mobile_money' | 'bank_transfer';
      status?: 'confirmed' | 'cancelled';
      includeCancelled?: boolean;
      /** Utilisateur qui exporte (« Édité par »). */
      requestedByUserId?: string;
      /** Option d'export « Ajouter le visa du chef de l'établissement ». */
      includeChiefBox?: boolean;
    };

export type BillingPdfJobResult = {
  filePath: string;
  fileName: string;
  generatedAt: string;
  fileType: 'pdf' | 'zip';
  /** Present when R2 is configured. When set, the download endpoint
   *  redirects to a presigned URL instead of streaming from disk. */
  r2Key?: string;
};

export const processBillingPdfJob = async (
  job: Job<BillingPdfJobData>
): Promise<BillingPdfJobResult> => {
  // Logger contextualisé pour le job courant
  const logger = {
    warn: (msg: string, meta?: Record<string, unknown>) => {
      appLogger.warn({ jobId: job.id, ...(meta ?? {}) }, msg);
    },
  };

  const branding: DocumentBranding = await fetchSchoolBranding(job.data.schemaName, logger);

  return withTenantSchema(job.data.schemaName, async (tenantDb) => {
    const service = buildBillingService(tenantDb);
    // Téléphone de l'école (celui du directeur) pour l'en-tête des bilans de salaire ; omis s'il est absent.
    const withPhone = async (): Promise<DocumentBranding> => ({ ...branding, schoolPhone: await fetchSchoolPhone(tenantDb, pdfLogger) });

    if (job.data.type === 'salary-export-teacher') {
      const payload = await service.getExportTeacherPayload(job.data.teacherId, job.data.month);
      const fileName = `bilan_salaire_${toSafeFilePart(payload.teacher.name)}_${toSafeFilePart(job.data.month)}.pdf`;
      const seals = await loadChiefSealsForDocument('salary-teacher', job.data.includeChiefBox, job.data.schemaName, pdfLogger);
      const bytes = await renderTeacherSalaryBilan(await withPhone(), toTeacherDetails(payload), { seals, includeChiefBox: job.data.includeChiefBox, logger: pdfLogger });
      const result = await persistPdf(job.data.schemaName, bytes, fileName);
      return { ...result, fileType: 'pdf' };
    }

    if (job.data.type === 'salary-export-school') {
      const summary = await service.getExportSchoolPayload(job.data.month);
      const fileName = `bilan_salaires_ecole_${toSafeFilePart(job.data.month)}.pdf`;
      const seals = await loadChiefSealsForDocument('salary-school', job.data.includeChiefBox, job.data.schemaName, pdfLogger);
      const bytes = await renderSchoolSalaryBilan(await withPhone(), summary, { seals, includeChiefBox: job.data.includeChiefBox, logger: pdfLogger });
      const result = await persistPdf(job.data.schemaName, bytes, fileName);
      return { ...result, fileType: 'pdf' };
    }

    if (job.data.type === 'salary-export-payment-history') {
      const { teacherId, periodFrom, periodTo } = job.data;
      const history = await service.getTeacherPaymentHistory(teacherId, 2000, 0);
      const items = history.items.filter(
        (item) => item.month >= periodFrom && item.month <= periodTo
      );
      const coverageSafe = `${toSafeFilePart(periodFrom)}_${toSafeFilePart(periodTo)}`;
      const fileName = `historique_paiements_${toSafeFilePart(history.teacher.name)}_${coverageSafe}.pdf`;
      const bytes = await renderPaymentHistory(await withPhone(), {
        teacher: { name: history.teacher.name, type: history.teacher.type },
        periodFrom,
        periodTo,
        items: items.map((item) => ({
          month: item.month,
          amountFcfa: item.amountFcfa,
          hoursPaid: item.hoursPaid,
          status: item.status,
          paidAt: item.paidAt,
          paidByName: item.paidByName,
          notes: item.notes,
        })),
      });
      const result = await persistPdf(job.data.schemaName, bytes, fileName);
      return { ...result, fileType: 'pdf' };
    }

    if (job.data.type === 'attendance-hours-export') {
      const { teacherId, teacherName, from, to } = job.data;
      const rows = await buildAttendanceService(tenantDb).exportTeacherHistory({
        teacherId,
        from,
        to,
      });
      const resolvedName = rows[0]?.teacher_name ?? teacherName;
      const fileName = `bilan_heures_${toSafeFilePart(resolvedName)}_${toSafeFilePart(from)}_${toSafeFilePart(to)}.pdf`;
      const bytes = await renderTeacherHoursReport(await withPhone(), {
        teacher: { name: resolvedName },
        periodFrom: from,
        periodTo: to,
        rows: rows.map((row) => ({
          date: row.date,
          subject: row.subject,
          className: row.class_name,
          roomName: row.room_name,
          startTime: row.start_time,
          endTime: row.end_time,
          attendanceStatus: row.attendance_status,
          lateMinutes: row.late_minutes,
          rollcallDone: row.student_rollcall_done,
          studentPresentCount: row.student_present_count,
          studentAbsentCount: row.student_absent_count,
          studentTotalCount: row.student_total_count,
        })),
      });
      const result = await persistPdf(job.data.schemaName, bytes, fileName);
      return { ...result, fileType: 'pdf' };
    }

    if (job.data.type === 'student-absences-export') {
      const { studentLabel, classId, levelId, subject, from, to, minAbsences, smsStatus } = job.data;
      const studentsService = buildStudentsService(tenantDb);
      const rows = await studentsService.getAbsenceStats({
        from,
        to,
        min_absences: minAbsences,
        ...(classId !== undefined ? { class_id: classId } : {}),
        ...(levelId !== undefined ? { level_id: levelId } : {}),
        ...(subject !== undefined ? { subject } : {}),
        ...(smsStatus !== undefined ? { sms_status: smsStatus } : {}),
      });
      const fileName = `bilan_absences_eleves_${toSafeFilePart(from)}_${toSafeFilePart(to)}.pdf`;
      const bytes = await renderStudentAbsencesReport(await withPhone(), {
        studentLabel,
        levelName: levelId ? (await studentsService.getLevelName(levelId)) ?? 'inconnu' : undefined,
        from,
        to,
        rows: rows.map((row) => ({
          studentName: row.studentName,
          className: row.className,
          absenceCount: row.absenceCount,
          absenceRate: row.absenceRate,
          parentPhone: row.parentPhone,
          parentPhone2: row.parentPhone2,
          studentMatricule: row.studentMatricule,
          smsSummary: row.smsSummary,
        })),
      });
      const result = await persistPdf(job.data.schemaName, bytes, fileName);
      return { ...result, fileType: 'pdf' };
    }

    if (job.data.type === 'teacher-attendance-export') {
      const { from, to, statusFilter, teacherId, subject, classId } = job.data;
      const rows = await buildTeachersService(tenantDb).getAttendanceStats({
        from,
        to,
        ...(subject !== undefined ? { subject } : {}),
        ...(classId !== undefined ? { class_id: classId } : {}),
        ...(teacherId !== undefined ? { teacher_id: teacherId } : {}),
        ...(statusFilter !== undefined ? { status_filter: statusFilter } : {}),
      });
      const fileName = `bilan_presence_profs_${toSafeFilePart(from)}_${toSafeFilePart(to)}.pdf`;
      const bytes = await renderTeacherAttendanceReport(await withPhone(), {
        from,
        to,
        rows: rows.map((row) => ({
          teacherName: row.teacher_name,
          teacherType: row.teacher_type,
          attendanceRate: row.attendance_rate,
          presentCount: row.present_count,
          totalScheduled: row.total_scheduled,
          hoursDone: row.hours_done,
          hoursScheduled: row.hours_scheduled,
          lateCount: row.late_count,
          roomMismatchCount: row.room_mismatch_count,
          rollcallMissingCount: row.rollcall_missing_count,
        })),
      });
      const result = await persistPdf(job.data.schemaName, bytes, fileName);
      return { ...result, fileType: 'pdf' };
    }

    if (job.data.type === 'revenue-export') {
      const { schemaName, periodFrom, periodTo } = job.data;
      // revenueHistory renvoie les N derniers mois ; on borne ensuite sur la
      // période demandée. 36 = plafond accepté par le schéma de l'historique.
      const subscriptionsService = new SubscriptionsService(
        new SubscriptionsRepository(tenantDb)
      );
      const history = await subscriptionsService.revenueHistory(schemaName, 36);
      const filtered = history.filter(
        (item) => item.month >= periodFrom && item.month <= periodTo
      );
      const fileName = `bilan_reversements_${toSafeFilePart(periodFrom)}_${toSafeFilePart(periodTo)}.pdf`;
      const schoolYearLabel = await subscriptionsService.schoolYearLabelForPeriod(periodFrom, periodTo);
      // Cachet et signature : lus uniquement si l'option d'export le demande (politique `optional-off`).
      const seals = await loadChiefSealsForDocument('revenue-report', job.data.includeChiefBox, schemaName, pdfLogger);
      const schoolPhone = await fetchSchoolPhone(tenantDb, pdfLogger);
      const bytes = await renderRevenueReport({ ...branding, schoolPhone }, {
        periodFrom,
        periodTo,
        schoolYearLabel,
        rows: filtered.map((item) => ({
          month: item.month,
          subscriptionsNewThisMonth: item.subscriptions_new_this_month,
          subscriptionsActiveCount: item.subscriptions_active_count,
          totalCollectedFcfa: item.total_collected_fcfa,
          commissionDueFcfa: item.commission_due_fcfa,
          commissionPaidFcfa: item.commission_paid_fcfa,
          commissionRemainingFcfa: item.commission_remaining_fcfa,
          paymentStatus: item.payment_status,
        })),
      }, { seals, includeChiefBox: job.data.includeChiefBox, logger: pdfLogger });
      const result = await persistPdf(job.data.schemaName, bytes, fileName);
      return { ...result, fileType: 'pdf' };
    }

    if (job.data.type === 'tuition-receipt') {
      const payload = await buildFinanceService(tenantDb).getReceiptPayload(job.data.paymentId);
      const fileName = `recu_${toSafeFilePart(payload.receiptNumber)}.pdf`;
      // Téléphone de l'école (celui du directeur, comme le bulletin) pour l'en-tête ; omis s'il est absent.
      const schoolPhone = await fetchSchoolPhone(tenantDb, pdfLogger);
      const bytes = await renderTuitionReceipt({ ...branding, schoolPhone }, payload, { logger: pdfLogger });
      const result = await persistPdf(job.data.schemaName, bytes, fileName);
      return { ...result, fileType: 'pdf' };
    }

    if (job.data.type === 'report-card') {
      // Cachet et signature : images de paramétrage école, réservées aux
      // bulletins - les reçus ne les utilisent jamais.
      const seals = await loadSchoolSealsForBulletin(job.data.schemaName, pdfLogger);
      const payload = await buildReportCardsService(tenantDb).getPdfPayload(job.data.reportCardId);
      const fileName = `bulletin_${toSafeFilePart(job.data.reportCardId)}.pdf`;
      const bytes = await renderReportCard(branding, payload, seals, { logger: pdfLogger });
      const result = await persistPdf(job.data.schemaName, bytes, fileName);
      return { ...result, fileType: 'pdf' };
    }

    if (job.data.type === 'cash-journal') {
      const journal = await buildFinanceService(tenantDb).getCashJournalPdfPayload({
        schoolYearId: job.data.schoolYearId,
        from: job.data.from,
        to: job.data.to,
        classId: job.data.classId,
        method: job.data.method,
        status: job.data.status,
        includeCancelled: job.data.includeCancelled === true,
      }, job.data.requestedByUserId);
      const fileName = `journal_caisse_${toSafeFilePart(job.data.from ?? 'debut')}_${toSafeFilePart(job.data.to ?? 'jour')}.pdf`;
      // Cachet et signature : lus uniquement si l'option d'export le demande (politique `optional-off`).
      const seals = await loadChiefSealsForDocument('cash-journal', job.data.includeChiefBox, job.data.schemaName, pdfLogger);
      const schoolPhone = await fetchSchoolPhone(tenantDb, pdfLogger);
      const bytes = await renderCashJournal({ ...branding, schoolPhone }, {
        from: job.data.from,
        to: job.data.to,
        schoolYearLabel: journal.schoolYearLabel,
        filters: {
          className: journal.className,
          method: job.data.method,
          status: job.data.status,
          editorName: journal.editorName,
        },
        totals: journal.totals,
        cancelled: { visible: job.data.includeCancelled === true, ...journal.cancelled },
        entries: journal.entries.map((entry) => ({
          paymentDate: entry.paymentDate,
          studentName: entry.studentName,
          studentMatricule: entry.studentMatricule,
          studentDeleted: entry.studentDeleted,
          className: entry.className,
          amount: entry.amount,
          method: entry.method,
          reference: entry.providerReference ?? entry.schoolReceiptReference,
          receiptNumber: entry.receiptNumber,
          status: entry.status,
          cancelledBy: entry.cancelledBy,
          cancelledAt: entry.cancelledAt,
          cancellationReason: entry.cancellationReason,
        })),
      }, { seals, includeChiefBox: job.data.includeChiefBox, logger: pdfLogger });
      const result = await persistPdf(job.data.schemaName, bytes, fileName);
      return { ...result, fileType: 'pdf' };
    }

    // salary-export-bulk : un prof (multi-période, un seul PDF) ou tous (zip).
    // Image cachet-signature lue une seule fois, et seulement si l'option d'export le demande.
    const bulkBranding = await withPhone();
    const bulkSeals = await loadChiefSealsForDocument('salary-teacher', job.data.includeChiefBox, job.data.schemaName, pdfLogger);
    const bulkOptions = { seals: bulkSeals, includeChiefBox: job.data.includeChiefBox, logger: pdfLogger };
    const months = iterateMonths(job.data.periodFrom, job.data.periodTo);
    const rangeSafe = `${toSafeFilePart(job.data.periodFrom)}_${toSafeFilePart(job.data.periodTo)}`;

    if (job.data.teacherId) {
      const monthly: TeacherSalaryDetails[] = [];
      let teacherName = 'professeur';
      for (const month of months) {
        const payload = await service.getExportTeacherPayload(job.data.teacherId, month);
        teacherName = payload.teacher.name;
        monthly.push(toTeacherDetails(payload));
      }

      const fileName = `bilan_salaire_${toSafeFilePart(teacherName)}_${rangeSafe}.pdf`;
      const bytes = await renderTeacherMultiPeriodBilan(
        bulkBranding,
        job.data.periodFrom,
        job.data.periodTo,
        monthly,
        bulkOptions
      );
      const result = await persistPdf(job.data.schemaName, bytes, fileName);
      return { ...result, fileType: 'pdf' };
    }

    // Tous les profs : un PDF multi-période par prof, archivés en zip.
    const teachers = new Map<string, { name: string }>();
    for (const month of months) {
      const summary = await service.getExportSchoolPayload(month);
      for (const item of summary.items) {
        teachers.set(item.teacherId, { name: item.teacherName });
      }
    }

    const entries: Array<{ fileName: string; bytes: Uint8Array }> = [];
    for (const [teacherId, teacher] of teachers.entries()) {
      const monthly: TeacherSalaryDetails[] = [];
      for (const month of months) {
        const payload = await service.getExportTeacherPayload(teacherId, month);
        monthly.push(toTeacherDetails(payload));
      }
      const entryFileName = `bilan_salaire_${toSafeFilePart(teacher.name)}_${rangeSafe}.pdf`;
      const bytes = await renderTeacherMultiPeriodBilan(
        bulkBranding,
        job.data.periodFrom,
        job.data.periodTo,
        monthly,
        bulkOptions
      );
      entries.push({ fileName: entryFileName, bytes });
    }

    const zipFileName = `bilans_salaires_${rangeSafe}.zip`;
    const zipResult = await writeZipArchive({ schemaName: job.data.schemaName, fileName: zipFileName, entries });
    return { ...zipResult, fileType: 'zip' };
  });
};

/**
 * Audit F-T3-12 : un PDF demandé par l'utilisateur est retenté (erreur passagère de base, de
 * stockage ou de mémoire) au lieu d'échouer au premier essai. Un nouvel essai régénère le
 * fichier ; le client suit le même job (état « en attente » entre deux essais).
 */
export const BILLING_PDF_JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential' as const, delay: 5_000 },
};

export const createBillingPdfQueue = (connection: Redis): Queue<BillingPdfJobData> =>
  new Queue<BillingPdfJobData>(BILLING_PDF_QUEUE_NAME, {
    connection,
    defaultJobOptions: BILLING_PDF_JOB_OPTIONS,
  });

export const createBillingPdfWorker = (
  connection: Redis
): Worker<BillingPdfJobData, BillingPdfJobResult> =>
  new Worker<BillingPdfJobData, BillingPdfJobResult>(
    BILLING_PDF_QUEUE_NAME,
    async (job) => processBillingPdfJob(job),
    {
      connection,
      concurrency: Number(process.env.BILLING_WORKER_CONCURRENCY ?? 2),
      ...workerRunOptions,
    }
  );

/**
 * Handle minimal de la queue PDF, injecté dans les controllers qui poussent des
 * jobs d'export. Permet d'injecter une fausse queue en test (cf. billing.controller).
 */
export type PdfExportQueueHandle = {
  add: (
    name: string,
    data: BillingPdfJobData,
    options?: { removeOnComplete?: number; removeOnFail?: number }
  ) => Promise<{ id?: string | number }>;
};
