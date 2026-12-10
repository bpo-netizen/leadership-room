-- Stage 4 tests on REAL PostgreSQL: door check-in, duplicate prevention, permissions, attendance.
\set ON_ERROR_STOP on
\set QUIET on
create or replace function public.t_assert(ok boolean, msg text) returns void language plpgsql as $$ begin if ok is not true then raise exception 'TEST FAILED: %', msg; end if; end $$;
create or replace function public.t_state(q text) returns text language plpgsql as $$ begin execute q; return 'ok'; exception when others then return sqlstate; end $$;
create or replace function public.t_count(q text) returns int language plpgsql as $$ declare n int; begin execute 'select count(*) from (' || q || ') x' into n; return n; end $$;
do $$ declare r record; begin for r in select oid::regprocedure as f from pg_proc where pronamespace='public'::regnamespace and proname like 't\_%' loop execute 'grant execute on function ' || r.f || ' to anon, authenticated, service_role'; end loop; end $$;

-- ---------- seed ----------
insert into public.events (id,title,slug,status,registration_type,registration_open,registration_prefix,pricing_mode,min_amount_ngn) values
 ('d1000000-0000-0000-0000-000000000001','Door event X','ck-x','published','built_in',true,'CX','minimum',1500),
 ('d1000000-0000-0000-0000-000000000002','Door event Y','ck-y','published','built_in',true,'CY','minimum',1500),
 ('d1000000-0000-0000-0000-000000000003','Door event Z draft','ck-z','draft','built_in',true,'CZ','minimum',1500);
insert into public.editions (id,title,slug,status,registration_type,registration_open,registration_prefix,pricing_mode) values
 ('d2000000-0000-0000-0000-000000000001','Door edition','ck-ed','published','built_in',true,'CE','free');
insert into auth.users (id,email) values
 ('00000000-0000-0000-0000-00000000e001','staffx@checkin.test'), ('00000000-0000-0000-0000-00000000e002','staffy@checkin.test'),
 ('00000000-0000-0000-0000-00000000e003','mgrx@checkin.test'),   ('00000000-0000-0000-0000-00000000e004','mgrall@checkin.test'),
 ('00000000-0000-0000-0000-00000000e005','staffnone@checkin.test'), ('00000000-0000-0000-0000-00000000e006','outsider@checkin.test');
insert into public.admin_users (user_id, role, scope_all, email) values
 ('00000000-0000-0000-0000-00000000e001','checkin_staff',false,'staffx@checkin.test'), ('00000000-0000-0000-0000-00000000e002','checkin_staff',false,'staffy@checkin.test'),
 ('00000000-0000-0000-0000-00000000e003','event_manager',false,'mgrx@checkin.test'),   ('00000000-0000-0000-0000-00000000e004','event_manager',true,'mgrall@checkin.test'),
 ('00000000-0000-0000-0000-00000000e005','checkin_staff',false,'staffnone@checkin.test');
insert into public.admin_scopes (user_id,event_id) values
 ('00000000-0000-0000-0000-00000000e001','d1000000-0000-0000-0000-000000000001'), ('00000000-0000-0000-0000-00000000e002','d1000000-0000-0000-0000-000000000002'),
 ('00000000-0000-0000-0000-00000000e003','d1000000-0000-0000-0000-000000000001');
