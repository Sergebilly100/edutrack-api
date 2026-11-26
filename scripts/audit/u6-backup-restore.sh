#!/bin/bash
# Audit n°2 - U6 : sauvegarde et restauration chronométrées, sur des clusters PostgreSQL JETABLES
# (initdb dans un dossier de travail, ports 55433/55434, TCP seulement). N'ouvre JAMAIS la base "edutrack".
#
# Usage : bash scripts/audit/u6-backup-restore.sh <dossier_de_travail> <base_source>
#   base_source : base locale jetable à sauvegarder (ex. edutrack_audit_u0), lecture seule via pg_dump.
# Étapes : A) pg_dump -Fc, B) pg_restore -j4 dans un cluster neuf, C) PITR (basebackup + WAL archivés,
# retour à un instant T après une suppression volontaire).
set -u
WORK="${1:?dossier de travail}"; SRC_DB="${2:?base source}"
PGBIN=/opt/homebrew/opt/postgresql@17/bin
export PATH="$PGBIN:$PATH"
# macOS : sans locale valide, le postmaster devient multithreadé au démarrage et refuse de lancer.
export LC_ALL=en_US.UTF-8 LANG=en_US.UTF-8
SRC_URL="postgresql://edutrack@localhost:5432/$SRC_DB"
mkdir -p "$WORK"; cd "$WORK" || exit 1
now() { python3 -c 'import time;print(f"{time.time():.3f}")'; }
dur() { python3 -c "print(f'{$2-$1:.1f} s')"; }

# ---------- A) dump complet ----------
T0=$(now); pg_dump -Fc -Z 6 -f dump.fc "$SRC_URL"; T1=$(now)
echo "A. pg_dump -Fc : $(dur "$T0" "$T1"), taille $(du -h dump.fc | cut -f1)"
pg_dump -Fc -Z 6 -n school_u6_0001 -f one-school.fc "$SRC_URL"
echo "A'. pg_dump d'UNE école : taille $(du -h one-school.fc | cut -f1)"

# ---------- B) restauration complète dans un cluster neuf ----------
rm -rf pgB; initdb -D pgB -U edutrack --auth=trust -E UTF8 >/dev/null
pg_ctl -D pgB -o "-p 55433 -c unix_socket_directories= -c listen_addresses=127.0.0.1" -l pgB.log -w start >/dev/null
createdb -h 127.0.0.1 -p 55433 -U edutrack restored
T2=$(now); pg_restore -j4 --no-owner -h 127.0.0.1 -p 55433 -U edutrack -d restored dump.fc 2> restore.err; T3=$(now)
echo "B. pg_restore -j4 (cluster neuf) : $(dur "$T2" "$T3"), erreurs stderr : $(grep -c . restore.err)"
Q="psql -h 127.0.0.1 -p 55433 -U edutrack -d restored -Atc"
SQ="psql $SRC_URL -Atc"
echo "   écoles restaurées : $($Q "select count(*) from public.tenants") / source $($SQ "select count(*) from public.tenants")"
echo "   tables restaurées : $($Q "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname like 'school_%' and c.relkind='r'") / source $($SQ "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname like 'school_%' and c.relkind='r'")"
# restauration d'UNE école dans un cluster où elle a été supprimée
$Q 'drop schema school_u6_0001 cascade' >/dev/null
T4=$(now); pg_restore --no-owner -h 127.0.0.1 -p 55433 -U edutrack -d restored one-school.fc 2>> restore.err; T5=$(now)
echo "B'. restauration d'UNE école (schéma supprimé puis restauré) : $(dur "$T4" "$T5")"
echo "   tables de l'école restaurée : $($Q "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='school_u6_0001' and c.relkind='r'")"

# ---------- C) PITR : base de base + WAL archivés ----------
ARCH="$WORK/wal-archive"; rm -rf "$ARCH" pgC base pgR; mkdir -p "$ARCH"
initdb -D pgC -U edutrack --auth=trust -E UTF8 >/dev/null
cat >> pgC/postgresql.conf <<EOF
archive_mode = on
archive_command = 'cp %p $ARCH/%f'
wal_level = replica
EOF
pg_ctl -D pgC -o "-p 55434 -c unix_socket_directories= -c listen_addresses=127.0.0.1" -l pgC.log -w start >/dev/null
C="psql -h 127.0.0.1 -p 55434 -U edutrack -d postgres -Atc"
$C "create table caisse(id serial primary key, montant int, noté_à timestamptz default now())" >/dev/null
$C "insert into caisse(montant) select 1000 from generate_series(1,5000)" >/dev/null
T6=$(now); pg_basebackup -h 127.0.0.1 -p 55434 -U edutrack -D base -Ft -z -X none >/dev/null 2>&1; T7=$(now)
echo "C. pg_basebackup : $(dur "$T6" "$T7")"
$C "insert into caisse(montant) select 2000 from generate_series(1,100)" >/dev/null
sleep 2
TARGET=$($C "select to_char(now() at time zone 'UTC','YYYY-MM-DD HH24:MI:SS')")
echo "   instant visé (UTC) : $TARGET, lignes avant l'accident : $($C 'select count(*) from caisse')"
sleep 2
$C "delete from caisse where montant=2000" >/dev/null   # l'accident : paiements supprimés
$C "insert into caisse(montant) select 3000 from generate_series(1,10)" >/dev/null
$C "select pg_switch_wal()" >/dev/null; sleep 2
echo "   après l'accident : $($C 'select count(*) from caisse') lignes ; segments WAL archivés : $(ls "$ARCH" | wc -l)"
pg_ctl -D pgC -m fast stop >/dev/null
# restauration PITR
T8=$(now); mkdir pgR; tar -xzf base/base.tar.gz -C pgR; chmod 700 pgR
cat >> pgR/postgresql.conf <<EOF
restore_command = 'cp $ARCH/%f %p'
recovery_target_time = '$TARGET+00'
recovery_target_action = 'promote'
EOF
touch pgR/recovery.signal
pg_ctl -D pgR -o "-p 55435 -c unix_socket_directories= -c listen_addresses=127.0.0.1 -c archive_mode=off" -l pgR.log -w start >/dev/null
R="psql -h 127.0.0.1 -p 55435 -U edutrack -d postgres -Atc"
for i in $(seq 1 60); do [ "$($R 'select pg_is_in_recovery()' 2>/dev/null)" = "f" ] && break; sleep 0.5; done
T9=$(now)
echo "C'. restauration PITR (extraction + rejeu WAL jusqu'à l'instant visé) : $(dur "$T8" "$T9")"
echo "   lignes après PITR : $($R 'select count(*) from caisse') (attendu 5100) ; lignes à 2000 : $($R 'select count(*) from caisse where montant=2000') (attendu 100) ; lignes à 3000 : $($R 'select count(*) from caisse where montant=3000') (attendu 0)"
pg_ctl -D pgR -m fast stop >/dev/null; pg_ctl -D pgB -m fast stop >/dev/null
echo "Terminé. Dossiers à supprimer : $WORK"
