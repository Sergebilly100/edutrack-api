export { PdfBuilder } from './builder.js';
export type { DocumentBranding, LoadedLogo } from './builder.js';
export { fetchSchoolBranding, fetchSchoolPhone, loadLogo } from './branding.js';
export { loadSchoolSealsForBulletin, type BulletinSeals } from './school-seal.js';
export { buildTheme, defaultTheme } from './theme.js';
export type { PdfTheme } from './theme.js';
export * from './format.js';
export {
  renderTeacherSalaryBilan,
  renderTeacherMultiPeriodBilan,
  renderSchoolSalaryBilan,
} from './templates/salary.js';
export type {
  TeacherSalaryDetails,
  SchoolSalarySummary,
} from './templates/salary.js';
export { renderPaymentHistory } from './templates/payment-history.js';
export type {
  PaymentHistoryPayload,
  PaymentHistoryItem,
} from './templates/payment-history.js';
export { renderTeacherHoursReport } from './templates/teacher-hours.js';
export type {
  TeacherHoursPayload,
  TeacherHoursRow,
} from './templates/teacher-hours.js';
export { renderStudentAbsencesReport } from './templates/student-absences.js';
export type {
  StudentAbsencesPayload,
  StudentAbsenceRow,
} from './templates/student-absences.js';
export { renderTeacherAttendanceReport } from './templates/teacher-attendance.js';
export type {
  TeacherAttendancePayload,
  TeacherAttendanceRow,
} from './templates/teacher-attendance.js';
export { renderRevenueReport } from './templates/revenue.js';
export type { RevenuePayload, RevenueRow } from './templates/revenue.js';
export { renderTuitionReceipt } from './templates/tuition-receipt.js';
export type { TuitionReceiptPayload } from './templates/tuition-receipt.js';
export { renderReportCard } from './templates/report-card.js';
export type {
  ReportCardPdfPayload,
  ReportCardLinePayload,
  ReportCardStudentIdentity,
} from './templates/report-card.js';
export { renderCashJournal } from './templates/cash-journal.js';
export type { CashJournalPdfPayload } from './templates/cash-journal.js';

// Socle commun (kit) : composants, formats et politiques partagés par tous les documents.
export * from './kit/index.js';
