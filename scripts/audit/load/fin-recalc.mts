// Audit T8 : recalcul financier simultané de N écoles via la vraie file `financial-cache`
// (même job que la planification). Mesure la durée de chaque job (cache + actions du
// tableau de bord) et le temps total jusqu'à vidage de la file.
// Usage : SCHEMAS=school_load_01,...  (ou N=20 : les N plus grosses écoles) npx tsx scripts/audit/load/fin-recalc.mts
import { Queue, QueueEvents } from 'bullmq';
import pg from 'pg';

const connection = { host: '127.0.0.1', port: 6390 };
const pool = new pg.Pool({ connectionString: 'postgres://loadt8@127.0.0.1:5544/edutrack_load', max: 1 });
const N = Number(process.env.N ?? 20);
const schemas = process.env.SCHEMAS?.split(',') ?? (await pool.query<{ schema_name: string }>(
  `SELECT t.schema_name FROM public.tenants t JOIN pg_namespace n ON n.nspname = t.schema_name
   WHERE t.status IN ('active', 'trial') ORDER BY (t.schema_name = 'school_perf') DESC, t.schema_name LIKE 'school_load_%' DESC, t.schema_name LIMIT $1`, [N]
)).rows.map((row) => row.schema_name);

const queue = new Queue('financial-cache', { connection });
const events = new QueueEvents('financial-cache', { connection });
await events.waitUntilReady();
const runKey = `t8-${Date.now()}`;
const pending = new Map<string, number>();
const durations: Record<string, number> = {};
const failed: Record<string, string> = {};
const done = new Promise<void>((resolve) => {
  const finish = (jobId: string) => { pending.delete(jobId); if (pending.size === 0) resolve(); };
  events.on('completed', ({ jobId }) => { if (pending.has(jobId)) { durations[jobId] = Date.now() - pending.get(jobId)!; finish(jobId); } });
  events.on('failed', ({ jobId, failedReason }) => { if (pending.has(jobId)) { failed[jobId] = failedReason; finish(jobId); } });
});
const t0 = Date.now();
for (const schemaName of schemas) {
  const jobId = `recalculate-financial-cache-${schemaName}-${runKey}`;
  pending.set(jobId, Date.now());
}
await queue.addBulk(schemas.map((schemaName) => ({
  name: 'recalculate-financial-cache', data: { schemaName },
  opts: { jobId: `recalculate-financial-cache-${schemaName}-${runKey}`, removeOnComplete: true, removeOnFail: 100 },
})));
await done;
const values = Object.values(durations).sort((a, b) => a - b);
console.log(JSON.stringify({
  schools: schemas.length, totalSec: Math.round((Date.now() - t0) / 100) / 10, failed: Object.keys(failed).length,
  failedReasons: [...new Set(Object.values(failed))].slice(0, 3),
  jobSec: { first: values[0] && Math.round(values[0] / 100) / 10, median: values.length ? Math.round(values[Math.floor(values.length / 2)]! / 100) / 10 : null, last: values.at(-1) && Math.round(values.at(-1)! / 100) / 10 },
  perf: durations[`recalculate-financial-cache-school_perf-${runKey}`] ? Math.round(durations[`recalculate-financial-cache-school_perf-${runKey}`]! / 100) / 10 : null,
}));
await events.close(); await queue.close(); await pool.end();
process.exit(0);
