import { sql } from 'drizzle-orm';

import type { TenantDb } from '../../shared/database/db.js';
import { isSchoolSmsSendingEnabled } from '../../shared/utils/school-sms-gate.js';

type Rows<T> = { rows?: T[] };

const getRows = <T>(result: unknown): T[] => {
  if (typeof result !== 'object' || result === null || !('rows' in result)) {
    return [];
  }
  const rows = (result as Rows<T>).rows;
  return Array.isArray(rows) ? rows : [];
};

export type FinancialAlertRule = {
  id: string;
  type: 'preventive' | 'late' | 'severe_late';
  daysOffset: number;
  channel: 'sms' | 'in_app' | 'both';
  isActive: boolean;
};

export type FinancialAlertLog = {
  id: string;
  student_name: string;
  student_matricule: string | null;
  rule_type: string;
  channel: string;
  status: string;
  sent_at: string;
};

export class FinancialAlertsRepository {
  constructor(readonly db: TenantDb) {}

  /** Plan de l'école : false en plan 1 (aucun SMS). */
  isSmsSendingEnabled(schemaName: string): Promise<boolean> {
    return isSchoolSmsSendingEnabled(this.db, schemaName);
  }

  async getActiveSchoolYearId(): Promise<string | null> {
    const result = await this.db.execute<{ id: string }>(sql`
      SELECT id::text FROM school_years WHERE status = 'active' LIMIT 1
    `);
    return getRows<{ id: string }>(result)[0]?.id ?? null;
  }

  async listRules(): Promise<FinancialAlertRule[]> {
    const result = await this.db.execute<{
      id: string; type: string; days_offset: number; channel: string; is_active: boolean;
    }>(sql`
      SELECT id::text, type::text, days_offset, channel::text, is_active
      FROM financial_alert_rules ORDER BY days_offset ASC
    `);
    return getRows<{
      id: string; type: string; days_offset: number; channel: string; is_active: boolean;
    }>(result).map((row) => ({
      id: String(row.id),
      type: row.type as FinancialAlertRule['type'],
      daysOffset: Number(row.days_offset),
      channel: row.channel as FinancialAlertRule['channel'],
      isActive: Boolean(row.is_active),
    }));
  }

