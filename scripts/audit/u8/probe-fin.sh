#!/bin/bash
export PATH=/opt/homebrew/opt/postgresql@17/bin:$PATH
P() { psql -h 127.0.0.1 -p 55440 -U u8 -d edutrack_u8 -Atc "$1"; }
Y=$(P "select id from school_perf.school_years where status='active'"); C=$(P "select id from school_perf.classes limit 1"); L=$(P "select id from school_perf.levels limit 1")
TOK=$(curl -s -X POST localhost:3997/api/v1/auth/login/teacher -H 'content-type: application/json' -H 'x-tenant-schema: school_perf' -d '{"identifier":"2250799000001","password":"PerfAudit2026!"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['accessToken'])")
t() { out=""; for i in 1 2 3; do out="$out $(curl -s -o /tmp/u8body -w '%{http_code}:%{time_total}s:%{size_download}B' -H "authorization: Bearer $TOK" "localhost:3997$1")"; done; echo "$out  $1" | cut -c1-170; [ "$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $TOK" "localhost:3997$1")" = 400 ] && head -c 200 /tmp/u8body | tr '\n' ' ' && echo; }
t "/api/v1/finance/recovery?school_year_id=$Y"
t "/api/v1/finance/recovery/class-students?school_year_id=$Y&class_id=$C"
t "/api/v1/finance/aging/students?bucket=0-30&school_year_id=$Y"
t "/api/v1/finance/financial-summary?school_year_id=$Y"
t "/api/v1/report-cards/classes?school_year_id=$Y"
t "/api/v1/students/cashier-candidates?school_year_id=$Y"
t "/api/v1/dashboard/stats"
t "/api/v1/dashboard/action-items"
rm -f /tmp/u8body
