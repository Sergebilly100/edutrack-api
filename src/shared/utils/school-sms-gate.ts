import { sql } from 'drizzle-orm';

import { getRowsUntyped } from './db-helpers.js';

type QueryExecutor = {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
};

/** Motif journalisé quand un SMS est retenu par le plan de l'école. */
export const SMS_DISABLED_BY_PLAN_MESSAGE = 'SMS désactivés par le plan de l’école';

/**
 * Plan de l'école (`shared/utils/school-plan.ts`) : en plan 1, aucun SMS ne part pour l'école,
 * quel que soit son destinataire (parents, directeur, identifiants, relances). E-mail, in-app
 * et Web Push ne sont pas concernés.
 *
 * Même lecture que la console (`readSchoolPlan`) : une école sans ligne `school_sms_features`
 * est lue en plan 1, donc aucun SMS ne part (F2-U5-08). Seule une ligne qui l'autorise
 * explicitement (`is_enabled` et `sms_enabled`) laisse passer l'envoi.
 */
export const isSchoolSmsSendingEnabled = async (db: QueryExecutor, schemaName: string): Promise<boolean> => {
  const result = await db.execute(sql`
    SELECT EXISTS (
      SELECT 1
      FROM public.tenants t
      JOIN public.school_sms_features f ON f.tenant_id = t.id
      WHERE t.schema_name = ${schemaName}
        AND f.is_enabled = true AND f.sms_enabled = true
    ) AS allowed
  `);
  return getRowsUntyped<{ allowed: boolean }>(result)[0]?.allowed ?? false;
};
