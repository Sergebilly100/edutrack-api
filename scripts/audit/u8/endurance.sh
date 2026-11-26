#!/bin/bash
S=${U8_DIR:?définir U8_DIR (dossier de travail jetable)}
cd /Users/sergeKOUAME/DEV/EDUTRACK_CI/edutrack-api
export PATH=/opt/homebrew/opt/postgresql@17/bin:$PATH
( source $S/u8-env.sh; BASE=http://localhost:8088 VUS=500 DURATION=420 npx tsx scripts/audit/u8-load.mts > $S/endurance-load.json 2>&1 ) &
LOAD=$!
echo "t_s;rss_A_Mo;rss_B_Mo;rss_worker_Mo;connexions_pg" > $S/endurance.csv
for i in $(seq 0 14); do
  a=$(ps -o rss= -p $(cat $S/apiA.pid) 2>/dev/null); b=$(ps -o rss= -p $(cat $S/apiB.pid) 2>/dev/null); w=$(ps -o rss= -p $(cat $S/worker.pid) 2>/dev/null)
  c=$(psql -h 127.0.0.1 -p 55440 -U u8 -d edutrack_u8 -Atc "select count(*) from pg_stat_activity where datname='edutrack_u8'")
  echo "$((i*30));$((a/1024));$((b/1024));$((w/1024));$c" >> $S/endurance.csv
  sleep 30
done
wait $LOAD
