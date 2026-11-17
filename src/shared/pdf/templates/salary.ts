import type { DocumentBranding } from '../builder.js';
import { formatAttendanceStatus, formatCompensation, formatHours, formatSalaryStatus, teacherTypeLabel } from '../format.js';
import {
  KitDocument,
  display,
  drawChiefBox,
  drawContextBox,
  drawDataTable,
  drawDocumentHeader,
  drawSummaryStrip,
  formatAmount,
  formatLongDate,
  formatMonthLong,
  formatMonthSpan,
  formatShortDate,
  type DocumentType,
  type TableColumn,
  type TableItem,
} from '../kit/index.js';
import type { BulletinSeals } from '../school-seal.js';

/**
 * Payloads issus de BillingService - typés en `structural` pour éviter un
 * import croisé de module (cf. AGENTS.md : pas d'import entre modules). On ne
 * dépend que de la forme des données, pas du module billing.
 */
export type TeacherSalaryDetails = {
  month: string;
  teacher: {
    id: string;
    name: string;
    type: 'vacataire' | 'permanent' | string;
    hourlyRate: number | null;
    monthlySalary: number | null;
  };
  summary: {
    hoursPlanned: number;
    hoursDone: number;
    totalFcfa: number | null;
    status: string;
    absenceHours?: number | null;
    amountAlreadyPaid?: number | null;
    amountRemainingToPayNow?: number | null;
  };
  payment: {
    paidAt: string | null;
    paidByName: string | null;
    notes: string | null;
  };
  rows: Array<{
    date: string;
    slotLabel: string;
    subject: string;
    className: string;
    attendanceStatus: string;
    lateMinutes: number | null;
    hoursDone: number;
  }>;
};

export type SchoolSalarySummary = {
  month: string;
  items: Array<{
    teacherName: string;
    teacherType: 'vacataire' | 'permanent' | string;
    hoursPlanned: number;
    hoursDone: number;
    totalFcfa: number | null;
    amountAlreadyPaid: number;
    status: string;
  }>;
};

type Logger = { warn: (msg: string, meta?: Record<string, unknown>) => void };

/** Options communes : image cachet-signature (lue seulement si l'option d'export est cochée), date d'édition. */
export type SalaryRenderOptions = {
  seals?: BulletinSeals | null;
  /** Option d'export « Ajouter le visa du chef de l'établissement ». */
  includeChiefBox?: boolean | null;
  issuedAt?: Date;
  logger?: Logger;
};

const SESSION_COLUMNS: TableColumn[] = [
  { key: 'date', header: 'Date', nowrap: true },
  { key: 'slot', header: 'Créneau', nowrap: true },
  { key: 'subject', header: 'Matière / Classe', weight: 3 },
  { key: 'status', header: 'Présence', nowrap: true },
  { key: 'hours', header: 'Heures', align: 'right', nowrap: true },
];

/** Statuts en texte (noir, gris, blanc) : le gras signale ce qui demande de l'attention. */
const needsAttention = (status: string): boolean => status === 'absent' || status === 'disputed';

const sessionItems = (details: TeacherSalaryDetails): TableItem[] =>
  details.rows.map((row): TableItem => ({
    kind: 'row',
    cells: {
      date: formatShortDate(row.date),
      slot: display(row.slotLabel),
      subject: `${display(row.subject)} · ${display(row.className)}`,
      status: { text: formatAttendanceStatus(row.attendanceStatus, row.lateMinutes), bold: needsAttention(row.attendanceStatus) },
      hours: { text: formatHours(row.hoursDone), bold: true },
    },
  }));

const paymentNote = (details: TeacherSalaryDetails): string | null => {
  const { payment } = details;
  if (!payment.paidAt) return null;
  return `Dernier paiement le ${formatLongDate(payment.paidAt)}${payment.paidByName ? ` par ${payment.paidByName}` : ''}.${payment.notes ? ` Note : ${payment.notes}` : ''}`;
};

