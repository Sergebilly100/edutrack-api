import type { DocumentBranding } from '../builder.js';
import {
  KitDocument,
  display,
  drawDataTable,
  drawDocumentHeader,
  drawSummaryStrip,
  formatDateRange,
  type TableColumn,
} from '../kit/index.js';

/**
 * Ligne de statistique d'absence d'un élève (forme structurelle issue de
 * `studentsService.getAbsenceStats`, pas d'import croisé de module).
 */
export type StudentAbsenceRow = {
  studentName: string;
  className: string;
  absenceCount: number;
  absenceRate: number | null;
  parentPhone: string | null;
  parentPhone2: string | null;
  smsSummary: 'all_sent' | 'partial' | 'none' | string;
};

export type StudentAbsencesPayload = {
  /** Libellé de l'entité élève (« Élève » / « Apprenant »…) - multi-tenant. */
  studentLabel: string;
  levelName?: string | null;
  /** Bornes de période au format ISO date (YYYY-MM-DD). */
  from: string;
  to: string;
  rows: StudentAbsenceRow[];
};

const SMS_LABELS: Record<string, string> = {
  all_sent: 'Notifié',
  partial: 'Partiel',
  none: 'Non notifié',
};

const smsLabel = (summary: string): string => SMS_LABELS[summary] ?? 'Non notifié';

const formatPhone = (value: string | null): string => (value ? `+${value}` : '—');
const formatRate = (value: number | null): string => (value === null ? '—' : `${value.toFixed(1).replace('.', ',')} %`);

type Logger = { warn: (msg: string, meta?: Record<string, unknown>) => void };

/**
 * Bilan des absences élèves sur une période : bande de synthèse (total des absences en avant) + détail par
 * élève avec état de notification SMS (en texte ; « Non notifié » en gras). Politique du visa `none`.
 */
export const renderStudentAbsencesReport = async (
  branding: DocumentBranding,
  payload: StudentAbsencesPayload,
  options: { issuedAt?: Date; logger?: Logger } = {}
): Promise<Uint8Array> => {
  const doc = await KitDocument.create({ branding, type: 'student-absences', issuedAt: options.issuedAt, logger: options.logger });

  const totalStudents = payload.rows.length;
  const totalAbsences = payload.rows.reduce((sum, row) => sum + row.absenceCount, 0);
  const avgRate = totalStudents > 0 ? payload.rows.reduce((sum, row) => sum + (row.absenceRate ?? 0), 0) / totalStudents : 0;
  const notNotified = payload.rows.filter((row) => row.smsSummary === 'none').length;

  drawDocumentHeader(doc, {
    title: formatDateRange(payload.from, payload.to),
    subtitle: `${payload.studentLabel}s${payload.levelName ? ` · Niveau ${payload.levelName}` : ''}`,
  });
  drawSummaryStrip(doc, [
    { label: `${payload.studentLabel}s concernés`, value: String(totalStudents) },
    { label: 'Total absences', value: String(totalAbsences), strong: true },
    { label: 'Taux moyen', value: `${avgRate.toFixed(1).replace('.', ',')} %` },
    { label: 'Non notifiés', value: String(notNotified) },
  ]);

  if (payload.rows.length === 0) {
    doc.note('Aucune absence enregistrée sur cette période.', { size: 10 });
  } else {
    const columns: TableColumn[] = [
      { key: 'student', header: payload.studentLabel, weight: 3 },
      { key: 'absences', header: 'Absences', align: 'right', nowrap: true },
      { key: 'rate', header: 'Taux', align: 'right', nowrap: true },
      { key: 'phone1', header: 'Téléphone 1', nowrap: true },
      { key: 'phone2', header: 'Téléphone 2', nowrap: true },
      { key: 'sms', header: 'État SMS', nowrap: true },
    ];
    doc.sectionTitle(`Détail par ${payload.studentLabel.toLocaleLowerCase('fr-FR')}`);
    await drawDataTable(doc, {
      columns,
      bodySize: 9,
      items: payload.rows.map((row) => ({
        kind: 'row' as const,
        cells: {
          student: { text: row.studentName, sub: display(row.className), bold: true },
          absences: { text: String(row.absenceCount), bold: true },
          rate: formatRate(row.absenceRate),
          phone1: formatPhone(row.parentPhone),
          phone2: formatPhone(row.parentPhone2),
          sms: { text: smsLabel(row.smsSummary), bold: row.smsSummary === 'none' || !(row.smsSummary in SMS_LABELS) },
        },
      })),
    });
  }
  return doc.save();
};
