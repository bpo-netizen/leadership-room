-- =====================================================================
-- LEADERSHIP ROOM V14 / STAGE 3 — tickets (QR codes) and confirmation emails
-- Run ONCE in: Supabase > SQL Editor > New query > paste everything > Run.  (Safe to re-run.)
-- Run it BEFORE deploying the new website code. Requires V14_01 and V14_02 to have been run first.
--
--   * ADDITIVE. Nothing is dropped or deleted.
--   * Every CONFIRMED registration (paid, free or complimentary) automatically gets a long random,
--     unguessable ticket code. The database assigns it, so it works on every path (Paystack webhook,
--     return page, admin verify, free sign-up, complimentary). Existing confirmed registrations are back-filled.
--   * Email bookkeeping lets the server send each confirmation exactly once, even if two things fire at the
--     same moment, and lets admins see whether an email went out.
-- =====================================================================
begin;

alter table public.registrations add column if not exists ticket_code text;
alter table public.registrations add column if not exists email_status text;
alter table public.registrations add column if not exists email_error text;
alter table public.registrations add column if not exists emailed_at timestamptz;
alter table public.registrations add column if not exists email_claimed_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'registrations_email_status_values' and conrelid = 'public.registrations'::regclass) then
    alter table public.registrations add constraint registrations_email_status_values
      check (email_status is null or email_status in ('sent', 'failed', 'not_configured'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'registrations_ticket_code_format' and conrelid = 'public.registrations'::regclass) then
    alter table public.registrations add constraint registrations_ticket_code_format
      check (ticket_code is null or ticket_code ~ '^[0-9a-f]{32}$');
  end if;
end $$;
create unique index if not exists registrations_ticket_code_uq on public.registrations (ticket_code) where ticket_code is not null;

-- 32 random hex characters (about 124 bits): not guessable.
create or replace function public.new_ticket_code()
returns text language sql volatile set search_path = public
as $$ select substr(replace(gen_random_uuid()::text, '-', ''), 1, 16) || substr(replace(gen_random_uuid()::text, '-', ''), 1, 16); $$;

-- Ticket codes are created ONLY by the system: a confirmed registration gets a fresh random code the first
-- time it becomes confirmed; an existing code can never be changed; nobody can supply their own code.
create or replace function public.assign_ticket_code()
returns trigger language plpgsql set search_path = public
as $$
begin
  if tg_op = 'UPDATE' and old.ticket_code is not null then
    new.ticket_code := old.ticket_code;                                     -- never replaced
  elsif new.payment_status in ('paid', 'free', 'complimentary') then
    new.ticket_code := public.new_ticket_code();                            -- ignore anything supplied
  else
    new.ticket_code := null;                                                -- unconfirmed: no ticket
  end if;
  return new;
end;
$$;
drop trigger if exists registrations_assign_ticket_code on public.registrations;
create trigger registrations_assign_ticket_code
  before insert or update of payment_status, ticket_code on public.registrations
  for each row execute function public.assign_ticket_code();

-- Back-fill: confirmed registrations that existed before this stage.
update public.registrations set ticket_code = public.new_ticket_code()
 where payment_status in ('paid', 'free', 'complimentary') and ticket_code is null;

-- Dashboard users must not be able to edit email bookkeeping (same rule as payment details). Ticket codes are
-- protected by the assign_ticket_code trigger above.
create or replace function public.guard_registration_payment_columns()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if (select auth.uid()) is not null and not public.is_super_admin() then
    if new.payment_status is distinct from old.payment_status
       or new.payment_reference is distinct from old.payment_reference
       or new.amount_kobo is distinct from old.amount_kobo
       or new.amount_paid_kobo is distinct from old.amount_paid_kobo
       or new.paid_at is distinct from old.paid_at
       or new.paystack_transaction_id is distinct from old.paystack_transaction_id
       or new.payment_channel is distinct from old.payment_channel
       or new.payment_note is distinct from old.payment_note then
      raise exception 'Only a super admin can change payment details.';
    end if;
  end if;
  if (select auth.uid()) is not null then
    if new.email_status is distinct from old.email_status
       or new.email_error is distinct from old.email_error
       or new.emailed_at is distinct from old.emailed_at
       or new.email_claimed_at is distinct from old.email_claimed_at then
      raise exception 'Email records are managed by the system.';
    end if;
  end if;
  return new;
end;
$$;

-- Atomically "claim" the right to send a registration's email, so two simultaneous triggers (for example the
-- Paystack webhook and the attendee's return page) never send two. Returns the details to email, or null.
--   p_resend=false : only if no email has been sent yet.
--   p_resend=true  : also allowed again, but not within p_gap_seconds of the last successful send.
-- A claim older than 2 minutes is considered abandoned (the server stopped) and may be taken again.
create or replace function public.claim_ticket_email(p_registration uuid, p_resend boolean default false, p_gap_seconds integer default 10)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare r public.registrations%rowtype;
begin
  update public.registrations
     set email_claimed_at = now()
   where id = p_registration
     and payment_status in ('paid', 'free', 'complimentary')
     and ticket_code is not null
     and (email_claimed_at is null or email_claimed_at < now() - interval '2 minutes')
     and (emailed_at is null or (coalesce(p_resend, false) and emailed_at < now() - make_interval(secs => greatest(coalesce(p_gap_seconds, 10), 0))))
  returning * into r;
  if not found then return null; end if;
  return jsonb_build_object('registration_id', r.id, 'full_name', r.full_name, 'email', r.email, 'registration_number', r.registration_number,
    'ticket_code', r.ticket_code, 'payment_status', r.payment_status, 'event_id', r.event_id, 'edition_id', r.edition_id);
end;
$$;

create or replace function public.record_ticket_email(p_registration uuid, p_status text, p_error text default null)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  if p_status not in ('sent', 'failed', 'not_configured') then raise exception 'invalid_status'; end if;
  update public.registrations
     set email_status = p_status,
         email_error = case when p_status = 'sent' then null else left(coalesce(p_error, ''), 300) end,
         emailed_at = case when p_status = 'sent' then now() else emailed_at end,
         email_claimed_at = null
   where id = p_registration;
end;
$$;

revoke all on function public.claim_ticket_email(uuid, boolean, integer) from public, anon, authenticated;
revoke all on function public.record_ticket_email(uuid, text, text) from public, anon, authenticated;
grant execute on function public.claim_ticket_email(uuid, boolean, integer) to service_role;
grant execute on function public.record_ticket_email(uuid, text, text) to service_role;

do $$
begin
  if exists (select 1 from public.registrations where payment_status in ('paid', 'free', 'complimentary') and ticket_code is null) then
    raise exception 'V14 STAGE 3 FAILED: some confirmed registrations have no ticket code - nothing was saved.';
  end if;
end $$;

notify pgrst, 'reload schema';
commit;