/** Bande de synthèse d'un mois : « Reste à payer » en avant (ou « Statut : Payé » une fois payé). */
const monthStrip = (doc: KitDocument, details: TeacherSalaryDetails): void => {
  const { summary } = details;
  const netToPay = Math.max(0, summary.amountRemainingToPayNow ?? 0);
  drawSummaryStrip(doc, [
    { label: 'Heures prévues', value: formatHours(summary.hoursPlanned) },
    { label: 'Heures faites', value: formatHours(summary.hoursDone) },
    { label: 'Montant total', value: formatAmount(summary.totalFcfa) },
    summary.status === 'paid'
      ? { label: 'Statut', value: formatSalaryStatus(summary.status), strong: true }
      : { label: 'Reste à payer', value: formatAmount(netToPay), strong: true },
  ]);
};

const finish = async (doc: KitDocument, branding: DocumentBranding, options: SalaryRenderOptions): Promise<Uint8Array> => {
  await drawChiefBox(doc, { requested: options.includeChiefBox, seals: options.seals ?? null, city: branding.schoolMeta });
  return doc.save();
};

/**
 * Bilan de salaire d'un professeur pour un mois : identité, bande de synthèse (reste à payer en avant),
 * détail des séances avec total des heures. Politique du visa `optional-off`.
 */
export const renderTeacherSalaryBilan = async (
  branding: DocumentBranding,
  details: TeacherSalaryDetails,
  options: SalaryRenderOptions = {}
): Promise<Uint8Array> => {
  const type: DocumentType = 'salary-teacher';
  const doc = await KitDocument.create({ branding, type, issuedAt: options.issuedAt, logger: options.logger });
  const { teacher, summary } = details;

  drawDocumentHeader(doc, { title: formatMonthLong(details.month), subtitle: null });
  drawContextBox(doc, [
    [
      { label: 'Professeur', value: teacher.name, large: true, weight: 2 },
      { label: 'Statut', value: teacherTypeLabel(teacher.type), weight: 1 },
    ],
    [
      { label: 'Rémunération', value: formatCompensation(teacher.type, teacher.hourlyRate, teacher.monthlySalary), weight: 2 },
      { label: 'Période', value: formatMonthLong(details.month), weight: 1 },
    ],
  ]);
  monthStrip(doc, details);

  const note = paymentNote(details);
  if (note) doc.note(note, { size: 9 });

  if (details.rows.length === 0) {
    doc.note('Aucune séance enregistrée pour cette période.', { size: 10 });
  } else {
    doc.sectionTitle('Détail des séances');
    await drawDataTable(doc, {
      columns: SESSION_COLUMNS,
      items: [...sessionItems(details), { kind: 'total', label: 'Total des heures faites', cells: { hours: formatHours(summary.hoursDone) } }],
    });
  }
  return finish(doc, branding, options);
};

/**
 * Bilan multi-période d'un professeur : récapitulatif cumulé, puis une section par mois
 * (bande de synthèse, dernier paiement, séances).
 */
export const renderTeacherMultiPeriodBilan = async (
  branding: DocumentBranding,
  periodFrom: string,
  periodTo: string,
  monthly: TeacherSalaryDetails[],
  options: SalaryRenderOptions = {}
): Promise<Uint8Array> => {
  const doc = await KitDocument.create({ branding, type: 'salary-teacher', issuedAt: options.issuedAt, logger: options.logger });
  const teacherName = monthly[0]?.teacher.name ?? 'Professeur';

  const totalDone = monthly.reduce((s, m) => s + m.summary.hoursDone, 0);
  const totalFcfa = monthly.reduce((s, m) => s + (m.summary.totalFcfa ?? 0), 0);
  const totalPaid = monthly.reduce((s, m) => s + (m.summary.amountAlreadyPaid ?? 0), 0);

  drawDocumentHeader(doc, { title: formatMonthSpan(periodFrom, periodTo), subtitle: null });
  drawContextBox(doc, [[
    { label: 'Professeur', value: teacherName, large: true, weight: 2 },
    { label: 'Période', value: formatMonthSpan(periodFrom, periodTo), weight: 1 },
  ]]);
  drawSummaryStrip(doc, [
    { label: 'Période', value: `${monthly.length} mois` },
    { label: 'Heures faites', value: formatHours(totalDone) },
    { label: 'Total période', value: formatAmount(totalFcfa), strong: true },
    { label: 'Déjà payé', value: formatAmount(totalPaid) },
  ]);

  for (const details of monthly) {
    // Titre, bande et début du tableau restent ensemble : jamais un titre de mois seul en bas de page.
    doc.ensureSpace(190);
    doc.sectionTitle(formatMonthLong(details.month));
    doc.note(`${teacherTypeLabel(details.teacher.type)} · ${formatCompensation(details.teacher.type, details.teacher.hourlyRate, details.teacher.monthlySalary)}`);
    monthStrip(doc, details);
    const note = paymentNote(details);
    if (note) doc.note(note, { size: 9 });
    if (details.rows.length === 0) {
      doc.note('Aucune séance enregistrée pour cette période.', { size: 10 });
    } else {
      await drawDataTable(doc, { columns: SESSION_COLUMNS, items: sessionItems(details) });
    }
  }
  return finish(doc, branding, options);
};

