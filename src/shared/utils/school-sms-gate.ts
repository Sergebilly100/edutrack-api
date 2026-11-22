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
 * Seule une ligne `school_sms_features` qui l'interdit bloque l'envoi : une école sans ligne
 * (données antérieures au plan personnalisé) garde son comportement historique.
 */
export const isSchoolSmsSendingEnabled = async (db: QueryExecutor, schemaName: string): Promise<boolean> => {
  const result = await db.execute(sql`
    SELECT NOT EXISTS (
      SELECT 1
      FROM public.tenants t
      JOIN public.school_sms_features f ON f.tenant_id = t.id
      WHERE t.schema_name = ${schemaName}
        AND (f.is_enabled = false OR f.sms_enabled = false)
    ) AS allowed
  `);
  return getRowsUntyped<{ allowed: boolean }>(result)[0]?.allowed ?? true;
};
