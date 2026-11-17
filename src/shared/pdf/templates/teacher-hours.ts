import type { DocumentBranding } from '../builder.js';
import { formatAttendanceStatus } from '../format.js';
import {
  KitDocument,
  display,
  drawContextBox,
  drawDataTable,
  drawDocumentHeader,
  drawSummaryStrip,
  formatDateRange,
  formatShortDate,
  type TableColumn,
} from '../kit/index.js';

/**
 * Détail d'une séance enseignée, tel que produit par
 * `attendanceService.exportTeacherHistory` (forme structurelle, pas d'import
 * croisé de module - cf. AGENTS.md).
 */
export type TeacherHoursRow = {
  date: string;
  subject: string;
  className: string;
  roomName: string;
  startTime: string;
  endTime: string;
  attendanceStatus: string | null;
  lateMinutes: number | null;
  rollcallDone: boolean;
  studentPresentCount: number;
  studentAbsentCount: number;
  studentTotalCount: number;
};

export type TeacherHoursPayload = {
  teacher: { name: string };
  periodFrom: string;
  periodTo: string;
  rows: TeacherHoursRow[];
};

const COLUMNS: TableColumn[] = [
  { key: 'date', header: 'Date', nowrap: true },
  { key: 'slot', header: 'Créneau', nowrap: true },
  { key: 'subject', header: 'Matière / Classe', weight: 3 },
  { key: 'room', header: 'Salle', weight: 1 },
  { key: 'status', header: 'Présence', nowrap: true },
  { key: 'rollcall', header: 'Appel élèves', align: 'right', nowrap: true },
];

const slotLabel = (start: string, end: string): string => {
  const trim = (value: string): string => (value ? value.slice(0, 5) : '—');
  return `${trim(start)} – ${trim(end)}`;
};

type Logger = { warn: (msg: string, meta?: Record<string, unknown>) => void };

/**
 * Bilan des heures d'un professeur sur une période : bande de synthèse (séances, présences, retards, taux
 * de présence en avant) + détail séance par séance. Politique du visa `none`.
 */
export const renderTeacherHoursReport = async (
  branding: DocumentBranding,
  payload: TeacherHoursPayload,
  options: { issuedAt?: Date; logger?: Logger } = {}
): Promise<Uint8Array> => {
  const doc = await KitDocument.create({ branding, type: 'teacher-hours', issuedAt: options.issuedAt, logger: options.logger });

  const totalSessions = payload.rows.length;
  const presentSessions = payload.rows.filter((row) => row.attendanceStatus === 'present' || row.attendanceStatus === 'late').length;
  const lateSessions = payload.rows.filter((row) => row.attendanceStatus === 'late').length;
  const presenceRate = totalSessions > 0 ? Math.round((presentSessions / totalSessions) * 100) : 0;

  drawDocumentHeader(doc, { title: formatDateRange(payload.periodFrom, payload.periodTo), subtitle: null });
  drawContextBox(doc, [[
    { label: 'Professeur', value: payload.teacher.name, large: true, weight: 2 },
    { label: 'Période', value: formatDateRange(payload.periodFrom, payload.periodTo), weight: 1 },
  ]]);
  drawSummaryStrip(doc, [
    { label: 'Séances', value: String(totalSessions) },
    { label: 'Présences', value: `${presentSessions} / ${totalSessions}` },
    { label: 'Retards', value: String(lateSessions) },
    { label: 'Taux de présence', value: `${presenceRate} %`, strong: true },
  ]);

  if (payload.rows.length === 0) {
    doc.note('Aucune séance enregistrée sur cette période.', { size: 10 });
  } else {
    doc.sectionTitle('Détail des séances');
    await drawDataTable(doc, {
      columns: COLUMNS,
      bodySize: 9,
      items: payload.rows.map((row) => ({
        kind: 'row' as const,
        cells: {
          date: formatShortDate(row.date),
          slot: slotLabel(row.startTime, row.endTime),
          subject: `${display(row.subject)} · ${display(row.className)}`,
          room: display(row.roomName),
          status: {
            text: row.attendanceStatus ? formatAttendanceStatus(row.attendanceStatus, row.lateMinutes) : 'Non pointé',
            bold: row.attendanceStatus === 'absent',
          },
          rollcall: row.rollcallDone ? `${row.studentPresentCount}/${row.studentTotalCount}` : 'Non fait',
        },
      })),
    });
  }
  return doc.save();
};
