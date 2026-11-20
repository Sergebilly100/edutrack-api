// Audit T8 : lanceur de charge (sans dépendance externe : fetch natif + pool de tâches).
// Scénarios : monday | directors | parents | ramp | mixed (endurance) — voir README.md.
// Chaque utilisateur simulé a sa propre adresse (X-Forwarded-For, trustProxy: 1) : les limites
// de débit par IP s'appliquent comme pour de vrais téléphones distincts.
// Usage : LOAD_MANIFEST=... BASE=http://127.0.0.1:3998/api/v1 npx tsx scripts/audit/load/load.mts <scénario>
import { readFileSync, writeFileSync } from 'node:fs';

type Manifest = {
  password: string; date: string; schools: Array<{
    schema: string; tenantId: string; directorPhone: string;
    teachers: Array<{ phone: string; scheduleId: string; qrToken: string; studentIds: string[] }>;
    parents: Array<{ phone: string; studentId: string }>;
  }>;
};

const BASE = process.env.BASE ?? 'http://127.0.0.1:3998/api/v1';
const manifest = JSON.parse(readFileSync(process.env.LOAD_MANIFEST ?? 'load-manifest.json', 'utf8')) as Manifest;
const scenario = process.argv[2] ?? 'monday';
/** Décalage des 4 absents (autres élèves → nouveaux SMS, non dédoublonnés). */
const ABSENT_OFFSET = Number(process.env.ABSENT_OFFSET ?? 0);
const out = process.env.LOAD_OUT;

// ── mesures ─────────────────────────────────────────────────────────────────
type Sample = { step: string; ms: number; status: number; at: number };
const samples: Sample[] = [];
const started = Date.now();

const percentile = (values: number[], q: number): number => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))]!);
};

export const summarize = (list: Sample[], label = 'total') => {
  const byStep = new Map<string, Sample[]>();
  for (const sample of list) byStep.set(sample.step, [...(byStep.get(sample.step) ?? []), sample]);
  const rows = [...byStep.entries(), [label, list] as [string, Sample[]]].map(([step, items]) => {
    const ms = items.map((item) => item.ms);
    const errors = items.filter((item) => item.status === 0 || item.status >= 500).length;
    const codes: Record<string, number> = {};
    for (const item of items) codes[item.status] = (codes[item.status] ?? 0) + 1;
    return { step, n: items.length, p50: percentile(ms, 0.5), p95: percentile(ms, 0.95), p99: percentile(ms, 0.99), max: Math.round(ms.reduce((top, value) => Math.max(top, value), 0)), errors, codes };
  });
  return rows;
};

