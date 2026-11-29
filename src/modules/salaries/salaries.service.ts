import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { monthBoundsFromDate } from '../../shared/utils/date.js';
import { getRowsUntyped as getRows } from '../../shared/utils/db-helpers.js';
import { on } from '../../shared/events/event-bus.js';
import { withTenantSchema } from '../../shared/database/db.js';
import { logger } from '../../shared/observability/logger.js';
import { recomputeSalaryRecords } from '../../shared/salary/salary-recompute.js';

type QueryExecutor = NodePgDatabase<Record<string, unknown>>;

export class SalariesModuleError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string
  ) {
    super(message);
    this.name = 'SalariesModuleError';
  }
}

export class SalariesService {
  constructor(private readonly db: QueryExecutor) {}

  /**
   * Recalcule le salary_record d'un prof pour un mois en lisant l'état courant
   * de attendances_teacher, y compris end_scan_action_cancelled_at.
   *
   * Règles de paie uniques (audit T7c, src/shared/salary/salary-recompute.ts).
   * Ce recalcul repart des données brutes :
   * - Si une sanction a été annulée (end_scan_action_cancelled_at IS NOT NULL),
   *   la session est réintégrée au calcul.
   * - Si validation_status = 'approved', validated_hours est utilisé tel quel.
   * - Si validation_status = 'rejected', 0 heures comptabilisées.
   */
  async recalculateForTeacherMonth(params: {
    teacherId: string;
    month: string;
  }): Promise<{ updated: boolean }> {

    const { monthStart, monthEnd } = monthBoundsFromDate(`${params.month}-01`);

    // Vérifier que le teacher existe
    const teacherResult = await this.db.execute<{ id: string }>(sql`
      SELECT id::text FROM teachers WHERE id = ${params.teacherId}::uuid LIMIT 1
    `);
    if (getRows<{ id: string }>(teacherResult).length === 0) {
      throw new SalariesModuleError('Professeur introuvable.', 404, 'TEACHER_NOT_FOUND');
    }

    // Vérifier que le salary_record existe pour ce mois
    const recordResult = await this.db.execute<{ id: string }>(sql`
      SELECT id::text FROM salary_records
      WHERE teacher_id = ${params.teacherId}::uuid
        AND period_month = ${monthStart}::date
      LIMIT 1
    `);
    if (getRows<{ id: string }>(recordResult).length === 0) {
      throw new SalariesModuleError('Fiche de salaire introuvable pour cette période.', 404, 'SALARY_RECORD_NOT_FOUND');
    }

    await recomputeSalaryRecords(this.db, { monthStart, monthEnd, teacherId: params.teacherId });

    return { updated: true };
  }

  /**
   * Recalcule tous les salary_records d'un mois pour l'ensemble des profs.
   * Utile après une annulation groupée de sanctions ou une correction de données.
   */
  async recalculateAllForMonth(params: {
    month: string;
  }): Promise<{ updatedCount: number }> {

    const { monthStart, monthEnd } = monthBoundsFromDate(`${params.month}-01`);

    const result = await this.db.execute<{ teacher_id: string }>(sql`
      SELECT teacher_id::text FROM salary_records
      WHERE period_month = ${monthStart}::date
    `);

    const teacherIds = getRows<{ teacher_id: string }>(result).map((r) => r.teacher_id);
    if (teacherIds.length === 0) {
      return { updatedCount: 0 };
    }

    await recomputeSalaryRecords(this.db, { monthStart, monthEnd });

    return { updatedCount: teacherIds.length };
  }
}

export const buildSalariesService = (db: QueryExecutor): SalariesService =>
  new SalariesService(db);

const recalculateSalaryForEvent = async (params: {
  schemaName: string;
  teacherId: string;
  month: string;
  eventName: string;
}): Promise<void> => {
  try {
    await withTenantSchema(params.schemaName, async (tenantDb) => {
      const service = buildSalariesService(tenantDb);
      await service.recalculateForTeacherMonth({
        teacherId: params.teacherId,
        month: params.month,
      });
    });
  } catch (error) {
    if (error instanceof SalariesModuleError && error.code === 'SALARY_RECORD_NOT_FOUND') {
      return;
    }

    logger.error(
      {
        err: error instanceof Error ? error.message : 'unknown',
        schemaName: params.schemaName,
        teacherId: params.teacherId,
      },
      `[salaries] ${params.eventName} listener failed (non-blocking)`
    );
  }
};

export const registerSalaryEventListeners = (): void => {
  on('teacher.checkout_completed', (payload) => {
    void recalculateSalaryForEvent({
      schemaName: payload.schemaName,
      teacherId: payload.teacherId,
      month: payload.monthStart.slice(0, 7),
      eventName: 'teacher.checkout_completed',
    });
  });

  // Après chaque paiement de salaire (online ou sync offline), recalculer
  // le salary_record pour intégrer les modifications d'attendance intervenues
  // entre la dernière compute et le paiement (validations, sanctions, annulations).
  on('salary.payment_recorded', (payload) => {
    void recalculateSalaryForEvent({
      schemaName: payload.schemaName,
      teacherId: payload.teacherId,
      month: payload.periodMonth,
      eventName: 'salary.payment_recorded',
    });
  });
};
