#!/bin/bash
export PATH=/opt/homebrew/opt/postgresql@17/bin:$PATH
TOK=$(curl -s -X POST localhost:3997/api/v1/auth/login/teacher -H 'content-type: application/json' -H 'x-tenant-schema: school_perf' -d '{"identifier":"2250500000001","password":"PerfAudit2026!"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['accessToken'])")
DIR=$(curl -s -X POST localhost:3997/api/v1/auth/login/teacher -H 'content-type: application/json' -H 'x-tenant-schema: school_perf' -d '{"identifier":"2250799000001","password":"PerfAudit2026!"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['accessToken'])")
echo "temoin avant : $(curl -s -o /dev/null -w '%{time_total}s' -H "authorization: Bearer $TOK" localhost:3997/api/v1/schedule/teacher/me)"
# une lecture longue (8 s) sur schedules : un rapport, un export, une requête lente quelconque
psql -h 127.0.0.1 -p 55440 -U u8 -d edutrack_u8 -Atc "BEGIN; SELECT count(*), pg_sleep(8) FROM school_perf.schedules; COMMIT;" >/dev/null &
sleep 1
for who in teacher teacher director; do
  if [ $who = teacher ]; then T=$TOK; else T=$DIR; fi
  ( s=$(date +%s.%N); code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $T" localhost:3997/api/v1/schedule/teacher/me); e=$(date +%s.%N); echo "  $who /schedule/teacher/me -> $code en $(echo "$e - $s" | bc)s" ) &
done
( s=$(date +%s.%N); code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $DIR" localhost:3997/api/v1/schedule/weekly); e=$(date +%s.%N); echo "  directeur /schedule/weekly -> $code en $(echo "$e - $s" | bc)s" ) &
( s=$(date +%s.%N); code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $DIR" localhost:3997/api/v1/students); e=$(date +%s.%N); echo "  directeur /students (sans schedules) -> $code en $(echo "$e - $s" | bc)s" ) &
wait
echo "temoin apres : $(curl -s -o /dev/null -w '%{time_total}s' -H "authorization: Bearer $TOK" localhost:3997/api/v1/schedule/teacher/me)"
