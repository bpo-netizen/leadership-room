-- Stage 3 tests on REAL PostgreSQL: ticket codes and the email claim/record bookkeeping.
\set ON_ERROR_STOP on
\set QUIET on
create or replace function public.t_assert(ok boolean, msg text) returns void language plpgsql as $$ begin if ok is not true then raise exception 'TEST FAILED: %', msg; end if; end $$;
create or replace function public.t_state(q text) returns text language plpgsql as $$ begin execute q; return 'ok'; exception when others then return sqlstate; end $$;
create or replace function public.t_rows(q text) returns int language plpgsql as $$ declare n int; begin execute q; get diagnostics n = row_count; return n; end $$;
do $$ declare r record; begin for r in select oid::regprocedure as f from pg_proc where pronamespace='public'::regnamespace and proname like 't\_%' loop execute 'grant execute on function ' || r.f || ' to anon, authenticated, service_role'; end loop; end $$;

insert into public.events (id,title,slug,status,registration_type,registration_open,registration_prefix,pricing_mode,min_amount_ngn) values
 ('c1000000-0000-0000-0000-000000000001','Ticket event','t-evt','published','built_in',true,'TK','minimum',1500),
 ('c1000000-0000-0000-0000-000000000002','Free ticket event','t-free','published','built_in',true,'TF','free',null);
insert into auth.users (id,email) values ('00000000-0000-0000-0000-00000000d001','tmgr@example.test');
insert into public.admin_users (user_id, role, scope_all, email) values ('00000000-0000-0000-0000-00000000d001','event_manager',true,'tmgr@example.test');

-- ---------- 1. ticket codes ----------
set role service_role; select set_config('request.jwt.claim.sub','',false);
select public.t_assert((public.begin_registration('event','c1000000-0000-0000-0000-000000000001','A One','a1@tickets.test','0801','','','','{}'::jsonb,150000,'LR-TKREF000000001'))->>'result'='started','(setup) paid attempt');
select public.t_assert((select ticket_code is null from public.registrations where email='a1@tickets.test'),'a pending (unpaid) registration has NO ticket');
select public.t_assert((public.begin_registration('event','c1000000-0000-0000-0000-000000000002','F One','f1@tickets.test','0801','','','','{}'::jsonb,0,null))->>'result'='confirmed','(setup) free registration');
select public.t_assert((select ticket_code ~ '^[0-9a-f]{32}$' from public.registrations where email='f1@tickets.test'),'a free registration gets a 32-hex ticket immediately');
select public.t_assert((public.record_payment_result('LR-TKREF000000001','success',150000,'NGN','7001','card',now()))->>'result'='paid','(setup) payment recorded');
select public.t_assert((select ticket_code ~ '^[0-9a-f]{32}$' from public.registrations where email='a1@tickets.test'),'a verified payment issues the ticket');
select public.t_assert((public.issue_complimentary_registration('event','c1000000-0000-0000-0000-000000000001','Comp Guest','c1@tickets.test','','','','','{}'::jsonb,'Speaker',false,'gift@x.test'))->>'result'='issued','(setup) complimentary');
select public.t_assert((select ticket_code ~ '^[0-9a-f]{32}$' from public.registrations where email='c1@tickets.test'),'a complimentary registration gets a ticket');
select public.t_assert((public.begin_registration('event','c1000000-0000-0000-0000-000000000001','Failed Fay','x1@tickets.test','0801','','','','{}'::jsonb,150000,'LR-TKREF000000002'))->>'result'='started','(setup) second attempt');
select public.t_assert((public.record_payment_result('LR-TKREF000000002','failed',null,null,null,null,null))->>'result'='failed','(setup) failed payment');
select public.t_assert((select ticket_code is null from public.registrations where email='x1@tickets.test'),'a failed payment gets NO ticket');
select public.t_assert((select count(distinct ticket_code) = count(*) from public.registrations where ticket_code is not null),'all ticket codes are different');

-- a code is never silently replaced
select public.t_assert((select ticket_code from public.registrations where email='a1@tickets.test') = (select ticket_code from public.registrations where email='a1@tickets.test'),'(sanity)');
create temp table before_code as select ticket_code from public.registrations where email='a1@tickets.test';
update public.registrations set ticket_code = repeat('a',32), full_name='A One Renamed' where email='a1@tickets.test';
select public.t_assert((select ticket_code from public.registrations where email='a1@tickets.test') = (select ticket_code from before_code),'an attempt to overwrite an existing ticket code is ignored');
update public.registrations set payment_status='paid' where email='a1@tickets.test';
select public.t_assert((select ticket_code from public.registrations where email='a1@tickets.test') = (select ticket_code from before_code),'re-saving the status keeps the same code');
select public.t_assert(public.t_state($$update public.registrations set ticket_code='not-hex' where email='c1@tickets.test'$$)='ok' and (select ticket_code ~ '^[0-9a-f]{32}$' from public.registrations where email='c1@tickets.test'),'a malformed or invented code is ignored: the real one stays');
reset role;

