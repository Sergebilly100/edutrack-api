import { sql, type SQL } from 'drizzle-orm';

/** The sole authorization predicate for a conduct decision class.
 * Callers must bind `classes c` and `school_years sy` in the same query.
 */
export const authorizedConductClass = (userId: string, canFinalize: boolean) => sql`
  c.is_active = true AND EXISTS (
    SELECT 1 FROM users u
    WHERE u.id = ${userId}::uuid AND u.is_active = true AND (
      (sy.conduct_decision_mode = 'homeroom' AND EXISTS (
        SELECT 1 FROM teachers t
        WHERE t.id = c.homeroom_teacher_id AND t.user_id = u.id
      )) OR
      (sy.conduct_decision_mode = 'direction' AND u.role = 'director') OR
      (sy.conduct_decision_mode = 'delegated' AND ${canFinalize} AND u.role = 'staff'
        AND EXISTS (
          SELECT 1 FROM position_assignments pa
          INNER JOIN admin_positions ap ON ap.id = pa.position_id
          WHERE pa.user_id = u.id AND ap.permissions @> '["conduct.finalize"]'::jsonb
        )
        AND EXISTS (
          SELECT 1 FROM educator_assignments ea
          WHERE ea.user_id = u.id AND (ea.class_id = c.id OR ea.level_id = c.level_id)
        ))
    )
  )
`;

/** Prof principal qui arrête la note de conduite de la classe (mode « homeroom »).
 * Décision de Serge (nov. 2026) : il ne donne pas d'avis dans cette classe, il décide.
 */
export const homeroomConductDecider = (teacherId: SQL, classId: SQL) => sql`EXISTS (
  SELECT 1 FROM classes decider_class
  INNER JOIN school_years decider_year ON decider_year.id = decider_class.school_year_id
  WHERE decider_class.id = ${classId}
    AND decider_year.conduct_decision_mode = 'homeroom'
    AND decider_class.homeroom_teacher_id = ${teacherId}
)`;
