import { sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

type QueryExecutor = NodePgDatabase<Record<string, unknown>>;

/**
 * Règles uniques de paie (audit T7c : F-T7-13, F-T7-14, F-T7-15).
 *
 * Avant, trois recalculs (calcul du mois, validations, écouteur après
 * check-out/paiement) appliquaient des règles différentes : séances en revue
 * payables, fiches soldées repassées « à payer », mois passés recalculés au
 * salaire actuel. Tous passent désormais par ce module.
 */

/** Indicateur « heures réelles » de l'école courante (schéma en search_path). */
export const useRealHoursSql = sql`COALESCE((
  SELECT f.use_real_hours
  FROM public.tenants t
  LEFT JOIN public.school_sms_features f ON f.tenant_id = t.id
  WHERE t.schema_name = current_schema()
  LIMIT 1
), false)`;

/**
 * Heures d'une séance (`at` = attendances_teacher, `ts` = time_slots) :
 * 1. validée par le directeur → heures validées ;
 * 2. en revue ou rejetée → 0 (jamais payable avant décision) ;
 * 3. heures validées automatiquement au check-out → ces heures ;
 * 4. heures réelles sans check-out → 0 jusqu'à décision du directeur via
 *    « scan de fin manquant » (Q-T7c-1) ;
 * 5. sinon → durée prévue du créneau.
 *
 * Les minutes mesurées ne sont jamais payées d'office : tant que la direction
 * n'a pas accordé d'heures réelles (étape 1), on compte les heures prévues.
 * Une séance courte passe « à valider » au check-out (étape 2), et une séance
 * pointée avant l'activation des heures réelles garde ses heures prévues.
 *
 * « Heures réelles » s'entend à l'heure du POINTAGE : `at.real_hours_enabled`
 * mémorise la règle alors en vigueur, donc activer ou désactiver l'option plus
 * tard ne modifie jamais les heures d'un cours déjà fait. L'option actuelle
 * (`useRealHours`) ne sert que si la séance n'a pas d'instantané (NULL).
 *
 * `slotHours` : heures prévues du créneau (expression SQL), pour les requêtes
 * où l'alias `ts` n'est pas disponible.
 */
export const attendanceHoursFromSlotSql = (
  slotHours: SQL,
  useRealHours: SQL = useRealHoursSql
): SQL => sql`
  CASE
    WHEN at.validation_status = 'approved' THEN COALESCE(at.validated_hours, 0)
    WHEN at.validation_status IN ('pending', 'rejected') THEN 0
    WHEN at.validated_hours IS NOT NULL THEN at.validated_hours
    WHEN COALESCE(at.real_hours_enabled, ${useRealHours}) AND at.actual_minutes IS NULL THEN 0
    ELSE ${slotHours}
  END
`;

export const attendanceHoursSql = (useRealHours: SQL = useRealHoursSql): SQL =>
  attendanceHoursFromSlotSql(sql`EXTRACT(EPOCH FROM (ts.end_time - ts.start_time)) / 3600.0`, useRealHours);

/**
 * Séance dont les heures ne sont PAS encore décidées : elles valent 0 h dans
 * `attendanceHoursSql` en attendant la direction (revue en attente, ou heures
 * réelles sans fin de cours). Sert à prévenir avant un paiement : ces heures
 * s'ajouteront (vacataire) une fois validées. Alias `at` ; statut présent / en
 * retard / excusé à vérifier par l'appelant (`countedAttendanceJoinSql`).
 */
export const hoursAwaitingDecisionSql = (useRealHours: SQL = useRealHoursSql): SQL => sql`(
  at.validation_status = 'pending'
  OR (
    at.validation_status = 'not_required'
    AND at.validated_hours IS NULL
    AND at.actual_minutes IS NULL
    AND COALESCE(at.real_hours_enabled, ${useRealHours})
  )
)`;

/** Séances comptées : prof présent, en retard ou excusé, hors occurrence annulée. */
export const countedAttendanceJoinSql = sql`
  FROM attendances_teacher at
  INNER JOIN schedules s ON s.id = at.schedule_id
  INNER JOIN time_slots ts ON ts.id = s.time_slot_id
  WHERE at.status IN ('present', 'late', 'excused')
    AND NOT EXISTS (
      SELECT 1 FROM schedule_exceptions se
      WHERE se.schedule_id = at.schedule_id AND se.exception_date = at.date
    )
`;

/**
 * Recalcule les fiches existantes d'un mois (un prof ou tous).
 *
 * - Montant : vacataire = heures × taux de la fiche ; permanent = salaire
 *   actuel tant que rien n'est payé, puis montant figé (F-T7-15).
 * - Statut : jamais rétrogradé depuis « payé » ni « contesté » (Q-T7c-2 : un
 *   ajout d'heures sur un mois soldé reste un complément à payer, pas un
 *   impayé) ; sinon déduit des paiements enregistrés (F-T7-13).
 */
export const recomputeSalaryRecords = async (
  db: QueryExecutor,
  params: { monthStart: string; monthEnd: string; teacherId?: string }
): Promise<void> => {
  const teacherFilter = params.teacherId
    ? sql`AND sr.teacher_id = ${params.teacherId}::uuid`
    : sql``;
  const attendanceTeacherFilter = params.teacherId
    ? sql`AND at.teacher_id = ${params.teacherId}::uuid`
    : sql``;

  await db.execute(sql`
    WITH totals AS (
      SELECT at.teacher_id, COALESCE(SUM(${attendanceHoursSql()}), 0)::numeric(8,2) AS hours_done
      ${countedAttendanceJoinSql}
        AND at.date BETWEEN ${params.monthStart}::date AND ${params.monthEnd}::date
        ${attendanceTeacherFilter}
      GROUP BY at.teacher_id
    ),
    payments AS (
      SELECT
        sp.salary_record_id,
        COUNT(*)::int AS payments_count,
        COALESCE(SUM(sp.amount_fcfa), 0)::int AS paid_amount,
        COALESCE(SUM(sp.hours_paid), 0)::numeric(8,2) AS paid_hours
      FROM salary_payments sp
      INNER JOIN salary_records sr ON sr.id = sp.salary_record_id
      WHERE sr.period_month = ${params.monthStart}::date
        ${teacherFilter}
      GROUP BY sp.salary_record_id
    ),
    next AS (
      SELECT
        sr.id,
        -- Contrat du MOIS de la fiche (mémorisé), pas le contrat actuel du professeur : un permanent
        -- payé puis devenu vacataire garde son salaire fixe quand on recalcule ce mois.
        COALESCE(sr.contract_type, t.type)::text AS teacher_type,
        COALESCE(totals.hours_done, 0)::numeric(8,2) AS hours_done,
        COALESCE(p.payments_count, 0) AS payments_count,
        COALESCE(p.paid_amount, 0) AS paid_amount,
        COALESCE(p.paid_hours, 0) AS paid_hours,
        (COALESCE(p.payments_count, 0) > 0 OR sr.paid_at IS NOT NULL OR sr.status = 'paid') AS has_payment,
        CASE
          WHEN COALESCE(sr.contract_type, t.type)::text = 'permanent' THEN
            CASE
              WHEN COALESCE(p.payments_count, 0) > 0 OR sr.paid_at IS NOT NULL OR sr.status = 'paid'
                THEN sr.total_fcfa
              ELSE COALESCE(t.monthly_salary, sr.total_fcfa)
            END
          ELSE ROUND(COALESCE(totals.hours_done, 0) * sr.hourly_rate)::int
        END AS total_fcfa,
        sr.status AS current_status
      FROM salary_records sr
      INNER JOIN teachers t ON t.id = sr.teacher_id
      LEFT JOIN totals ON totals.teacher_id = sr.teacher_id
      LEFT JOIN payments p ON p.salary_record_id = sr.id
      WHERE sr.period_month = ${params.monthStart}::date
        ${teacherFilter}
    )
    UPDATE salary_records sr
    SET
      hours_done = next.hours_done,
      total_fcfa = next.total_fcfa,
      status = CASE
        WHEN next.current_status IN ('paid', 'disputed') THEN next.current_status
        -- Permanent : soldé si les paiements couvrent le montant (une fiche
        -- historique marquée payée sans ligne de paiement est soldée).
        WHEN next.teacher_type = 'permanent'
          AND (next.paid_amount >= next.total_fcfa OR (next.has_payment AND next.payments_count = 0))
          THEN 'paid'::salary_status
        WHEN next.teacher_type <> 'permanent' AND next.hours_done > 0 AND next.paid_hours >= next.hours_done
          THEN 'paid'::salary_status
        WHEN next.teacher_type <> 'permanent' AND next.hours_done <= 0 AND NOT next.has_payment
          THEN 'nothing_to_pay'::salary_status
        ELSE 'pending'::salary_status
      END,
      updated_at = NOW()
    FROM next
    WHERE sr.id = next.id
  `);
};
