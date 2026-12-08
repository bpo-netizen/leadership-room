-- Stage 2 tests against REAL PostgreSQL: forms, pricing modes, free/complimentary, capacity, deadlines, locks.
\set ON_ERROR_STOP on
\set QUIET on
create or replace function public.t_assert(ok boolean, msg text) returns void language plpgsql as $$
begin if ok is not true then raise exception 'TEST FAILED: %', msg; end if; end $$;
create or replace function public.t_count(q text) returns int language plpgsql as $$
declare n int; begin execute 'select count(*) from (' || q || ') x' into n; return n; end $$;
create or replace function public.t_rows(q text) returns int language plpgsql as $$
declare n int; begin execute q; get diagnostics n = row_count; return n; end $$;
create or replace function public.t_state(q text) returns text language plpgsql as $$
begin execute q; return 'ok'; exception when others then return sqlstate; end $$;
create or replace function public.t_br(p_type text, p_id uuid, p_email text, p_amount bigint, p_ref text default null, p_answers jsonb default '{}')
returns jsonb language sql as $$ select public.begin_registration(p_type, p_id, ' Test Person ', p_email, ' 0801 ', ' Uni ', 'Dept', 'Why', p_answers, p_amount, p_ref) $$;
do $$ declare r record; begin for r in select oid::regprocedure as f from pg_proc where pronamespace='public'::regnamespace and proname like 't\_%' loop execute 'grant execute on function ' || r.f || ' to anon, authenticated, service_role'; end loop; end $$;

-- ---------- seed ----------
insert into public.events (id,title,slug,status,registration_type,registration_open,registration_prefix,pricing_mode,min_amount_ngn,capacity,registration_deadline) values
 ('a1000000-0000-0000-0000-000000000001','Minimum event','f-min','published','built_in',true,'FM','minimum',2000,null,null),
 ('a1000000-0000-0000-0000-000000000002','Fixed event','f-fix','published','built_in',true,'FX','fixed',5000,null,null),
 ('a1000000-0000-0000-0000-000000000003','Free event cap 2','f-free','published','built_in',true,'FR','free',null,2,null),
 ('a1000000-0000-0000-0000-000000000004','Past deadline','f-dead','published','built_in',true,'FD','minimum',1500,null,now() - interval '1 day'),
 ('a1000000-0000-0000-0000-000000000005','Registration closed','f-closed','published','built_in',false,'FC','minimum',1500,null,null),
 ('a1000000-0000-0000-0000-000000000006','Draft event','f-draft','draft','built_in',true,'FT','minimum',1500,null,null),
 ('a1000000-0000-0000-0000-000000000007','Paid cap 1','f-cap1','published','built_in',true,'FP','minimum',1500,1,null),
 ('a1000000-0000-0000-0000-000000000008','No built-in reg','f-none','published','none',false,'FN','minimum',1500,null,null);
insert into public.editions (id,title,slug,status,registration_type,registration_open,registration_prefix,pricing_mode) values
 ('b1000000-0000-0000-0000-000000000001','Free edition','fe-free','published','built_in',true,'FE','free');
insert into auth.users (id,email) values ('00000000-0000-0000-0000-00000000c001','fmgr@example.test');
insert into public.admin_users (user_id, role, scope_all, email) values ('00000000-0000-0000-0000-00000000c001','event_manager',false,'fmgr@example.test');
insert into public.admin_scopes (user_id,event_id) values ('00000000-0000-0000-0000-00000000c001','a1000000-0000-0000-0000-000000000001');

-- ---------- 1. defaults and constraints ----------
insert into public.events (id,title,slug) values ('a1000000-0000-0000-0000-0000000000d0','Defaults probe','f-defaults');
select public.t_assert((select pricing_mode='minimum' and form_config='{}'::jsonb and capacity is null and registration_deadline is null from public.events where slug='f-defaults'),'a programme with no new settings keeps minimum pricing, empty form config, no limit, no deadline');
delete from public.events where slug='f-defaults';
select public.t_assert(public.t_state($$insert into public.events (title,slug,pricing_mode) values ('x','x-1','bogus')$$)='23514','bad pricing mode rejected');
select public.t_assert(public.t_state($$insert into public.events (title,slug,capacity) values ('x','x-2',0)$$)='23514','capacity 0 rejected');
select public.t_assert(public.t_state($$insert into public.events (title,slug,pricing_mode) values ('x','x-3','fixed')$$)='23514','fixed price needs an amount');
select public.t_assert(public.t_state($$insert into public.events (title,slug,pricing_mode,min_amount_ngn) values ('x','x-4','fixed',100)$$)='ok','fixed price with amount accepted');
delete from public.events where slug in ('x-4');

