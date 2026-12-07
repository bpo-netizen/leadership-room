-- =====================================================================
-- LEADERSHIP ROOM V14 / STAGE 1 — administrator roles and per-edition/event scopes
-- Run ONCE in: Supabase > SQL Editor > New query > paste everything > Run.  (Safe to re-run.)
--
--   * ADDITIVE: new columns/tables/functions. No table is dropped, no record is deleted.
--   * Your existing administrator(s) automatically become "super_admin" (same power as today).
--     Anyone added later defaults to the LEAST privileged role until you choose otherwise.
--   * It REPLACES the old "any admin can do everything" policies on events, editions,
--     announcements, registrations, site_settings and payment_transactions with
--     role- and scope-aware ones. Public (visitor) read access to PUBLISHED items is unchanged.
--
--  ROLES
--   super_admin    everything, including creating/deleting editions & events, settings,
--                  payment details, and adding administrators.
--   event_manager  edit/publish the editions & events they are assigned to (or all, if
--                  "all editions & events" is ticked), see their registrations and payments,
--                  correct attendee details. Cannot create/delete items, change payment
--                  figures, or touch settings/administrators. Announcements only if scope_all.
--   checkin_staff  see the editions/events they are assigned to. (Scanner arrives in Stage 4.)
-- =====================================================================
begin;

-- 1. admin_users: role + scope flag (existing rows are backfilled as super_admin)
alter table public.admin_users add column if not exists role text not null default 'super_admin';
alter table public.admin_users alter column role set default 'checkin_staff';   -- least privilege for FUTURE rows
alter table public.admin_users add column if not exists scope_all boolean not null default false;
alter table public.admin_users add column if not exists email text;
alter table public.admin_users add column if not exists full_name text;
alter table public.admin_users add column if not exists created_by uuid;
alter table public.admin_users add column if not exists updated_at timestamptz not null default now();

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'admin_users_role_values' and conrelid = 'public.admin_users'::regclass) then
    alter table public.admin_users add constraint admin_users_role_values
      check (role in ('super_admin', 'event_manager', 'checkin_staff'));
  end if;
end $$;

update public.admin_users a set email = u.email
  from auth.users u where u.id = a.user_id and a.email is null;

-- 2. Which editions/events a non-super admin may work on
create table if not exists public.admin_scopes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.admin_users(user_id) on delete cascade,
  event_id uuid references public.events(id) on delete cascade,
  edition_id uuid references public.editions(id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint admin_scopes_exactly_one_target check ((event_id is null) <> (edition_id is null))
);
create unique index if not exists admin_scopes_user_event_uq on public.admin_scopes (user_id, event_id) where event_id is not null;
create unique index if not exists admin_scopes_user_edition_uq on public.admin_scopes (user_id, edition_id) where edition_id is not null;

-- 3. Audit trail of administrator changes (written by the secure server API)
create table if not exists public.admin_audit_log (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid,
  actor_email text,
  action text not null,
  target text,
  details jsonb,
  created_at timestamptz not null default now()
);

alter table public.admin_scopes enable row level security;
alter table public.admin_audit_log enable row level security;
revoke all on public.admin_scopes, public.admin_audit_log from anon, authenticated;
revoke insert, update, delete, truncate on public.admin_users from anon, authenticated;
revoke all on public.admin_users from anon;
grant select on public.admin_users, public.admin_scopes, public.admin_audit_log to authenticated;
grant all on public.admin_users, public.admin_scopes, public.admin_audit_log to service_role;

-- 4. Permission functions (SECURITY DEFINER so policies can read admin_users safely)
create or replace function public.admin_role()
returns text language sql stable security definer set search_path = ''
as $$ select role from public.admin_users where user_id = (select auth.uid()); $$;

create or replace function public.is_super_admin()
returns boolean language sql stable security definer set search_path = ''
as $$ select coalesce((select role = 'super_admin' from public.admin_users where user_id = (select auth.uid())), false); $$;

