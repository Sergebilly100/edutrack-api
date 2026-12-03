import { sql } from 'drizzle-orm';

import { BUSINESS_DATE_SQL } from '../../shared/database/business-date.js';
import type { TenantDb } from '../../shared/database/db.js';

type Rows<T> = { rows?: T[] };

const getRows = <T>(result: unknown): T[] => {
  if (typeof result !== 'object' || result === null || !('rows' in result)) {
    return [];
  }
  const rows = (result as Rows<T>).rows;
  return Array.isArray(rows) ? rows : [];
};

export type ClaimAwaitingDirection = {
  claimId: string; status: string; phase: string | null; teacherOutcome: string | null;
  subjectName: string; className: string; periodLabel: string;
};

export type ActionItemType =
  | 'payment_reminder_needed'
  | 'report_cards_blocked'
  | 'report_card_claim_action'
  | 'student_at_risk'
  | 'teacher_at_risk'
  | 'dossier_incomplete'
  | 'teacher_absences_high'
  | 'salary_pending'
  | 'validations_pending'
  | 'commission_overdue'
  | 'conduct_decision_pending'
  | 'spontaneous_grade_high'
  | 'room_qr_regenerate'
  | 'config_active_year'
  | 'config_school_info'
  | 'config_levels'
  | 'config_subjects'
  | 'config_rooms'
  | 'config_fees'
  | 'config_required_documents'
  | 'config_schedule'
  | 'config_grading_periods'
  | 'config_calendar_dates'
  | 'config_teachers'
  | 'config_reminder_rules'
  | 'config_risk_rules'
  | 'config_document_identity';

export type ActionItemPriority = 'low' | 'medium' | 'high';

export type SpontaneousGradeAlert = {
  evaluationId: string;
  adjustment: number;
  comment: string | null;
  evaluationDate: string;
  studentName: string;
  classId: string;
  className: string;
  subjectId: string;
  subjectName: string;
  gradingPeriodId: string;
  schoolYearId: string;
  teacherName: string;
};

export type RoomQrScanAlert = { roomId: string; roomName: string; scansCount: number };

export class DashboardActionsRepository {
  constructor(readonly db: TenantDb) {}

  /** Salles actives dont le QR a atteint `threshold` scans : régénération conseillée (rooms.qr_scan_count). */
  async listRoomsWithQrScanAlert(threshold: number): Promise<RoomQrScanAlert[]> {
    const result = await this.db.execute(sql`
      SELECT id::text AS room_id, name AS room_name, qr_scan_count AS scans_count
      FROM rooms
      WHERE is_active = true AND qr_scan_count >= ${threshold}
      ORDER BY qr_scan_count DESC, name ASC
    `);
    return getRows<{ room_id: string; room_name: string; scans_count: number | string }>(result).map((row) => ({
      roomId: row.room_id,
      roomName: row.room_name,
      scansCount: Number(row.scans_count),
    }));
  }

  /**
   * Audit F-T7-30 (décision Serge) : aucune limite sur les points spontanés,
   * mais la direction est prévenue de tout bonus / malus supérieur à ±10 points
   * (une note spontanée sur 20 est une note, pas un ajustement : elle n'alerte pas),
   * avec la note, le justificatif et un lien vers l'évaluation.
   */
  async listHighSpontaneousGrades(threshold: number): Promise<SpontaneousGradeAlert[]> {
    const result = await this.db.execute(sql`
      SELECT ga.id::text AS evaluation_id,
             ga.points::float AS adjustment,
             ga.reason AS comment,
             ga.given_on::text AS evaluation_date,
             format_person_name(s.first_name, s.last_name) AS student_name,
             c.id::text AS class_id, c.name AS class_name,
             sub.id::text AS subject_id, sub.name AS subject_name,
             ga.grading_period_id::text AS grading_period_id,
             c.school_year_id::text AS school_year_id,
             u.name AS teacher_name
      FROM grade_adjustments ga
      INNER JOIN students s ON s.id = ga.student_id
      INNER JOIN classes c ON c.id = ga.class_id
      INNER JOIN school_years sy ON sy.id = c.school_year_id AND sy.status = 'active'
      INNER JOIN subjects sub ON sub.id = ga.subject_id
      INNER JOIN teachers t ON t.id = ga.teacher_id
      INNER JOIN users u ON u.id = t.user_id
      WHERE abs(ga.points) > ${threshold}
      ORDER BY ga.created_at DESC
      LIMIT 200
    `);
    return getRows<{
      evaluation_id: string; adjustment: number; comment: string | null; evaluation_date: string;
      student_name: string; class_id: string; class_name: string; subject_id: string; subject_name: string;
      grading_period_id: string; school_year_id: string; teacher_name: string;
    }>(result).map((row) => ({
      evaluationId: row.evaluation_id,
      adjustment: Number(row.adjustment),
      comment: row.comment,
      evaluationDate: row.evaluation_date,
      studentName: row.student_name,
      classId: row.class_id,
      className: row.class_name,
      subjectId: row.subject_id,
      subjectName: row.subject_name,
      gradingPeriodId: row.grading_period_id,
      schoolYearId: row.school_year_id,
      teacherName: row.teacher_name,
    }));
  }

