-- =====================================================================
-- LEADERSHIP ROOM V13 — ONE database script, written for YOUR actual Supabase tables
-- Run it ONCE in: Supabase > SQL Editor > New query > paste everything > Run.
--
--   * It only ADDS things (new columns, new tables, new functions).
--   * It never drops a table and never deletes or changes your existing records.
--   * It removes ONLY the two public "Visitors can submit ... registrations" rules, because
--     from now on registrations are created by the secure server (so payments cannot be faked).
--   * It runs as one transaction: if any step fails, nothing is saved.
--   * It ends with a self-test that is rolled back automatically.
-- =====================================================================
begin;

-- =====================================================================
-- V13 additions: registration numbers, Paystack payments
-- (everything below is "add only": new columns, new tables, new functions)
-- =====================================================================

-- 2.1  New columns on existing tables (no data is changed or removed)
alter table public.editions add column if not exists registration_prefix text;
alter table public.editions add column if not exists min_amount_ngn integer;
alter table public.events   add column if not exists registration_prefix text;
alter table public.events   add column if not exists min_amount_ngn integer;
alter table public.events   add column if not exists theme text;

alter table public.registrations add column if not exists registration_number text;
alter table public.registrations add column if not exists payment_status text;
alter table public.registrations add column if not exists payment_reference text;
alter table public.registrations add column if not exists amount_kobo bigint;
alter table public.registrations add column if not exists amount_paid_kobo bigint;
alter table public.registrations add column if not exists paid_at timestamptz;
alter table public.registrations add column if not exists paystack_transaction_id text;
alter table public.registrations add column if not exists payment_channel text;
alter table public.registrations add column if not exists payment_note text;
alter table public.registrations add column if not exists updated_at timestamptz not null default now();

-- 2.2  Format rules (added only if missing)
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'editions_registration_prefix_format') then
    alter table public.editions add constraint editions_registration_prefix_format
      check (registration_prefix is null or registration_prefix ~ '^[A-Z]{2,6}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'events_registration_prefix_format') then
    alter table public.events add constraint events_registration_prefix_format
      check (registration_prefix is null or registration_prefix ~ '^[A-Z]{2,6}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'editions_min_amount_range') then
    alter table public.editions add constraint editions_min_amount_range
      check (min_amount_ngn is null or (min_amount_ngn >= 100 and min_amount_ngn <= 1000000));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'events_min_amount_range') then
    alter table public.events add constraint events_min_amount_range
      check (min_amount_ngn is null or (min_amount_ngn >= 100 and min_amount_ngn <= 1000000));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'registrations_payment_status_values') then
    alter table public.registrations add constraint registrations_payment_status_values
      check (payment_status is null or payment_status in ('pending','paid','failed'));
  end if;
end $$;

-- A registration number or payment reference can never be used twice.
create unique index if not exists registrations_registration_number_key on public.registrations (registration_number);
create unique index if not exists registrations_payment_reference_key on public.registrations (payment_reference);
create index if not exists registrations_payment_status_idx on public.registrations (payment_status);

-- 2.3  Counter table used to hand out registration numbers (server-side only)
create table if not exists public.registration_counters (
  prefix text primary key,
  last_number integer not null default 0
);
alter table public.registration_counters enable row level security;
revoke all on public.registration_counters from anon, authenticated;
grant all on public.registration_counters to service_role;

