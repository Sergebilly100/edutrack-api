#!/bin/bash
export PATH=/opt/homebrew/opt/postgresql@17/bin:$PATH
S=${U8_DIR:?définir U8_DIR (dossier de travail jetable)}
P() { psql -h 127.0.0.1 -p 55440 -U u8 -d edutrack_u8 -Atc "$1"; }
echo "requetes nginx pendant l'essai de bascule : $(wc -l < $S/nginx/logs/access.log)"
TOK=$(curl -s -X POST localhost:8088/api/v1/auth/login/teacher -H 'content-type: application/json' -d '{"identifier":"2250799000001","password":"PerfAudit2026!"}' | python3 -c "import sys,json;print(json.load(sys.stdin)['accessToken'])")
call() { curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $TOK" localhost:8088/api/v1/students; }
echo "--- 1. Suspension + invalidation Redis (DEL de la cle), 10 appels via nginx (alternance A/B)"
echo -n "avant : "; for i in 1 2 3 4; do echo -n "$(call) "; done; echo
P "update public.tenants set status='suspended' where schema_name='school_perf'" >/dev/null
redis-cli -p 6391 del tenant:status:school_perf >/dev/null
echo -n "apres DEL : "; for i in $(seq 1 10); do echo -n "$(call) "; done; echo
echo "--- 2. Reactivation en base SANS invalider : duree de l'obsolescence"
P "update public.tenants set status='active' where schema_name='school_perf'" >/dev/null
s=$(date +%s); n=0; while [ "$(call)" != 200 ] && [ $n -lt 80 ]; do sleep 1; n=$((n+1)); done; echo "retour a 200 apres ~$(( $(date +%s) - s )) s (TTL annonce : 60 s) ; TTL redis restant avant : $(redis-cli -p 6391 ttl tenant:status:school_perf)"
echo "--- 3. Limite de connexion partagee entre instances (10/min en production)"
codes=""; for i in $(seq 1 13); do codes="$codes $(curl -s -o /dev/null -w '%{http_code}' -X POST localhost:8088/api/v1/auth/login/teacher -H 'content-type: application/json' -d '{"identifier":"2250500000005","password":"mauvais"}')"; done; echo "13 echecs successifs via nginx :$codes"
redis-cli -p 6391 --scan --pattern 'ivoiredu-rate-limit-*' | head -3
