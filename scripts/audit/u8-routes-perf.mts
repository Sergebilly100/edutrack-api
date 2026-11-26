// Audit U8 : balayage de TOUTES les routes GET sur l'école volumineuse (school_perf) de la base isolée
// 127.0.0.1:55440/edutrack_u8. Pour chaque route : statut, taille, nombre d'éléments, durée (1 froide + 5 chaudes),
// nombre de requêtes SQL (pg_stat_statements remis à zéro avant l'appel).
// Usage : voir archives/audit-prod/audit-2/08-performance.md §2.
//   BASE=http://127.0.0.1:3997 MATRIX=archives/.../01-routes-matrix-2.csv OUT=... npx tsx scripts/audit/u8-routes-perf.mts
import 'dotenv/config';
import { readFileSync, writeFileSync } from 'node:fs';
import pg from 'pg';

const DB = 'postgres://u8@127.0.0.1:55440/edutrack_u8';
const BASE = process.env.BASE ?? 'http://127.0.0.1:3997';
const SCHEMA = process.env.PERF_SCHEMA ?? 'school_perf';
const MATRIX = process.env.MATRIX ?? '../archives/audit-prod/audit-2/01-routes-matrix-2.csv';
const OUT = process.env.OUT ?? '../archives/audit-prod/audit-2/08-routes-perf.csv';
const WARM = Number(process.env.WARM ?? 5);
const ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : null;

const pool = new pg.Pool({ connectionString: DB, max: 2 });
const one = async (sql: string) => (await pool.query(sql)).rows[0] ?? {};
const ids = async (table: string, extra = '') => (await pool.query(`SELECT id FROM "${SCHEMA}".${table} ${extra} LIMIT 1`)).rows[0]?.id as string | undefined;

const login = await fetch(`${BASE}/api/v1/auth/login/teacher`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-tenant-schema': SCHEMA },
  body: JSON.stringify({ identifier: '2250799000001', password: 'PerfAudit2026!' }),
});
const { accessToken: directorToken } = (await login.json()) as { accessToken?: string };
if (!directorToken) throw new Error(`login ${login.status}`);
const ROLE = process.env.ROLE ?? 'director'; // director | teacher | parent

// Jeton super_admin (routes /admin) : signé avec la clé de l'environnement, comme les tests d'intégration.
const { signAccessToken } = await import('../../src/modules/auth/auth.service.js');
const tenant = await one(`SELECT id FROM public.tenants WHERE schema_name = '${SCHEMA}'`);
const director = await ids('users', `WHERE role = 'director'`);
const adminToken = await signAccessToken({ sub: director!, role: 'super_admin', schemaName: SCHEMA, tenantId: tenant.id } as never);