-- 2.4  One row for every payment attempt (every Paystack reference)
create table if not exists public.payment_transactions (
  id uuid primary key default gen_random_uuid(),
  reference text not null unique,
  registration_id uuid references public.registrations(id) on delete set null,
  registration_number text,
  email text,
  amount_kobo bigint not null check (amount_kobo > 0),
  currency text not null default 'NGN',
  status text not null default 'pending'
    check (status in ('pending','paid','failed','amount_mismatch','duplicate_paid')),
  amount_paid_kobo bigint,
  paystack_transaction_id text,
  channel text,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists payment_transactions_registration_idx on public.payment_transactions (registration_id);
create unique index if not exists payment_transactions_paystack_id_key
  on public.payment_transactions (paystack_transaction_id) where paystack_transaction_id is not null;
alter table public.payment_transactions enable row level security;
revoke all on public.payment_transactions from anon, authenticated;
grant select on public.payment_transactions to authenticated;
grant all on public.payment_transactions to service_role;
drop policy if exists "Admins read payment transactions" on public.payment_transactions;
create policy "Admins read payment transactions" on public.payment_transactions
  for select to authenticated using (public.is_admin());

-- 2.5  Automatic registration numbers: LRCT-001, LRCT-002 ...
-- The counter row is locked while a number is issued, so two people registering at
-- the same moment are served one after the other and can never receive the same number.
create or replace function public.assign_registration_number()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_prefix text;
  v_next integer;
begin
  if new.event_id is not null then
    select registration_prefix into v_prefix from public.events where id = new.event_id;
  elsif new.edition_id is not null then
    select registration_prefix into v_prefix from public.editions where id = new.edition_id;
  end if;

  v_prefix := upper(coalesce(nullif(btrim(v_prefix), ''), 'LR'));

  insert into public.registration_counters as c (prefix, last_number)
  values (v_prefix, 1)
  on conflict (prefix) do update set last_number = c.last_number + 1
  returning c.last_number into v_next;

  new.registration_number := v_prefix || '-' ||
    case when v_next < 1000 then lpad(v_next::text, 3, '0') else v_next::text end;
  return new;
end;
$$;

drop trigger if exists registrations_assign_number on public.registrations;
create trigger registrations_assign_number
  before insert on public.registrations
  for each row execute function public.assign_registration_number();

-- A registration number can never be edited afterwards (not even from the dashboard).
create or replace function public.protect_registration_number()
returns trigger
language plpgsql
as $$
begin
  if new.registration_number is distinct from old.registration_number then
    raise exception 'registration_number cannot be changed';
  end if;
  return new;
end;
$$;

drop trigger if exists registrations_protect_number on public.registrations;
create trigger registrations_protect_number
  before update on public.registrations
  for each row execute function public.protect_registration_number();

-- 2.6  Start a registration + payment attempt (called only by the secure server API)
create or replace function public.start_registration(
  p_item_type text,
  p_item_id uuid,
  p_full_name text,
  p_email text,
  p_phone text,
  p_institution text,
  p_department text,
  p_reason text,
  p_amount_kobo bigint,
  p_reference text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reg public.registrations%rowtype;
begin
  if p_item_type is null or p_item_type not in ('event','edition') or p_item_id is null then
    raise exception 'invalid_item';
  end if;
  if p_amount_kobo is null or p_amount_kobo <= 0 then
    raise exception 'invalid_amount';
  end if;
  if p_reference is null or length(p_reference) < 8 then
    raise exception 'invalid_reference';
  end if;

  -- Serialise attempts for the same person + programme so double-clicks cannot create duplicates.
  perform pg_advisory_xact_lock(hashtext(p_item_type || ':' || p_item_id::text || ':' || lower(btrim(p_email))));

  select * into v_reg
  from public.registrations
  where ((p_item_type = 'event' and event_id = p_item_id) or (p_item_type = 'edition' and edition_id = p_item_id))
    and lower(btrim(email)) = lower(btrim(p_email))
    and payment_status is not null
  order by (payment_status = 'paid') desc, created_at desc
  limit 1
  for update;

  if found and v_reg.payment_status = 'paid' then
    return jsonb_build_object('result', 'already_paid', 'registration_number', v_reg.registration_number);
  end if;

  if found then
    update public.registrations
       set full_name = btrim(p_full_name),
           phone = btrim(coalesce(p_phone, '')),
           institution = btrim(coalesce(p_institution, '')),
           department = btrim(coalesce(p_department, '')),
           reason = btrim(coalesce(p_reason, '')),
           amount_kobo = p_amount_kobo,
           payment_status = 'pending',
           payment_reference = p_reference,
           updated_at = now()
     where id = v_reg.id;
  else
    insert into public.registrations
      (edition_id, event_id, full_name, email, phone, institution, department, reason,
       payment_status, payment_reference, amount_kobo)
    values
      (case when p_item_type = 'edition' then p_item_id end,
       case when p_item_type = 'event' then p_item_id end,
       btrim(p_full_name), btrim(p_email), btrim(coalesce(p_phone, '')),
       btrim(coalesce(p_institution, '')), btrim(coalesce(p_department, '')), btrim(coalesce(p_reason, '')),
       'pending', p_reference, p_amount_kobo)
    returning * into v_reg;
  end if;

  insert into public.payment_transactions (reference, registration_id, registration_number, email, amount_kobo)
  values (p_reference, v_reg.id, v_reg.registration_number, lower(btrim(p_email)), p_amount_kobo);

  return jsonb_build_object(
    'result', 'started',
    'registration_id', v_reg.id,
    'registration_number', v_reg.registration_number,
    'reference', p_reference
  );
end;
$$;

-- 2.7  Record what Paystack says about a payment (called by verify + webhook).
-- Safe to call any number of times for the same reference: a payment is only ever applied once.
create or replace function public.record_payment_result(
  p_reference text,
  p_status text,
  p_amount_kobo bigint,
  p_currency text,
  p_paystack_id text,
  p_channel text,
  p_paid_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tx public.payment_transactions%rowtype;
  v_reg public.registrations%rowtype;
  v_result text;
begin
  select * into v_tx from public.payment_transactions where reference = p_reference for update;
  if not found then
    return jsonb_build_object('result', 'unknown_reference');
  end if;

  if v_tx.registration_id is not null then
    select * into v_reg from public.registrations where id = v_tx.registration_id for update;
  end if;

  if v_tx.status in ('paid', 'duplicate_paid') then
    v_result := 'already_processed';

  elsif p_status = 'success' then
    if upper(coalesce(p_currency, '')) <> upper(v_tx.currency)
       or p_amount_kobo is null
       or p_amount_kobo < v_tx.amount_kobo then
      update public.payment_transactions
         set status = 'amount_mismatch',
             amount_paid_kobo = p_amount_kobo,
             paystack_transaction_id = p_paystack_id,
             channel = p_channel,
             updated_at = now()
       where id = v_tx.id;
      if v_reg.id is not null then
        update public.registrations
           set payment_note = left(coalesce(payment_note || ' | ', '') ||
                 'Amount mismatch on reference ' || p_reference || ' - check Paystack', 1000),
               updated_at = now()
         where id = v_reg.id;
      end if;
      v_result := 'amount_mismatch';

    elsif v_reg.id is not null and v_reg.payment_status = 'paid' then
      update public.payment_transactions
         set status = 'duplicate_paid',
             amount_paid_kobo = p_amount_kobo,
             paystack_transaction_id = p_paystack_id,
             channel = p_channel,
             paid_at = coalesce(p_paid_at, now()),
             updated_at = now()
       where id = v_tx.id;
      update public.registrations
         set payment_note = left(coalesce(payment_note || ' | ', '') ||
               'Extra successful payment on reference ' || p_reference || ' - review for refund', 1000),
             updated_at = now()
       where id = v_reg.id;
      v_result := 'duplicate_payment';

    else
      update public.payment_transactions
         set status = 'paid',
             amount_paid_kobo = p_amount_kobo,
             paystack_transaction_id = p_paystack_id,
             channel = p_channel,
             paid_at = coalesce(p_paid_at, now()),
             updated_at = now()
       where id = v_tx.id;
      if v_reg.id is not null then
        update public.registrations
           set payment_status = 'paid',
               payment_reference = p_reference,
               amount_paid_kobo = p_amount_kobo,
               paid_at = coalesce(p_paid_at, now()),
               paystack_transaction_id = p_paystack_id,
               payment_channel = p_channel,
               updated_at = now()
         where id = v_reg.id;
      end if;
      v_result := 'paid';
    end if;

  elsif p_status = 'failed' then
    update public.payment_transactions
       set status = 'failed', updated_at = now()
     where id = v_tx.id;
    if v_reg.id is not null and v_reg.payment_status <> 'paid' and v_reg.payment_reference = p_reference then
      update public.registrations
         set payment_status = 'failed', updated_at = now()
       where id = v_reg.id;
    end if;
    v_result := 'failed';

  else
    v_result := 'pending';
  end if;

  select * into v_tx from public.payment_transactions where id = v_tx.id;
  if v_tx.registration_id is not null then
    select * into v_reg from public.registrations where id = v_tx.registration_id;
  end if;

  return jsonb_build_object(
    'result', v_result,
    'transaction_status', v_tx.status,
    'amount_kobo', v_tx.amount_kobo,
    'registration_number', coalesce(v_reg.registration_number, v_tx.registration_number),
    'full_name', v_reg.full_name,
    'item_type', case when v_reg.event_id is not null then 'event' when v_reg.edition_id is not null then 'edition' end,
    'item_id', coalesce(v_reg.event_id, v_reg.edition_id)
  );
end;
$$;

-- Only the secure server (service role) may run these three functions; the public website cannot.
revoke all on function public.assign_registration_number() from public, anon, authenticated;
revoke all on function public.start_registration(text, uuid, text, text, text, text, text, text, bigint, text)
  from public, anon, authenticated;
revoke all on function public.record_payment_result(text, text, bigint, text, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.start_registration(text, uuid, text, text, text, text, text, text, bigint, text) to service_role;
grant execute on function public.record_payment_result(text, text, bigint, text, text, text, timestamptz) to service_role;

-- 2.8  Lock down public registration inserts. From now on registrations are created ONLY by the
-- secure server API (start_registration above). Visitors can no longer write to this table.
drop policy if exists "Visitors can submit edition registrations" on public.registrations;
drop policy if exists "Visitors can submit event registrations" on public.registrations;
drop policy if exists "Public submit registrations" on public.registrations;
revoke insert on public.registrations from anon;
grant select, insert, update, delete on public.registrations to service_role;
grant select on public.events, public.editions to service_role;

-- 2.9  Campus Tour 2027 - Ago-Iwoye Edition. Added only if no Ago-Iwoye event exists yet.
-- It is created as a DRAFT with registration CLOSED; you switch it on from the admin dashboard.
-- The date is left empty on purpose - set it in the dashboard.
do $$
begin
  if not exists (select 1 from public.events where title ilike '%ago-iwoye%' or venue ilike '%ago-iwoye%') then
    begin
      insert into public.events
        (title, slug, description, event_date, venue, registration_type, registration_open,
         status, registration_prefix, min_amount_ngn, theme)
      values
        ('Leadership Room Campus Tour 2027 — Ago-Iwoye Edition', 'leadership-room-campus-tour-2027-ago-iwoye', '', null,
         'Olabisi Onabanjo University, Ago-Iwoye', 'built_in', false,
         'draft', 'LRCT', 1500, 'The Weight of Influence');
    exception when others then
      raise notice 'Campus Tour event was not auto-created (%). Create it in the admin dashboard instead.', sqlerrm;
    end;
  end if;
end $$;

-- If an Ago-Iwoye event already exists, only fill in the new empty columns. Nothing else is touched.
update public.events
   set registration_prefix = coalesce(registration_prefix, 'LRCT'),
       min_amount_ngn = coalesce(min_amount_ngn, 1500),
       theme = coalesce(theme, 'The Weight of Influence')
 where title ilike '%ago-iwoye%' or venue ilike '%ago-iwoye%';

-- 2.10  Built-in self-test. It creates a throw-away event and registrations, checks that numbering,
-- payment recording and duplicate protection behave correctly, then rolls everything back.
-- If anything is wrong the whole script stops with a message starting "SELFTEST FAILED"
-- and NOTHING from this script is saved.
do $$
declare
  v_event uuid;
  r1 jsonb; r2 jsonb; r3 jsonb;
  p1 jsonb; p2 jsonb; p3 jsonb; p4 jsonb; p5 jsonb; p6 jsonb;
begin
  begin
    insert into public.events
      (title, slug, description, event_date, venue, registration_type, registration_open, status, registration_prefix, min_amount_ngn)
    values
      ('SELFTEST EVENT', 'selftest-event-zz', '', current_date, '', 'built_in', true, 'draft', 'ZZTEST', 1500)
    returning id into v_event;

    r1 := public.start_registration('event', v_event, 'Self Test One', 'one@selftest.invalid', '0', '', '', '', 150000, 'LRSELFTEST-A1');
    r2 := public.start_registration('event', v_event, 'Self Test One', 'ONE@selftest.invalid', '0', '', '', '', 200000, 'LRSELFTEST-A2');
    r3 := public.start_registration('event', v_event, 'Self Test Two', 'two@selftest.invalid', '0', '', '', '', 150000, 'LRSELFTEST-B1');

    if r1->>'result' is distinct from 'started' or r1->>'registration_number' is distinct from 'ZZTEST-001' then
      raise exception 'SELFTEST FAILED: first registration number was % (expected ZZTEST-001)', r1->>'registration_number';
    end if;
    if r2->>'registration_number' is distinct from 'ZZTEST-001' then
      raise exception 'SELFTEST FAILED: a repeat attempt by the same email created a new number (%)', r2->>'registration_number';
    end if;
    if r3->>'registration_number' is distinct from 'ZZTEST-002' then
      raise exception 'SELFTEST FAILED: second person received % (expected ZZTEST-002)', r3->>'registration_number';
    end if;

    p1 := public.record_payment_result('LRSELFTEST-A2', 'success', 200000, 'NGN', '900000001', 'card', now());
    p2 := public.record_payment_result('LRSELFTEST-A2', 'success', 200000, 'NGN', '900000001', 'card', now());
    p3 := public.record_payment_result('LRSELFTEST-A1', 'success', 150000, 'NGN', '900000002', 'card', now());
    p4 := public.record_payment_result('LRSELFTEST-B1', 'success', 100, 'NGN', '900000003', 'card', now());
    p5 := public.record_payment_result('LRSELFTEST-NOPE', 'success', 100, 'NGN', '900000004', 'card', now());
    p6 := public.start_registration('event', v_event, 'Self Test One', 'one@selftest.invalid', '0', '', '', '', 150000, 'LRSELFTEST-A3');

    if p1->>'result' is distinct from 'paid' then
      raise exception 'SELFTEST FAILED: successful payment was recorded as %', p1->>'result';
    end if;
    if p2->>'result' is distinct from 'already_processed' then
      raise exception 'SELFTEST FAILED: the same payment was processed twice (%)', p2->>'result';
    end if;
    if p3->>'result' is distinct from 'duplicate_payment' then
      raise exception 'SELFTEST FAILED: a second payment for a paid registration was recorded as %', p3->>'result';
    end if;
    if p4->>'result' is distinct from 'amount_mismatch' then
      raise exception 'SELFTEST FAILED: an underpayment was recorded as %', p4->>'result';
    end if;
    if p5->>'result' is distinct from 'unknown_reference' then
      raise exception 'SELFTEST FAILED: an unknown reference was recorded as %', p5->>'result';
    end if;
    if p6->>'result' is distinct from 'already_paid' then
      raise exception 'SELFTEST FAILED: a paid attendee was allowed to start another payment (%)', p6->>'result';
    end if;
    if (select payment_status from public.registrations where registration_number = 'ZZTEST-001') is distinct from 'paid' then
      raise exception 'SELFTEST FAILED: registration ZZTEST-001 is not marked paid';
    end if;
    if (select payment_status from public.registrations where registration_number = 'ZZTEST-002') is distinct from 'pending' then
      raise exception 'SELFTEST FAILED: registration ZZTEST-002 should still be pending';
    end if;

    raise exception 'selftest_rollback';
  exception when others then
    if sqlerrm <> 'selftest_rollback' then
      raise;
    end if;
  end;
end $$;

-- Make Supabase's API notice the new functions and columns immediately.
notify pgrst, 'reload schema';

commit;

-- Finished. The self-test passed and everything above has been saved.
