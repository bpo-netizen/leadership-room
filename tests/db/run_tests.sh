#!/usr/bin/env bash
# Rebuilds a fresh DB (baseline -> V13 -> migrations) and runs the permission tests.
set -euo pipefail
cd "$(dirname "$0")"
./run.sh lr_test 2>&1 | grep -v NOTICE
su postgres -c "psql -v ON_ERROR_STOP=1 -q -X -o /dev/null -d lr_test -f $(pwd)/test_roles.sql"
su postgres -c "psql -v ON_ERROR_STOP=1 -q -X -o /dev/null -d lr_test -f $(pwd)/test_forms.sql"
su postgres -c "psql -v ON_ERROR_STOP=1 -q -X -o /dev/null -d lr_test -f $(pwd)/test_tickets.sql"
su postgres -c "psql -v ON_ERROR_STOP=1 -q -X -o /dev/null -d lr_test -f $(pwd)/test_checkin.sql"
# THE RACE: 12 genuinely parallel database sessions scan the SAME ticket at the same moment. Exactly one may win.
CODE=$(su postgres -c "psql -tA -d lr_test -c \"select ticket_code from public.registrations where email='race@checkin.test'\"")
rm -f /tmp/race_*.txt
for i in $(seq 1 12); do ( su postgres -c "psql -tA -d lr_test -c \"select (public.perform_checkin('$CODE', null, 'qr', '00000000-0000-0000-0000-00000000e001', 'phone$i@door.test'))->>'result'\"" > /tmp/race_$i.txt 2>&1 ) & done; wait
WON=$(cat /tmp/race_*.txt | grep -c '^checked_in$'); DUP=$(cat /tmp/race_*.txt | grep -c '^already_checked_in$'); ROWS=$(su postgres -c "psql -tA -d lr_test -c \"select count(*) from public.checkins c join public.registrations r on r.id=c.registration_id where r.email='race@checkin.test'\"")
if [ "$WON" = "1" ] && [ "$DUP" = "11" ] && [ "$ROWS" = "1" ]; then echo "RACE TEST PASSED: 12 simultaneous scans -> 1 check-in, 11 'already checked in', 1 record"; else echo "RACE TEST FAILED: won=$WON dup=$DUP rows=$ROWS"; cat /tmp/race_*.txt | sort | uniq -c; exit 1; fi
# idempotency: running the migration again must succeed and change nothing
before=$(su postgres -c "psql -tA -d lr_test -c \"select (select count(*) from pg_policies where schemaname='public'), (select count(*) from public.admin_users), (select count(*) from public.admin_scopes), (select count(*) from pg_trigger where not tgisinternal), (select count(*) from pg_proc where pronamespace='public'::regnamespace)\"")
for m in $(ls $(cd ../..; pwd)/migrations/*.sql | grep -v ROLLBACK | sort); do
  su postgres -c "psql -v ON_ERROR_STOP=1 -q -X -d lr_test -f $m" >/tmp/idem.log 2>&1 || { echo "RE-RUN FAILED for $m:"; grep -v NOTICE /tmp/idem.log; exit 1; }
done
after=$(su postgres -c "psql -tA -d lr_test -c \"select (select count(*) from pg_policies where schemaname='public'), (select count(*) from public.admin_users), (select count(*) from public.admin_scopes), (select count(*) from pg_trigger where not tgisinternal), (select count(*) from pg_proc where pronamespace='public'::regnamespace)\"")
[ "$before" = "$after" ] && echo "IDEMPOTENT: re-running the migration changed nothing ($after)" || { echo "NOT IDEMPOTENT: $before -> $after"; exit 1; }
