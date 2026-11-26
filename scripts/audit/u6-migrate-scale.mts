/**
 * Audit n°2 - U6 : mesure des migrations 0108 -> 0124 sur N écoles (base JETABLE uniquement).
 *
 * Usage (jamais sur la base "edutrack") :
 *   DATABASE_URL=postgresql://edutrack@localhost:5432/edutrack_audit_u0 U6_SCHOOLS=100 \
 *     npx tsx scripts/audit/u6-migrate-scale.mts setup     # crée N écoles migrées jusqu'à 0107
 *   (puis lancer le CLI réel, depuis un dossier sans .env : migrate-all-tenants.ts)
 *   ... mts cleanup                                         # supprime les écoles u6
 *   ... mts probe 90                                        # sonde de latence sur public pendant 90 s
 *
 * Aucune lecture de .env : l'URL vient de l'environnement.
 */
import { performance } from 'node:perf_hooks';

import { Pool } from 'pg';

import { applyTenantMigrations, loadMigrationFiles } from '../../src/shared/database/migration-runner.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL requis');
if (/\/edutrack($|\?)/.test(url)) throw new Error('Refus : base "edutrack" interdite');
const COUNT = Number(process.env.U6_SCHOOLS ?? 100);
const name = (index: number) => `school_u6_${String(index).padStart(4, '0')}`;
const mode = process.argv[2];

const percentile = (values: number[], p: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
};

const main = async (): Promise<void> => {
  const pool = new Pool({ connectionString: url, max: 3 });
  try {
    if (mode === 'setup') {
      const all = await loadMigrationFiles();
      const upTo0107 = all.filter((file) => file.name.slice(0, 4) <= '0107');
      console.log(`${all.length} migrations connues, ${upTo0107.length} jusqu'à 0107, ${COUNT} écoles`);
      const started = performance.now();
      const client = await pool.connect();
      try {
        for (let i = 1; i <= COUNT; i += 1) {
          await client.query(
            `INSERT INTO public.tenants (name, subdomain, schema_name) VALUES ($1, $2, $3) ON CONFLICT (schema_name) DO NOTHING`,
            [`U6 ecole ${i}`, `u6-${String(i).padStart(4, '0')}`, name(i)],
          );
          await applyTenantMigrations(client, name(i), { files: upTo0107 });
          if (i % 25 === 0) console.log(`  ${i} écoles prêtes (${Math.round(performance.now() - started)} ms)`);
        }
      } finally {
        client.release();
      }
      console.log(`setup terminé : ${Math.round(performance.now() - started)} ms pour ${COUNT} écoles (0000-0107)`);
    } else if (mode === 'cleanup') {
      const client = await pool.connect();
      try {
        const { rows } = await client.query<{ schema_name: string }>(`SELECT schema_name FROM public.tenants WHERE schema_name LIKE 'school_u6_%'`);
        for (const row of rows) await client.query(`DROP SCHEMA IF EXISTS "${row.schema_name}" CASCADE`);
        await client.query(`DELETE FROM public.tenants WHERE schema_name LIKE 'school_u6_%'`);
        console.log(`${rows.length} écoles u6 supprimées`);
      } finally {
        client.release();
      }
    } else if (mode === 'probe') {
      const seconds = Number(process.argv[3] ?? 60);
      const probePool = new Pool({ connectionString: url, max: 1 });
      const latencies: number[] = [];
      const end = Date.now() + seconds * 1000;
      while (Date.now() < end) {
        const t = performance.now();
        await probePool.query(`SELECT count(*) FROM public.tenants t LEFT JOIN public.subscriptions s ON s.tenant_id = t.id LEFT JOIN public.school_sms_features f ON f.tenant_id = t.id`);
        latencies.push(performance.now() - t);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await probePool.end();
      console.log(JSON.stringify({
        requetes: latencies.length,
        p50_ms: +percentile(latencies, 50).toFixed(1),
        p99_ms: +percentile(latencies, 99).toFixed(1),
        max_ms: +Math.max(...latencies).toFixed(1),
      }));
    } else {
      throw new Error('mode attendu : setup | cleanup | probe');
    }
  } finally {
    await pool.end();
  }
};

main().catch((error: Error) => { console.error(error.message); process.exit(1); });
