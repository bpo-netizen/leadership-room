-- Permission tests against REAL PostgreSQL row-level security. Any failed assertion aborts with "TEST FAILED".
\set ON_ERROR_STOP on
\set QUIET on
-- ---------- helpers (test database only) ----------
create function public.t_assert(ok boolean, msg text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'TEST FAILED: %', msg; end if; end $$;
create function public.t_count(q text) returns int language plpgsql as $$
declare n int; begin execute 'select count(*) from (' || q || ') x' into n; return n; end $$;
create function public.t_rows(q text) returns int language plpgsql as $$
declare n int; begin execute q; get diagnostics n = row_count; return n; end $$;
-- does the statement fail? returns the SQLSTATE (or 'ok')
create function public.t_state(q text) returns text language plpgsql as $$
begin execute q; return 'ok'; exception when others then return sqlstate; end $$;
do $$ declare r record; begin for r in select oid::regprocedure as f from pg_proc where pronamespace='public'::regnamespace and proname like 't\_%' loop execute 'grant execute on function ' || r.f || ' to anon, authenticated, service_role'; end loop; end $$;

-- ---------- seed (as postgres) ----------
delete from public.events where slug = 'leadership-room-campus-tour-2027-ago-iwoye';  -- V13 auto-created draft; removed so counts below are exact
insert into auth.users (id, email) values
 ('00000000-0000-0000-0000-00000000b001','mgrA@example.test'),
 ('00000000-0000-0000-0000-00000000b002','mgrAll@example.test'),
 ('00000000-0000-0000-0000-00000000b003','staffA@example.test'),
 ('00000000-0000-0000-0000-00000000b004','nobody@example.test'),
 ('00000000-0000-0000-0000-00000000b005','mgrEd@example.test');
insert into public.events (id,title,slug,status,registration_type,registration_open,registration_prefix) values
 ('e0000000-0000-0000-0000-00000000000a','Event A','event-a','published','built_in',true,'EA'),
 ('e0000000-0000-0000-0000-00000000000b','Event B','event-b','published','built_in',true,'EB'),
 ('e0000000-0000-0000-0000-00000000000c','Event C draft','event-c','draft','none',false,'EC');
insert into public.editions (id,title,slug,status,registration_prefix) values
 ('d0000000-0000-0000-0000-0000000000a1','Edition 1','ed-1','published','LRA'),
 ('d0000000-0000-0000-0000-0000000000a2','Edition 2 draft','ed-2','draft','LRB');
insert into public.admin_users (user_id, role, scope_all, email) values
 ('00000000-0000-0000-0000-00000000b001','event_manager',false,'mgrA@example.test'),
 ('00000000-0000-0000-0000-00000000b002','event_manager',true ,'mgrAll@example.test'),
 ('00000000-0000-0000-0000-00000000b003','checkin_staff',false,'staffA@example.test'),
 ('00000000-0000-0000-0000-00000000b005','event_manager',false,'mgrEd@example.test');
insert into public.admin_scopes (user_id,event_id) values
 ('00000000-0000-0000-0000-00000000b001','e0000000-0000-0000-0000-00000000000a'),
 ('00000000-0000-0000-0000-00000000b003','e0000000-0000-0000-0000-00000000000a');
insert into public.admin_scopes (user_id,edition_id) values
 ('00000000-0000-0000-0000-00000000b005','d0000000-0000-0000-0000-0000000000a1');
insert into public.registrations (id,event_id,edition_id,full_name,email,phone) values
 ('f0000000-0000-0000-0000-0000000000a1','e0000000-0000-0000-0000-00000000000a',null,'Reg A','a@x.test','0'),
 ('f0000000-0000-0000-0000-0000000000b1','e0000000-0000-0000-0000-00000000000b',null,'Reg B','b@x.test','0'),
 ('f0000000-0000-0000-0000-0000000000e1',null,'d0000000-0000-0000-0000-0000000000a1','Reg E1','e@x.test','0');
insert into public.payment_transactions (reference,registration_id,amount_kobo) values
 ('LRTESTAAAAAAAAAA','f0000000-0000-0000-0000-0000000000a1',150000),
 ('LRTESTBBBBBBBBBB','f0000000-0000-0000-0000-0000000000b1',150000);
insert into public.announcements (title,status) values ('Public note','published'),('Draft note','draft');
insert into public.site_settings (setting_key,setting_value) values ('k','"v"');

-- ---------- 0. existing admin was upgraded to super_admin; defaults are least-privilege ----------
select public.t_assert((select role from public.admin_users where user_id='00000000-0000-0000-0000-00000000a001')='super_admin','existing admin becomes super_admin');
select public.t_assert((select email from public.admin_users where user_id='00000000-0000-0000-0000-00000000a001')='gift@example.test','existing admin email backfilled');
insert into auth.users (id,email) values ('00000000-0000-0000-0000-00000000b0ff','default@example.test');
insert into public.admin_users (user_id) values ('00000000-0000-0000-0000-00000000b0ff');
select public.t_assert((select role from public.admin_users where user_id='00000000-0000-0000-0000-00000000b0ff')='checkin_staff','new admin defaults to least privilege');
delete from public.admin_users where user_id='00000000-0000-0000-0000-00000000b0ff';
select public.t_assert(public.t_state($$insert into public.admin_users (user_id,role) values ('00000000-0000-0000-0000-00000000b004','owner')$$)='23514','invalid role rejected');
select public.t_assert(public.t_state($$insert into public.admin_scopes (user_id) values ('00000000-0000-0000-0000-00000000b001')$$)='23514','scope with no target rejected');
select public.t_assert(public.t_state($$insert into public.admin_scopes (user_id,event_id,edition_id) values ('00000000-0000-0000-0000-00000000b001','e0000000-0000-0000-0000-00000000000b','d0000000-0000-0000-0000-0000000000a1')$$)='23514','scope with two targets rejected');

-- ---------- 1. anonymous visitor ----------
set role anon; select set_config('request.jwt.claim.sub','',false);
select public.t_assert(public.t_count('select 1 from public.events')=2,'anon sees only the 2 published events');
select public.t_assert(public.t_count('select 1 from public.editions')=1,'anon sees only the published edition');
select public.t_assert(public.t_count('select 1 from public.announcements')=1,'anon sees only published announcements');
select public.t_assert(public.t_count('select 1 from public.registrations')=0,'anon cannot read registrations');
select public.t_assert(public.t_state('select 1 from public.payment_transactions')='42501','anon is denied access to payments entirely');
select public.t_assert(public.t_state($$insert into public.registrations (event_id,full_name,email) values ('e0000000-0000-0000-0000-00000000000a','Hacker','h@x.test')$$)='42501','anon cannot insert registrations directly');
select public.t_assert(public.t_count('select 1 from public.site_settings')=0,'anon cannot read settings');
reset role;

-- ---------- 2. signed-in but NOT an administrator ----------
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000b004',false);
select public.t_assert(public.is_admin()=false,'non-admin is not admin');
select public.t_assert(public.t_count('select 1 from public.events')=2,'non-admin sees only published events');
select public.t_assert(public.t_count('select 1 from public.registrations')=0,'non-admin cannot read registrations');
select public.t_assert(public.t_rows($$update public.events set title='x'$$)=0,'non-admin cannot update events');
reset role;

-- ---------- 3. super admin ----------
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000a001',false);
select public.t_assert(public.t_count('select 1 from public.events')=3,'super sees all events incl. draft');
select public.t_assert(public.t_count('select 1 from public.editions')=2,'super sees all editions');
select public.t_assert(public.t_count('select 1 from public.registrations')=3,'super sees all registrations');
select public.t_assert(public.t_count('select 1 from public.payment_transactions')=2,'super sees all payments');
select public.t_assert(public.t_count('select 1 from public.announcements')=2,'super sees draft announcements');
select public.t_assert(public.t_count('select 1 from public.site_settings')=1,'super reads settings');
select public.t_assert(public.t_state($$insert into public.events (title,slug) values ('New by super','new-by-super')$$)='ok','super can create events');
select public.t_assert(public.t_state($$insert into public.editions (title,slug) values ('New ed','new-ed')$$)='ok','super can create editions');
select public.t_assert(public.t_rows($$delete from public.events where slug='new-by-super'$$)=1,'super can delete events');
select public.t_assert(public.t_rows($$update public.registrations set payment_status='paid' where id='f0000000-0000-0000-0000-0000000000a1'$$)=1,'super can change payment status');
select public.t_assert(public.t_rows($$update public.registrations set payment_status=null where id='f0000000-0000-0000-0000-0000000000a1'$$)=1,'(reset)');
select public.t_assert(public.t_state($$update public.admin_users set role='checkin_staff' where user_id='00000000-0000-0000-0000-00000000a001'$$)='42501','nobody - not even super - can edit admin_users from the browser');
select public.t_assert(public.t_state($$insert into public.admin_users (user_id,role) values ('00000000-0000-0000-0000-00000000b004','super_admin')$$)='42501','cannot self-grant admin from the browser');
select public.t_assert(public.t_count('select 1 from public.admin_audit_log')=0,'super can read audit log (empty)');
reset role;

-- ---------- 4. event_manager scoped to Event A ----------
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000b001',false);
select public.t_assert(public.is_admin(),'mgrA is an admin');
select public.t_assert((select string_agg(title,',' order by title) from public.events)='Event A,Event B','mgrA sees A (scoped) + B (public) but NOT draft C');
select public.t_assert(public.t_count('select 1 from public.editions')=1,'mgrA sees only the public edition');
select public.t_assert(public.t_rows($$update public.events set description='edited' where id='e0000000-0000-0000-0000-00000000000a'$$)=1,'mgrA can edit Event A');
select public.t_assert(public.t_rows($$update public.events set status='published' where id='e0000000-0000-0000-0000-00000000000a'$$)=1,'mgrA can publish Event A');
select public.t_assert(public.t_rows($$update public.events set description='hack' where id='e0000000-0000-0000-0000-00000000000b'$$)=0,'mgrA cannot edit Event B');
select public.t_assert(public.t_rows($$update public.events set description='hack' where id='e0000000-0000-0000-0000-00000000000c'$$)=0,'mgrA cannot edit Event C');
select public.t_assert(public.t_state($$insert into public.events (title,slug) values ('Mine','mine')$$)='42501','mgrA cannot create events');
select public.t_assert(public.t_rows($$delete from public.events where id='e0000000-0000-0000-0000-00000000000a'$$)=0,'mgrA cannot delete Event A');
select public.t_assert(public.t_state($$update public.events set id='e0000000-0000-0000-0000-00000000000b' where id='e0000000-0000-0000-0000-00000000000a'$$) <> 'ok','mgrA cannot move Event A onto B''s id');
select public.t_assert((select string_agg(full_name,',') from public.registrations)='Reg A','mgrA sees only Event A registrations');
select public.t_assert(public.t_rows($$update public.registrations set full_name='Corrected' where id='f0000000-0000-0000-0000-0000000000a1'$$)=1,'mgrA can correct attendee details');
select public.t_assert(public.t_state($$update public.registrations set payment_status='paid' where id='f0000000-0000-0000-0000-0000000000a1'$$)<>'ok','mgrA cannot mark a payment paid');
select public.t_assert(public.t_state($$update public.registrations set amount_paid_kobo=1 where id='f0000000-0000-0000-0000-0000000000a1'$$)<>'ok','mgrA cannot change amounts');
select public.t_assert(public.t_rows($$update public.registrations set full_name='hack' where id='f0000000-0000-0000-0000-0000000000b1'$$)=0,'mgrA cannot edit Event B registrations');
select public.t_assert(public.t_rows($$delete from public.registrations where id='f0000000-0000-0000-0000-0000000000a1'$$)=0,'mgrA cannot delete registrations');
select public.t_assert(public.t_count('select 1 from public.payment_transactions')=1,'mgrA sees only Event A payments');
select public.t_assert(public.t_count('select 1 from public.announcements')=1,'mgrA (not scope_all) sees only published announcements');
select public.t_assert(public.t_state($$insert into public.announcements (title) values ('x')$$)='42501','mgrA (not scope_all) cannot publish announcements');
select public.t_assert(public.t_count('select 1 from public.site_settings')=0,'mgrA cannot read settings');
select public.t_assert(public.t_state($$insert into public.site_settings values ('z','1')$$)='42501','mgrA cannot write settings');
select public.t_assert(public.t_count('select 1 from public.admin_audit_log')=0,'mgrA cannot read audit log');
select public.t_assert(public.t_count('select 1 from public.admin_scopes')=1,'mgrA reads only own scopes');
reset role;

-- ---------- 5. event_manager with "all editions & events" ----------
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000b002',false);
select public.t_assert(public.t_count('select 1 from public.events')=3,'mgrAll sees all events');
select public.t_assert(public.t_count('select 1 from public.registrations')=3,'mgrAll sees all registrations');
select public.t_assert(public.t_rows($$update public.events set description='ok' where id='e0000000-0000-0000-0000-00000000000c'$$)=1,'mgrAll can edit draft Event C');
select public.t_assert(public.t_state($$insert into public.announcements (title) values ('From manager')$$)='ok','mgrAll can publish announcements');
select public.t_assert(public.t_state($$insert into public.events (title,slug) values ('Mine','mine')$$)='42501','mgrAll still cannot create events');
select public.t_assert(public.t_state($$update public.registrations set payment_status='paid' where id='f0000000-0000-0000-0000-0000000000a1'$$)<>'ok','mgrAll cannot mark payments');
reset role;

-- ---------- 6. event_manager scoped to Edition 1 ----------
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000b005',false);
select public.t_assert((select string_agg(full_name,',') from public.registrations)='Reg E1','mgrEd sees only Edition 1 registrations');
select public.t_assert(public.t_rows($$update public.editions set description='ed ok' where id='d0000000-0000-0000-0000-0000000000a1'$$)=1,'mgrEd can edit Edition 1');
select public.t_assert(public.t_rows($$update public.editions set description='no' where id='d0000000-0000-0000-0000-0000000000a2'$$)=0,'mgrEd cannot edit Edition 2');
select public.t_assert(public.t_rows($$update public.events set description='no' where id='e0000000-0000-0000-0000-00000000000a'$$)=0,'mgrEd cannot edit events');
reset role;

-- ---------- 7. checkin_staff scoped to Event A ----------
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000b003',false);
select public.t_assert((select string_agg(title,',' order by title) from public.events)='Event A,Event B','staff sees assigned + public events');
select public.t_assert(public.t_rows($$update public.events set description='no' where id='e0000000-0000-0000-0000-00000000000a'$$)=0,'staff cannot edit events');
select public.t_assert(public.t_count('select 1 from public.registrations')=0,'staff cannot read registrations (scanner RPC comes in Stage 4)');
select public.t_assert(public.t_count('select 1 from public.payment_transactions')=0,'staff cannot read payments');
select public.t_assert(public.t_count('select 1 from public.announcements')=1,'staff sees only published announcements');
select public.t_assert(public.admin_can('checkin.scan','e0000000-0000-0000-0000-00000000000a',null),'staff may scan at assigned Event A');
select public.t_assert(not public.admin_can('checkin.scan','e0000000-0000-0000-0000-00000000000b',null),'staff may NOT scan at Event B');
select public.t_assert(not public.admin_can('registrations.view','e0000000-0000-0000-0000-00000000000a',null),'staff has no registrations.view');
reset role;

-- ---------- 8. server (service_role) paths keep working: V13 registration + payment recording ----------
set role service_role; select set_config('request.jwt.claim.sub','',false);  -- the server has no signed-in user
select public.t_assert((public.start_registration('event','e0000000-0000-0000-0000-00000000000a','Server Person','srv@x.test','0','','','',150000,'LR-SERVERTEST00001'))->>'result'='started','server can start a registration');
select public.t_assert((public.record_payment_result('LR-SERVERTEST00001','success',150000,'NGN','111','card',now()))->>'result'='paid','server can record a verified payment');
select public.t_assert((select payment_status from public.registrations where email='srv@x.test')='paid','payment status written by the server despite the dashboard guard');
reset role;

-- ---------- 9. last-super-admin protection ----------
select public.t_assert(public.t_state($$update public.admin_users set role='event_manager' where user_id='00000000-0000-0000-0000-00000000a001'$$)='P0001','cannot demote the last super admin');
select public.t_assert(public.t_state($$delete from public.admin_users where user_id='00000000-0000-0000-0000-00000000a001'$$)='P0001','cannot delete the last super admin');
update public.admin_users set role='super_admin' where user_id='00000000-0000-0000-0000-00000000b002';
select public.t_assert(public.t_state($$update public.admin_users set role='event_manager' where user_id='00000000-0000-0000-0000-00000000a001'$$)='ok','can demote a super admin once another exists');
update public.admin_users set role='super_admin' where user_id='00000000-0000-0000-0000-00000000a001';
update public.admin_users set role='event_manager' where user_id='00000000-0000-0000-0000-00000000b002';

\echo ALL ROLE/SCOPE TESTS PASSED