-- ---------- 2. dashboard users cannot touch tickets or email records ----------
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000d001',false);
update public.registrations set ticket_code=repeat('b',32) where email='c1@tickets.test';
select public.t_assert((select ticket_code <> repeat('b',32) from public.registrations where email='c1@tickets.test'),'an event manager cannot change a ticket code (the attempt is ignored)');
select public.t_assert(public.t_state($$update public.registrations set email_status='sent' where email='c1@tickets.test'$$)='P0001','an event manager cannot fake an email record');
select public.t_assert(public.t_rows($$update public.registrations set phone='0999' where email='c1@tickets.test'$$)=1,'but may still correct an attendee''s phone');
reset role;
insert into public.registrations (event_id, full_name, email, payment_status, ticket_code) values ('c1000000-0000-0000-0000-000000000001','Sneaky','sneak@tickets.test','pending',repeat('c',32));
select public.t_assert((select ticket_code is null from public.registrations where email='sneak@tickets.test'),'a ticket cannot be planted on an unconfirmed registration');
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000a001',false);
update public.registrations set ticket_code=repeat('b',32) where email='c1@tickets.test';
select public.t_assert((select ticket_code <> repeat('b',32) from public.registrations where email='c1@tickets.test'),'even a super admin cannot set a ticket code from the dashboard');
select public.t_assert(public.t_rows($$update public.registrations set payment_status='paid' where email='sneak@tickets.test'$$)=1,'a super admin can mark a registration paid');
select public.t_assert((select ticket_code ~ '^[0-9a-f]{32}$' and ticket_code <> repeat('c',32) from public.registrations where email='sneak@tickets.test'),'marking paid from the dashboard issues a normal system-made ticket (not the planted one)');
reset role;

-- ---------- 3. the email claim ----------
set role service_role; select set_config('request.jwt.claim.sub','',false);
create temp table ids as select (select id from public.registrations where email='f1@tickets.test') as free_id, (select id from public.registrations where email='x1@tickets.test') as failed_id, (select id from public.registrations where email='a1@tickets.test') as paid_id;
grant select on ids to service_role;
select public.t_assert(public.claim_ticket_email((select failed_id from ids)) is null,'no claim for an unconfirmed registration');
select public.t_assert((public.claim_ticket_email((select free_id from ids)))->>'email'='f1@tickets.test','the first claim succeeds and returns the details to email');
select public.t_assert((public.claim_ticket_email((select free_id from ids))) is null,'a second simultaneous claim gets nothing (no double email)');
select public.t_assert((public.claim_ticket_email((select free_id from ids), true, 0)) is null,'even a forced resend cannot start while the first is still in progress');
select public.record_ticket_email((select free_id from ids), 'sent');
select public.t_assert((select email_status='sent' and emailed_at is not null and email_error is null and email_claimed_at is null from public.registrations where id=(select free_id from ids)),'a sent email is recorded and the claim released');
select public.t_assert((public.claim_ticket_email((select free_id from ids))) is null,'after a successful send, the automatic path never sends again');
select public.t_assert((public.claim_ticket_email((select free_id from ids), true, 300)) is null,'resend is blocked inside the 5-minute gap');
select public.t_assert((public.claim_ticket_email((select free_id from ids), true, 0))->>'registration_number' is not null,'a resend is allowed after the gap (gap 0 here)');
select public.record_ticket_email((select free_id from ids), 'failed', repeat('x', 500));
select public.t_assert((select email_status='failed' and length(email_error)=300 and emailed_at is not null from public.registrations where id=(select free_id from ids)),'a failure is recorded (error trimmed to 300) and the earlier send time kept');
-- a failed FIRST attempt can be retried by the automatic path
select public.t_assert((public.claim_ticket_email((select paid_id from ids)))->>'email'='a1@tickets.test','(setup) claim for the paid one');
select public.record_ticket_email((select paid_id from ids), 'failed', 'SMTP down');
select public.t_assert((public.claim_ticket_email((select paid_id from ids))) is not null,'after a failed first attempt the system may try again');
select public.record_ticket_email((select paid_id from ids), 'not_configured');
select public.t_assert((select email_status='not_configured' from public.registrations where id=(select paid_id from ids)),'"email not set up" is recorded');
select public.t_assert(public.t_state($$select public.record_ticket_email((select paid_id from ids), 'banana')$$)='P0001','an unknown email status is refused');
-- a stuck claim expires
reset role; update public.registrations set email_claimed_at = now() - interval '3 minutes' where id=(select free_id from ids); set role service_role; select set_config('request.jwt.claim.sub','',false);
select public.t_assert((public.claim_ticket_email((select free_id from ids), true, 0)) is not null,'a claim abandoned for over 2 minutes can be taken again');
reset role;

-- ---------- 4. who may call what ----------
set role anon;
select public.t_assert(public.t_state($$select public.claim_ticket_email('00000000-0000-0000-0000-000000000000')$$)='42501','anon cannot claim emails');
select public.t_assert(public.t_state($$select public.record_ticket_email('00000000-0000-0000-0000-000000000000','sent')$$)='42501','anon cannot record emails');
select public.t_assert(public.t_state($$select ticket_code from public.registrations$$)='42501' or (select count(*) from public.registrations)=0,'anon cannot read tickets');
reset role;
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000a001',false);
select public.t_assert(public.t_state($$select public.claim_ticket_email('00000000-0000-0000-0000-000000000000')$$)='42501','a signed-in user (even Super Admin) cannot call the email functions from the browser');
reset role;

-- ---------- 5. the earlier stages still work ----------
set role service_role; select set_config('request.jwt.claim.sub','',false);
select public.t_assert((public.begin_registration('event','c1000000-0000-0000-0000-000000000002','F Two','f2@tickets.test','0801','','','','{}'::jsonb,0,null))->>'result'='confirmed','free registration still confirms');
reset role;
\echo ALL STAGE 3 DATABASE TESTS PASSED
