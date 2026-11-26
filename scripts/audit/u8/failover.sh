#!/bin/bash
S=${U8_DIR:?définir U8_DIR (dossier de travail jetable)}
cd /Users/sergeKOUAME/DEV/EDUTRACK_CI/edutrack-api
( source $S/u8-env.sh; BASE=http://localhost:8088 VUS=500 DURATION=45 npx tsx scripts/audit/u8-load.mts > $S/failover-load.json 2>&1 ) &
LOAD=$!
sleep 18
echo "t=18s : kill -9 de l'instance B (3996)"; kill -9 $(cat $S/apiB.pid)
sleep 14
echo "t=32s : redemarrage de B"
( source $S/u8-env.sh; export PORT=3996 PROCESS_ROLE=api; nohup node $S/api-dist/server.js > $S/apiB.log 2>&1 & echo $! > $S/apiB.pid )
wait $LOAD
tail -1 $S/failover-load.json
echo "access.log 5xx/502 pendant l'essai :"; grep -c '" 50[0-9] ' $S/nginx/logs/access.log
