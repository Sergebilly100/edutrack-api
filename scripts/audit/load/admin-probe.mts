// Audit T8 : latence de la console super-admin (listes d'écoles, métriques) sur la base isolée.
// Usage : source load-env.sh && REPEAT=10 npx tsx scripts/audit/load/admin-probe.mts
import 'dotenv/config';

const BASE = process.env.BASE ?? 'http://127.0.0.1:3998/api/v1';
const REPEAT = Number(process.env.REPEAT ?? 10);
const { signAccessToken } = await import('../../../src/modules/auth/auth.service.js');
const token = await signAccessToken({ sub: '00000000-0000-4000-8000-000000000001', role: 'super_admin', schemaName: 'public' } as never);
const headers = { authorization: `Bearer ${token}`, 'x-forwarded-for': '10.250.0.2' };
for (const path of ['/admin/tenants?page=1&limit=25', '/admin/tenants?page=1&limit=200', '/admin/schools?page=1&limit=25', '/admin/metrics', '/admin/revenue/summary', '/admin/sms/dashboard']) {
  const times: number[] = []; let status = 0; let size = 0;
  for (let i = 0; i < REPEAT; i += 1) {
    const t0 = performance.now();
    const response = await fetch(`${BASE}${path}`, { headers });
    size = (await response.arrayBuffer()).byteLength; status = response.status;
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  console.log(`${path.padEnd(34)} ${status}  p50 ${Math.round(times[Math.floor(times.length / 2)]!)} ms  max ${Math.round(times.at(-1)!)} ms  ${Math.round(size / 1024)} Ko`);
}
process.exit(0);
