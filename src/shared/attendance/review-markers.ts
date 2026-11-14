import { sql } from 'drizzle-orm';

/**
 * Marqueurs de revue d'un pointage professeur (audit F-T2-01, F-T3-10).
 *
 * Source UNIQUE de la règle SQL : la liste des validations (en attente,
 * historique) et le job de nuit d'auto-approbation s'y réfèrent, pour qu'un
 * pointage que le directeur doit voir ne soit jamais approuvé par le job.
 *
 * Alias attendus : `at` = attendances_teacher, `ts` = time_slots,
 * `s` = schedules.
 */

/** Pointage reçu plus de 2 h après la fin du cours (synchro tardive). */
export const isLateSyncSql = sql`(
  at.synced_at IS NOT NULL
  AND at.synced_at > ((at.date::timestamp + ts.end_time) AT TIME ZONE 'Africa/Abidjan') + INTERVAL '2 hours'
)`;

/** Pointage daté d'un autre jour que celui prévu à l'EDT. */
export const isOffScheduleSql = sql`(EXTRACT(ISODOW FROM at.date)::int <> s.day_of_week)`;
