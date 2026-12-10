-- =====================================================================
-- LEADERSHIP ROOM V14 / STAGE 4 — door check-in (QR scanning, manual check-in, attendance)
-- Run ONCE in: Supabase > SQL Editor > New query > paste everything > Run.  (Safe to re-run.)
-- Run it BEFORE deploying the new website code. Requires V14_01, V14_02 and V14_03 to have been run first.
--
--   * ADDITIVE. Nothing is dropped or deleted.
--   * A ticket can be checked in ONCE. This is enforced by the database itself (one row per registration), so two
--     phones scanning the same ticket at the same instant produce exactly one check-in and one "already checked in".
--   * Who may check people in is enforced here too: Super Admins anywhere; Event Managers and Check-in Staff only for
--     the editions/events they are assigned to (the Stage 1 scopes).
--   * Every scan result (checked in / duplicate / rejected / undone) is kept in an audit log.
-- =====================================================================
begin;

create table if not exists public.checkins (
  registration_id uuid primary key references public.registrations(id) on delete cascade,
  event_id uuid references public.events(id) on delete set null,
  edition_id uuid references public.editions(id) on delete set null,
  checked_in_at timestamptz not null default now(),
  checked_in_by uuid,
  checked_in_by_email text,
  method text not null default 'qr' check (method in ('qr', 'manual'))
);
create index if not exists checkins_event_idx on public.checkins (event_id) where event_id is not null;
create index if not exists checkins_edition_idx on public.checkins (edition_id) where edition_id is not null;

create table if not exists public.checkin_log (
  id uuid primary key default gen_random_uuid(),
  registration_id uuid references public.registrations(id) on delete set null,
  event_id uuid,
  edition_id uuid,
  action text not null check (action in ('checked_in', 'duplicate', 'undone', 'rejected')),
  method text,
  by_user uuid,
  by_email text,
  detail text,
  created_at timestamptz not null default now()
);
create index if not exists checkin_log_created_idx on public.checkin_log (created_at desc);

alter table public.checkins enable row level security;
alter table public.checkin_log enable row level security;
revoke all on public.checkins, public.checkin_log from anon, authenticated;
grant select on public.checkins, public.checkin_log to authenticated;
grant all on public.checkins, public.checkin_log to service_role;

-- Dashboard people can READ attendance for the programmes they may see registrations for. Nobody writes from the browser.
drop policy if exists "Staff read check-ins" on public.checkins;
create policy "Staff read check-ins" on public.checkins for select to authenticated
  using (public.admin_can('registrations.view', event_id, edition_id));
drop policy if exists "Staff read check-in log" on public.checkin_log;
create policy "Staff read check-in log" on public.checkin_log for select to authenticated
  using (public.admin_can('registrations.view', event_id, edition_id));

-- May this administrator check people in for this programme?  (role/scope rules from Stage 1)
create or replace function public.checkin_permitted(p_user uuid, p_event uuid, p_edition uuid, p_undo boolean default false)
returns boolean
language plpgsql stable security definer set search_path = public
as $$
declare v_role text; v_all boolean;
begin
  if p_user is null then return false; end if;
  select role, scope_all into v_role, v_all from public.admin_users where user_id = p_user;
  if v_role is null then return false; end if;
  if v_role = 'super_admin' then return true; end if;
  if v_role not in ('event_manager', 'checkin_staff') then return false; end if;
  if p_undo and v_role <> 'event_manager' then return false; end if;           -- only managers may undo a check-in
  if coalesce(v_all, false) then return true; end if;
  return exists (select 1 from public.admin_scopes s where s.user_id = p_user
                  and ((p_event is not null and s.event_id = p_event) or (p_edition is not null and s.edition_id = p_edition)));
end;
$$;

create or replace function public.programme_title(p_event uuid, p_edition uuid)
returns text language sql stable security definer set search_path = public
as $$ select coalesce((select title from public.events where id = p_event), (select title from public.editions where id = p_edition), 'Leadership Room'); $$;

-- Check one person in. Used by the QR scanner (by ticket code) and by manual check-in (by registration id).
-- p_scope_*: the programme the door is running; a ticket for another programme is refused, not checked in.
create or replace function public.perform_checkin(
  p_code text, p_registration uuid, p_method text, p_user uuid, p_email text,
  p_scope_type text default null, p_scope_id uuid default null
)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  r public.registrations%rowtype; v_method text := case when p_method = 'manual' then 'manual' else 'qr' end;
  v_inserted boolean := false; c public.checkins%rowtype;