  async listOpen(): Promise<Array<{
    id: string;
    type: string;
    referenceId: string | null;
    priority: string;
    message: string | null;
    generatedAt: string;
  }>> {
    const result = await this.db.execute(sql`
      SELECT id::text, type, reference_id::text, priority::text, message, generated_at::text
      FROM dashboard_action_items
      WHERE resolved_at IS NULL
      ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
               generated_at DESC
      LIMIT 200
    `);
    return getRows<{
      id: string; type: string; reference_id: string | null;
      priority: string; message: string | null; generated_at: string;
    }>(result).map((row) => ({
      id: row.id,
      type: row.type,
      referenceId: row.reference_id,
      priority: row.priority,
      message: row.message,
      generatedAt: row.generated_at,
    }));
  }

  /**
   * Synchronise les items du type avec l'état courant des sources (idempotent, appelable à chaque lecture) :
   * - condition disparue → item ouvert résolu automatiquement, et un rejet manuel antérieur est « oublié »
   *   (resolved_by_user_id remis à NULL, rien n'est supprimé) pour que l'alerte puisse réapparaître plus tard ;
   * - condition toujours vraie → item ouvert mis à jour en place (même id) ;
   * - condition vraie mais alerte écartée par le directeur → rien n'est recréé,
   *   sauf si `honorDismissal` est faux (travail à faire qu'on ne peut pas écarter : un ancien rejet est ignoré).
   */
  async replaceType(
    type: string,
    items: Array<{ referenceId: string | null; priority: ActionItemPriority; message?: string }>,
    options: { honorDismissal?: boolean } = {}
  ): Promise<void> {
    const honorDismissal = options.honorDismissal ?? true;
    const keyOf = (referenceId: string | null) => referenceId ?? 'global';
    const keys = items.map((item) => keyOf(item.referenceId));
    const absent = keys.length
      ? sql`COALESCE(reference_id::text, 'global') NOT IN (${sql.join(keys.map((key) => sql`${key}`), sql`, `)})`
      : sql`TRUE`;
    await this.db.execute(sql`
      UPDATE dashboard_action_items SET resolved_at = NOW()
      WHERE type = ${type} AND resolved_at IS NULL AND ${absent}
    `);
    await this.db.execute(sql`
      UPDATE dashboard_action_items SET resolved_by_user_id = NULL
      WHERE type = ${type} AND resolved_by_user_id IS NOT NULL AND ${absent}
    `);
    for (const item of items) {
      const key = keyOf(item.referenceId);
      const updated = await this.db.execute(sql`
        UPDATE dashboard_action_items SET priority = ${item.priority}::dashboard_action_priority, message = ${item.message ?? null}
        WHERE type = ${type} AND resolved_at IS NULL AND COALESCE(reference_id::text, 'global') = ${key}
        RETURNING id::text
      `);
      if (getRows(updated).length > 0) continue;
      if (honorDismissal) {
        const dismissed = await this.db.execute(sql`
          SELECT 1 FROM dashboard_action_items
          WHERE type = ${type} AND resolved_by_user_id IS NOT NULL AND COALESCE(reference_id::text, 'global') = ${key}
          LIMIT 1
        `);
        if (getRows(dismissed).length > 0) continue;
      }
      await this.db.execute(sql`
        INSERT INTO dashboard_action_items (type, reference_id, priority, message)
        VALUES (${type}, ${item.referenceId ?? null}::uuid, ${item.priority}::dashboard_action_priority, ${item.message ?? null})
        ON CONFLICT DO NOTHING
      `);
    }
  }

