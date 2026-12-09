#!/usr/bin/env bash
# Rebuilds a fresh DB (baseline -> V13 -> migrations) and runs the permission tests.
set -euo pipefail
cd "$(dirname "$0")"
./run.sh lr_test 2>&1 | grep -v NOTICE
su postgres -c "psql -v ON_ERROR_STOP=1 -q -X -o /dev/null -d lr_test -f $(pwd)/test_roles.sql"
su postgres -c "psql -v ON_ERROR_STOP=1 -q -X -o /dev/null -d lr_test -f $(pwd)/test_forms.sql"
su postgres -c "psql -v ON_ERROR_STOP=1 -q -X -o /dev/null -d lr_test -f $(pwd)/test_tickets.sql"
# idempotency: running the migration again must succeed and change nothing
before=$(su postgres -c "psql -tA -d lr_test -c \"select (select count(*) from pg_policies where schemaname='public'), (select count(*) from public.admin_users), (select count(*) from public.admin_scopes), (select count(*) from pg_trigger where not tgisinternal), (select count(*) from pg_proc where pronamespace='public'::regnamespace)\"")
for m in $(ls $(cd ../..; pwd)/migrations/*.sql | grep -v ROLLBACK | sort); do
  su postgres -c "psql -v ON_ERROR_STOP=1 -q -X -d lr_test -f $m" >/tmp/idem.log 2>&1 || { echo "RE-RUN FAILED for $m:"; grep -v NOTICE /tmp/idem.log; exit 1; }
done
after=$(su postgres -c "psql -tA -d lr_test -c \"select (select count(*) from pg_policies where schemaname='public'), (select count(*) from public.admin_users), (select count(*) from public.admin_scopes), (select count(*) from pg_trigger where not tgisinternal), (select count(*) from pg_proc where pronamespace='public'::regnamespace)\"")
[ "$before" = "$after" ] && echo "IDEMPOTENT: re-running the migration changed nothing ($after)" || { echo "NOT IDEMPOTENT: $before -> $after"; exit 1; }
