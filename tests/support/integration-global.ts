/**
 * Audit F-T12-07 : nettoyage global en fin de suite d'intégration.
 *
 * Certains tests créent leurs propres écoles (création d'école par l'admin, reprise
 * mi-année, isolation multi-écoles) et en laissaient 3 par passage dans `public.tenants`,
 * plus des schémas `school_test_*` orphelins quand une préparation plantait.
 *
 * Ne touche que la base jetable (DATABASE_URL_TEST) et les préfixes de test ci-dessous ;
 * les écoles de la suite navigateur (`school_test_browser_*`), qui peut partager la base,
 * sont exclues. Rappel : ne jamais lancer deux suites d'intégration en même temps.
 */
import 'dotenv/config';

import pg from 'pg';

const TEST_SCHEMA_PATTERN = '^school_(test_(?!browser_)|c8_target_|reprise_|d6_|c17_)';
/** Tables qui référencent public.tenants : enfants avant parents. */
const TENANT_CHILD_TABLES = [
  'admin_access_log',
  'audit_financial_events',
  'school_sms_features',
  'edutrack_commission_records',
  'subscriptions',
  'sms_templates',
];

export const purgeTestTenants = async (connectionString: string): Promise<{ tenants: number; schemas: number }> => {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    await client.query('BEGIN');
    const tenants = await client.query<{ id: string }>(
      'SELECT id FROM public.tenants WHERE schema_name ~ $1',
      [TEST_SCHEMA_PATTERN]
    );
    const ids = tenants.rows.map((row) => row.id);
    if (ids.length > 0) {
      for (const table of TENANT_CHILD_TABLES) {
        await client.query(`DELETE FROM public.${table} WHERE tenant_id = ANY($1::uuid[])`, [ids]);
      }
      await client.query('DELETE FROM public.tenants WHERE id = ANY($1::uuid[])', [ids]);
    }
    await client.query('COMMIT');

    const schemas = await client.query<{ nspname: string }>(
      'SELECT nspname FROM pg_namespace WHERE nspname ~ $1',
      [TEST_SCHEMA_PATTERN]
    );
    for (const { nspname } of schemas.rows) {
      await client.query(`DROP SCHEMA IF EXISTS "${nspname.replaceAll('"', '""')}" CASCADE`);
    }
    return { tenants: ids.length, schemas: schemas.rows.length };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
};

export default function setup(): () => Promise<void> {
  return async () => {
    const connectionString = process.env.DATABASE_URL_TEST;
    if (!connectionString) return;
    const result = await purgeTestTenants(connectionString);
    if (result.tenants > 0 || result.schemas > 0) {
      process.stdout.write(`[integration] nettoyage : ${result.tenants} école(s) et ${result.schemas} schéma(s) de test supprimés\n`);
    }
  };
}