  /**
   * Clôture d'une action. `excludedTypes` : types que l'utilisateur ne voit pas
   * (réservés au directeur), qu'il ne peut donc pas clore (audit F-T7-39).
   */
  async resolve(id: string, userId: string, excludedTypes: readonly string[] = []): Promise<boolean> {
    const typeAllowed = excludedTypes.length > 0
      ? sql`type NOT IN (${sql.join(excludedTypes.map((type) => sql`${type}`), sql`, `)})`
      : sql`TRUE`;
    const result = await this.db.execute(sql`
      UPDATE dashboard_action_items
      SET resolved_at = NOW(), resolved_by_user_id = ${userId}::uuid
      WHERE id = ${id}::uuid AND resolved_at IS NULL AND ${typeAllowed}
      RETURNING id::text
    `);
    return getRows(result).length > 0;
  }

  /** État de configuration non couvert par l'assistant de démarrage (une seule requête, lecture seule). */
  async readConfigState(): Promise<{
    requiredDocuments: boolean; scheduleConfigured: boolean; gradingPeriods: boolean; calendarConfirmed: boolean;
    reminderRules: boolean; riskRules: boolean; hasLogo: boolean; hasSeal: boolean;
  }> {
    const result = await this.db.execute<{
      required_documents: boolean; schedule_configured: boolean; grading_periods: boolean; calendar_confirmed: boolean;
      reminder_rules: boolean; risk_rules: boolean; has_logo: boolean; has_seal: boolean;
    }>(sql`
      SELECT
        EXISTS (SELECT 1 FROM required_document_types WHERE is_active = true) AS required_documents,
        EXISTS (SELECT 1 FROM schedules s JOIN schedule_periods sp ON sp.id = s.schedule_period_id
                WHERE s.is_active = true AND sp.is_active = true) AS schedule_configured,
        EXISTS (SELECT 1 FROM grading_periods gp JOIN school_years sy ON sy.id = gp.school_year_id
                WHERE sy.status = 'active') AS grading_periods,
        NOT EXISTS (SELECT 1 FROM school_years WHERE status = 'active' AND calendar_confirmed_at IS NULL) AS calendar_confirmed,
        EXISTS (SELECT 1 FROM financial_alert_rules WHERE is_active = true) AS reminder_rules,
        EXISTS (SELECT 1 FROM risk_alert_rules WHERE is_active = true) AS risk_rules,
        COALESCE((SELECT logo_url IS NOT NULL AND logo_url <> '' FROM public.tenants WHERE schema_name = current_schema()), false) AS has_logo,
        COALESCE((SELECT seal_processed_key IS NOT NULL OR (stamp_image_url IS NOT NULL AND stamp_image_url <> '')
                  FROM public.tenants WHERE schema_name = current_schema()), false) AS has_seal
    `);
    const row = getRows<{
      required_documents: boolean; schedule_configured: boolean; grading_periods: boolean; calendar_confirmed: boolean;
      reminder_rules: boolean; risk_rules: boolean; has_logo: boolean; has_seal: boolean;
    }>(result)[0];
    return {
      requiredDocuments: row?.required_documents ?? false, scheduleConfigured: row?.schedule_configured ?? false,
      gradingPeriods: row?.grading_periods ?? false, calendarConfirmed: row?.calendar_confirmed ?? true, reminderRules: row?.reminder_rules ?? false,
      riskRules: row?.risk_rules ?? false, hasLogo: row?.has_logo ?? false, hasSeal: row?.has_seal ?? false,
    };
  }

  async countRiskByLevel(): Promise<Record<string, number>> {
    const result = await this.db.execute<{ level: string; cnt: number }>(sql`
      SELECT level::text, COUNT(*)::int AS cnt FROM student_risk_status GROUP BY level
    `);
    const out: Record<string, number> = {};
    for (const row of getRows<{ level: string; cnt: number }>(result)) out[row.level] = Number(row.cnt);
    return out;
  }

  async countTeachersAtRisk(): Promise<number> {
    const result = await this.db.execute<{ count: number }>(sql`
      SELECT COUNT(*)::int AS count
      FROM teacher_risk_status trs
      INNER JOIN teachers t ON t.id = trs.teacher_id
      INNER JOIN users u ON u.id = t.user_id AND u.is_active = true
      WHERE (trs.absences_signal = true OR trs.lateness_signal = true) AND t.is_blocked = false
    `);
    return getRows<{ count: number }>(result)[0]?.count ?? 0;
  }

