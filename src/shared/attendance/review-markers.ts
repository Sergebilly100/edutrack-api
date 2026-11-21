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

/**
 * Les « heures réelles » étaient-elles actives quand ce pointage a été fait ?
 * Instantané mémorisé au pointage (`at.real_hours_enabled`) ; à défaut, option
 * actuelle de l'école. Évite qu'activer ou désactiver l'option fasse
 * réapparaître ou disparaître des cours déjà faits dans les validations.
 *
 * Attend une CTE `feature_flags` exposant `use_real_hours`.
 */
export const sessionRealHoursSql = sql`COALESCE(at.real_hours_enabled, COALESCE((SELECT use_real_hours FROM feature_flags), false))`;

/** Pointage reçu plus de 2 h après la fin du cours (synchro tardive). */
export const isLateSyncSql = sql`(
  at.synced_at IS NOT NULL
  AND at.synced_at > ((at.date::timestamp + ts.end_time) AT TIME ZONE 'Africa/Abidjan') + INTERVAL '2 hours'
)`;

/** Pointage daté d'un autre jour que celui prévu à l'EDT. */
export const isOffScheduleSql = sql`(EXTRACT(ISODOW FROM at.date)::int <> s.day_of_week)`;

/**
 * Heures courtes : temps de cours effectué inférieur au temps prévu, au-delà
 * des tolérances de l'école (même règle que le check-out, attendance.service) :
 * - retard à l'arrivée supérieur à la tolérance de retard de l'école
 *   (`public.tenants.teacher_late_tolerance_minutes`, exposée en
 *   `late_arrival_tolerance_minutes` par la CTE) ;
 * - ou fin de cours plus tôt que la fin du créneau de plus de
 *   `checkout_tolerance_minutes`. Sans heure de fin enregistrée, on compare
 *   la durée mesurée (`actual_minutes`) à la durée prévue.
 *
 * Attend une CTE `feature_flags` exposant les deux tolérances.
 */
export const isBeyondCourseToleranceSql = sql`(
  (
    at.checked_in_at IS NOT NULL
    AND at.checked_in_at > ((at.date::timestamp + ts.start_time) AT TIME ZONE 'Africa/Abidjan')
      + make_interval(mins => (SELECT late_arrival_tolerance_minutes FROM feature_flags))
  )
  OR CASE
    WHEN COALESCE(at.checked_out_at, at.room_scan_end_at) IS NOT NULL
      THEN COALESCE(at.checked_out_at, at.room_scan_end_at)
        < ((at.date::timestamp + ts.end_time) AT TIME ZONE 'Africa/Abidjan')
          - make_interval(mins => (SELECT checkout_tolerance_minutes FROM feature_flags))
    ELSE at.actual_minutes
      < (EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 60.0) - (SELECT checkout_tolerance_minutes FROM feature_flags)
  END
)`;
