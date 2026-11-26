#!/bin/bash
export PATH=/opt/homebrew/opt/postgresql@17/bin:$PATH
SID=$(psql -h 127.0.0.1 -p 55440 -U u8 -d edutrack_u8 -Atc "select id from school_perf.students order by matricule limit 1")
PT=$(curl -s -X POST localhost:8088/api/v1/auth/login/parent -H 'content-type: application/json' -d '{"identifier":"2250710000001","password":"PerfAudit2026!"}' | python3 -c "import sys,json;print(json.load(sys.stdin).get('accessToken',''))")
DT=$(curl -s -X POST localhost:8088/api/v1/auth/login/teacher -H 'content-type: application/json' -d '{"identifier":"2250799000001","password":"PerfAudit2026!"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['accessToken'])")
c() { echo "$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $1" "localhost:8088$2")  $2"; }
c "$PT" "/api/v1/parent/students/$SID/report-cards/x"
c "$PT" "/api/v1/parent/students/x/overview"
c "$DT" "/api/v1/students/x"
c "$DT" "/api/v1/students/x/dossier"
c "$DT" "/api/v1/teachers/x"
c "$DT" "/api/v1/report-cards/x"
c "$DT" "/api/v1/students/$SID/report-cards/x"
