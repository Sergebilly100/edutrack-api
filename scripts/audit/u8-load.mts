// Audit U8 : tir de charge « parents » sur l'école volumineuse de la base isolée (127.0.0.1:55440/edutrack_u8).
// Chaque parent virtuel reproduit les sondages de la page Notes / Bulletins (3 requêtes toutes les 15 s, ParentGradesPage et
// ParentReportCardsPage, refetchInterval 15 000 ms). `STORM=1` : tous les parents tirent leurs 3 requêtes au même instant
// (reprise réseau après coupure), puis repartent sur leur cycle.
// Usage : BASE=http://127.0.0.1:3997 VUS=500 DURATION=60 [STORM=1] [PERIOD_MS=15000] npx tsx scripts/audit/u8-load.mts
import 'dotenv/config';
import pg from 'pg';

const BASE = process.env.BASE ?? 'http://127.0.0.1:3997';
const SCHEMA = 'school_perf';
const VUS = Number(process.env.VUS ?? 500);
const DURATION_S = Number(process.env.DURATION ?? 60);
const PERIOD_MS = Number(process.env.PERIOD_MS ?? 15_000);
const STORM = process.env.STORM === '1';
const FAMILIES = 60;

const pool = new pg.Pool({ connectionString: 'postgres://u8@127.0.0.1:55440/edutrack_u8', max: 2 });
const { signAccessToken } = await import('../../src/modules/auth/auth.service.js');
const students = (await pool.query(`SELECT id, parent_phone FROM "${SCHEMA}".students ORDER BY matricule LIMIT ${FAMILIES}`)).rows as Array<{ id: string; parent_phone: string }>;
const families: Array<{ token: string; studentId: string }> = [];
for (const student of students) {
  await pool.query(`INSERT INTO "${SCHEMA}".parents (full_name, phone, password_hash, is_active, must_change_password) VALUES ('Parent charge', $1, 'not-used', true, false) ON CONFLICT (phone) DO NOTHING`, [student.parent_phone]);
  const parentId = (await pool.query(`SELECT id FROM "${SCHEMA}".parents WHERE phone = $1`, [student.parent_phone])).rows[0].id as string;
  await pool.query(`INSERT INTO "${SCHEMA}".parent_student_links (parent_id, student_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [parentId, student.id]);
  families.push({ token: await signAccessToken({ sub: parentId, role: 'parent', schemaName: SCHEMA, studentIds: [student.id] } as never), studentId: student.id });
}
await pool.end();

const samples: Array<{ ms: number; status: number; path: string }> = [];
let inflight = 0;
let maxInflight = 0;
const hit = async (family: { token: string; studentId: string }, path: string, vu: number) => {
  inflight += 1;
  maxInflight = Math.max(maxInflight, inflight);
  const t0 = performance.now();
  let status = 0;
  try {
    const response = await fetch(`${BASE}/api/v1/parent/students/${family.studentId}${path}`, {
      headers: { authorization: `Bearer ${family.token}`, 'x-forwarded-for': `10.9.${Math.floor(vu / 250)}.${vu % 250}` },
      signal: AbortSignal.timeout(30_000),
    });
    await response.arrayBuffer();
    status = response.status;
  } catch {
    status = -1;
  }
  inflight -= 1;
  samples.push({ ms: performance.now() - t0, status, path });
};

const endAt = Date.now() + DURATION_S * 1000;
const cycle = async (vu: number) => {
  const family = families[vu % families.length]!;
  if (!STORM) await new Promise((resolve) => setTimeout(resolve, Math.random() * PERIOD_MS));
  while (Date.now() < endAt) {
    const started = Date.now();
    await Promise.all([hit(family, '/grades', vu), hit(family, '/report-cards', vu), hit(family, '/overview', vu)]);
    const wait = PERIOD_MS - (Date.now() - started);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  }
};
const t0 = Date.now();
await Promise.all(Array.from({ length: VUS }, (_unused, vu) => cycle(vu)));
const wall = (Date.now() - t0) / 1000;

const pct = (values: number[], p: number): number => values.length ? values[Math.min(values.length - 1, Math.floor(values.length * p))]! : 0;
const byStatus = new Map<number, number>();
for (const sample of samples) byStatus.set(sample.status, (byStatus.get(sample.status) ?? 0) + 1);
const ok = samples.filter((sample) => sample.status === 200).map((sample) => sample.ms).sort((a, b) => a - b);
console.log(JSON.stringify({
  scenario: STORM ? 'orage (reprise simultanée)' : 'régime établi', vus: VUS, periode_s: PERIOD_MS / 1000, duree_s: Math.round(wall),
  requetes: samples.length, req_par_s: Math.round(samples.length / wall), statuts: Object.fromEntries(byStatus),
  p50_ms: Math.round(pct(ok, 0.5)), p95_ms: Math.round(pct(ok, 0.95)), p99_ms: Math.round(pct(ok, 0.99)), max_ms: Math.round(ok.at(-1) ?? 0), simultanees_max: maxInflight,
}));
