import { sql } from 'drizzle-orm';

import { withTenantSchema } from '../../shared/database/db.js';
import { courseToleranceFlagsCteSql, isBeyondCourseToleranceSql, isLateSyncSql, isOffScheduleSql, sessionRealHoursSql } from '../../shared/attendance/review-markers.js';
import { recomputeSalaryRecords } from '../../shared/salary/salary-recompute.js';
import { logger } from '../../shared/observability/logger.js';
import { processInBatches } from '../../shared/utils/batch-process.js';
import type { QueryExecutor } from './attendance.repository.js';

const TENANT_BATCH_SIZE = Number(process.env.GEO_AUTO_APPROVE_BATCH_SIZE ?? 10);

/**
 * Auto-approve les validations géo en attente depuis plus de 7 jours
 *
 * SÉRIEUX FIX : Évite les heures payées bloquées indéfiniment
 * Job appelé quotidiennement par le scheduler
 *
 * Audit F-T3-10 : l'ancienneté se compte depuis la synchronisation
 * (`synced_at`, repli `checked_in_at` pour l'historique), et un pointage marqué
 * « synchro tardive » ou « hors jour EDT » (mêmes règles SQL que la liste des
 * validations : `shared/attendance/review-markers.ts`) n'est JAMAIS approuvé
 * automatiquement : seul le directeur le décide.
 */

const AUTO_APPROVE_AFTER_DAYS = 7; // Nombre de jours après lesquels les validations géo en attente seront auto-approuvées

/**
 * Audit F2-U4-03 (décision de Serge, Q2-U4-3) : une séance auto-approuvée DOIT rester payable. Avant, le job posait
 * `approved` sans `validated_hours` (la séance valait 0 h et disparaissait de la file, sans notification). Désormais :
 * - arrivée ET fin dans les tolérances de l'école → approuvée avec les heures PRÉVUES du créneau (en mode heures
 *   prévues, il n'y a pas de tolérance à juger : heures prévues) ;
 * - sinon (« heures courtes », ou fin de cours inconnue en mode heures réelles) → reste en attente : seul le
 *   directeur la décide.
 * Les fiches de salaire des mois concernés sont recalculées dans la même transaction.
 */
export const autoApproveOldGeoValidations = async (
  db: QueryExecutor,
  schemaName: string
): Promise<number> => {
  const approved = await db.transaction(async (tx) => {
    const result = await tx.execute<{ teacher_id: string; date: string }>(sql`
      WITH feature_flags AS (${courseToleranceFlagsCteSql}),
      eligible AS (
        SELECT at.id,
               ROUND((EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 3600.0)::numeric, 2) AS planned_hours
        FROM attendances_teacher at
        INNER JOIN schedules s ON s.id = at.schedule_id
        INNER JOIN time_slots ts ON ts.id = s.time_slot_id
        WHERE at.validation_status = 'pending'
          AND at.geo_status = 'suspicious'
          AND COALESCE(at.synced_at, at.checked_in_at) < (NOW() - INTERVAL '${sql.raw(String(AUTO_APPROVE_AFTER_DAYS))} days')
          AND NOT (${isLateSyncSql} OR ${isOffScheduleSql})
          -- Tolérances : seulement pour un cours pointé en mode « heures réelles » (comme la liste des validations) ;
          -- si la fin du cours est inconnue dans ce mode, la séance reste en attente (jamais auto-approuvée à l'aveugle).
          AND NOT (${sessionRealHoursSql} AND COALESCE(${isBeyondCourseToleranceSql}, true))
        FOR UPDATE OF at
      )
      UPDATE attendances_teacher AS at
      SET
        validation_status = 'approved',
        validated_hours = e.planned_hours,
        validated_at = NOW(),
        geo_status = 'verified'
      FROM eligible e
      WHERE at.id = e.id
      RETURNING at.teacher_id::text AS teacher_id, at.date::text AS date
    `);
    const rows = result.rows ?? [];
    const months = new Map<string, { teacherId: string; monthStart: string; monthEnd: string }>();
    for (const row of rows) {
      const monthStart = `${row.date.slice(0, 7)}-01`;
      const key = `${row.teacher_id}|${monthStart}`;
      if (months.has(key)) continue;
      const [year, month] = [Number(row.date.slice(0, 4)), Number(row.date.slice(5, 7))];
      const monthEnd = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
      months.set(key, { teacherId: row.teacher_id, monthStart, monthEnd });
    }
    for (const month of months.values()) {
      await recomputeSalaryRecords(tx as never, month);
    }
    return rows.length;
  });

  if (approved > 0) {
    logger.info({ count: approved, schemaName }, '[geo-auto-approve] approved pending validations');
  }

  return approved;
};

// Job pour tous les tenants, appelé quotidiennement par le scheduler
// et aussi manuellement si besoin pour rattraper les validations en attente
export const runGeoAutoApproveForAllTenants = async (): Promise<void> => {
  const tenantsResult = await withTenantSchema('public', async (publicDb) => { // On utilise le schéma public pour récupérer la liste des tenants actifs, car les informations sur les tenants sont stockées dans ce schéma partagé.  
    return publicDb.execute<{ schema_name: string }>(sql`
      SELECT schema_name
      FROM tenants
      WHERE status IN ('active', 'trial')
      ORDER BY schema_name ASC
    `);
  });

  const tenants = tenantsResult.rows;
  await processInBatches(
    tenants,
    TENANT_BATCH_SIZE,
    async (tenant) => {
      await withTenantSchema(tenant.schema_name, async (tenantDb) => {
        await autoApproveOldGeoValidations(tenantDb, tenant.schema_name);
      });
    },
    (tenant, error) => {
      logger.error(
        {
          schemaName: tenant.schema_name,
          err: error instanceof Error ? error.message : String(error),
        },
        '[geo-auto-approve] failed for tenant'
      );
    }
  );
};
