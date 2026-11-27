// Sonde ciblée (Fix-Lot 7 bis) : pour chaque URL, durée et 3 requêtes SQL les plus coûteuses (pg_stat_statements). Usage : npx tsx scripts/audit/u8-probe.mts /api/v1/classes ...
import pg from 'pg';
const pool = new pg.Pool({ connectionString: 'postgres://u8@127.0.0.1:55440/edutrack_u8', max: 1 });
const BASE = 'http://127.0.0.1:3997', SCHEMA = 'school_perf';
const login = await fetch(`${BASE}/api/v1/auth/login/teacher`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tenant-schema': SCHEMA }, body: JSON.stringify({ identifier: '2250799000001', password: 'PerfAudit2026!' }) });
const { accessToken } = (await login.json()) as { accessToken: string };
for (const url of process.argv.slice(2)) {
  await fetch(BASE + url, { headers: { authorization: `Bearer ${accessToken}`, 'x-tenant-schema': SCHEMA } }); // chauffe
  await pool.query('SELECT pg_stat_statements_reset()');
  const t0 = Date.now();
  const r = await fetch(BASE + url, { headers: { authorization: `Bearer ${accessToken}`, 'x-tenant-schema': SCHEMA } });
  await r.arrayBuffer();
  console.log(`\n=== ${url} : ${Date.now() - t0} ms (${r.status})`);
  const q = await pool.query(`SELECT round(total_exec_time::numeric,1) ms, calls, rows, left(regexp_replace(query, '\\s+', ' ', 'g'), 230) q FROM pg_stat_statements WHERE query NOT LIKE '%pg_stat_statements%' ORDER BY total_exec_time DESC LIMIT 3`);
  for (const row of q.rows) console.log(`${String(row.ms).padStart(8)} ms x${row.calls} rows=${row.rows}  ${row.q}`);
}
await pool.end();
