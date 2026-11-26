# Audit n°2 - U8 : scripts de mesure (performance, tenue sous charge)

Rapport : `archives/audit-prod/audit-2/08-performance.md`. Tout se joue dans un environnement **isolé** (jamais la base `edutrack`).

1. `export U8_DIR=<dossier jetable>` ; `bash u8-up.sh` crée un cluster PostgreSQL 17 (port 55440, `pg_stat_statements`), la base `edutrack_u8` (copie de `edutrack_audit_u0`) et un Redis (6391).
2. `DATABASE_URL=postgres://u8@127.0.0.1:55440/edutrack_u8 npx tsx scripts/audit/u8-seed-perf.mts` : école `school_perf` (1 600 élèves, 2,5 M de présences).
3. API compilée : `npx tsc --outDir $U8_DIR/api-dist`, copier polices et migrations (voir le script `copy-assets` de `package.json`), `ln -s edutrack-api/node_modules $U8_DIR/api-dist/node_modules` ; `source u8-env.sh && node $U8_DIR/api-dist/server.js`.
4. Sondes : `u8-routes-perf.mts` (toutes les routes GET), `u8-load.mts` (parents), `leak-probe.sh` (F2-U8-01), `ddl-stall.sh` (F2-U8-11), `multi.sh` / `failover.sh` (plusieurs instances), `poll-count.mjs` / `dom-count.mjs` / `flash.mjs` (navigateur), `repro-hook2.mjs` (cas minimal Fastify).
Les chemins `/Users/sergeKOUAME/...` sont ceux de la machine d'audit.
