#!/usr/bin/env bash
# CONTRACT CHECK: the exact data the dashboard sends when saving (captured by tests/admin-ui.js into /tmp/lr_payloads.json)
# is inserted into the REAL PostgreSQL schema as a signed-in Super Admin, with the real permission rules active.
set -euo pipefail
cd "$(dirname "$0")"; ./run.sh lr_test >/dev/null 2>&1
python3 - <<'PY'
import json
d=json.load(open('/tmp/lr_payloads.json'))
out=["\\set ON_ERROR_STOP on","\\set QUIET on"]
for t,p in d.items():
    lit=json.dumps(p).replace("'", "''")
    cols = ', '.join('"'+k+'"' for k in p.keys())
    out.append(f"""do $$ declare p jsonb := '{lit}'::jsonb; bad text; begin
      select string_agg(k, ', ') into bad from jsonb_object_keys(p) k where k not in (select column_name from information_schema.columns where table_schema='public' and table_name='{t}');
      if bad is not null then raise exception 'CONTRACT BROKEN: dashboard sends column(s) % that public.{t} does not have', bad; end if;
    end $$;
    set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000a001',false);
    insert into public.{t} ({cols}) select {cols} from jsonb_populate_record(null::public.{t}, '{lit}'::jsonb);
    reset role;
    \\echo OK {t}: a dashboard save is accepted by the real database""")
open('/tmp/lr_payloads.sql','w').write("\n".join(out))
PY
chmod a+r /tmp/lr_payloads.sql
su postgres -c "psql -v ON_ERROR_STOP=1 -q -X -d lr_test -f /tmp/lr_payloads.sql"