-- admin_can('perm', event_id, edition_id): may the signed-in admin do 'perm' on that item?
create or replace function public.admin_can(p_perm text, p_event uuid default null, p_edition uuid default null)
returns boolean language plpgsql stable security definer set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_role text; v_all boolean;
begin
  if v_uid is null then return false; end if;
  select role, scope_all into v_role, v_all from public.admin_users where user_id = v_uid;
  if v_role is null then return false; end if;
  if v_role = 'super_admin' then return true; end if;

  if p_perm = 'announcements.manage' then
    return v_role = 'event_manager' and coalesce(v_all, false);
  end if;

  if p_perm not in ('item.view', 'item.update', 'registrations.view', 'registrations.update', 'payments.view', 'checkin.scan') then
    return false;   -- anything else (create/delete items, settings, administrators ...) is super_admin only
  end if;
  if v_role = 'checkin_staff' and p_perm not in ('item.view', 'checkin.scan') then return false; end if;

  if coalesce(v_all, false) then return true; end if;
  return exists (
    select 1 from public.admin_scopes s
    where s.user_id = v_uid
      and ((p_event is not null and s.event_id = p_event) or (p_edition is not null and s.edition_id = p_edition))
  );
end;
$$;

create or replace function public.admin_can_registration(p_perm text, p_registration uuid)
returns boolean language plpgsql stable security definer set search_path = ''
as $$
declare v_event uuid; v_edition uuid;
begin
  select event_id, edition_id into v_event, v_edition from public.registrations where id = p_registration;
  return public.admin_can(p_perm, v_event, v_edition);
end;
$$;

revoke all on function public.admin_role(), public.is_super_admin(),
  public.admin_can(text, uuid, uuid), public.admin_can_registration(text, uuid) from public, anon;
grant execute on function public.admin_role(), public.is_super_admin(),
  public.admin_can(text, uuid, uuid), public.admin_can_registration(text, uuid) to authenticated, service_role;

-- 5. Safety triggers
-- 5a. The last super admin can never be removed or demoted (protects you from locking yourself out).
create or replace function public.protect_last_super_admin()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  if old.role = 'super_admin' and (tg_op = 'DELETE' or new.role <> 'super_admin')
     and not exists (select 1 from public.admin_users where role = 'super_admin' and user_id <> old.user_id) then
    raise exception 'The last super admin cannot be removed or demoted. Make another super admin first.';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
drop trigger if exists admin_users_protect_last_super on public.admin_users;
create trigger admin_users_protect_last_super
  before update of role or delete on public.admin_users
  for each row execute function public.protect_last_super_admin();

-- 5b. Only a super admin may change payment figures from the dashboard. (The secure server API,
--     which has no signed-in user, is unaffected, so Paystack verification keeps working.)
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
  return new;
end;
$$;
drop trigger if exists registrations_guard_payment_columns on public.registrations;
create trigger registrations_guard_payment_columns
  before update on public.registrations
  for each row execute function public.guard_registration_payment_columns();

-- 6. Policies. Old blanket "Admins ..." policies are replaced; visitor read of PUBLISHED items stays.
-- events
drop policy if exists "Admins manage events" on public.events;
drop policy if exists "Public can view published events" on public.events;
drop policy if exists "Staff view assigned events" on public.events;
drop policy if exists "Staff update assigned events" on public.events;
drop policy if exists "Super admins create events" on public.events;
drop policy if exists "Super admins delete events" on public.events;
create policy "Public can view published events" on public.events for select to anon, authenticated using (status = 'published');
create policy "Staff view assigned events" on public.events for select to authenticated using (public.admin_can('item.view', id, null));
create policy "Staff update assigned events" on public.events for update to authenticated
  using (public.admin_can('item.update', id, null)) with check (public.admin_can('item.update', id, null));
