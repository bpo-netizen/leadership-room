-- TEST-ONLY baseline: a stand-in for Supabase + your pre-V13 (V12) tables, rebuilt from the
-- schema/policy export you pasted. Constraints you did not export (CHECKs) are best guesses.
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
end $$;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text unique, encrypted_password text, created_at timestamptz default now());
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema public, auth to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;

create table public.admin_users (user_id uuid primary key references auth.users(id) on delete cascade, created_at timestamptz not null default now());
create table public.announcements (id uuid primary key default gen_random_uuid(), title text not null, content text, status text not null default 'draft', created_at timestamptz not null default now());
create table public.editions (id uuid primary key default gen_random_uuid(), title text not null, slug text not null unique, theme text, description text, event_date date, venue text, flyer_url text,
  registration_type text not null default 'none' check (registration_type in ('none','external','built_in')), registration_url text, registration_open boolean not null default false,
  status text not null default 'draft' check (status in ('draft','published')), sort_order integer not null default 0, created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create table public.events (id uuid primary key default gen_random_uuid(), title text not null, slug text not null unique, description text, event_date date, venue text, flyer_url text,
  registration_type text not null default 'none' check (registration_type in ('none','external','built_in')), registration_url text, registration_open boolean not null default false,
  status text not null default 'draft' check (status in ('draft','published')), created_at timestamptz not null default now(), updated_at timestamptz not null default now());
create table public.registrations (id uuid primary key default gen_random_uuid(), edition_id uuid references public.editions(id) on delete set null, event_id uuid references public.events(id) on delete set null,
  full_name text not null, email text not null, phone text, institution text, department text, reason text, created_at timestamptz not null default now());
create table public.site_settings (setting_key text primary key, setting_value jsonb not null, updated_at timestamptz not null default now());

create or replace function public.is_admin() returns boolean language sql stable security definer set search_path to '' as $$
  select exists (select 1 from public.admin_users where user_id = (select auth.uid()));
$$;

alter table public.admin_users enable row level security; alter table public.announcements enable row level security; alter table public.editions enable row level security;
alter table public.events enable row level security; alter table public.registrations enable row level security; alter table public.site_settings enable row level security;
create policy "Admins can view their own record" on public.admin_users for select to authenticated using (user_id = (select auth.uid()));
create policy "Admins manage announcements" on public.announcements for all to authenticated using ((select is_admin())) with check ((select is_admin()));
create policy "Public can view published announcements" on public.announcements for select to anon, authenticated using (status = 'published' or (select is_admin()));
create policy "Admins manage editions" on public.editions for all to authenticated using ((select is_admin())) with check ((select is_admin()));
create policy "Public can view published editions" on public.editions for select to anon, authenticated using (status = 'published' or (select is_admin()));
create policy "Admins manage events" on public.events for all to authenticated using ((select is_admin())) with check ((select is_admin()));
create policy "Public can view published events" on public.events for select to anon, authenticated using (status = 'published' or (select is_admin()));
create policy "Admins manage registrations" on public.registrations for all to authenticated using ((select is_admin())) with check ((select is_admin()));
create policy "Admins manage site settings" on public.site_settings for all to authenticated using ((select is_admin())) with check ((select is_admin()));
-- V12 public sign-up rules that V13 removes:
create policy "Visitors can submit event registrations" on public.registrations for insert to anon with check (event_id is not null);
create policy "Visitors can submit edition registrations" on public.registrations for insert to anon with check (edition_id is not null);
-- the existing admin (stand-in for Gift)
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000a001', 'gift@example.test');
insert into public.admin_users (user_id) values ('00000000-0000-0000-0000-00000000a001');