let ipCounter = 0;
const nextIp = () => { ipCounter += 1; return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`; };

const call = async (step: string, method: string, path: string, options: { token?: string; ip: string; schema?: string; body?: unknown }) => {
  const headers: Record<string, string> = { 'x-forwarded-for': options.ip };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.schema) headers['x-tenant-schema'] = options.schema;
  // Depuis le Fix-Lot 3 (F-T1-04), l'API en production ignore x-tenant-schema à la connexion :
  // le sous-domaine (school_load_01 → load-01, voir seed-load.mts) résout l'école.
  if (options.schema && path.startsWith('/auth/')) headers['x-tenant-subdomain'] = options.schema.replace(/^school_/, '').replace(/_/g, '-');
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const t0 = performance.now();
  let status = 0;
  let json: unknown = null;
  try {
    const response = await fetch(`${BASE}${path}`, {
      method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(Number(process.env.REQUEST_TIMEOUT_MS ?? 30_000)),
    });
    status = response.status;
    const text = await response.text();
    try { json = JSON.parse(text); } catch { json = text; }
  } catch {
    status = 0;
  }
  samples.push({ step, ms: performance.now() - t0, status, at: Date.now() - started });
  return { status, json: json as Record<string, unknown> };
};

const login = async (route: 'teacher' | 'parent', schema: string, phone: string, ip: string) => {
  const body = route === 'parent' ? { phone, password: manifest.password } : { identifier: phone, password: manifest.password };
  const response = await call(`login.${route}`, 'POST', `/auth/login/${route}`, { ip, schema, body });
  return typeof response.json?.accessToken === 'string' ? response.json.accessToken : null;
};

/** Lance `tasks` en les répartissant uniformément sur `windowMs`, avec au plus `maxInFlight` simultanées. */
const spread = async (tasks: Array<() => Promise<void>>, windowMs: number, maxInFlight = 1000) => {
  let inFlight = 0;
  const running: Promise<void>[] = [];
  for (let index = 0; index < tasks.length; index += 1) {
    const target = started + (windowMs * index) / tasks.length;
    const wait = target - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    while (inFlight >= maxInFlight) await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight += 1;
    running.push(tasks[index]!().finally(() => { inFlight -= 1; }));
  }
  await Promise.all(running);
};

/** Boucle fermée : `concurrency` clients enchaînent des requêtes pendant `durationMs`. */
const closedLoop = async (concurrency: number, durationMs: number, work: (worker: number) => Promise<void>) => {
  const end = Date.now() + durationMs;
  await Promise.all(Array.from({ length: concurrency }, async (_, worker) => {
    while (Date.now() < end) await work(worker);
  }));
};

// ── scénarios ───────────────────────────────────────────────────────────────
const teacherJourney = async (school: Manifest['schools'][number], teacher: Manifest['schools'][number]['teachers'][number]) => {
  const ip = nextIp();
  const token = await login('teacher', school.schema, teacher.phone, ip);
  if (!token) return;
  const opts = { token, ip, schema: school.schema };
  await call('check-in', 'POST', '/attendance/check-in', { ...opts, body: { schedule_id: teacher.scheduleId } });
  await call('qr-scan', 'POST', '/attendance/qr-scan', { ...opts, body: { schedule_id: teacher.scheduleId, scan_type: 'start', qr_token: teacher.qrToken } });
  await call('roll-call', 'GET', `/attendance/students/roll-call?schedule_id=${teacher.scheduleId}&date=${manifest.date}`, opts);
  await call('students-bulk', 'POST', '/attendance/students/bulk', {
    ...opts, body: { schedule_id: teacher.scheduleId, date: manifest.date, absent_student_ids: teacher.studentIds.slice(ABSENT_OFFSET, ABSENT_OFFSET + 4) },
  });
};

const directorTokens = async () => Promise.all(manifest.schools.map(async (school) => ({
  school, ip: nextIp(), token: await login('teacher', school.schema, school.directorPhone, nextIp()),
})));

const DASHBOARD_PATHS = ['/dashboard/stats', '/dashboard/action-items', '/attendance/today', '/students?page=1&limit=20',
  '/validations/pending/count', '/attendance/teacher-compliance'];

const parentJourney = async (school: Manifest['schools'][number], parent: Manifest['schools'][number]['parents'][number]) => {
  const ip = nextIp();
  const token = await login('parent', school.schema, parent.phone, ip);
  if (!token) return;
  const opts = { token, ip, schema: school.schema };
  await call('parent.students', 'GET', '/parent/students', opts);
  await call('parent.overview', 'GET', `/parent/students/${parent.studentId}/overview`, opts);
  await call('parent.absences', 'GET', `/parent/students/${parent.studentId}/absences?month=${manifest.date.slice(0, 7)}`, opts);
  await call('parent.notifications', 'GET', '/parent/notifications', opts);
};

const report: Record<string, unknown> = { scenario, base: BASE, startedAt: new Date(started).toISOString() };

if (scenario === 'monday') {
  const windowMs = Number(process.env.WINDOW_SEC ?? 600) * 1000;
  const journeys = manifest.schools.flatMap((school) => school.teachers.map((teacher) => () => teacherJourney(school, teacher)));
  journeys.sort(() => Math.random() - 0.5);
  journeys.splice(Number(process.env.LIMIT ?? journeys.length));
  await spread(journeys, windowMs);
  report.teachers = journeys.length;
} else if (scenario === 'parents') {
  const windowMs = Number(process.env.WINDOW_SEC ?? 120) * 1000;
  const journeys = manifest.schools.flatMap((school) => school.parents.map((parent) => () => parentJourney(school, parent)));
  await spread(journeys, windowMs);
  report.parents = journeys.length;
} else if (scenario === 'directors' || scenario === 'ramp' || scenario === 'mixed') {
  const directors = (await directorTokens()).filter((director) => director.token);
  const steps = scenario === 'ramp'
    ? (process.env.STEPS ?? '5,10,20,40,80,160').split(',').map(Number)
    : [Number(process.env.CONCURRENCY ?? 10)];
  const stepMs = Number(process.env.STEP_SEC ?? (scenario === 'mixed' ? 3600 : 30)) * 1000;
  const thinkMs = Number(process.env.THINK_MS ?? (scenario === 'mixed' ? 1000 : 0));
  const paths = scenario === 'ramp' || scenario === 'mixed'
    ? [...DASHBOARD_PATHS, '/schedule/periods', '/classes', '/teachers?page=1&limit=20', '/attendance/history?days=7']
    : DASHBOARD_PATHS;
  const steps_report: unknown[] = [];
  for (const concurrency of steps) {
    const from = samples.length;
    const t0 = Date.now();
    await closedLoop(concurrency, stepMs, async (worker) => {
      const director = directors[worker % directors.length]!;
      const path = paths[Math.floor(Math.random() * paths.length)]!;
      const response = await call(path.split('?')[0]!, 'GET', path, { token: director.token!, ip: director.ip, schema: director.school.schema });
      // Jeton expiré (durée de vie courte) : reconnexion, comme le rafraîchissement de session du front.
      if (response.status === 401) {
        director.token = (await login('teacher', director.school.schema, director.school.directorPhone, director.ip)) ?? director.token;
      }
      if (thinkMs) await new Promise((resolve) => setTimeout(resolve, thinkMs * (0.5 + Math.random())));
    });
    const slice = samples.slice(from);
    const total = summarize(slice).at(-1)!;
    const rps = Math.round(slice.length / ((Date.now() - t0) / 1000));
    steps_report.push({ concurrency, rps, ...total });
    console.log(`concurrence ${String(concurrency).padStart(3)} : ${String(rps).padStart(4)} req/s  p50 ${total.p50}  p95 ${total.p95}  p99 ${total.p99}  erreurs ${total.errors}  ${JSON.stringify(total.codes)}`);
  }
  report.steps = steps_report;
} else {
  throw new Error(`scénario inconnu : ${scenario}`);
}

report.durationSec = Math.round((Date.now() - started) / 1000);
report.summary = summarize(samples);
console.table((report.summary as ReturnType<typeof summarize>).map(({ codes, ...row }) => ({ ...row, codes: JSON.stringify(codes) })));
if (out) {
  writeFileSync(out, JSON.stringify(report, null, 1));
  writeFileSync(out.replace(/\.json$/, '.samples.csv'), `at_ms,step,ms,status\n${samples.map((s) => `${s.at},${s.step},${Math.round(s.ms)},${s.status}`).join('\n')}\n`);
}
process.exit(0);
