# Environnement U8 isole : PG 55440 (pg_stat_statements), Redis 6391, aucun service externe.
export NODE_ENV=production TZ=UTC
export PORT=${U8_PORT:-3997}
export DATABASE_URL=postgres://u8@127.0.0.1:55440/edutrack_u8
export REDIS_URL=redis://127.0.0.1:6391
export PG_POOL_MAX=${PG_POOL_MAX:-20}
export SMS_MOCK=true EMAIL_PROVIDER=mock EMAIL_MOCK=true
export R2_ACCOUNT_ID=invalid-u8 R2_ACCESS_KEY=u8 R2_SECRET_KEY=u8 R2_BUCKET=u8 R2_PUBLIC_URL=http://127.0.0.1:7998
export SENTRY_DSN= VAPID_PUBLIC_KEY= VAPID_PRIVATE_KEY=
export DEFAULT_SCHOOL_PHONE=2250700000000
export CORS_ORIGINS=http://localhost:5173 APP_BASE_URL=http://localhost:5173
export LOG_LEVEL=${LOG_LEVEL:-warn}
export ALLOW_TENANT_SCHEMA_HEADER=true
