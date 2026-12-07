-- =====================================================================
-- ROLLBACK for V14_01_roles_and_scopes.sql  (use only if you need to go back)
-- Restores the original "every administrator can do everything" policies EXACTLY as they were
-- (matching the policy export you gave me). It does NOT delete the new columns, tables, or any data,
-- so nothing is lost and V14_01 can be run again later. Safe to run more than once.
-- =====================================================================
begin;
drop trigger if exists registrations_guard_payment_columns on public.registrations;
drop trigger if exists admin_users_protect_last_super on public.admin_users;

-- events
drop policy if exists "Public can view published events" on public.events; drop policy if exists "Staff view assigned events" on public.events;
drop policy if exists "Staff update assigned events" on public.events; drop policy if exists "Super admins create events" on public.events;
drop policy if exists "Super admins delete events" on public.events; drop policy if exists "Admins manage events" on public.events;
create policy "Admins manage events" on public.events for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "Public can view published events" on public.events for select to anon, authenticated using (status = 'published' or (select public.is_admin()));
-- editions
drop policy if exists "Public can view published editions" on public.editions; drop policy if exists "Staff view assigned editions" on public.editions;
drop policy if exists "Staff update assigned editions" on public.editions; drop policy if exists "Super admins create editions" on public.editions;
drop policy if exists "Super admins delete editions" on public.editions; drop policy if exists "Admins manage editions" on public.editions;
create policy "Admins manage editions" on public.editions for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "Public can view published editions" on public.editions for select to anon, authenticated using (status = 'published' or (select public.is_admin()));
-- announcements
drop policy if exists "Public can view published announcements" on public.announcements; drop policy if exists "Staff view announcements" on public.announcements;
drop policy if exists "Staff manage announcements" on public.announcements; drop policy if exists "Admins manage announcements" on public.announcements;
create policy "Admins manage announcements" on public.announcements for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
create policy "Public can view published announcements" on public.announcements for select to anon, authenticated using (status = 'published' or (select public.is_admin()));
-- registrations
drop policy if exists "Staff view registrations" on public.registrations; drop policy if exists "Staff update registrations" on public.registrations;
drop policy if exists "Super admins delete registrations" on public.registrations; drop policy if exists "Admins manage registrations" on public.registrations;
create policy "Admins manage registrations" on public.registrations for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
-- payment_transactions
drop policy if exists "Staff read payment transactions" on public.payment_transactions; drop policy if exists "Admins read payment transactions" on public.payment_transactions;
create policy "Admins read payment transactions" on public.payment_transactions for select to authenticated using (public.is_admin());
-- site_settings
drop policy if exists "Super admins manage site settings" on public.site_settings; drop policy if exists "Admins manage site settings" on public.site_settings;
create policy "Admins manage site settings" on public.site_settings for all to authenticated using ((select public.is_admin())) with check ((select public.is_admin()));
commit;