-- people (inserted as the server; confirmed ones get a number and a ticket automatically)
insert into public.registrations (id,event_id,edition_id,full_name,email,payment_status,amount_kobo) values
 ('f1000000-0000-0000-0000-000000000001','d1000000-0000-0000-0000-000000000001',null,'Ada Paid','ada@checkin.test','paid',150000),
 ('f1000000-0000-0000-0000-000000000002','d1000000-0000-0000-0000-000000000001',null,'Bola Free','bola@checkin.test','free',0),
 ('f1000000-0000-0000-0000-000000000003','d1000000-0000-0000-0000-000000000001',null,'Chidi Pending','chidi@checkin.test','pending',150000),
 ('f1000000-0000-0000-0000-000000000004','d1000000-0000-0000-0000-000000000002',null,'Dayo Elsewhere','dayo@checkin.test','paid',150000),
 ('f1000000-0000-0000-0000-000000000005',null,'d2000000-0000-0000-0000-000000000001','Ebere Edition','ebere@checkin.test','free',0),
 ('f1000000-0000-0000-0000-000000000006','d1000000-0000-0000-0000-000000000001',null,'Percent 100% Sure','pct@checkin.test','complimentary',0),
 ('f1000000-0000-0000-0000-000000000007','d1000000-0000-0000-0000-000000000001',null,'Ade_Bayo','ade@checkin.test','paid',150000);
create temp table codes as select id, ticket_code, registration_number from public.registrations where email like '%@checkin.test';
grant select on codes to service_role, authenticated;
create function public.t_code(p_email text) returns text language sql as $$ select ticket_code from codes where id = (select id from public.registrations where email = p_email) $$;
create function public.t_ci(p_code text, p_user text, p_scope_type text default null, p_scope uuid default null, p_method text default 'qr') returns text language sql as
$$ select (public.perform_checkin(p_code, null, p_method, ('00000000-0000-0000-0000-00000000' || p_user)::uuid, 'who@checkin.test', p_scope_type, p_scope))->>'result' $$;
do $$ declare r record; begin for r in select oid::regprocedure as f from pg_proc where pronamespace='public'::regnamespace and proname in ('t_code','t_ci') loop execute 'grant execute on function ' || r.f || ' to service_role'; end loop; end $$;

set role service_role; select set_config('request.jwt.claim.sub','',false);

-- ---------- 1. a normal check-in ----------
select public.t_assert(public.t_ci(public.t_code('ada@checkin.test'), 'e001') = 'checked_in', 'staff assigned to X checks in a paid attendee of X');
select public.t_assert((select method='qr' and checked_in_by='00000000-0000-0000-0000-00000000e001'::uuid and checked_in_by_email='who@checkin.test' and event_id='d1000000-0000-0000-0000-000000000001' from public.checkins where registration_id='f1000000-0000-0000-0000-000000000001'),'the check-in record keeps who, when, how, and which programme');
select public.t_assert((public.perform_checkin(public.t_code('ada@checkin.test'),null,'qr','00000000-0000-0000-0000-00000000e001','x@y.test'))->>'full_name' = 'Ada Paid', 'the result shows who it was');
select public.t_assert((public.perform_checkin(public.t_code('ada@checkin.test'),null,'qr','00000000-0000-0000-0000-00000000e001','x@y.test'))->>'result' = 'already_checked_in', 'a second scan says already checked in');
select public.t_assert((public.perform_checkin(public.t_code('ada@checkin.test'),null,'qr','00000000-0000-0000-0000-00000000e003','mgr@y.test'))->>'checked_in_by' = 'who@checkin.test', 'the duplicate message tells who checked them in first');
select public.t_assert((select count(*) from public.checkins where registration_id='f1000000-0000-0000-0000-000000000001')=1, 'still exactly one check-in record');
select public.t_assert(public.t_ci(upper(public.t_code('bola@checkin.test')), 'e001') = 'checked_in', 'a free attendee checks in (code in capitals is accepted)');
select public.t_assert(public.t_ci(public.t_code('pct@checkin.test'), 'e003') = 'checked_in', 'a complimentary attendee checks in');
select public.t_assert((select count(*) from public.checkin_log where action='checked_in')=3 and (select count(*) from public.checkin_log where action='duplicate')=3, 'the audit log recorded 3 check-ins and 3 duplicate attempts');