  async upsertRule(input: {
    type: FinancialAlertRule['type'];
    daysOffset: number;
    channel: FinancialAlertRule['channel'];
    isActive: boolean;
    createdByUserId?: string;
  }): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO financial_alert_rules (type, days_offset, channel, is_active, created_by_user_id)
      VALUES (${input.type}::financial_alert_rule_type, ${input.daysOffset},
              ${input.channel}::financial_alert_channel, ${input.isActive}, ${input.createdByUserId ?? null}::uuid)
      ON CONFLICT ("type") DO UPDATE SET
        days_offset = EXCLUDED.days_offset,
        channel = EXCLUDED.channel,
        is_active = EXCLUDED.is_active,
        updated_at = NOW()
    `);
  }

  async deleteRule(id: string): Promise<boolean> {
    const result = await this.db.execute(sql`
      DELETE FROM financial_alert_rules WHERE id = ${id}::uuid RETURNING id::text
    `);
    return getRows(result).length > 0;
  }

  /**
   * Élèves éligibles par règle : joint le cache financier (6a) aux règles
   * actives, sans recalculer les montants ici.
   */
  async listDueReminders(schoolYearId: string): Promise<Array<{
    studentId: string;
    studentName: string;
    parentPhone: string | null;
    status: string;
    daysLate: number | null;
    ruleId: string;
    ruleType: FinancialAlertRule['type'];
    channel: FinancialAlertRule['channel'];
  }>> {
    const result = await this.db.execute<Record<string, string | number | null>>(sql`
      SELECT s.id::text AS student_id,
             format_person_name(s.first_name, s.last_name) AS student_name,
             COALESCE(s.parent_phone, s.parent_phone_2) AS parent_phone,
             sfs.status::text AS status,
             sfs.days_late,
             r.id::text AS rule_id,
             r.type::text AS rule_type,
             r.channel::text AS channel
      FROM student_financial_status sfs
      INNER JOIN students s ON s.id = sfs.student_id AND s.is_active = true
      INNER JOIN enrollments confirmed_enrollment
        ON confirmed_enrollment.student_id = s.id
       AND confirmed_enrollment.school_year_id = sfs.school_year_id
       AND confirmed_enrollment.status = 'confirmed'
      INNER JOIN classes confirmed_class
        ON confirmed_class.id = confirmed_enrollment.class_id
       AND confirmed_class.school_year_id = sfs.school_year_id
       AND confirmed_class.is_active = true
      INNER JOIN financial_alert_rules r
        ON r.is_active = true
       AND (
         (r.type = 'late' AND sfs.status = 'late' AND COALESCE(sfs.days_late, 0) >= r.days_offset)
         OR (r.type = 'severe_late' AND sfs.status = 'late' AND COALESCE(sfs.days_late, 0) >= r.days_offset)
         OR (
           r.type = 'preventive'
           AND sfs.status = 'up_to_date'
           AND (
             EXISTS (
               SELECT 1
               FROM student_tuition_schedule_steps stss
               INNER JOIN student_tuition_schedule_agreements agreement ON agreement.id = stss.agreement_id
               WHERE agreement.student_id = s.id
                 AND agreement.school_year_id = sfs.school_year_id
                 AND agreement.status = 'active'
                 AND sfs.total_paid < LEAST(stss.cumulative_amount_expected, sfs.total_due_year)
                 AND stss.due_date > CURRENT_DATE
                 AND stss.due_date <= CURRENT_DATE + r.days_offset
             )
             OR (
               NOT EXISTS (
                 SELECT 1
                 FROM student_tuition_schedule_agreements agreement
                 WHERE agreement.student_id = s.id
                   AND agreement.school_year_id = sfs.school_year_id
                  AND agreement.status = 'active'
               )
               AND EXISTS (
                 SELECT 1
                 FROM tuition_schedule_steps tss
                 INNER JOIN tuition_plans tp ON tp.id = tss.tuition_plan_id
                 INNER JOIN classes c2 ON c2.level_id = tp.level_id AND c2.id = confirmed_enrollment.class_id
                 WHERE tp.school_year_id = sfs.school_year_id
                   AND sfs.total_paid < LEAST(tss.cumulative_amount_expected, sfs.total_due_year)
                   AND tss.due_date > CURRENT_DATE
                   AND tss.due_date <= CURRENT_DATE + r.days_offset
               )
             )
           )
         )
       )
      WHERE sfs.school_year_id = ${schoolYearId}::uuid
    `);
    return getRows<{
      student_id: string;
      student_name: string;
      parent_phone: string | null;
      status: string;
      days_late: number | null;
      rule_id: string;
      rule_type: string;
      channel: string;
    }>(result).map((row) => ({
      studentId: String(row.student_id),
      studentName: String(row.student_name),
      parentPhone: row.parent_phone === null ? null : String(row.parent_phone),
      status: String(row.status),
      daysLate: row.days_late === null ? null : Number(row.days_late),
      ruleId: String(row.rule_id),
      ruleType: row.rule_type as FinancialAlertRule['type'],
      channel: row.channel as FinancialAlertRule['channel'],
    }));
  }

  async wasReminderSentRecently(studentId: string, ruleId: string, channel: 'sms' | 'in_app', withinDays = 7): Promise<boolean> {
    const result = await this.db.execute<{ exists: boolean }>(sql`
      SELECT EXISTS (
        SELECT 1 FROM financial_alert_logs
        WHERE student_id = ${studentId}::uuid AND rule_id = ${ruleId}::uuid
          AND status = 'sent'
          AND (channel = ${channel}::financial_alert_channel OR channel = 'both')
          AND sent_at >= NOW() - (${withinDays} || ' days')::interval
      ) AS exists
    `);
    return getRows<{ exists: boolean }>(result)[0]?.exists ?? false;
  }

  async insertAlertLog(input: {
    studentId: string;
    ruleId: string;
    channel: FinancialAlertRule['channel'];
    status: 'sent' | 'failed';
    message?: string;
  }): Promise<void> {
    await this.db.execute(sql`
      INSERT INTO financial_alert_logs (student_id, rule_id, channel, status, message, sent_at)
      VALUES (${input.studentId}::uuid, ${input.ruleId}::uuid,
              ${input.channel}::financial_alert_channel, ${input.status}, ${input.message ?? null}, NOW())
    `);
  }

  /** Crée une notification pour chaque compte parent actif lié à l'élève. */
  async insertInAppPaymentReminder(input: {
    studentId: string;
    studentName: string;
    ruleId: string;
    ruleType: FinancialAlertRule['type'];
    message: string;
  }): Promise<number> {
    const result = await this.db.execute<{ id: string }>(sql`
      INSERT INTO notifications_log (
        type, channel, recipient_id, recipient_phone, recipient_email,
        message, metadata, status, related_id, sent_at
      )
      SELECT
        'payment_reminder', 'in_app', p.id, p.phone, p.email,
        ${input.message},
        ${JSON.stringify({
          event: 'payment_reminder',
          studentId: input.studentId,
          studentName: input.studentName,
          ruleId: input.ruleId,
          ruleType: input.ruleType,
        })}::jsonb,
        'delivered', ${input.studentId}::uuid, NOW()
      FROM parents p
      INNER JOIN parent_student_links psl ON psl.parent_id = p.id
      WHERE psl.student_id = ${input.studentId}::uuid
        AND p.is_active = true
      RETURNING id::text
    `);
    return getRows<{ id: string }>(result).length;
  }

  async countLogs(): Promise<number> {
    const result = await this.db.execute<{ total: string | number }>(sql`
      SELECT COUNT(*)::int AS total FROM financial_alert_logs
    `);
    return Number(getRows<{ total: string | number }>(result)[0]?.total ?? 0);
  }

  async listLogsPage(input: { limit: number; offset: number }): Promise<FinancialAlertLog[]> {
    const result = await this.db.execute<FinancialAlertLog>(sql`
      SELECT l.id::text, l.student_id::text,
             format_person_name(s.first_name, s.last_name) AS student_name,
             s.matricule AS student_matricule,
             r.type::text AS rule_type, l.channel::text, l.status, l.sent_at::text
      FROM financial_alert_logs l
      INNER JOIN students_with_class s ON s.id = l.student_id
      INNER JOIN financial_alert_rules r ON r.id = l.rule_id
      ORDER BY l.sent_at DESC, l.id DESC
      LIMIT ${input.limit} OFFSET ${input.offset}
    `);
    return getRows(result);
  }
}
