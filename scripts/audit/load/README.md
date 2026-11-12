# Tirs de charge et de panne (audit T8)

Rapport : `archives/audit-prod/08-load-resilience.md`. Tout se joue dans un environnement **isolé** :
jamais la base de développement, jamais un service externe.

## 1. Environnement

```bash
# PostgreSQL dédié (port 5544) et copie de la base jetable edutrack_audit_t0
LC_ALL=C initdb -D <dossier>/pgdata -U loadt8 --auth=trust -E UTF8 --locale=C
#   + port = 5544, listen_addresses = '127.0.0.1' dans postgresql.conf
LC_ALL=C pg_ctl -D <dossier>/pgdata -l <dossier>/pg.log -w start
createdb -h 127.0.0.1 -p 5544 -U loadt8 edutrack_load
pg_dump "<url de edutrack_audit_t0>" -Fc --no-owner --no-acl | pg_restore -h 127.0.0.1 -p 5544 -U loadt8 -d edutrack_load --no-owner --no-acl
# Redis dédié, sans persistance
redis-server --port 6390 --bind 127.0.0.1 --save "" --appendonly no --daemonize yes
# Fournisseur SMS : faux fournisseur local (format Infobip)
psql -h 127.0.0.1 -p 5544 -U loadt8 -d edutrack_load -c "UPDATE public.app_settings SET sms_provider='infobip', sms_api_base_url='http://127.0.0.1:7999', sms_api_key='loadtest'"
npx tsx scripts/audit/load/fake-sms.mts &          # GET /__stats, /__mode?m=ok|500|429|timeout, /__reset
# API compilée, en mode production, sur la base isolée
npm run build && (source scripts/audit/load/load-env.sh && node dist/server.js &)
```

`load-env.sh` neutralise R2, SMS, e-mail, Sentry et le push, et refuse toute autre base que `127.0.0.1:5544/edutrack_load`.

## 2. Données

`seed-load.mts` crée `SCHOOLS` écoles (10 par défaut) : 30 professeurs, 30 classes de 40 élèves inscrits,
30 salles avec QR, un cours par professeur **en cours maintenant** (`SLOT_MIN` minutes), 50 parents.
Il écrit le manifeste (identifiants et ids) dans `LOAD_MANIFEST`.

## 3. Scénarios

| Commande | Ce qu'elle reproduit |
|---|---|
| `load.mts monday` (`WINDOW_SEC`, `LIMIT`) | « Lundi 7h30 » : chaque professeur se connecte, pointe, scanne le QR, ouvre l'appel et le valide avec 4 absents (SMS différés à fin de cours + 20 min) |
| `load.mts parents` (`WINDOW_SEC`) | Parents qui ouvrent le portail après un SMS : connexion, enfants, synthèse, absences, notifications |
| `load.mts directors` / `ramp` (`STEPS`, `STEP_SEC`) | Directeurs en rafale sur le tableau de bord ; `ramp` monte la concurrence par paliers pour trouver le point de rupture |
| `load.mts mixed` (`CONCURRENCY`, `THINK_MS`, `STEP_SEC`) | Endurance : charge moyenne mixte pendant `STEP_SEC` secondes |
| `pdf-bulk.mts` (`N`, `CONCURRENCY`) | Rendu de N bulletins V2 avec la concurrence du worker PDF, retard de boucle d'événements |
| `fin-recalc.mts` (`N` ou `SCHEMAS`) | Recalcul financier simultané de N écoles via la vraie file `financial-cache` |
| `sampler.mts` (`SAMPLER_OUT`, `SAMPLE_MS`) | Mémoire et CPU de l'API, latence de `/health`, connexions PostgreSQL, mémoire Redis, files BullMQ, SMS reçus et doublons |

Chaque utilisateur simulé a sa propre adresse (`X-Forwarded-For`) : les limites de débit par IP
s'appliquent comme pour de vrais téléphones. `LOAD_OUT=x.json` écrit le résumé et `x.samples.csv`.