begin
  if p_code is not null then select * into r from public.registrations where ticket_code = lower(btrim(p_code));
  elsif p_registration is not null then select * into r from public.registrations where id = p_registration;
  end if;
  if r.id is null then
    insert into public.checkin_log (action, method, by_user, by_email, detail) values ('rejected', v_method, p_user, p_email, 'unknown ticket');
    return jsonb_build_object('result', 'not_found');
  end if;
  if not public.checkin_permitted(p_user, r.event_id, r.edition_id) then
    insert into public.checkin_log (registration_id, event_id, edition_id, action, method, by_user, by_email, detail) values (r.id, r.event_id, r.edition_id, 'rejected', v_method, p_user, p_email, 'not allowed for this programme');
    return jsonb_build_object('result', 'forbidden');
  end if;
  if r.payment_status not in ('paid', 'free', 'complimentary') then
    insert into public.checkin_log (registration_id, event_id, edition_id, action, method, by_user, by_email, detail) values (r.id, r.event_id, r.edition_id, 'rejected', v_method, p_user, p_email, 'not confirmed');
    return jsonb_build_object('result', 'not_confirmed', 'registration_number', r.registration_number, 'full_name', r.full_name);
  end if;
  if p_scope_type is not null and p_scope_id is not null
     and not ((p_scope_type = 'event' and r.event_id = p_scope_id) or (p_scope_type = 'edition' and r.edition_id = p_scope_id)) then
    insert into public.checkin_log (registration_id, event_id, edition_id, action, method, by_user, by_email, detail) values (r.id, r.event_id, r.edition_id, 'rejected', v_method, p_user, p_email, 'ticket is for a different programme');
    return jsonb_build_object('result', 'wrong_programme', 'registration_number', r.registration_number, 'full_name', r.full_name, 'programme', public.programme_title(r.event_id, r.edition_id));
  end if;

  insert into public.checkins (registration_id, event_id, edition_id, checked_in_by, checked_in_by_email, method)
  values (r.id, r.event_id, r.edition_id, p_user, p_email, v_method)
  on conflict (registration_id) do nothing
  returning * into c;
  v_inserted := c.registration_id is not null;
  if not v_inserted then select * into c from public.checkins where registration_id = r.id; end if;

  insert into public.checkin_log (registration_id, event_id, edition_id, action, method, by_user, by_email)
  values (r.id, r.event_id, r.edition_id, case when v_inserted then 'checked_in' else 'duplicate' end, v_method, p_user, p_email);

  return jsonb_build_object('result', case when v_inserted then 'checked_in' else 'already_checked_in' end,
    'registration_id', r.id, 'registration_number', r.registration_number, 'full_name', r.full_name, 'status', r.payment_status,
    'programme', public.programme_title(r.event_id, r.edition_id), 'checked_in_at', c.checked_in_at, 'checked_in_by', c.checked_in_by_email, 'method', c.method);
end;
$$;

