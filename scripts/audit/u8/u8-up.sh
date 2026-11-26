#!/bin/bash
set -e
S=${U8_DIR:?définir U8_DIR (dossier de travail jetable)}
export LC_ALL=en_US.UTF-8
export PATH=/opt/homebrew/opt/postgresql@17/bin:$PATH
if [ ! -d $S/pg8 ]; then initdb -D $S/pg8 -U u8 --auth=trust -E UTF8 >/dev/null; fi
if ! pg_ctl -D $S/pg8 status >/dev/null 2>&1; then
  pg_ctl -D $S/pg8 -l $S/pg8.log -w -o "-p 55440 -c unix_socket_directories= -c listen_addresses=127.0.0.1 -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track=all -c max_connections=100 -c track_io_timing=on" start
fi
psql -h 127.0.0.1 -p 55440 -U u8 -d postgres -Atc "select 1 from pg_database where datname='edutrack_u8'" | grep -q 1 || {
  createdb -h 127.0.0.1 -p 55440 -U u8 edutrack_u8
  pg_dump -h localhost -p 5432 -U edutrack -d edutrack_audit_u0 -Fc --no-owner --no-acl -f $S/u0.dump
  pg_restore -h 127.0.0.1 -p 55440 -U u8 -d edutrack_u8 --no-owner --no-acl $S/u0.dump 2>&1 | tail -3 || true
}
psql -h 127.0.0.1 -p 55440 -U u8 -d edutrack_u8 -Atc "create extension if not exists pg_stat_statements; select count(*) from pg_namespace where nspname like 'school_%'; select count(*) from public.tenants;"
if ! redis-cli -p 6391 ping >/dev/null 2>&1; then redis-server --port 6391 --bind 127.0.0.1 --save "" --appendonly no --daemonize yes >/dev/null; fi
redis-cli -p 6391 ping