-- ---------- 2. form_config validation (database safety net) ----------
create or replace function public.t_cfg(c text) returns text language plpgsql as $$
begin update public.events set form_config = c::jsonb where slug = 'f-min'; return 'ok'; exception when others then return sqlstate || ':' || sqlerrm; end $$;
select public.t_assert(public.t_cfg('{}')='ok','empty config ok');
select public.t_assert(public.t_cfg('{"builtin":{"phone":{"show":true,"required":false},"institution":{"show":false},"reason":{"show":true,"required":true}},"fields":[{"key":"year","label":"Year of study","type":"select","required":true,"options":["100L","200L","300L"]},{"key":"diet","label":"Dietary needs","type":"text"},{"key":"about","label":"Tell us more","type":"textarea"},{"key":"consent","label":"I agree to be photographed","type":"checkbox","required":true}]}')='ok','full realistic config ok');
select public.t_assert(public.t_cfg('[]') like 'P0001:%','array rejected');
select public.t_assert(public.t_cfg('{"hack":1}') like 'P0001:%unknown setting%','unknown top-level key rejected');
select public.t_assert(public.t_cfg('{"builtin":{"email":{"show":false}}}') like 'P0001:%unknown standard field%','cannot hide email/name');
select public.t_assert(public.t_cfg('{"builtin":{"phone":{"show":false,"required":true}}}') like 'P0001:%hidden%','hidden+required rejected');
select public.t_assert(public.t_cfg('{"builtin":{"phone":{"show":"yes"}}}') like 'P0001:%','non-boolean rejected');
select public.t_assert(public.t_cfg('{"builtin":{"phone":{"sneaky":true}}}') like 'P0001:%','unknown builtin option rejected');
select public.t_assert(public.t_cfg('{"fields":[{"key":"1abc","label":"x","type":"text"}]}') like 'P0001:%bad question key%','key must start with a letter');
select public.t_assert(public.t_cfg('{"fields":[{"key":"Year","label":"x","type":"text"}]}') like 'P0001:%bad question key%','key must be lower case');
select public.t_assert(public.t_cfg('{"fields":[{"key":"email","label":"x","type":"text"}]}') like 'P0001:%reserved%','reserved key rejected');
select public.t_assert(public.t_cfg('{"fields":[{"key":"amount_ngn","label":"x","type":"text"}]}') like 'P0001:%reserved%','cannot shadow the amount field');
select public.t_assert(public.t_cfg('{"fields":[{"key":"a","label":"x","type":"text"},{"key":"a","label":"y","type":"text"}]}') like 'P0001:%duplicate%','duplicate keys rejected');
select public.t_assert(public.t_cfg('{"fields":[{"key":"a","label":"x","type":"date"}]}') like 'P0001:%bad question type%','unknown type rejected');
select public.t_assert(public.t_cfg('{"fields":[{"key":"a","label":"x","type":"select","options":["only"]}]}') like 'P0001:%2 to 20%','dropdown needs 2+ options');
select public.t_assert(public.t_cfg('{"fields":[{"key":"a","label":"x","type":"select","options":["same","same"]}]}') like 'P0001:%different%','duplicate options rejected');
select public.t_assert(public.t_cfg('{"fields":[{"key":"a","label":"x","type":"select"}]}') like 'P0001:%needs options%','dropdown without options rejected');
select public.t_assert(public.t_cfg('{"fields":[{"key":"a","label":"x","type":"text","options":["a","b"]}]}') like 'P0001:%only dropdowns%','options on a text field rejected');
select public.t_assert(public.t_cfg('{"fields":[{"key":"a","label":"   ","type":"text"}]}') like 'P0001:%label%','blank label rejected');
select public.t_assert(public.t_cfg('{"fields":[{"key":"a","label":"' || repeat('x',121) || '","type":"text"}]}') like 'P0001:%label%','label too long rejected');
select public.t_assert(public.t_cfg('{"fields":[{"key":"a","label":"x","type":"text","required":"yes"}]}') like 'P0001:%','non-boolean required rejected');
select public.t_assert(public.t_cfg('{"fields":[{"key":"a","label":"x","type":"text","evil":1}]}') like 'P0001:%unknown question option%','unknown question option rejected');
select public.t_assert(public.t_cfg('{"fields":[' || (select string_agg('{"key":"q' || g || '","label":"Q","type":"text"}', ',') from generate_series(1,13) g) || ']}') like 'P0001:%at most 12%','13 questions rejected');
select public.t_assert(public.t_cfg('{"fields":[' || (select string_agg('{"key":"q' || g || '","label":"Q","type":"text"}', ',') from generate_series(1,12) g) || ']}')='ok','12 questions accepted');
update public.events set form_config='{}' where slug='f-min';

