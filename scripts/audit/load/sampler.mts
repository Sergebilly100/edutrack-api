// Audit T8 : échantillonneur de ressources pendant un tir (CSV toutes les SAMPLE_MS).
// Colonnes : instant, mémoire et CPU du processus API, latence de /health (retard de la
// boucle d'événements vu de l'extérieur), connexions PostgreSQL, mémoire Redis, files BullMQ,
// SMS reçus et doublons côté faux fournisseur.
import { execSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';

import pg from 'pg';
import { Redis } from 'ioredis';

const out = process.env.SAMPLER_OUT ?? 'sampler.csv';
const every = Number(process.env.SAMPLE_MS ?? 2000);
const apiPort = Number(process.env.LOAD_API_PORT ?? 3998);
const QUEUES = ['notifications-sms', 'financial-cache', 'pdf-exports', 'absence-marking', 'dead-letter'];
const pool = new pg.Pool({ connectionString: 'postgres://loadt8@127.0.0.1:5544/edutrack_load', max: 1 });
const redis = new Redis('redis://127.0.0.1:6390', { lazyConnect: false, maxRetriesPerRequest: 1, enableOfflineQueue: false });
redis.on('error', () => undefined);
pool.on('error', () => undefined);

writeFileSync(out, `t,api_rss_mb,api_cpu,health_ms,pg_conns,pg_active,redis_mb,${QUEUES.map((q) => `${q}_wait,${q}_delayed,${q}_active,${q}_failed`).join(',')},sms_received,sms_duplicates\n`);
const t0 = Date.now();
const safe = async <T,>(fn: () => Promise<T>, fallback: T): Promise<T> => { try { return await fn(); } catch { return fallback; } };

for (;;) {
  const pid = safe(async () => execSync(`lsof -tiTCP:${apiPort} -sTCP:LISTEN`).toString().trim().split('\n')[0], '');
  const apiPid = await pid;
  const [rss, cpu] = apiPid
    ? (await safe(async () => execSync(`ps -o rss=,%cpu= -p ${apiPid}`).toString().trim().split(/\s+/), ['0', '0']))
    : ['0', '0'];
  const h0 = performance.now();
  const health = await safe(async () => { await fetch(`http://127.0.0.1:${apiPort}/health`, { signal: AbortSignal.timeout(5000) }); return Math.round(performance.now() - h0); }, -1);
  const conns = await safe(async () => (await pool.query(`SELECT count(*)::int total, count(*) FILTER (WHERE state = 'active')::int active FROM pg_stat_activity WHERE datname = 'edutrack_load'`)).rows[0], { total: -1, active: -1 });
  const redisMb = await safe(async () => Math.round(Number((await redis.info('memory')).match(/used_memory:(\d+)/)?.[1] ?? 0) / 1048576), -1);
  const queues: number[] = [];
  for (const queue of QUEUES) {
    queues.push(
      await safe(() => redis.llen(`bull:${queue}:wait`), -1),
      await safe(() => redis.zcard(`bull:${queue}:delayed`), -1),
      await safe(() => redis.llen(`bull:${queue}:active`), -1),
      await safe(() => redis.zcard(`bull:${queue}:failed`), -1),
    );
  }
  const sms = await safe(async () => (await (await fetch('http://127.0.0.1:7999/__stats')).json()) as { received: number; duplicates: number }, { received: -1, duplicates: -1 });
  appendFileSync(out, `${Math.round((Date.now() - t0) / 1000)},${Math.round(Number(rss) / 1024)},${cpu},${health},${conns.total},${conns.active},${redisMb},${queues.join(',')},${sms.received},${sms.duplicates}\n`);
  await new Promise((resolve) => setTimeout(resolve, every));
}
