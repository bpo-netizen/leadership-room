#!/usr/bin/env bash
# Builds a fresh throw-away Postgres database and applies: baseline -> V13 setup -> migrations (in order).
# Usage: tests/db/run.sh [dbname]   (needs a local Postgres and the postgres OS user)
set -euo pipefail
cd "$(dirname "$0")"; ROOT=../..; DB=${1:-lr_test}
if ! su postgres -c "pg_isready -q" 2>/dev/null; then service postgresql start >/dev/null 2>&1 || true; for i in 1 2 3 4 5 6 7 8; do su postgres -c "pg_isready -q" 2>/dev/null && break; sleep 1; done; fi
P() { su postgres -c "psql -v ON_ERROR_STOP=1 -q -X -d $DB $*"; }
su postgres -c "psql -q -X -c 'drop database if exists $DB'" ; su postgres -c "psql -q -X -c 'create database $DB'"
P -f "$(pwd)/baseline.sql"
P -f "$(cd $ROOT; pwd)/supabase-setup.sql"
for f in $(ls "$(cd $ROOT; pwd)"/migrations/*.sql 2>/dev/null | grep -v ROLLBACK | sort); do echo "applying $f"; P -f "$f"; done
echo "DB $DB ready"