const ctx: Record<string, string | undefined> = {
  student: await ids('students'), teacher: await ids('teachers'), class: await ids('classes'), level: await ids('levels'),
  year: await ids('school_years', "WHERE status = 'active'"), room: await ids('rooms'), schedule: await ids('schedules'), payment: await ids('payments'),
  period: await ids('schedule_periods'), enrollment: await ids('enrollments'), user: await ids('users', `WHERE role = 'teacher'`),
  tenant: tenant.id as string,
};
const parentRow = (await pool.query(`SELECT id, parent_phone FROM "${SCHEMA}".students ORDER BY matricule LIMIT 1`)).rows[0] as { id: string; parent_phone: string };
const parentStudents = [parentRow.id];
let accessToken = directorToken;
if (ROLE === 'teacher') {
  const r = await fetch(`${BASE}/api/v1/auth/login/teacher`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-tenant-schema': SCHEMA }, body: JSON.stringify({ identifier: '2250500000001', password: 'PerfAudit2026!' }) });
  accessToken = ((await r.json()) as { accessToken: string }).accessToken;
}
if (ROLE === 'parent') {
  await pool.query(`INSERT INTO "${SCHEMA}".parents (full_name, phone, password_hash, is_active, must_change_password) VALUES ('Parent Perf',$1,'not-used',true,false) ON CONFLICT (phone) DO NOTHING`, [parentRow.parent_phone]);
  const parentId = (await pool.query(`SELECT id FROM "${SCHEMA}".parents WHERE phone=$1`, [parentRow.parent_phone])).rows[0].id as string;
  for (const sid of parentStudents) await pool.query(`INSERT INTO "${SCHEMA}".parent_student_links (parent_id, student_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [parentId, sid]);
  accessToken = await signAccessToken({ sub: parentId, role: 'parent', schemaName: SCHEMA, studentIds: parentStudents } as never);
  ctx.student = parentStudents[0];
}
const monthNow = '2026-11';
const GENERIC_QUERY = `month=${monthNow}&from=2026-11-01&to=2026-11-30&date=2026-11-09&schoolYearId=${ctx.year}&classId=${ctx.class}&studentId=${ctx.student}&teacherId=${ctx.teacher}&levelId=${ctx.level}&periodId=${ctx.period}&week=2026-W47&schoolYearId=${ctx.year}&school_year_id=${ctx.year}&class_id=${ctx.class}&student_id=${ctx.student}&level_id=${ctx.level}&period_id=${ctx.period}&start_date=2026-11-01&end_date=2026-11-30&limit=50&page=1`;

const pickId = (path: string, name: string): string | undefined => {
  const n = name.toLowerCase();
  if (n.includes('student')) return ctx.student;
  if (n.includes('teacher')) return ctx.teacher;
  if (n.includes('class')) return ctx.class;
  if (n.includes('level')) return ctx.level;
  if (n.includes('year')) return ctx.year;
  if (n.includes('room')) return ctx.room;
  if (n.includes('schedule')) return ctx.schedule;
  if (n.includes('payment')) return ctx.payment;
  if (n.includes('enrollment')) return ctx.enrollment;
  if (n.includes('period')) return ctx.period;
  if (n.includes('tenant') || n.includes('school')) return ctx.tenant;
  if (n === 'id') {
    if (/\/students\//.test(path)) return ctx.student;
    if (/\/teachers\//.test(path)) return ctx.teacher;
    if (/\/classes\//.test(path)) return ctx.class;
    if (/\/levels\//.test(path)) return ctx.level;
    if (/\/school-years\//.test(path)) return ctx.year;
    if (/\/rooms\//.test(path)) return ctx.room;
    if (/\/payments\//.test(path)) return ctx.payment;
    if (/\/enrollments\//.test(path)) return ctx.enrollment;
    if (/\/schedule/.test(path)) return ctx.schedule;
    if (/\/admin\/schools\//.test(path)) return ctx.tenant;
  }
  return undefined;
};

// /admin/* est exclu : un jeton non super_admin y provoque la fuite de connexion F2-U8-01 (pool épuisé en 20 appels).
const routes = readFileSync(MATRIX, 'utf8').split('\n').slice(1).map((l) => l.split(',')).filter((c) => c[0] === 'GET')
  .map((c) => ({ url: c[1], guard: c[2] ?? '' }))
  .filter((r) => (ROLE === 'parent' ? r.url.startsWith('/api/v1/parent') : !r.url.startsWith('/api/v1/parent') && !r.url.startsWith('/api/v1/admin')))
  .filter((r) => !ONLY || ONLY.test(r.url));

const SQL_NOISE = `^\\s*(begin|commit|rollback|set |reset |show |select pg_stat_statements|deallocate|discard)`;
const sqlStats = async () => one(`SELECT coalesce(sum(calls) FILTER (WHERE query !~* '${SQL_NOISE}' AND query !~* 'pg_stat_statements'),0)::int AS q,
  coalesce(sum(calls) FILTER (WHERE query !~* 'pg_stat_statements'),0)::int AS q_all,
  round(coalesce(sum(total_exec_time) FILTER (WHERE query !~* 'pg_stat_statements'),0)::numeric,1) AS sql_ms FROM pg_stat_statements`);

type Row = Record<string, string | number>;
const rows: Row[] = [];
let n = 0;
for (const route of routes) {
  n += 1;
  let path = route.url.replace('/api/v1', '');
  let unresolved = false;
  path = path.replace(/:([A-Za-z]+)/g, (_m, name: string) => { const v = pickId(path, name); if (!v) unresolved = true; return v ?? 'x'; });
  const isAdmin = path.startsWith('/admin');
  const headers = { authorization: `Bearer ${isAdmin ? adminToken : accessToken}`, 'x-tenant-schema': SCHEMA, 'x-forwarded-for': `10.8.${n % 250}.${(n * 7) % 250}` };
  const call = async (p: string) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const t0 = performance.now();
      const r = await fetch(`${BASE}/api/v1${p}`, { headers });
      const text = await r.text();
      const ms = performance.now() - t0;
      if (r.status !== 429) return { status: r.status, text, ms, bytes: Buffer.byteLength(text), type: r.headers.get('content-type') ?? '' };
      await new Promise((res) => setTimeout(res, 2500));
    }
    return { status: 429, text: '', ms: 0, bytes: 0, type: '' };
  };
  let used = path;
  await pool.query('SELECT pg_stat_statements_reset()');
  let first = await call(used);
  if (first.status === 400) { used = `${path}${path.includes('?') ? '&' : '?'}${GENERIC_QUERY}`; await pool.query('SELECT pg_stat_statements_reset()'); first = await call(used); }
  const sql = await sqlStats();
  let items: number | string = '';
  let paginated = '';
  try {
    const body = JSON.parse(first.text) as unknown;
    const arrays: number[] = [];
    const scan = (v: unknown, depth: number) => { if (Array.isArray(v)) arrays.push(v.length); else if (v && typeof v === 'object' && depth < 2) for (const x of Object.values(v)) scan(x, depth + 1); };
    scan(body, 0);
    items = arrays.length ? Math.max(...arrays) : 0;
    if (body && typeof body === 'object') { const keys = Object.keys(body); paginated = keys.filter((k) => /^(total|page|limit|offset|nextCursor|hasMore|pagination|pageSize|count)$/i.test(k)).join('|'); }
  } catch { /* non JSON (PDF, CSV, binaire) */ }
  const times: number[] = [];
  if (first.status < 300) for (let i = 0; i < WARM; i += 1) times.push((await call(used)).ms);
  times.sort((a, b) => a - b);
  const p50 = times.length ? times[Math.floor(times.length / 2)] : 0;
  rows.push({
    url: route.url, status: first.status, param_non_resolu: unresolved ? 'oui' : '', requete: used.includes('?') ? 'oui' : '', elements: items, pagination: paginated,
    octets: first.bytes, froid_ms: Math.round(first.ms), p50_ms: Math.round(p50), max_ms: Math.round(times.at(-1) ?? 0),
    sql: Number(sql.q), sql_tout: Number(sql.q_all), sql_ms: Number(sql.sql_ms), type: first.type.split(';')[0],
    corps: first.status >= 400 ? first.text.slice(0, 90).replace(/[\n\r",]/g, ' ') : '',
  });
  const last = rows.at(-1)!;
  console.log(`${String(n).padStart(3)}/${routes.length} ${String(last.status).padStart(3)} ${String(last.froid_ms).padStart(6)} ms sql=${String(last.sql).padStart(3)} ${route.url}`);
}
const header = Object.keys(rows[0]).join(',');
writeFileSync(OUT, [header, ...rows.map((r) => Object.values(r).map((v) => String(v).includes(',') ? `"${v}"` : v).join(','))].join('\n') + '\n');
console.log(`écrit ${OUT} : ${rows.length} routes`);
await pool.end();
