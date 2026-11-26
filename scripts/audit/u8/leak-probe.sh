#!/bin/bash
# Usage: leak-probe.sh <path> [N]  -> redémarre l'API, appelle N fois la route avec un jeton directeur, puis teste /ready.
S=${U8_DIR:?définir U8_DIR (dossier de travail jetable)}
cd /Users/sergeKOUAME/DEV/EDUTRACK_CI/edutrack-api
kill $(cat $S/api1.pid) 2>/dev/null; sleep 1
(source $S/u8-env.sh; nohup node $S/api-dist/server.js > $S/api1.log 2>&1 & echo $! > $S/api1.pid); sleep 4
TOK=$(curl -s -X POST localhost:3997/api/v1/auth/login/teacher -H 'content-type: application/json' -H 'x-tenant-schema: school_perf' -d "{\"identifier\":\"${PHONE:-2250799000001}\",\"password\":\"PerfAudit2026!\"}" | python3 -c "import sys,json;print(json.load(sys.stdin)['accessToken'])")
N=${2:-30}; codes=""
for i in $(seq 1 $N); do codes="$codes $(curl -s -o /dev/null -m 8 -w '%{http_code}' -H "authorization: Bearer $TOK" -H 'x-tenant-schema: school_perf' "localhost:3997$1")"; done
echo "$1 x$N ->$(echo $codes | tr ' ' '\n' | sort | uniq -c | tr '\n' ' ')"
curl -s -m 8 localhost:3997/ready | python3 -c "import sys,json;d=json.load(sys.stdin);print('  ready:',d['status'],d['checks'])" 2>/dev/null || echo "  ready: injoignable"
