-- =====================================================================
-- LEADERSHIP ROOM V14 / STAGE 2 — configurable registration forms, fees, capacity, deadlines,
-- free and complimentary registrations.
-- Run ONCE in: Supabase > SQL Editor > New query > paste everything > Run.  (Safe to re-run.)
-- Run it BEFORE deploying the new website code. Requires V14_01 (roles) to have been run first.
--
--   * ADDITIVE. Nothing is dropped or deleted. Every existing event/edition keeps today's behaviour:
--     "minimum amount" pricing, the same form (name, email, phone required; institution, department,
--     reason optional), no capacity limit, no deadline.
--   * Pricing modes: minimum (pay at least X, may pay more) | fixed (exactly X) | free (no payment).
--     The amount is stored in the existing min_amount_ngn column ("Amount").
--   * New registration statuses: free, complimentary (both count as CONFIRMED, like paid).
--   * Event Managers may edit forms, capacity and deadline but NOT price or ID prefix (Super Admin only).
-- =====================================================================
begin;

-- Remember whether this is the first run (the final safety check only makes sense then).
select set_config('lr.v14_02_first_run',
  (not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'events' and column_name = 'pricing_mode'))::text, true);

-- 1. New settings on events and editions
do $$
declare t text;
begin
  foreach t in array array['events', 'editions'] loop
    execute format('alter table public.%I add column if not exists pricing_mode text not null default %L', t, 'minimum');
    execute format('alter table public.%I add column if not exists capacity integer', t);
    execute format('alter table public.%I add column if not exists registration_deadline timestamptz', t);
    execute format('alter table public.%I add column if not exists form_config jsonb not null default %L::jsonb', t, '{}');

    if not exists (select 1 from pg_constraint where conname = t || '_pricing_mode_values' and conrelid = ('public.' || t)::regclass) then
      execute format('alter table public.%I add constraint %I check (pricing_mode in (%L, %L, %L))', t, t || '_pricing_mode_values', 'minimum', 'fixed', 'free');
    end if;
    if not exists (select 1 from pg_constraint where conname = t || '_capacity_positive' and conrelid = ('public.' || t)::regclass) then
      execute format('alter table public.%I add constraint %I check (capacity is null or capacity > 0)', t, t || '_capacity_positive');
    end if;
    if not exists (select 1 from pg_constraint where conname = t || '_fixed_needs_amount' and conrelid = ('public.' || t)::regclass) then
      execute format('alter table public.%I add constraint %I check (pricing_mode <> %L or coalesce(min_amount_ngn, 0) > 0)', t, t || '_fixed_needs_amount', 'fixed');
    end if;
  end loop;
end $$;

-- 2. Custom answers + two new confirmed statuses on registrations
alter table public.registrations add column if not exists answers jsonb not null default '{}'::jsonb;
alter table public.registrations drop constraint if exists registrations_payment_status_values;
alter table public.registrations add constraint registrations_payment_status_values
  check (payment_status is null or payment_status in ('pending', 'paid', 'failed', 'free', 'complimentary'));

-- 3. The form settings are checked by the database itself (admins save from the browser, so this is the safety net).
-- Shape: { "builtin": { "phone": {"show":true,"required":true}, "institution":{...}, "department":{...}, "reason":{...} },
--          "fields": [ {"key":"year","label":"Year of study","type":"select","required":true,"options":["100L","200L"]}, ... ] }
create or replace function public.validate_form_config()
returns trigger language plpgsql set search_path = public
as $$
declare
  cfg jsonb := new.form_config;
  b text; f jsonb; k text; seen text[] := '{}'; t text; opts jsonb; n int;
  reserved text[] := array['full_name','email','phone','institution','department','reason','programme','item_type','item_id','amount_ngn','website','answers','id','registration_number'];