-- ---------- 2. refusals (no check-in is created) ----------
select public.t_assert((select ticket_code is null from public.registrations where id='f1000000-0000-0000-0000-000000000003'), 'an unpaid registration has no ticket to scan at all');
select public.t_assert((public.perform_checkin(null,'f1000000-0000-0000-0000-000000000003','manual','00000000-0000-0000-0000-00000000e001','s@x.test'))->>'result' = 'not_confirmed', 'and manual check-in of an unpaid registration is refused too');
select public.t_assert(public.t_ci('ffffffffffffffffffffffffffffffff', 'e001') = 'not_found', 'an unknown code is refused');
select public.t_assert(public.t_ci('not a code', 'e001') = 'not_found', 'garbage is refused');
select public.t_assert(public.t_ci(public.t_code('dayo@checkin.test'), 'e001') = 'forbidden', 'staff assigned to X cannot check in an attendee of Y');
select public.t_assert(public.t_ci(public.t_code('ada@checkin.test'), 'e002') = 'forbidden', 'staff assigned to Y cannot check in X attendees either (even one already checked in)');
select public.t_assert(public.t_ci(public.t_code('bola@checkin.test'), 'e005') = 'forbidden', 'staff with no assignment can check in nobody');
select public.t_assert(public.t_ci(public.t_code('bola@checkin.test'), 'e006') = 'forbidden', 'a signed-in person who is not an administrator can check in nobody');
select public.t_assert(public.t_ci(public.t_code('bola@checkin.test'), 'f999') = 'forbidden', 'an unknown user id is refused');
select public.t_assert(public.t_ci(public.t_code('ebere@checkin.test'), 'e003') = 'forbidden', 'a manager of event X cannot check in an edition attendee');
select public.t_assert((select count(*) from public.checkins) = 3, 'none of the refusals created a check-in');
select public.t_assert((select count(*) from public.checkin_log where action='rejected') >= 8, 'every refusal is in the audit log');

-- ---------- 3. the door is running one programme ----------
select public.t_assert(public.t_ci(public.t_code('ade@checkin.test'), 'e004', 'event', 'd1000000-0000-0000-0000-000000000002') = 'wrong_programme', 'a ticket for a different programme than the one being run is refused, not checked in');
select public.t_assert((public.perform_checkin(public.t_code('ade@checkin.test'),null,'qr','00000000-0000-0000-0000-00000000e004','m@y.test','event','d1000000-0000-0000-0000-000000000002'))->>'programme' = 'Door event X', 'and the message says which programme the ticket is really for');
select public.t_assert((select count(*) from public.checkins where registration_id='f1000000-0000-0000-0000-000000000007')=0, 'wrong-programme scans create no check-in');
select public.t_assert(public.t_ci(public.t_code('ade@checkin.test'), 'e004', 'event', 'd1000000-0000-0000-0000-000000000001') = 'checked_in', 'with the right programme selected it checks in (manager with "all" access)');
select public.t_assert(public.t_ci(public.t_code('ebere@checkin.test'), 'e004', 'edition', 'd2000000-0000-0000-0000-000000000001') = 'checked_in', 'edition attendees check in when the edition door is selected');

-- ---------- 4. manual check-in by registration id; super admin ----------
select public.t_assert((public.perform_checkin(null,'f1000000-0000-0000-0000-000000000004','manual','00000000-0000-0000-0000-00000000a001','gift@example.test'))->>'result' = 'checked_in', 'Super Admin checks anyone in by registration id (manual)');
select public.t_assert((select method='manual' from public.checkins where registration_id='f1000000-0000-0000-0000-000000000004'),'manual check-ins are recorded as manual');
select public.t_assert((public.perform_checkin(null,null,'manual','00000000-0000-0000-0000-00000000a001','g@x.test'))->>'result' = 'not_found', 'nothing to check in is refused');