  /**
   * Classes dont les bulletins sont bloqués : matières aux moyennes non validées, uniquement pour les périodes
   * dont la revue est ouverte (comme la page Bulletins) et dont la classe n'est pas déjà clôturée.
   * Une seule ligne par classe : la période la plus récente concernée.
   */
  async listBlockedClasses(limit = 10): Promise<Array<{ classId: string; className: string; periodLabel: string; gradingPeriodId: string; schoolYearId: string; incomplete: number }>> {
    const result = await this.db.execute<{ class_id: string; class_name: string; period_label: string; grading_period_id: string; school_year_id: string; incomplete: number }>(sql`
      WITH pending AS (
        -- Même base que la « complétude » de la page Bulletins : toutes les matières du niveau de la classe,
        -- une matière sans ligne de validation étant « en cours » (donc non validée).
        SELECT c.id AS class_id, c.name AS class_name, gp.label AS period_label, gp.id AS grading_period_id, gp.school_year_id, gp.order_index,
               COUNT(DISTINCT subject.id)::int AS incomplete
        FROM classes c
        INNER JOIN grading_periods gp ON gp.school_year_id = c.school_year_id
        INNER JOIN subjects subject ON subject.level_id = c.level_id
        LEFT JOIN class_subject_completion csc
          ON csc.class_id = c.id AND csc.subject_id = subject.id AND csc.grading_period_id = gp.id
        WHERE c.is_active = true
          AND COALESCE(csc.status::text, 'in_progress') <> 'completed'
          AND gp.school_year_id = (SELECT id FROM school_years WHERE status = 'active' LIMIT 1)
          AND gp.review_start_date <= ${BUSINESS_DATE_SQL}
          AND EXISTS (
            SELECT 1 FROM enrollments member
            WHERE member.class_id = c.id AND member.school_year_id = c.school_year_id AND member.status = 'confirmed'
          )
          AND NOT EXISTS (
            SELECT 1 FROM grading_period_class_closures closure
            WHERE closure.class_id = c.id AND closure.grading_period_id = gp.id
          )
        GROUP BY c.id, c.name, gp.id, gp.label, gp.school_year_id, gp.order_index
      ),
      latest AS (
        SELECT DISTINCT ON (class_id) class_id, class_name, period_label, grading_period_id, school_year_id, incomplete
        FROM pending ORDER BY class_id, order_index DESC
      )
      SELECT class_id::text AS class_id, class_name, period_label, grading_period_id::text AS grading_period_id, school_year_id::text AS school_year_id, incomplete
      FROM latest ORDER BY incomplete DESC, class_name ASC
      LIMIT ${limit}
    `);
    return getRows<{ class_id: string; class_name: string; period_label: string; grading_period_id: string; school_year_id: string; incomplete: number }>(result).map((row) => ({
      classId: row.class_id,
      className: row.class_name,
      periodLabel: row.period_label,
      gradingPeriodId: row.grading_period_id,
      schoolYearId: row.school_year_id,
      incomplete: Number(row.incomplete),
    }));
  }

  /**
   * Réclamations de bulletin qui attendent la direction : décision à prendre, bulletins à régénérer
   * ou à republier après correction, et réponses du professeur à clôturer (avant génération).
   */
  async listClaimsAwaitingDirection(limit = 20): Promise<ClaimAwaitingDirection[]> {
    const result = await this.db.execute<{
      id: string; status: string; phase: string | null; teacher_outcome: string | null;
      subject_name: string; class_name: string; period_label: string;
    }>(sql`
      SELECT r.id::text, r.status, r.phase, r.teacher_outcome, s.name AS subject_name,
        c.name AS class_name, gp.label AS period_label
      FROM report_card_claims r
      JOIN classes c ON c.id = r.class_id
      JOIN subjects s ON s.id = r.subject_id
      JOIN grading_periods gp ON gp.id = r.grading_period_id
      JOIN school_years sy ON sy.id = gp.school_year_id AND sy.status = 'active'
      WHERE r.status IN ('open', 'pending_exceptional_authorization', 'regenerated')
        OR (r.status = 'corrected' AND r.phase <> 'before')
        OR (r.status = 'corrected' AND r.phase = 'before' AND r.closed_at IS NULL)
      ORDER BY r.created_at ASC
      LIMIT ${limit}
    `);
    return getRows<{
      id: string; status: string; phase: string | null; teacher_outcome: string | null;
      subject_name: string; class_name: string; period_label: string;
    }>(result).map((row) => ({
      claimId: row.id, status: row.status, phase: row.phase, teacherOutcome: row.teacher_outcome,
      subjectName: row.subject_name, className: row.class_name, periodLabel: row.period_label,
    }));
  }
}