begin
  if cfg is null or jsonb_typeof(cfg) <> 'object' then raise exception 'invalid_form_config: must be an object'; end if;
  if pg_column_size(cfg) > 20000 then raise exception 'invalid_form_config: too large'; end if;
  if exists (select 1 from jsonb_object_keys(cfg) x where x not in ('builtin', 'fields')) then raise exception 'invalid_form_config: unknown setting'; end if;

  if cfg ? 'builtin' then
    if jsonb_typeof(cfg -> 'builtin') <> 'object' then raise exception 'invalid_form_config: builtin must be an object'; end if;
    for b in select jsonb_object_keys(cfg -> 'builtin') loop
      if b not in ('phone', 'institution', 'department', 'reason') then raise exception 'invalid_form_config: unknown standard field %', b; end if;
      f := cfg -> 'builtin' -> b;
      if jsonb_typeof(f) <> 'object' then raise exception 'invalid_form_config: % must be an object', b; end if;
      if exists (select 1 from jsonb_object_keys(f) x where x not in ('show', 'required')) then raise exception 'invalid_form_config: unknown option for %', b; end if;
      if f ? 'show' and jsonb_typeof(f -> 'show') <> 'boolean' then raise exception 'invalid_form_config: % show must be true/false', b; end if;
      if f ? 'required' and jsonb_typeof(f -> 'required') <> 'boolean' then raise exception 'invalid_form_config: % required must be true/false', b; end if;
      if coalesce((f ->> 'required')::boolean, false) and not coalesce((f ->> 'show')::boolean, true) then
        raise exception 'invalid_form_config: % cannot be required while hidden', b;
      end if;
    end loop;
  end if;

  if cfg ? 'fields' then
    if jsonb_typeof(cfg -> 'fields') <> 'array' then raise exception 'invalid_form_config: fields must be a list'; end if;
    if jsonb_array_length(cfg -> 'fields') > 12 then raise exception 'invalid_form_config: at most 12 custom questions'; end if;
    for f in select * from jsonb_array_elements(cfg -> 'fields') loop
      if jsonb_typeof(f) <> 'object' then raise exception 'invalid_form_config: each question must be an object'; end if;
      if exists (select 1 from jsonb_object_keys(f) x where x not in ('key', 'label', 'type', 'required', 'options')) then raise exception 'invalid_form_config: unknown question option'; end if;
      k := f ->> 'key';
      if k is null or k !~ '^[a-z][a-z0-9_]{0,39}$' then raise exception 'invalid_form_config: bad question key'; end if;
      if k = any (reserved) then raise exception 'invalid_form_config: question key % is reserved', k; end if;
      if k = any (seen) then raise exception 'invalid_form_config: duplicate question key %', k; end if;
      seen := seen || k;
      if jsonb_typeof(f -> 'label') is distinct from 'string' or length(btrim(f ->> 'label')) not between 1 and 120 then raise exception 'invalid_form_config: question label must be 1-120 characters'; end if;
      t := f ->> 'type';
      if t is null or t not in ('text', 'textarea', 'select', 'checkbox') then raise exception 'invalid_form_config: bad question type'; end if;
      if f ? 'required' and jsonb_typeof(f -> 'required') <> 'boolean' then raise exception 'invalid_form_config: required must be true/false'; end if;
      if t = 'select' then
        opts := f -> 'options';
        if opts is null or jsonb_typeof(opts) <> 'array' then raise exception 'invalid_form_config: dropdown needs options'; end if;
        n := jsonb_array_length(opts);
        if n < 2 or n > 20 then raise exception 'invalid_form_config: dropdown needs 2 to 20 options'; end if;
        if exists (select 1 from jsonb_array_elements(opts) o where jsonb_typeof(o) <> 'string' or length(btrim(o #>> '{}')) not between 1 and 60) then
          raise exception 'invalid_form_config: each option must be 1-60 characters';
        end if;
        if (select count(distinct btrim(o #>> '{}')) from jsonb_array_elements(opts) o) <> n then raise exception 'invalid_form_config: options must be different'; end if;
      elsif f ? 'options' then
        raise exception 'invalid_form_config: only dropdowns have options';
      end if;
    end loop;
  end if;
  return new;
end;
$$;
drop trigger if exists events_validate_form_config on public.events;
create trigger events_validate_form_config before insert or update of form_config on public.events for each row execute function public.validate_form_config();
drop trigger if exists editions_validate_form_config on public.editions;
create trigger editions_validate_form_config before insert or update of form_config on public.editions for each row execute function public.validate_form_config();

-- 4. Only a Super Admin may change what people pay or the ID prefix (the secure server is unaffected).
create or replace function public.guard_item_pricing_columns()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is not null and not public.is_super_admin() then
    if new.pricing_mode is distinct from old.pricing_mode
       or new.min_amount_ngn is distinct from old.min_amount_ngn
       or new.registration_prefix is distinct from old.registration_prefix then
      raise exception 'Only a super admin can change prices or registration ID prefixes.';
    end if;
  end if;
  return new;
end;
$$;
drop trigger if exists events_guard_pricing on public.events;
create trigger events_guard_pricing before update on public.events for each row execute function public.guard_item_pricing_columns();
drop trigger if exists editions_guard_pricing on public.editions;
create trigger editions_guard_pricing before update on public.editions for each row execute function public.guard_item_pricing_columns();

-- 5. begin_registration: the single, authoritative entry point for a visitor registration.
--    Re-checks everything under locks (published, open, deadline, capacity, price rule, duplicates).
--    Replaces start_registration for new code (start_registration is left untouched, unused).
create or replace function public.begin_registration(
  p_item_type text, p_item_id uuid, p_full_name text, p_email text, p_phone text, p_institution text,
  p_department text, p_reason text, p_answers jsonb, p_amount_kobo bigint, p_reference text
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_item record; v_mode text; v_price_kobo bigint; v_reg public.registrations%rowtype; v_taken int;
  v_amount bigint := coalesce(p_amount_kobo, 0);
begin
  if p_item_type is null or p_item_type not in ('event', 'edition') or p_item_id is null then raise exception 'invalid_item'; end if;
  if p_answers is null or jsonb_typeof(p_answers) <> 'object' then raise exception 'invalid_answers'; end if;

  perform pg_advisory_xact_lock(hashtext('item:' || p_item_id::text));      -- serialise capacity checks per programme
  if p_item_type = 'event' then
    select id, status, registration_type, registration_open, pricing_mode, min_amount_ngn, capacity, registration_deadline into v_item from public.events where id = p_item_id;
  else
    select id, status, registration_type, registration_open, pricing_mode, min_amount_ngn, capacity, registration_deadline into v_item from public.editions where id = p_item_id;
  end if;
  if not found or v_item.status <> 'published' or v_item.registration_type <> 'built_in' or not v_item.registration_open then
    return jsonb_build_object('result', 'closed', 'reason', 'not_open');
  end if;
  if v_item.registration_deadline is not null and now() > v_item.registration_deadline then
    return jsonb_build_object('result', 'closed', 'reason', 'deadline');
  end if;

  v_mode := coalesce(v_item.pricing_mode, 'minimum');
  v_price_kobo := coalesce(nullif(v_item.min_amount_ngn, 0), 1500)::bigint * 100;
  if v_mode = 'free' then
    if v_amount <> 0 then raise exception 'invalid_amount'; end if;
  elsif v_mode = 'fixed' then
    if v_amount <> v_price_kobo then raise exception 'invalid_amount'; end if;
  else
    if v_amount < v_price_kobo then raise exception 'invalid_amount'; end if;
  end if;
  if v_mode <> 'free' and (p_reference is null or length(p_reference) < 8) then raise exception 'invalid_reference'; end if;

  perform pg_advisory_xact_lock(hashtext(p_item_type || ':' || p_item_id::text || ':' || lower(btrim(p_email))));
  select * into v_reg from public.registrations
   where ((p_item_type = 'event' and event_id = p_item_id) or (p_item_type = 'edition' and edition_id = p_item_id))
     and lower(btrim(email)) = lower(btrim(p_email)) and payment_status is not null
   order by (payment_status in ('paid', 'free', 'complimentary')) desc, created_at desc
   limit 1 for update;
  if found and v_reg.payment_status in ('paid', 'free', 'complimentary') then
    return jsonb_build_object('result', 'already_registered', 'registration_number', v_reg.registration_number, 'status', v_reg.payment_status);
  end if;

  if v_item.capacity is not null then
    select count(*) into v_taken from public.registrations r
     where ((p_item_type = 'event' and r.event_id = p_item_id) or (p_item_type = 'edition' and r.edition_id = p_item_id))
       and (v_reg.id is null or r.id <> v_reg.id)
       and (r.payment_status in ('paid', 'free', 'complimentary') or (r.payment_status = 'pending' and r.updated_at > now() - interval '30 minutes'));
    if v_taken >= v_item.capacity then return jsonb_build_object('result', 'full'); end if;
  end if;

  if v_reg.id is not null then
    update public.registrations
       set full_name = btrim(p_full_name), phone = btrim(coalesce(p_phone, '')), institution = btrim(coalesce(p_institution, '')),
           department = btrim(coalesce(p_department, '')), reason = btrim(coalesce(p_reason, '')), answers = p_answers,
           amount_kobo = v_amount, payment_status = case when v_mode = 'free' then 'free' else 'pending' end,
           payment_reference = case when v_mode = 'free' then null else p_reference end, updated_at = now()
     where id = v_reg.id;
  else
    insert into public.registrations (edition_id, event_id, full_name, email, phone, institution, department, reason, answers, payment_status, payment_reference, amount_kobo)
    values (case when p_item_type = 'edition' then p_item_id end, case when p_item_type = 'event' then p_item_id end,
            btrim(p_full_name), btrim(p_email), btrim(coalesce(p_phone, '')), btrim(coalesce(p_institution, '')), btrim(coalesce(p_department, '')),
            btrim(coalesce(p_reason, '')), p_answers, case when v_mode = 'free' then 'free' else 'pending' end,
            case when v_mode = 'free' then null else p_reference end, v_amount)
    returning * into v_reg;
  end if;
  select * into v_reg from public.registrations where id = v_reg.id;

  if v_mode = 'free' then
    return jsonb_build_object('result', 'confirmed', 'registration_id', v_reg.id, 'registration_number', v_reg.registration_number, 'status', 'free');
  end if;
  insert into public.payment_transactions (reference, registration_id, registration_number, email, amount_kobo)
  values (p_reference, v_reg.id, v_reg.registration_number, lower(btrim(p_email)), v_amount);
  return jsonb_build_object('result', 'started', 'registration_id', v_reg.id, 'registration_number', v_reg.registration_number, 'reference', p_reference);
end;
$$;

-- 6. Complimentary registration (authorised by a Super Admin through the secure server). Needs a written reason.
create or replace function public.issue_complimentary_registration(
  p_item_type text, p_item_id uuid, p_full_name text, p_email text, p_phone text, p_institution text,
  p_department text, p_reason text, p_answers jsonb, p_note text, p_override_capacity boolean, p_issued_by text
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_cap integer; v_exists boolean; v_reg public.registrations%rowtype; v_taken int;
  v_note text := 'Complimentary: ' || btrim(p_note) || ' (issued by ' || coalesce(nullif(btrim(p_issued_by), ''), 'an administrator') || ')';
begin
  if p_item_type is null or p_item_type not in ('event', 'edition') or p_item_id is null then raise exception 'invalid_item'; end if;
  if p_note is null or length(btrim(p_note)) < 3 then raise exception 'note_required'; end if;
  if p_answers is null or jsonb_typeof(p_answers) <> 'object' then raise exception 'invalid_answers'; end if;
  perform pg_advisory_xact_lock(hashtext('item:' || p_item_id::text));
  if p_item_type = 'event' then select capacity, true into v_cap, v_exists from public.events where id = p_item_id;
  else select capacity, true into v_cap, v_exists from public.editions where id = p_item_id; end if;
  if v_exists is not true then return jsonb_build_object('result', 'not_found'); end if;

  perform pg_advisory_xact_lock(hashtext(p_item_type || ':' || p_item_id::text || ':' || lower(btrim(p_email))));
  select * into v_reg from public.registrations
   where ((p_item_type = 'event' and event_id = p_item_id) or (p_item_type = 'edition' and edition_id = p_item_id))
     and lower(btrim(email)) = lower(btrim(p_email)) and payment_status is not null
   order by (payment_status in ('paid', 'free', 'complimentary')) desc, created_at desc limit 1 for update;
  if found and v_reg.payment_status in ('paid', 'free', 'complimentary') then
    return jsonb_build_object('result', 'already_registered', 'registration_number', v_reg.registration_number, 'status', v_reg.payment_status);
  end if;

  if v_cap is not null and not coalesce(p_override_capacity, false) then
    select count(*) into v_taken from public.registrations r
     where ((p_item_type = 'event' and r.event_id = p_item_id) or (p_item_type = 'edition' and r.edition_id = p_item_id))
       and (v_reg.id is null or r.id <> v_reg.id)
       and (r.payment_status in ('paid', 'free', 'complimentary') or (r.payment_status = 'pending' and r.updated_at > now() - interval '30 minutes'));
    if v_taken >= v_cap then return jsonb_build_object('result', 'full'); end if;
  end if;

  if v_reg.id is not null then
    update public.registrations
       set full_name = btrim(p_full_name), phone = btrim(coalesce(p_phone, '')), institution = btrim(coalesce(p_institution, '')),
           department = btrim(coalesce(p_department, '')), reason = btrim(coalesce(p_reason, '')), answers = p_answers,
           amount_kobo = 0, payment_status = 'complimentary', payment_reference = null, payment_note = v_note, updated_at = now()
     where id = v_reg.id;
  else
    insert into public.registrations (edition_id, event_id, full_name, email, phone, institution, department, reason, answers, payment_status, amount_kobo, payment_note)
    values (case when p_item_type = 'edition' then p_item_id end, case when p_item_type = 'event' then p_item_id end,
            btrim(p_full_name), btrim(p_email), btrim(coalesce(p_phone, '')), btrim(coalesce(p_institution, '')), btrim(coalesce(p_department, '')),
            btrim(coalesce(p_reason, '')), p_answers, 'complimentary', 0, v_note)
    returning * into v_reg;
  end if;
  select * into v_reg from public.registrations where id = v_reg.id;
  return jsonb_build_object('result', 'issued', 'registration_id', v_reg.id, 'registration_number', v_reg.registration_number, 'status', 'complimentary');
end;
$$;

revoke all on function public.begin_registration(text, uuid, text, text, text, text, text, text, jsonb, bigint, text) from public, anon, authenticated;
revoke all on function public.issue_complimentary_registration(text, uuid, text, text, text, text, text, text, jsonb, text, boolean, text) from public, anon, authenticated;
grant execute on function public.begin_registration(text, uuid, text, text, text, text, text, text, jsonb, bigint, text) to service_role;
grant execute on function public.issue_complimentary_registration(text, uuid, text, text, text, text, text, text, jsonb, text, boolean, text) to service_role;

-- 7. Sanity (first run only): existing programmes must be unchanged by this migration.
do $$
begin
  if current_setting('lr.v14_02_first_run', true) = 'true' and (exists (select 1 from public.events where pricing_mode <> 'minimum' or form_config <> '{}'::jsonb)
     or exists (select 1 from public.editions where pricing_mode <> 'minimum' or form_config <> '{}'::jsonb)) then
    raise exception 'V14 STAGE 2 FAILED: existing programmes were altered - nothing was saved.';
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