-- ---------- 5. undo ----------
select public.t_assert((public.undo_checkin('f1000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-00000000e001','s@x.test'))->>'result' = 'forbidden', 'check-in staff cannot undo');
select public.t_assert((public.undo_checkin('f1000000-0000-0000-0000-000000000004','00000000-0000-0000-0000-00000000e003','m@x.test'))->>'result' = 'forbidden', 'a manager cannot undo for a programme that is not theirs');
select public.t_assert((public.undo_checkin('f1000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-00000000e003','m@x.test'))->>'result' = 'undone', 'a manager can undo for their programme');
select public.t_assert((public.undo_checkin('f1000000-0000-0000-0000-000000000001','00000000-0000-0000-0000-00000000e003','m@x.test'))->>'result' = 'not_checked_in', 'undoing twice is harmless');
select public.t_assert(public.t_ci(public.t_code('ada@checkin.test'), 'e001') = 'checked_in', 'after an undo the person can be checked in again');
select public.t_assert((select count(*) from public.checkin_log where action='undone')=1, 'the undo is in the audit log');
select public.t_assert((public.undo_checkin('f1000000-0000-0000-0000-000000000099','00000000-0000-0000-0000-00000000a001','g@x.test'))->>'result' = 'not_found', 'undo of an unknown registration is refused');

-- ---------- 6. stats ----------
select public.t_assert((public.checkin_stats('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001'))->>'confirmed' = '4', 'stats: 4 confirmed attendees at X (the pending one is not counted)');
select public.t_assert((public.checkin_stats('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001'))->>'checked_in' = '4', 'stats: checked-in count');
select public.t_assert(jsonb_array_length((public.checkin_stats('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001'))->'recent') = 4, 'stats: recent check-ins listed');
select public.t_assert((public.checkin_stats('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000002'))->>'result' = 'forbidden', 'stats for a programme that is not theirs are refused');
select public.t_assert((public.checkin_stats('00000000-0000-0000-0000-00000000e001','banana','d1000000-0000-0000-0000-000000000002'))->>'result' = 'invalid', 'stats: bad scope refused');

