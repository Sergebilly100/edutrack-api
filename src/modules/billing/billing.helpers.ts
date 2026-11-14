import { z } from 'zod';
import type { PermissionKey } from '../../shared/types/index.js';
import type { BillingPdfJobData } from './billing.queue.js';

export const canReadReportCardJob = (
  job: { schemaName: string; parentId?: string },
  viewer: { schemaName?: string; role?: string; userId?: string; permissions?: ReadonlySet<PermissionKey> }
): boolean => {
  if (job.schemaName !== viewer.schemaName) return false;
  if (viewer.role === 'parent') return Boolean(job.parentId && job.parentId === viewer.userId);
  return viewer.permissions?.has('report_cards.view') === true || viewer.permissions?.has('enrollments.view') === true;
};

type PdfJobViewer = {
  schemaName?: string;
  role?: string;
  userId?: string;
  permissions?: ReadonlySet<PermissionKey>;
};

const SALARY_EXPORT_JOB_TYPES = new Set<string>([
  'salary-export-teacher',
  'salary-export-school',
  'salary-export-bulk',
  'salary-export-payment-history',
]);

const ATTENDANCE_EXPORT_JOB_TYPES = new Set<string>([
  'student-absences-export',
  'teacher-attendance-export',
]);

/**
 * Lecture d'un job PDF (état, résultat). Audit F-T1-11 : l'école du job est comparée EN PREMIER,
 * pour tous les jobs, y compris l'ancien format sans `type` (avant : seule la permission
 * `salary.export` était vérifiée, quelle que soit l'école). Un job sans école est refusé.
 */
export const canReadPdfJob = (
  data: (Partial<BillingPdfJobData> & { schemaName?: string; parentId?: string }) | undefined,
  viewer: PdfJobViewer
): boolean => {
  if (!data?.schemaName || data.schemaName !== viewer.schemaName) return false;
  const has = (permission: PermissionKey) => viewer.permissions?.has(permission) === true;
  const jobType = data.type as string | undefined;

  if (!jobType) return has('salary.export');
  if (SALARY_EXPORT_JOB_TYPES.has(jobType)) return has('salary.export');
  if (ATTENDANCE_EXPORT_JOB_TYPES.has(jobType)) return has('attendance.view') || has('teachers.attendance.view');
  if (jobType === 'report-card') {
    return canReadReportCardJob({ schemaName: data.schemaName, parentId: data.parentId }, viewer);
  }
  if (jobType === 'attendance-hours-export') return viewer.role === 'director';
  if (jobType === 'revenue-export') return has('subscriptions.revenue');
  if (jobType === 'tuition-receipt') {
    if (viewer.role === 'parent') return data.parentId === viewer.userId;
    return has('payments.view');
  }
  if (jobType === 'cash-journal') return has('payments.view');
  return false;
};

/**
 * Helpers métier pour le module billing.
 * Extrait du controller pour respecter AGENTS.md (pas de logique métier dans le controller).
 */

/**
 * Schema Zod pour valider la structure du résultat d'un job d'export PDF.
 */
export const jobResultSchema = z.object({
  filePath: z.string(),
  fileName: z.string(),
  generatedAt: z.string().optional(),
  fileType: z.enum(['pdf', 'zip']).optional(),
  // Present when the worker uploaded the export to R2. When set, the download
  // endpoint redirects to a presigned URL instead of streaming from disk.
  r2Key: z.string().optional(),
});

export type JobFileResult = z.infer<typeof jobResultSchema>;

/**
 * Résout et valide la structure du résultat d'un job.
 * Remplace le cast unsafe `as Record<string, unknown>` par une validation Zod.
 *
 * @param result - Résultat brut du job (type unknown)
 * @returns Résultat validé ou null si invalide
 */
export const resolveJobFileResult = (result: unknown): JobFileResult | null => {
  const parsed = jobResultSchema.safeParse(result);
  return parsed.success ? parsed.data : null;
};

/**
 * Mappe l'état BullMQ vers un statut métier simplifié.
 *
 * @param state - État BullMQ ('completed', 'active', 'failed', 'waiting', etc.)
 * @returns Statut métier
 */
export const mapJobStatus = (state: string): 'pending' | 'processing' | 'done' | 'failed' => {
  if (state === 'completed') {
    return 'done';
  }

  if (state === 'active') {
    return 'processing';
  }

  if (state === 'failed') {
    return 'failed';
  }

  return 'pending';
};