-- ---------- 3. begin_registration (server role) ----------
set role service_role; select set_config('request.jwt.claim.sub','',false);
-- minimum
select public.t_assert(public.t_state($$select public.t_br('event','a1000000-0000-0000-0000-000000000001','a@forms.test',199900,'LR-FMREF000000001')$$)='P0001','minimum: below the minimum is refused');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000001','a@forms.test',200000,'LR-FMREF000000002','{"year":"200L"}'))->>'result'='started','minimum: exact minimum accepted');
select public.t_assert((select registration_number='FM-001' and phone='0801' and institution='Uni' and full_name='Test Person' and answers='{"year":"200L"}'::jsonb and payment_status='pending' and amount_kobo=200000 from public.registrations where email='a@forms.test'),'minimum: number FM-001, details trimmed, answers stored, pending');
select public.t_assert((select count(*) from public.payment_transactions where reference='LR-FMREF000000002' and amount_kobo=200000)=1,'minimum: transaction recorded');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000001','A@FORMS.test ',300000,'LR-FMREF000000003'))->>'result'='started','minimum: paying more is allowed, email matched case-insensitively');
select public.t_assert((select count(*) from public.registrations where lower(email)='a@forms.test')=1,'minimum: retry reuses the same registration (no duplicate, no burnt number)');
select public.t_assert((public.record_payment_result('LR-FMREF000000003','success',300000,'NGN','901','card',now()))->>'result'='paid','minimum: payment recorded');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000001','a@forms.test',200000,'LR-FMREF000000004'))->>'result'='already_registered','minimum: paid person cannot register twice');
-- fixed
select public.t_assert(public.t_state($$select public.t_br('event','a1000000-0000-0000-0000-000000000002','f@forms.test',400000,'LR-FXREF000000001')$$)='P0001','fixed: wrong (lower) amount refused');
select public.t_assert(public.t_state($$select public.t_br('event','a1000000-0000-0000-0000-000000000002','f@forms.test',600000,'LR-FXREF000000002')$$)='P0001','fixed: higher amount refused too');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000002','f@forms.test',500000,'LR-FXREF000000003'))->>'result'='started','fixed: exact price accepted');
-- free + capacity 2
select public.t_assert(public.t_state($$select public.t_br('event','a1000000-0000-0000-0000-000000000003','r1@forms.test',100)$$)='P0001','free: a payment amount is refused');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000003','r1@forms.test',0))->>'result'='confirmed','free: confirmed immediately');
select public.t_assert((select registration_number='FR-001' and payment_status='free' and amount_kobo=0 and payment_reference is null from public.registrations where email='r1@forms.test'),'free: ID issued, status free, no payment reference');
select public.t_assert((select count(*) from public.payment_transactions where registration_number='FR-001')=0,'free: no payment transaction created');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000003','r1@forms.test',0))->>'result'='already_registered','free: same email cannot register twice');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000003','r2@forms.test',0))->>'result'='confirmed','free: second person confirmed');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000003','r3@forms.test',0))->>'result'='full','capacity 2: third person refused (full)');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000003','r1@forms.test',0))->>'result'='already_registered','full programme still recognises an existing attendee');
-- edition path
select public.t_assert((public.t_br('edition','b1000000-0000-0000-0000-000000000001','e1@forms.test',0))->>'result'='confirmed','free edition registration confirmed');
select public.t_assert((select edition_id is not null and event_id is null and registration_number='FE-001' from public.registrations where email='e1@forms.test'),'edition registration stored against the edition with prefix FE');
-- capacity 1, paid, with 30-minute hold
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000007','p1@forms.test',150000,'LR-FPREF000000001'))->>'result'='started','cap 1: first person starts payment');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000007','p2@forms.test',150000,'LR-FPREF000000002'))->>'result'='full','cap 1: the unpaid attempt holds the seat, second person told it is full');
reset role; update public.registrations set updated_at = now() - interval '40 minutes' where email='p1@forms.test'; set role service_role;
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000007','p2@forms.test',150000,'LR-FPREF000000003'))->>'result'='started','cap 1: an abandoned attempt releases the seat after 30 minutes');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000007','p1@forms.test',150000,'LR-FPREF000000004'))->>'result'='full','cap 1: the first person now finds it taken');
-- closed / deadline / draft / not built-in
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000004','d@forms.test',150000,'LR-FDREF000000001'))->>'reason'='deadline','deadline passed: closed');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000005','c@forms.test',150000,'LR-FCREF000000001'))->>'result'='closed','registration switched off: closed');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000006','t@forms.test',150000,'LR-FTREF000000001'))->>'result'='closed','draft event: closed');
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000008','n@forms.test',150000,'LR-FNREF000000001'))->>'result'='closed','not built-in registration: closed');
select public.t_assert((public.t_br('event','00000000-0000-0000-0000-0000000000ff','z@forms.test',150000,'LR-FZREF000000001'))->>'result'='closed','unknown programme: closed');
-- bad input
select public.t_assert(public.t_state($$select public.t_br('talk','a1000000-0000-0000-0000-000000000001','b@forms.test',200000,'LR-FMREF000000009')$$)='P0001','bad item type refused');
select public.t_assert(public.t_state($$select public.begin_registration('event','a1000000-0000-0000-0000-000000000001','N','b@forms.test','1','','','','[]'::jsonb,200000,'LR-FMREF000000009')$$)='P0001','answers must be an object');
select public.t_assert(public.t_state($$select public.t_br('event','a1000000-0000-0000-0000-000000000001','b@forms.test',200000,'x')$$)='P0001','missing/short payment reference refused for paid modes');
reset role;