create or replace function public.undo_checkin(p_registration uuid, p_user uuid, p_email text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare r public.registrations%rowtype; n int;
begin
  select * into r from public.registrations where id = p_registration;
  if r.id is null then return jsonb_build_object('result', 'not_found'); end if;
  if not public.checkin_permitted(p_user, r.event_id, r.edition_id, true) then return jsonb_build_object('result', 'forbidden'); end if;
  delete from public.checkins where registration_id = r.id;
  get diagnostics n = row_count;
  if n = 0 then return jsonb_build_object('result', 'not_checked_in'); end if;
  insert into public.checkin_log (registration_id, event_id, edition_id, action, by_user, by_email) values (r.id, r.event_id, r.edition_id, 'undone', p_user, p_email);
  return jsonb_build_object('result', 'undone', 'registration_number', r.registration_number, 'full_name', r.full_name);
end;
$$;

-- Programmes this person may run a door for (published editions/events, limited to their assignments unless "all").
create or replace function public.checkin_programmes(p_user uuid)
returns jsonb
language sql stable security definer set search_path = public
as $$
  select coalesce(jsonb_agg(x order by x ->> 'date' desc nulls last, x ->> 'title'), '[]'::jsonb) from (
    select jsonb_build_object('type', 'event', 'id', e.id, 'title', e.title, 'date', e.event_date) as x
      from public.events e where e.status = 'published' and public.checkin_permitted(p_user, e.id, null)
    union all
    select jsonb_build_object('type', 'edition', 'id', d.id, 'title', d.title, 'date', d.event_date)
      from public.editions d where d.status = 'published' and public.checkin_permitted(p_user, null, d.id)
  ) t;
$$;

create or replace function public.checkin_stats(p_user uuid, p_scope_type text, p_scope_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare v_event uuid := case when p_scope_type = 'event' then p_scope_id end; v_edition uuid := case when p_scope_type = 'edition' then p_scope_id end;
        v_total int; v_in int; v_recent jsonb;
begin
  if p_scope_type not in ('event', 'edition') or p_scope_id is null then return jsonb_build_object('result', 'invalid'); end if;
  if not public.checkin_permitted(p_user, v_event, v_edition) then return jsonb_build_object('result', 'forbidden'); end if;
  select count(*) into v_total from public.registrations r where r.payment_status in ('paid', 'free', 'complimentary')
     and ((v_event is not null and r.event_id = v_event) or (v_edition is not null and r.edition_id = v_edition));
  select count(*) into v_in from public.checkins c where (v_event is not null and c.event_id = v_event) or (v_edition is not null and c.edition_id = v_edition);
  select coalesce(jsonb_agg(jsonb_build_object('full_name', q.full_name, 'registration_number', q.registration_number, 'checked_in_at', q.checked_in_at) order by q.checked_in_at desc), '[]'::jsonb) into v_recent from (
    select r.full_name, r.registration_number, c.checked_in_at from public.checkins c join public.registrations r on r.id = c.registration_id
     where (v_event is not null and c.event_id = v_event) or (v_edition is not null and c.edition_id = v_edition) order by c.checked_in_at desc limit 8) q;
  return jsonb_build_object('result', 'ok', 'confirmed', v_total, 'checked_in', v_in, 'recent', v_recent);
end;
$$;

-- Manual look-up for people who cannot show a QR code. Shows only what the door needs (email is partly hidden).
create or replace function public.checkin_lookup(p_user uuid, p_scope_type text, p_scope_id uuid, p_query text)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare v_event uuid := case when p_scope_type = 'event' then p_scope_id end; v_edition uuid := case when p_scope_type = 'edition' then p_scope_id end;
        q text := btrim(coalesce(p_query, '')); pat text; v_rows jsonb;
begin
  if p_scope_type not in ('event', 'edition') or p_scope_id is null then return jsonb_build_object('result', 'invalid'); end if;
  if not public.checkin_permitted(p_user, v_event, v_edition) then return jsonb_build_object('result', 'forbidden'); end if;
  if length(q) < 2 then return jsonb_build_object('result', 'too_short'); end if;
  pat := '%' || replace(replace(replace(q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  select coalesce(jsonb_agg(jsonb_build_object('registration_id', x.id, 'full_name', x.full_name, 'registration_number', x.registration_number,
         'email_hint', x.hint, 'status', x.payment_status, 'checked_in_at', x.checked_in_at) order by x.full_name), '[]'::jsonb) into v_rows from (
    select r.id, r.full_name, r.registration_number, r.payment_status, c.checked_in_at,
           left(split_part(r.email, '@', 1), 1) || '***@' || split_part(r.email, '@', 2) as hint
      from public.registrations r left join public.checkins c on c.registration_id = r.id
     where r.payment_status in ('paid', 'free', 'complimentary')
       and ((v_event is not null and r.event_id = v_event) or (v_edition is not null and r.edition_id = v_edition))
       and (r.full_name ilike pat or r.email ilike pat or r.registration_number ilike pat)
     order by r.full_name limit 10) x;
  return jsonb_build_object('result', 'ok', 'matches', v_rows);
end;
$$;

revoke all on function public.checkin_permitted(uuid, uuid, uuid, boolean), public.programme_title(uuid, uuid),
  public.perform_checkin(text, uuid, text, uuid, text, text, uuid), public.undo_checkin(uuid, uuid, text),
  public.checkin_programmes(uuid), public.checkin_stats(uuid, text, uuid), public.checkin_lookup(uuid, text, uuid, text)
  from public, anon, authenticated;
grant execute on function public.checkin_permitted(uuid, uuid, uuid, boolean), public.programme_title(uuid, uuid),
  public.perform_checkin(text, uuid, text, uuid, text, text, uuid), public.undo_checkin(uuid, uuid, text),
  public.checkin_programmes(uuid), public.checkin_stats(uuid, text, uuid), public.checkin_lookup(uuid, text, uuid, text)
  to service_role;

notify pgrst, 'reload schema';
commit;
