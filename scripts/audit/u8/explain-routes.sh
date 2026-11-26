#!/bin/bash
export PATH=/opt/homebrew/opt/postgresql@17/bin:$PATH
P() { psql -h 127.0.0.1 -p 55440 -U u8 -d edutrack_u8 -Atc "$1"; }
Y=$(P "select id from school_perf.school_years where status='active'"); C=$(P "select id from school_perf.classes limit 1"); T=$(P "select id from school_perf.teachers limit 1"); ST=$(P "select id from school_perf.students limit 1")
Q="month=2026-11&from=2026-11-01&to=2026-11-30&date=2026-11-09&schoolYearId=$Y&classId=$C&studentId=$ST&teacherId=$T"
TOK=$(curl -s -X POST localhost:8088/api/v1/auth/login/teacher -H 'content-type: application/json' -d '{"identifier":"2250799000001","password":"PerfAudit2026!"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['accessToken'])")
for p in /api/v1/students/absence-stats /api/v1/validations/missing-end-scans /api/v1/teachers/attendance-stats /api/v1/students/history-directory /api/v1/attendance/students "/api/v1/students/$ST"; do
  curl -s -o /dev/null -w "%{http_code} %{time_total}s $p\n" -H "authorization: Bearer $TOK" "localhost:8088$p?$Q"
done
