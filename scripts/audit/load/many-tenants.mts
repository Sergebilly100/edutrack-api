// Audit T8 : porte la base isolée à TARGET écoles (schémas migrés + ligne public.tenants) pour
// mesurer la console super-admin et les tâches qui parcourent toutes les écoles.
// Usage : source load-env.sh && TARGET=500 npx tsx scripts/audit/load/many-tenants.mts
import pg from 'pg';

const url = process.env.DATABASE_URL ?? '';
if (!/127\.0\.0\.1:554[45]\/edutrack_load$/.test(url)) throw new Error('refus : base non isolée');
const TARGET = Number(process.env.TARGET ?? 500);
const { createTenantSchema } = await import('../../../src/shared/database/tenant-init.js');
const pool = new pg.Pool({ connectionString: url, max: 2 });
const count = async () => Number((await pool.query(`SELECT count(*) FROM public.tenants t JOIN pg_namespace n ON n.nspname = t.schema_name`)).rows[0].count);
let current = await count();
const t0 = Date.now();
for (let index = 1; current < TARGET; index += 1) {
  const schema = `school_many_${String(index).padStart(3, '0')}`;
  if ((await pool.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [schema])).rowCount) continue;
  await createTenantSchema(schema);
  await pool.query(`INSERT INTO public.tenants (name, subdomain, schema_name, plan, status, max_users, onboarding_completed)
    VALUES ($1, $2, $3, 'essential', 'active', 10, true) ON CONFLICT (schema_name) DO NOTHING`, [`Multi ${index}`, `many-${index}`, schema]);
  current += 1;
  if (index % 50 === 0) console.log(`${current} écoles (${Math.round((Date.now() - t0) / 1000)} s)`);
}
console.log(JSON.stringify({ schools: await count(), seconds: Math.round((Date.now() - t0) / 1000) }));
await pool.end();
process.exit(0);