create policy "Super admins create events" on public.events for insert to authenticated with check (public.is_super_admin());
create policy "Super admins delete events" on public.events for delete to authenticated using (public.is_super_admin());

-- editions
drop policy if exists "Admins manage editions" on public.editions;
drop policy if exists "Public can view published editions" on public.editions;
drop policy if exists "Staff view assigned editions" on public.editions;
drop policy if exists "Staff update assigned editions" on public.editions;
drop policy if exists "Super admins create editions" on public.editions;
drop policy if exists "Super admins delete editions" on public.editions;
create policy "Public can view published editions" on public.editions for select to anon, authenticated using (status = 'published');
create policy "Staff view assigned editions" on public.editions for select to authenticated using (public.admin_can('item.view', null, id));
create policy "Staff update assigned editions" on public.editions for update to authenticated
  using (public.admin_can('item.update', null, id)) with check (public.admin_can('item.update', null, id));
create policy "Super admins create editions" on public.editions for insert to authenticated with check (public.is_super_admin());
create policy "Super admins delete editions" on public.editions for delete to authenticated using (public.is_super_admin());

-- announcements (site-wide, so not tied to one event: super admin, or an event_manager with "all")
drop policy if exists "Admins manage announcements" on public.announcements;
drop policy if exists "Public can view published announcements" on public.announcements;
drop policy if exists "Staff view announcements" on public.announcements;
drop policy if exists "Staff manage announcements" on public.announcements;
create policy "Public can view published announcements" on public.announcements for select to anon, authenticated using (status = 'published');
create policy "Staff view announcements" on public.announcements for select to authenticated using (public.admin_can('announcements.manage'));
create policy "Staff manage announcements" on public.announcements for all to authenticated
  using (public.admin_can('announcements.manage')) with check (public.admin_can('announcements.manage'));

-- registrations (created only by the secure server; admins read/correct within their scope)
drop policy if exists "Admins manage registrations" on public.registrations;
drop policy if exists "Staff view registrations" on public.registrations;
drop policy if exists "Staff update registrations" on public.registrations;
drop policy if exists "Super admins delete registrations" on public.registrations;
create policy "Staff view registrations" on public.registrations for select to authenticated
  using (public.admin_can('registrations.view', event_id, edition_id));
create policy "Staff update registrations" on public.registrations for update to authenticated
  using (public.admin_can('registrations.update', event_id, edition_id)) with check (public.admin_can('registrations.update', event_id, edition_id));
create policy "Super admins delete registrations" on public.registrations for delete to authenticated using (public.is_super_admin());

-- payment_transactions (read-only for admins)
drop policy if exists "Admins read payment transactions" on public.payment_transactions;
drop policy if exists "Staff read payment transactions" on public.payment_transactions;
create policy "Staff read payment transactions" on public.payment_transactions for select to authenticated
  using (public.is_super_admin() or public.admin_can_registration('payments.view', registration_id));

-- site_settings (super admin only)
drop policy if exists "Admins manage site settings" on public.site_settings;
drop policy if exists "Super admins manage site settings" on public.site_settings;
create policy "Super admins manage site settings" on public.site_settings for all to authenticated
  using (public.is_super_admin()) with check (public.is_super_admin());

-- the new tables
drop policy if exists "Admins read own scopes" on public.admin_scopes;
create policy "Admins read own scopes" on public.admin_scopes for select to authenticated using (user_id = (select auth.uid()));
drop policy if exists "Super admins read audit log" on public.admin_audit_log;
create policy "Super admins read audit log" on public.admin_audit_log for select to authenticated using (public.is_super_admin());

-- 7. Sanity check: you must still have at least one super admin, or everything rolls back.
do $$
begin
  if not exists (select 1 from public.admin_users where role = 'super_admin') then
    raise exception 'V14 STAGE 1 FAILED: no super_admin exists after migration - nothing was saved.';
  end if;
end $$;

commit;