-- ---------- 4. complimentary ----------
create or replace function public.t_comp(p_id uuid, p_email text, p_note text, p_override boolean default false) returns jsonb language sql as
$$ select public.issue_complimentary_registration('event', p_id, 'VIP Guest', p_email, '0802', 'Org', '', '', '{"consent":true}', p_note, p_override, 'gift@example.test') $$;
grant execute on function public.t_comp(uuid,text,text,boolean) to service_role;
set role service_role; select set_config('request.jwt.claim.sub','',false);
select public.t_assert(public.t_state($$select public.t_comp('a1000000-0000-0000-0000-000000000001','v@forms.test','  ')$$)='P0001','complimentary needs a written reason');
select public.t_assert((public.t_comp('a1000000-0000-0000-0000-000000000001','v@forms.test','Keynote speaker'))->>'result'='issued','complimentary issued');
select public.t_assert((select payment_status='complimentary' and amount_kobo=0 and payment_note like 'Complimentary: Keynote speaker (issued by gift@example.test)' and answers='{"consent":true}'::jsonb and registration_number='FM-002' from public.registrations where email='v@forms.test'),'complimentary: status, zero amount, audit note, answers, next ID FM-002');
select public.t_assert((public.t_comp('a1000000-0000-0000-0000-000000000001','v@forms.test','again'))->>'result'='already_registered','complimentary: duplicate refused');
select public.t_assert((public.t_comp('a1000000-0000-0000-0000-000000000003','v2@forms.test','Sponsor guest'))->>'result'='full','complimentary respects capacity by default');
select public.t_assert((public.t_comp('a1000000-0000-0000-0000-000000000003','v2@forms.test','Sponsor guest',true))->>'result'='issued','complimentary can override capacity when asked');
select public.t_assert((public.t_comp('a1000000-0000-0000-0000-000000000004','v3@forms.test','Deadline passed but invited'))->>'result'='issued','complimentary ignores a passed deadline and a closed form (admin decision)');
select public.t_assert((public.t_comp('00000000-0000-0000-0000-0000000000ff','v4@forms.test','x yz'))->>'result'='not_found','complimentary: unknown programme');
-- upgrade an unpaid pending attempt to complimentary, keeping its number
select public.t_assert((public.t_br('event','a1000000-0000-0000-0000-000000000002','up@forms.test',500000,'LR-FXREF000000010'))->>'result'='started','(setup) pending attempt');
select public.t_assert((public.t_comp('a1000000-0000-0000-0000-000000000002','up@forms.test','Waived fee'))->>'result'='issued','complimentary upgrades a pending attempt');
select public.t_assert((select count(*) from public.registrations where email='up@forms.test')=1,'upgrade keeps one registration (same ID, none burnt)');
reset role;