const SCHOOL_COLUMNS: TableColumn[] = [
  { key: 'teacher', header: 'Professeur', weight: 3 },
  { key: 'type', header: 'Type', nowrap: true },
  { key: 'planned', header: 'H. prévues', align: 'right', nowrap: true },
  { key: 'done', header: 'H. faites', align: 'right', nowrap: true },
  { key: 'total', header: 'Total', align: 'right', kind: 'amount' },
  { key: 'status', header: 'Statut', nowrap: true },
];

/**
 * Bilan global des salaires de l'école pour un mois : bande de synthèse (masse salariale en avant),
 * tableau de tous les professeurs avec ligne « Masse salariale du mois ». Politique du visa `optional-off`.
 */
export const renderSchoolSalaryBilan = async (
  branding: DocumentBranding,
  summary: SchoolSalarySummary,
  options: SalaryRenderOptions = {}
): Promise<Uint8Array> => {
  const doc = await KitDocument.create({ branding, type: 'salary-school', issuedAt: options.issuedAt, logger: options.logger });

  const totalPayroll = summary.items.reduce((s, i) => s + (i.totalFcfa ?? 0), 0);
  const totalPaid = summary.items.reduce((s, i) => s + i.amountAlreadyPaid, 0);
  const totalRemaining = summary.items.reduce((s, i) => {
    if (i.status === 'paid' || i.status === 'nothing_to_pay') return s;
    return s + Math.max(0, (i.totalFcfa ?? 0) - i.amountAlreadyPaid);
  }, 0);

  drawDocumentHeader(doc, { title: formatMonthLong(summary.month), subtitle: `${summary.items.length} professeur${summary.items.length > 1 ? 's' : ''}` });
  drawSummaryStrip(doc, [
    { label: 'Professeurs', value: String(summary.items.length) },
    { label: 'Masse salariale', value: formatAmount(totalPayroll), strong: true },
    { label: 'Déjà payé', value: formatAmount(totalPaid) },
    { label: 'Reste à payer', value: formatAmount(totalRemaining) },
  ]);

  if (summary.items.length === 0) {
    doc.note('Aucun professeur à rémunérer pour ce mois.', { size: 10 });
  } else {
    doc.sectionTitle('Récapitulatif par professeur');
    await drawDataTable(doc, {
      columns: SCHOOL_COLUMNS,
      items: [
        ...summary.items.map((item): TableItem => ({
          kind: 'row',
          cells: {
            teacher: { text: item.teacherName, bold: true },
            type: teacherTypeLabel(item.teacherType),
            planned: formatHours(item.hoursPlanned),
            done: formatHours(item.hoursDone),
            total: { text: formatAmount(item.totalFcfa), bold: true },
            status: { text: formatSalaryStatus(item.status), bold: needsAttention(item.status) },
          },
        })),
        { kind: 'total', label: 'Masse salariale du mois', cells: { total: formatAmount(totalPayroll) } },
      ],
    });
  }
  return finish(doc, branding, options);
};
