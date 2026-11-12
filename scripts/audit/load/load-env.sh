#!/bin/zsh
# Audit T8 : environnement de tir ISOLÉ (jamais la base de développement).
# - PostgreSQL dédié 127.0.0.1:5544 (copie de edutrack_audit_t0), Redis dédié 127.0.0.1:6390 ;
# - aucun service externe : R2, SMS, e-mail, Sentry et push neutralisés ou redirigés
#   vers le faux fournisseur local (fake-sms.mts, port 7999).
# Les clés JWT restent lues dans .env par dotenv (les variables déjà définies ici priment).
# Usage : source scripts/audit/load/load-env.sh && node dist/server.js
export NODE_ENV=production
export TZ=UTC
export PORT=${LOAD_API_PORT:-3998}
# LOAD_PG_PORT=5545 : passage par le proxy de latence (latency-proxy.mts)
export DATABASE_URL=postgres://loadt8@127.0.0.1:${LOAD_PG_PORT:-5544}/edutrack_load
export REDIS_URL=redis://127.0.0.1:6390
export PG_POOL_MAX=${PG_POOL_MAX:-20}
export SMS_MOCK=false
export SMS_PROVIDER_TIMEOUT_MS=${SMS_PROVIDER_TIMEOUT_MS:-3000}
export AFRICASTALKING_API_KEY=loadtest AFRICASTALKING_USERNAME=loadtest AFRICASTALKING_SENDER_ID=IvoirEdu
export AFRICASTALKING_BASE_URL=http://127.0.0.1:7999
export ORANGE_CLIENT_ID=loadtest ORANGE_CLIENT_SECRET=loadtest ORANGE_SENDER_ADDRESS=loadtest ORANGE_SENDER_NAME=loadtest
export ORANGE_TOKEN_URL=http://127.0.0.1:7999/oauth ORANGE_SMS_BASE_URL=http://127.0.0.1:7999
export EMAIL_PROVIDER=mock EMAIL_MOCK=true BREVO_API_KEY=loadtest
export R2_ACCOUNT_ID=invalid-loadtest R2_ACCESS_KEY=loadtest R2_SECRET_KEY=loadtest R2_BUCKET=loadtest R2_PUBLIC_URL=http://127.0.0.1:7998
export SENTRY_DSN=
export VAPID_PUBLIC_KEY= VAPID_PRIVATE_KEY=
export DEFAULT_SCHOOL_PHONE=2250700000000
export CORS_ORIGINS=http://localhost:5173 APP_BASE_URL=http://localhost:5173
case "$DATABASE_URL" in *127.0.0.1:5544/edutrack_load|*127.0.0.1:5545/edutrack_load) ;; *) echo "refus : base non isolée"; return 1 2>/dev/null || exit 1;; esac
