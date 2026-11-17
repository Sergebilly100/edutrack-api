import type { DocumentBranding } from '../builder.js';
import { formatHours, teacherTypeLabel } from '../format.js';
import {
  KitDocument,
  drawDataTable,
  drawDocumentHeader,
  drawSummaryStrip,
  formatDateRange,
  type TableColumn,
} from '../kit/index.js';

/**
 * Ligne de statistique de présence d'un professeur (forme structurelle issue de
 * `teacherStatsService.getStats`, pas d'import croisé de module).
 */
export type TeacherAttendanceRow = {
  teacherName: string;
  teacherType: string;
  attendanceRate: number;
  presentCount: number;
  totalScheduled: number;
  hoursDone: number;
  hoursScheduled: number;
  lateCount: number;
  roomMismatchCount: number;
  rollcallMissingCount: number;
};

export type TeacherAttendancePayload = {
  /** Bornes de période au format ISO date (YYYY-MM-DD). */
  from: string;
  to: string;
  rows: TeacherAttendanceRow[];
};

const COLUMNS: TableColumn[] = [
  { key: 'teacher', header: 'Professeur', weight: 3 },
  { key: 'type', header: 'Type', nowrap: true },
  { key: 'rate', header: 'Taux', align: 'right', nowrap: true },
  { key: 'present', header: 'Présences', align: 'right', nowrap: true },
  { key: 'hours', header: 'Heures', align: 'right', nowrap: true },
  { key: 'late', header: 'Retards', align: 'right', nowrap: true },
  { key: 'anomalies', header: 'Anomalies', align: 'right', nowrap: true },
];

/** Taux sous lequel la ligne est mise en gras (cas à signaler, sans couleur). */
const LOW_RATE = 50;

type Logger = { warn: (msg: string, meta?: Record<string, unknown>) => void };

/**
 * Bilan de présence des professeurs sur une période : bande de synthèse (taux moyen en avant) +
 * détail par professeur. Les taux faibles et les anomalies sont en gras. Politique du visa `none`.
 */
export const renderTeacherAttendanceReport = async (
  branding: DocumentBranding,
  payload: TeacherAttendancePayload,
  options: { issuedAt?: Date; logger?: Logger } = {}
): Promise<Uint8Array> => {
  const doc = await KitDocument.create({ branding, type: 'teacher-attendance', issuedAt: options.issuedAt, logger: options.logger });

  const totalTeachers = payload.rows.length;
  const avgRate = totalTeachers > 0 ? payload.rows.reduce((sum, row) => sum + row.attendanceRate, 0) / totalTeachers : 0;
  const totalLate = payload.rows.reduce((sum, row) => sum + row.lateCount, 0);
  const totalAnomalies = payload.rows.reduce((sum, row) => sum + row.roomMismatchCount + row.rollcallMissingCount, 0);

  drawDocumentHeader(doc, { title: formatDateRange(payload.from, payload.to), subtitle: null });
  drawSummaryStrip(doc, [
    { label: 'Professeurs', value: String(totalTeachers) },
    { label: 'Taux moyen', value: `${avgRate.toFixed(1).replace('.', ',')} %`, strong: true },
    { label: 'Retards', value: String(totalLate) },
    { label: 'Anomalies', value: String(totalAnomalies) },
  ]);

  if (payload.rows.length === 0) {
    doc.note('Aucune donnée de présence sur cette période.', { size: 10 });
  } else {
    doc.sectionTitle('Détail par professeur');
    await drawDataTable(doc, {
      columns: COLUMNS,
      bodySize: 9,
      items: payload.rows.map((row) => {
        const anomalies = row.roomMismatchCount + row.rollcallMissingCount;
        return {
          kind: 'row' as const,
          cells: {
            teacher: { text: row.teacherName, bold: true },
            type: teacherTypeLabel(row.teacherType),
            rate: { text: `${Math.round(row.attendanceRate)} %`, bold: row.attendanceRate < LOW_RATE },
            present: `${row.presentCount}/${row.totalScheduled}`,
            hours: `${formatHours(row.hoursDone)} / ${formatHours(row.hoursScheduled)}`,
            late: String(row.lateCount),
            anomalies: { text: anomalies > 0 ? String(anomalies) : 'OK', bold: anomalies > 0 },
          },
        };
      }),
    });
  }
  return doc.save();
};
