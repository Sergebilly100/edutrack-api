#!/bin/bash
# $1 = label, $2 = sed expression applied to server.js copy
S=${U8_DIR:?définir U8_DIR (dossier de travail jetable)}
cd /Users/sergeKOUAME/DEV/EDUTRACK_CI/edutrack-api
kill $(cat $S/api1.pid) 2>/dev/null; sleep 1
sed -e "$2" $S/api-dist/server.js > $S/api-dist/server-x.js
(source $S/u8-env.sh; nohup node $S/api-dist/server-x.js > $S/api1.log 2>&1 & echo $! > $S/api1.pid); sleep 4
TOK=$(curl -s -X POST localhost:3997/api/v1/auth/login/teacher -H 'content-type: application/json' -H 'x-tenant-schema: school_perf' -d '{"identifier":"2250500000001","password":"PerfAudit2026!"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['accessToken'])")
codes=""; for i in $(seq 1 26); do codes="$codes $(curl -s -o /dev/null -m 8 -w '%{http_code}' -H "authorization: Bearer $TOK" localhost:3997/api/v1/admin/metrics)"; done
echo "$1 -> $(echo $codes | tr ' ' '\n' | sort | uniq -c | tr '\n' ' ')"