-- ---------- 7. manual look-up ----------
select public.t_assert(jsonb_array_length((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','ada'))->'matches') = 1, 'look-up by name');
select public.t_assert((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','ADA@CHECKIN'))->'matches'->0->>'registration_number' = (select registration_number from codes where id='f1000000-0000-0000-0000-000000000001'), 'look-up by email (any case)');
select public.t_assert(jsonb_array_length((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001',(select registration_number from codes where id='f1000000-0000-0000-0000-000000000002')))->'matches') = 1, 'look-up by registration number');
select public.t_assert((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','ada'))->'matches'->0->>'email_hint' = 'a***@checkin.test', 'the email is partly hidden');
select public.t_assert(not ((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','ada'))::text like '%ada@checkin.test%'), 'the full email is never returned');
select public.t_assert(jsonb_array_length((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','Chidi'))->'matches') = 0, 'an unconfirmed person is not offered for check-in');
select public.t_assert(jsonb_array_length((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','Dayo'))->'matches') = 0, 'people from another programme are not found');
select public.t_assert(jsonb_array_length((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','%%'))->'matches') = 0, 'a % in the search does not match everyone');
select public.t_assert(jsonb_array_length((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','100%'))->'matches') = 1, 'a % is searched for literally ("Percent 100% Sure")');
select public.t_assert(jsonb_array_length((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','Ade_'))->'matches') = 1 and jsonb_array_length((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','A_e'))->'matches') = 0, 'an underscore is literal too');
select public.t_assert((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','a'))->>'result' = 'too_short', 'one letter is too short');
select public.t_assert((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000002','Dayo'))->>'result' = 'forbidden', 'look-up outside their programme is refused');
select public.t_assert((public.checkin_lookup('00000000-0000-0000-0000-00000000e001','event','d1000000-0000-0000-0000-000000000001','Ada'))->'matches'->0->>'checked_in_at' is not null, 'look-up shows who is already checked in');

-- ---------- 8. which programmes a person may run ----------
select public.t_assert(public.checkin_programmes('00000000-0000-0000-0000-00000000a001')::text like '%Door event X%' and public.checkin_programmes('00000000-0000-0000-0000-00000000a001')::text like '%Door event Y%' and public.checkin_programmes('00000000-0000-0000-0000-00000000a001')::text like '%Door edition%' and not (public.checkin_programmes('00000000-0000-0000-0000-00000000a001')::text like '%Door event Z%'), 'Super Admin sees every published programme, and not the draft');
select public.t_assert(public.checkin_programmes('00000000-0000-0000-0000-00000000e001')::text like '%Door event X%' and jsonb_array_length(public.checkin_programmes('00000000-0000-0000-0000-00000000e001')) = 1, 'staff assigned to X see only X');
select public.t_assert(jsonb_array_length(public.checkin_programmes('00000000-0000-0000-0000-00000000e005')) = 0, 'staff with no assignment see nothing');
select public.t_assert(public.checkin_programmes('00000000-0000-0000-0000-00000000e004') = public.checkin_programmes('00000000-0000-0000-0000-00000000a001'), 'a manager with "all" sees the same list as a Super Admin');
select public.t_assert(jsonb_array_length(public.checkin_programmes('00000000-0000-0000-0000-00000000e006')) = 0, 'a non-administrator sees nothing');
reset role;

-- ---------- 9. database-level guarantees ----------
select public.t_assert(public.t_state($$insert into public.checkins (registration_id) values ('f1000000-0000-0000-0000-000000000002')$$)='23505', 'the database itself refuses a second check-in row for the same registration');
select public.t_assert(public.t_state($$insert into public.checkins (registration_id, method) values ('f1000000-0000-0000-0000-000000000003','bogus')$$)='23514', 'an invalid method is refused');
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000e003',false);
select public.t_assert(public.t_count('select 1 from public.checkins')=4 and public.t_count('select 1 from public.checkins where event_id <> ''d1000000-0000-0000-0000-000000000001''')=0, 'a manager of X can read X attendance, and only X');
select public.t_assert(public.t_state($$insert into public.checkins (registration_id) values ('f1000000-0000-0000-0000-000000000003')$$)='42501', 'nobody can write check-ins from the browser (not even a manager)');
select public.t_assert(public.t_state($$delete from public.checkins$$)='42501', 'nor delete them');
select public.t_assert(public.t_state($$update public.checkins set method='manual'$$)='42501', 'nor edit them');
select public.t_assert(public.t_state($$select public.perform_checkin('x',null,'qr','00000000-0000-0000-0000-00000000e003','a@b.c')$$)='42501', 'the check-in functions cannot be called from the browser, so a user cannot pass someone else''s id');
reset role;
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000e001',false);
select public.t_assert(public.t_count('select 1 from public.checkins')=0, 'check-in staff cannot read the attendance table (they use the scanner only)');
select public.t_assert(public.t_count('select 1 from public.checkin_log')=0, 'nor the log');
reset role;
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000a001',false);
select public.t_assert(public.t_count('select 1 from public.checkins')=6 and public.t_count('select 1 from public.checkin_log')>10, 'Super Admin reads all attendance and the log');
reset role;
set role anon; select public.t_assert(public.t_state($$select 1 from public.checkins$$)='42501', 'anonymous visitors are refused'); reset role;
select public.t_assert((select count(*) from public.checkins where registration_id='f1000000-0000-0000-0000-000000000005')=1, '(setup) edition attendee is checked in');
delete from public.registrations where id='f1000000-0000-0000-0000-000000000005';
select public.t_assert((select count(*) from public.checkins where registration_id='f1000000-0000-0000-0000-000000000005')=0, 'deleting a registration removes its check-in (no orphans)');

-- ---------- 10. a ticket scanned for the RACE test (run by the shell script) ----------
insert into public.registrations (id,event_id,full_name,email,payment_status,amount_kobo) values ('f1000000-0000-0000-0000-0000000000a1','d1000000-0000-0000-0000-000000000001','Race Runner','race@checkin.test','paid',150000);
\echo ALL STAGE 4 DATABASE TESTS PASSED