-- ---------- 5. who may call what ----------
set role anon;
select public.t_assert(public.t_state($$select public.begin_registration('event','a1000000-0000-0000-0000-000000000001','N','q@forms.test','1','','','','{}'::jsonb,200000,'LR-FMREF000000099')$$)='42501','anon cannot call begin_registration');
select public.t_assert(public.t_state($$select public.issue_complimentary_registration('event','a1000000-0000-0000-0000-000000000001','N','q@forms.test','1','','','','{}'::jsonb,'note abc',true,'x')$$)='42501','anon cannot issue complimentary');
reset role;
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000a001',false);
select public.t_assert(public.t_state($$select public.issue_complimentary_registration('event','a1000000-0000-0000-0000-000000000001','N','q@forms.test','1','','','','{}'::jsonb,'note abc',true,'x')$$)='42501','even a signed-in Super Admin cannot call it from the browser (server only)');
select public.t_assert(public.t_state($$select public.begin_registration('event','a1000000-0000-0000-0000-000000000001','N','q@forms.test','1','','','','{}'::jsonb,200000,'LR-FMREF000000098')$$)='42501','signed-in users cannot call begin_registration directly');
reset role;

-- ---------- 6. pricing is Super Admin only; Event Managers can still run the event ----------
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000c001',false);
select public.t_assert(public.t_rows($$update public.events set description='d', capacity=50, registration_deadline=now()+interval '5 days' where id='a1000000-0000-0000-0000-000000000001'$$)=1,'manager may edit description, capacity and deadline');
select public.t_assert(public.t_rows($$update public.events set form_config='{"fields":[{"key":"yr","label":"Year","type":"text"}]}' where id='a1000000-0000-0000-0000-000000000001'$$)=1,'manager may change the registration form');
select public.t_assert(public.t_state($$update public.events set form_config='{"fields":[{"key":"email","label":"Year","type":"text"}]}' where id='a1000000-0000-0000-0000-000000000001'$$)='P0001','manager cannot save an invalid form');
select public.t_assert(public.t_state($$update public.events set min_amount_ngn=1 where id='a1000000-0000-0000-0000-000000000001'$$)='P0001','manager cannot change the amount');
select public.t_assert(public.t_state($$update public.events set pricing_mode='free' where id='a1000000-0000-0000-0000-000000000001'$$)='P0001','manager cannot make an event free');
select public.t_assert(public.t_state($$update public.events set registration_prefix='XX' where id='a1000000-0000-0000-0000-000000000001'$$)='P0001','manager cannot change the ID prefix');
select public.t_assert(public.t_state($$update public.registrations set payment_status='complimentary' where email='a@forms.test'$$)='P0001','manager cannot grant a complimentary/paid status by editing');
reset role;
set role authenticated; select set_config('request.jwt.claim.sub','00000000-0000-0000-0000-00000000a001',false);
select public.t_assert(public.t_rows($$update public.events set min_amount_ngn=2500 where id='a1000000-0000-0000-0000-000000000001'$$)=1,'super admin may change the amount');
select public.t_assert(public.t_rows($$update public.events set min_amount_ngn=2000 where id='a1000000-0000-0000-0000-000000000001'$$)=1,'(reset)');
reset role;

-- ---------- 7. status values; backward compatibility ----------
select public.t_assert(public.t_state($$update public.registrations set payment_status='bogus' where email='a@forms.test'$$)='23514','unknown payment status rejected');
set role service_role; select set_config('request.jwt.claim.sub','',false);
select public.t_assert((public.start_registration('event','a1000000-0000-0000-0000-000000000001','Old Path','old@forms.test','0','','','',200000,'LR-FMREF000000050'))->>'result'='started','the original start_registration still works (so a code rollback is safe)');
reset role;

\echo ALL STAGE 2 DATABASE TESTS PASSED
