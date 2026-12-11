'use strict';
/*
 * End-to-end check of the REAL website files + REAL /api code in a headless browser.
 * Supabase and Paystack are simulated (no internet needed). Run:
 *   NODE_PATH=/opt/npm-tools/node_modules node tests/e2e.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const SHOTS = process.env.SHOTS || '/tmp/shots';
fs.mkdirSync(SHOTS, { recursive: true });

process.env.SUPABASE_URL = 'https://fake.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_fake';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_fake_secret';
process.env.SITE_URL = 'http://localhost:4173';

/* ---------- simulated back-end state ---------- */
const EVENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const state = {
  admin_users: [{ user_id: 'u-gift', role: 'super_admin', scope_all: false, email: 'gift@example.com', full_name: 'Gift' }],
  admin_scopes: [],
  events: [{ id: EVENT_ID, title: 'Leadership Room Campus Tour 2027 — Ago-Iwoye Edition', slug: 'campus-tour-ago-iwoye', event_date: null, venue: 'Olabisi Onabanjo University, Ago-Iwoye', description: '', flyer_url: null, registration_type: 'built_in', registration_open: true, status: 'published', min_amount_ngn: 1500, theme: 'The Weight of Influence', registration_prefix: 'LRCT', created_at: '2026-01-01T00:00:00Z' }],
  editions: [], announcements: [], registrations: [], tx: [], counter: 0, paystackPaid: new Set(), webhookLog: []
};

function fakeSupabaseAndPaystack() {
  global.fetch = async (url, opts = {}) => {
    url = String(url);
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    const reply = (status, json) => ({ ok: status < 300, status, text: async () => JSON.stringify(json) });
    const CONF = ['paid', 'free', 'complimentary'];
    const withTicket = (r) => { if (r && CONF.includes(r.payment_status) && !r.ticket_code) r.ticket_code = require('crypto').randomBytes(16).toString('hex'); return r; };
    if (url.startsWith('https://fake.supabase.co/rest/v1/payment_transactions?')) { const ref = decodeURIComponent(/reference=eq\.([^&]+)/.exec(url)[1]); const t = state.tx.find((x) => x.reference === ref); return reply(200, t ? [{ registration_id: t.reg.id }] : []); }
    if (url.startsWith('https://fake.supabase.co/rest/v1/registrations?id=eq.')) { const id = /id=eq\.([^&]+)/.exec(url)[1]; const r = withTicket(state.registrations.find((x) => x.id === id)); return reply(200, r ? [{ ticket_code: r.ticket_code || null, email_status: r.email_status || null }] : []); }
    if (url.startsWith('https://fake.supabase.co/rest/v1/registrations?ticket_code=eq.')) { const code = /ticket_code=eq\.([^&]+)/.exec(url)[1]; const r = state.registrations.find((x) => withTicket(x) && x.ticket_code === code && CONF.includes(x.payment_status)); return reply(200, r ? [{ registration_number: r.registration_number, full_name: r.full_name, payment_status: r.payment_status, event_id: r.event_id || null, edition_id: r.edition_id || null }] : []); }
    if (url.endsWith('/rpc/claim_ticket_email')) return reply(200, null);
    if (url.endsWith('/rpc/record_ticket_email')) return reply(200, null);
    if (url.startsWith('https://fake.supabase.co/rest/v1/events?')) return reply(200, state.events.filter((e) => url.includes(e.id)));
    if (url.endsWith('/rpc/begin_registration')) {
      const email = body.p_email.toLowerCase();
      let reg = state.registrations.find((r) => r.email.toLowerCase() === email && (r.event_id || r.edition_id) === body.p_item_id);
      if (reg && ['paid', 'free', 'complimentary'].includes(reg.payment_status)) return reply(200, { result: 'already_registered', registration_number: reg.registration_number, status: reg.payment_status });
      if (!reg) {
        state.counter++;
        reg = { id: 'reg-' + state.counter, event_id: body.p_item_type === 'event' ? body.p_item_id : null, edition_id: body.p_item_type === 'edition' ? body.p_item_id : null, full_name: body.p_full_name, email: body.p_email, phone: body.p_phone, institution: body.p_institution, department: body.p_department, reason: body.p_reason, registration_number: 'LRCT-' + String(state.counter).padStart(3, '0'), created_at: new Date().toISOString() };
        state.registrations.unshift(reg);
      }
      reg.answers = body.p_answers; reg.phone = body.p_phone; reg.institution = body.p_institution;
      if (body.p_amount_kobo === 0 && body.p_reference === null) { Object.assign(reg, { payment_status: 'free', payment_reference: null, amount_kobo: 0 }); return reply(200, { result: 'confirmed', registration_id: reg.id, registration_number: reg.registration_number, status: 'free' }); }
      Object.assign(reg, { payment_status: 'pending', payment_reference: body.p_reference, amount_kobo: body.p_amount_kobo });
      state.tx.push({ reference: body.p_reference, reg });
      return reply(200, { result: 'started', registration_id: reg.id, registration_number: reg.registration_number, reference: body.p_reference });
    }
    if (url.endsWith('/rpc/record_payment_result')) {
      const t = state.tx.find((x) => x.reference === body.p_reference);
      if (!t) return reply(200, { result: 'unknown_reference' });
      if (body.p_status === 'success') {
        Object.assign(t.reg, { payment_status: 'paid', amount_paid_kobo: body.p_amount_kobo, paid_at: new Date().toISOString(), paystack_transaction_id: body.p_paystack_id, payment_channel: body.p_channel });
      }
      return reply(200, { result: body.p_status === 'success' ? 'paid' : 'pending', transaction_status: t.reg.payment_status === 'paid' ? 'paid' : 'pending', amount_kobo: t.reg.amount_kobo, registration_number: t.reg.registration_number, full_name: t.reg.full_name, item_type: t.reg.event_id ? 'event' : 'edition', item_id: t.reg.event_id || t.reg.edition_id });
    }
    if (url === 'https://api.paystack.co/transaction/initialize') return reply(200, { status: true, data: { authorization_url: 'http://localhost:4173/__fake-paystack?reference=' + body.reference, access_code: 'x', reference: body.reference } });
    if (url.startsWith('https://api.paystack.co/transaction/verify/')) {
      const ref = decodeURIComponent(url.split('/verify/')[1]);
      const t = state.tx.find((x) => x.reference === ref);
      if (!t) return reply(404, { status: false });
      const success = state.paystackPaid.has(ref);
      return reply(200, { status: true, data: { id: 777000 + state.tx.indexOf(t), status: success ? 'success' : 'abandoned', reference: ref, amount: t.reg.amount_kobo, currency: 'NGN', channel: 'card', paid_at: new Date().toISOString() } });
    }
    throw new Error('Unexpected server-side fetch: ' + url);
  };
}
const realFetch = global.fetch;
fakeSupabaseAndPaystack();

const handlers = {
  '/api/register': require('../api/register.js'),
  '/api/verify-payment': require('../api/verify-payment.js'),
  '/api/paystack-webhook': require('../api/paystack-webhook.js'),
  '/api/ticket': require('../api/ticket.js'),
  '/api/ticket-qr': require('../api/ticket-qr.js'),
  '/api/find-ticket': require('../api/find-ticket.js')
};
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.jpg': 'image/jpeg', '.css': 'text/css' };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost:4173');
  // minimal Vercel-style helpers
  req.query = Object.fromEntries(u.searchParams);
  if (u.pathname === '/__store') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(state)); }
  if (u.pathname.startsWith('/__table/')) { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify(state[u.pathname.split('/')[2]] || [])); }
  if (u.pathname === '/__fake-paystack') { state.paystackPaid.add(u.searchParams.get('reference')); res.writeHead(302, { Location: '/payment-complete.html?trxref=' + u.searchParams.get('reference') + '&reference=' + u.searchParams.get('reference') }); return res.end(); }
  if (u.pathname === '/__send-webhook') {
    const ref = u.searchParams.get('reference'); state.paystackPaid.add(ref);
    const raw = JSON.stringify({ event: 'charge.success', data: { id: 1, reference: ref } });
    const sig = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
    const fakeReq = require('stream').Readable.from([Buffer.from(raw)]); fakeReq.method = 'POST'; fakeReq.headers = { host: 'localhost:4173', 'x-paystack-signature': sig };
    const out = { headers: {}, setHeader() {}, end(b) { res.setHeader('Content-Type', 'application/json'); res.end(b); } };
    return handlers['/api/paystack-webhook'](fakeReq, out);
  }
  if (handlers[u.pathname]) {
    if (u.pathname !== '/api/paystack-webhook' && req.method === 'POST') {
      const chunks = []; for await (const c of req) chunks.push(c);
      try { req.body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch (_) { req.body = undefined; }
    }
    const wrapped = { statusCode: 200, setHeader: (k, v) => res.setHeader(k, v), end: (b) => { res.statusCode = wrapped.statusCode; res.end(b); } };
    return handlers[u.pathname](req, wrapped);
  }
  if (u.pathname === '/supabase-config.js') { res.setHeader('Content-Type', 'text/javascript'); return res.end("window.LEADERSHIP_SUPABASE_URL='https://fake.supabase.co';window.LEADERSHIP_SUPABASE_PUBLISHABLE_KEY='sb_publishable_fake';"); }
  let p = u.pathname.endsWith('/') ? u.pathname + 'index.html' : u.pathname;
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.statusCode = 404; return res.end('not found'); }
  res.setHeader('Content-Type', MIME[path.extname(file)] || 'application/octet-stream');
  res.end(fs.readFileSync(file));
});

/* Browser-side stand-in for supabase-js: reads the same simulated tables. */
const SUPABASE_STUB = `
window.supabase={createClient:function(){
  function q(table){const f={filters:[],order:null,count:false,rng:null};
    const b={select(c,o){f.count=!!(o&&o.count);return b},eq(k,v){f.filters.push([k,v]);return b},order(){return b},limit(){return b},maybeSingle(){f.one=true;return b},range(a,z){f.rng=[a,z];return b},
      then(res,rej){return fetch('/__table/'+table).then(r=>r.json()).then(rows=>{rows=rows.filter(r=>f.filters.every(([k,v])=>r[k]===v));const total=rows.length;if(f.rng)rows=rows.slice(f.rng[0],f.rng[1]+1);return f.one?{data:rows[0]||null,error:null}:{data:rows,error:null,count:total}}).then(res,rej)}};
    return b}
  return {from:q,rpc:async()=>({data:true,error:null}),
    auth:{getSession:async()=>({data:{session:{user:{id:'u-gift',email:'gift@example.com'}}}}),onAuthStateChange(){},signOut:async()=>({}),signInWithPassword:async()=>({data:{user:{id:'u-gift',email:'gift@example.com'}},error:null})},
    storage:{from:()=>({list:async()=>({data:[],error:null}),getPublicUrl:()=>({data:{publicUrl:''}})})}}}};`;

let failures = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) failures++; };

(async () => {
  await new Promise((r) => server.listen(4173, r));
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const newPage = async (viewport) => {
    const ctx = await browser.newContext({ viewport });
    await ctx.route('**/vendor/supabase-js-*.js', (r) => r.fulfill({ contentType: 'text/javascript', body: SUPABASE_STUB }));
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    const page = await ctx.newPage(); page.errors = [];
    page.on('pageerror', (e) => page.errors.push(e.message));
    return page;
  };

  /* ---------- 1. Public homepage ---------- */
  let page = await newPage({ width: 1280, height: 900 });
  await page.goto('http://localhost:4173/');
  await page.waitForSelector('#campusRegisterBtn');
  ok(true, 'Homepage: "Register & pay" button appears in Campus Tour section when registration is open');
  ok((await page.locator('#campus .campus-copy p').innerText()).includes('will take leadership conversations into university communities'), 'Homepage: approved Campus Tour paragraph is preserved (empty DB description does not overwrite it)');
  ok((await page.locator('#campus .campus-copy a.button', { hasText: 'Express interest' }).count()) === 1, 'Homepage: original "Express interest" mailto button is still there');
  ok((await page.locator('#founder img').getAttribute('src')) === 'assets/gift-bello-founder.jpg', 'Homepage: founder photo untouched');
  await page.locator('#campus').scrollIntoViewIfNeeded(); await page.waitForTimeout(900);
  await page.screenshot({ path: SHOTS + '/01-campus-section.png' });

  /* old WhatsApp interest form still works and is not hijacked */
  const popupPromise = page.waitForEvent('popup', { timeout: 3000 }).catch(() => null);
  await page.locator('.register-interest').click();
  ok(await page.locator('#registerModal.open').count() === 1, 'Homepage: original "Register interest" modal still opens');
  ok((await page.locator('#interestForm').innerText()).includes('Continue to WhatsApp'), 'Homepage: original interest form still says "Continue to WhatsApp"');
  await page.keyboard.press('Escape'); await page.locator('#closeRegister').click();
  await popupPromise;

  /* ---------- 2. Registration modal ---------- */
  await page.locator('#campusRegisterBtn').click();
  await page.waitForSelector('#payRegisterModal.open');
  const details = await page.locator('#payRegDetails').innerText();
  ok(details.includes('Ago-Iwoye') && details.includes('Olabisi Onabanjo University') && details.includes('The Weight of Influence') && details.includes('Date to be announced'), 'Modal: shows event title, venue, theme and date placeholder from the database');
  ok((await page.locator('#payRegAmountLabel').innerText()).includes('minimum ₦1,500'), 'Modal: shows the ₦1,500 minimum');
  ok(await page.locator('#payRegForm input[name=amount_ngn]').inputValue() === '1500', 'Modal: amount defaults to ₦1,500');
  ok(!(await page.locator('#payRegProgLabel').isVisible()), 'Modal: programme dropdown hidden when only one programme is open');
  await page.screenshot({ path: SHOTS + '/02-registration-modal.png' });

  // below-minimum amount is blocked by the browser
  await page.fill('#payRegForm input[name=full_name]', 'Ada Obi'); await page.fill('#payRegForm input[name=email]', 'ada@example.com'); await page.fill('#payRegForm input[name=phone]', '+2349167149012');
  await page.fill('#payRegForm input[name=amount_ngn]', '1000');
  const invalid = await page.locator('#payRegForm').evaluate((f) => !f.checkValidity());
  ok(invalid, 'Modal: an amount below ₦1,500 is rejected by the form');

  // pay more than the minimum, complete via simulated Paystack
  await page.fill('#payRegForm input[name=amount_ngn]', '2500');
  await Promise.all([page.waitForURL(/payment-complete\.html/, { waitUntil: 'commit' }), page.locator('#payRegSubmit').click()]);
  await page.waitForSelector('#paid:not(.hidden)', { timeout: 8000 });
  const regNo = await page.locator('#regNo').innerText();
  ok(regNo === 'LRCT-001', 'Return page: shows registration number LRCT-001 (got ' + regNo + ')');
  ok((await page.locator('#fAmount').innerText()) === '₦2,500', 'Return page: shows ₦2,500 amount paid');
  ok((await page.locator('#fProg').innerText()).includes('Ago-Iwoye'), 'Return page: shows programme name');
  await page.screenshot({ path: SHOTS + '/03-payment-confirmed.png' });
  ok(state.registrations[0].payment_status === 'paid' && state.registrations[0].amount_paid_kobo === 250000, 'Back-end: registration marked paid with ₦2,500 recorded');

  // second person; leave unpaid -> pending page
  page = await newPage({ width: 390, height: 800 });
  await page.goto('http://localhost:4173/');
  await page.waitForSelector('#campusRegisterBtn');
  await page.locator('#campusRegisterBtn').click();
  await page.fill('#payRegForm input[name=full_name]', 'Tunde Bello'); await page.fill('#payRegForm input[name=email]', 'tunde@example.com'); await page.fill('#payRegForm input[name=phone]', '08012345678'); await page.fill('#payRegForm input[name=institution]', 'OOU');
  await page.screenshot({ path: SHOTS + '/04-modal-mobile.png' });
  // intercept the redirect to Paystack to simulate the customer closing the window
  await page.route('**/__fake-paystack**', (r) => r.fulfill({ status: 302, headers: { Location: '/payment-complete.html?reference=' + new URL(r.request().url()).searchParams.get('reference') } }));
  await Promise.all([page.waitForURL(/payment-complete\.html/, { waitUntil: 'commit' }), page.locator('#payRegSubmit').click()]);
  await page.waitForSelector('#pending:not(.hidden)', { timeout: 8000 });
  ok((await page.locator('#pendingNo').innerText()).includes('LRCT-002'), 'Return page: unpaid attendee sees pending + their number LRCT-002');
  await page.screenshot({ path: SHOTS + '/05-pending-mobile.png' });

  // already-paid person tries again
  await page.goto('http://localhost:4173/'); await page.waitForSelector('#campusRegisterBtn'); await page.locator('#campusRegisterBtn').click();
  await page.fill('#payRegForm input[name=full_name]', 'Ada Obi'); await page.fill('#payRegForm input[name=email]', 'ADA@example.com'); await page.fill('#payRegForm input[name=phone]', '+2349167149012');
  await page.locator('#payRegSubmit').click();
  await page.waitForFunction(() => document.getElementById('payRegNote').textContent.includes('LRCT-001'));
  ok(true, 'Modal: already-paid attendee is told their number and cannot pay twice');

  // bad return page
  await page.goto('http://localhost:4173/payment-complete.html');
  ok(await page.locator('#problem:not(.hidden)').count() === 1, 'Return page: shows a helpful message when opened without a payment reference');

  // webhook marks the pending one paid with no browser involved
  const wh = await (await realFetch('http://localhost:4173/__send-webhook?reference=' + state.registrations.find((r) => r.registration_number === 'LRCT-002').payment_reference)).json();
  ok(wh.ok && wh.result === 'paid' && state.registrations.find((r) => r.registration_number === 'LRCT-002').payment_status === 'paid', 'Webhook: signed charge.success marks LRCT-002 paid automatically');
  // unsigned webhook
  const bad = await realFetch('http://localhost:4173/api/paystack-webhook', { method: 'POST', body: '{}' });
  ok(bad.status === 401, 'Webhook: unsigned request over HTTP is rejected (401)');


  /* ---------- 2b. Stage 2: programmes with their own pricing mode, form, deadline ---------- */
  const FREE_ID = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee', FIXED_ID = 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee', PAST_ID = 'dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee', OFF_ID = 'eeeeeeee-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const base = { event_date: null, venue: '', theme: '', description: '', flyer_url: null, registration_type: 'built_in', registration_open: true, status: 'published', registration_url: null, registration_prefix: 'LRCT' };
  state.events.push(
    Object.assign({}, base, { id: FREE_ID, title: 'Free Webinar', slug: 'free-webinar', pricing_mode: 'free', min_amount_ngn: null, form_config: { builtin: { phone: { show: true, required: false }, institution: { show: false }, department: { show: false } },
      fields: [{ key: 'year', label: '<b>Year</b> of study<img src=x onerror="window.__xss=1">', type: 'select', required: true, options: ['100L', '200L<script>window.__xss=2</script>'] }, { key: 'consent', label: 'I agree to be photographed', type: 'checkbox', required: true }, { key: 'diet', label: 'Dietary needs', type: 'text' }] } }),
    Object.assign({}, base, { id: FIXED_ID, title: 'Fixed Price Workshop', slug: 'fixed-workshop', pricing_mode: 'fixed', min_amount_ngn: 5000, form_config: {} }),
    Object.assign({}, base, { id: PAST_ID, title: 'Past Deadline Event', slug: 'past-deadline', pricing_mode: 'minimum', min_amount_ngn: 1500, registration_deadline: new Date(Date.now() - 86400000).toISOString() }),
    Object.assign({}, base, { id: OFF_ID, title: 'Switched Off Event', slug: 'switched-off', registration_open: false }));
  page = await newPage({ width: 1280, height: 900 });
  await page.goto('http://localhost:4173/'); await page.waitForSelector('#campusRegisterBtn');
  await page.evaluate((id) => window.openRegistration('event', id), FREE_ID); await page.waitForSelector('#payRegisterModal.open');
  const opts = await page.locator('#payRegForm select[name=programme] option').allInnerTexts();
  ok(opts.includes('Free Webinar') && opts.includes('Fixed Price Workshop') && !opts.includes('Past Deadline Event') && !opts.includes('Switched Off Event'), 'Stage 2: programmes past their deadline or switched off are not offered (' + opts.join(' | ') + ')');
  ok(await page.locator('#payRegForm select[name=programme]').inputValue() === 'event:' + FREE_ID, 'Stage 2: the chosen programme is preselected');
  const f = page.locator('#payRegForm');
  ok(await f.locator('[name=institution]').count() === 0 && await f.locator('[name=department]').count() === 0, 'Stage 2: hidden standard fields are not shown');
  ok((await f.locator('label', { has: page.locator('[name=phone]') }).innerText()).includes('(optional)'), 'Stage 2: an optional phone field says so');
  ok(!(await page.locator('#payRegAmountLabel').isVisible()), 'Stage 2: free programme shows no amount box');
  ok((await page.locator('#payRegSubmit').innerText()) === 'Complete registration' && (await page.locator('#payRegNote').innerText()).includes('free'), 'Stage 2: free programme button says "Complete registration" and explains no payment is needed');
  ok(await page.evaluate(() => window.__xss === undefined) && await f.locator('b, img, script').count() === 0, 'Stage 2: a malicious question label or option is shown as plain text and runs nothing');
  ok((await f.locator('[name=a_year] option').allInnerTexts()).includes('200L<script>window.__xss=2</script>'), 'Stage 2: the dropdown lists the choices literally');
  ok(await f.evaluate((el) => !el.checkValidity()), 'Stage 2: required custom questions block submission in the browser');
  await page.fill('#payRegForm input[name=full_name]', 'Free Fred'); await page.fill('#payRegForm input[name=email]', 'fred@example.com');
  await page.selectOption('#payRegForm select[name=programme]', 'event:' + FIXED_ID); await page.selectOption('#payRegForm select[name=programme]', 'event:' + FREE_ID);
  ok(await f.locator('[name=full_name]').inputValue() === 'Free Fred', 'Stage 2: typed name and email survive switching programme');
  await f.locator('[name=a_year]').selectOption('200L<script>window.__xss=2</script>'); await f.locator('[name=a_diet]').fill('Vegetarian');
  ok(await f.evaluate((el) => !el.checkValidity()), 'Stage 2: an unticked required checkbox still blocks submission');
  await f.locator('[name=a_consent]').check(); const txBefore = state.tx.length;
  await page.locator('#payRegSubmit').click(); await page.waitForSelector('#payRegDone', { state: 'visible', timeout: 8000 });
  const done = await page.locator('#payRegDoneText').innerText(); const fred = state.registrations.find((r) => r.email === 'fred@example.com');
  ok(done.includes(fred.registration_number) && done.includes('Free Webinar'), 'Stage 2: free registration shows "You are registered" with the registration number (' + fred.registration_number + ')');
  ok(fred.payment_status === 'free' && fred.amount_kobo === 0 && state.tx.length === txBefore, 'Stage 2: free registration is confirmed with no payment attempt');
  ok(fred.answers.year === '200L<script>window.__xss=2</script>' && fred.answers.consent === true && fred.answers.diet === 'Vegetarian', 'Stage 2: custom answers were saved with the registration');

  /* Stage 3: the free-registration confirmation offers the ticket */
  const tkBtn = page.locator('#payRegTicket');
  ok(await tkBtn.isVisible() && /\/ticket\.html\?t=[0-9a-f]{32}$/.test(await tkBtn.getAttribute('href')), 'Stage 3: the free-registration confirmation shows a "View my ticket" button');
  ok((await page.locator('#payRegDoneText').innerText()).includes('QR code') && !(await page.locator('#payRegDoneText').innerText()).includes('emailed'), 'Stage 3: and does not claim an email was sent when none was');
  const ticketHref = await tkBtn.getAttribute('href'); const tp = await page.context().newPage(); await tp.setViewportSize({ width: 390, height: 844 });
  await tp.goto(ticketHref); await tp.waitForSelector('#ticket:not(.hidden)', { timeout: 8000 });
  ok((await tp.locator('#regNo').innerText()) === fred.registration_number && (await tp.locator('#fName').innerText()) === 'Free Fred' && (await tp.locator('#fProg').innerText()) === 'Free Webinar' && (await tp.locator('#fStatus').innerText()) === 'Free', 'Stage 3: the ticket page shows the registration number, name, programme and status');
  await tp.waitForFunction(() => { const i = document.getElementById('qr'); return i.complete && i.naturalWidth > 0; });
  const png = await (await tp.request.get(new URL('/api/ticket-qr?t=' + fred.ticket_code, ticketHref).href)).body();
  const { PNG } = require('pngjs'); const jsQR = require('jsqr'); const dec = PNG.sync.read(png); const q = jsQR(new Uint8ClampedArray(dec.data), dec.width, dec.height);
  ok(q && q.data === ticketHref, 'Stage 3: the QR code on the ticket decodes to the ticket link (' + (q && q.data) + ')');
  ok(await tp.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'Stage 3: the ticket page fits a phone screen');
  ok((await tp.getAttribute('#dl', 'href')).endsWith('&download=1') && !(await tp.locator('#ticket').innerText()).includes('fred@example.com'), 'Stage 3: a download link exists and the page never shows the email address');
  await tp.screenshot({ path: SHOTS + '/07-ticket-mobile.png', fullPage: true });
  await tp.goto('http://localhost:4173/ticket.html?t=' + '0'.repeat(32)); await tp.waitForSelector('#findBox:not(.hidden)');
  ok((await tp.locator('#findTitle').innerText()).toLowerCase().includes('could not find'), 'Stage 3: an unknown ticket link says so and offers "find my ticket"');
  await tp.goto('http://localhost:4173/ticket.html'); await tp.waitForSelector('#findBox:not(.hidden)');
  await tp.fill('#findForm [name=email]', 'fred@example.com'); await tp.fill('#findForm [name=registration_number]', fred.registration_number); await tp.click('#findBtn');
  await tp.waitForFunction(() => /not available|contact the team/i.test(document.getElementById('findMsg').textContent));
  ok((await tp.locator('#findMsg').innerText()).includes('elevatesummit001@gmail.com') && (await tp.locator('#findMsg').getAttribute('class')).includes('err'), 'Stage 3: when email is not set up, "find my ticket" says so and gives the team contact');
  await tp.route('**/api/find-ticket', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, message: 'If those details match a confirmed registration, we have emailed the ticket to that address. Please check your inbox and spam folder.' }) }));
  await tp.click('#findBtn'); await tp.waitForFunction(() => /we have emailed the ticket/.test(document.getElementById('findMsg').textContent));
  ok((await tp.locator('#findMsg').getAttribute('class')).includes('good'), 'Stage 3: the "find my ticket" success message is shown in a success style');
  await tp.close();
  await page.screenshot({ path: SHOTS + '/06-free-registered.png' });
  await page.evaluate((id) => window.openRegistration('event', id), FREE_ID);
  await page.fill('#payRegForm input[name=full_name]', 'Free Fred'); await page.fill('#payRegForm input[name=email]', 'FRED@example.com'); await page.locator('#payRegForm [name=a_year]').selectOption('100L'); await page.locator('#payRegForm [name=a_consent]').check();
  await page.locator('#payRegSubmit').click(); await page.waitForFunction(() => document.getElementById('payRegNote').textContent.includes('already registered'));
  ok(true, 'Stage 2: registering the same email twice is refused with their number');

  await page.evaluate((id) => window.openRegistration('event', id), FIXED_ID);
  ok(!(await page.locator('#payRegAmountLabel').isVisible()) && (await page.locator('#payRegFixed').innerText()).includes('₦5,000'), 'Stage 2: fixed-price programme shows the fee and no amount box');
  ok(!(await page.locator('#payRegForm input[name=amount_ngn]').evaluate((e) => e.required)), 'Stage 2: the hidden amount box can no longer block the form');
  await page.fill('#payRegForm input[name=full_name]', 'Fixed Fola'); await page.fill('#payRegForm input[name=email]', 'fola@example.com'); await page.fill('#payRegForm input[name=phone]', '08012345678');
  await Promise.all([page.waitForURL(/payment-complete\.html/, { waitUntil: 'commit' }), page.locator('#payRegSubmit').click()]); await page.waitForSelector('#pending:not(.hidden), #paid:not(.hidden)', { timeout: 8000 });

  await page.waitForSelector('#paid:not(.hidden)', { timeout: 15000 });
  const tb = page.locator('#ticketBtn'); ok(await tb.isVisible(), 'Stage 3: the "payment confirmed" page shows a "View my ticket" button');
  ok((await page.locator('#paidNote').innerText()).includes('QR code') && !(await page.locator('#paidNote').innerText()).includes('emailed'), 'Stage 3: and says to save the ticket (no false claim of an email)');
  await Promise.all([page.waitForURL(/ticket\.html\?t=/, { waitUntil: 'commit' }), tb.click()]); await page.waitForSelector('#ticket:not(.hidden)');
  ok((await page.locator('#fStatus').innerText()) === 'Paid' && (await page.locator('#fProg').innerText()) === 'Fixed Price Workshop', 'Stage 3: a paid ticket opens from the payment page and shows Paid');
  ok(state.registrations.find((r) => r.email === 'fola@example.com').amount_kobo === 500000, 'Stage 2: fixed price charged by the server as ₦5,000 although the browser sent no amount');
  state.events.splice(state.events.findIndex((e) => e.id === FREE_ID), 4);   // back to the original single Campus Tour for the admin checks below

  /* ---------- 3. Admin dashboard ---------- */
  state.registrations.push({ id: 'legacy-1', event_id: null, edition_id: null, full_name: 'Legacy Person', email: 'old@example.com', phone: '0800', institution: '', department: '', reason: '', created_at: '2026-02-01T00:00:00Z' });
  page = await newPage({ width: 1280, height: 900 });
  await page.goto('http://localhost:4173/admin/');
  await page.waitForSelector('#app:not(.hidden)');
  await page.locator('[data-view=registrations]').click();
  await page.waitForSelector('#regBody tr');
  const rowsText = await page.locator('#regBody').innerText();
  ok(rowsText.includes('LRCT-001') && rowsText.includes('LRCT-002') && rowsText.includes('Ada Obi') && rowsText.includes('Tunde Bello'), 'Admin: shows registration IDs and attendees');
  ok(rowsText.includes('₦2,500'), 'Admin: shows payment amount');
  ok((await page.locator('#regBody .status.yes').count()) === 4, 'Admin: the three paid registrations and the free one are flagged as confirmed (green)');
  ok((await page.locator('#regBody .status.yes', { hasText: /^Paid$/ }).count()) === 3 && (await page.locator('#regBody .status.yes', { hasText: 'Free (confirmed)' }).count()) === 1, 'Admin: statuses read Paid x3 and Free (confirmed) x1');
  ok(rowsText.includes('No payment'), 'Admin: older registrations without payment data are still listed');
  await page.screenshot({ path: SHOTS + '/06-admin-registrations.png' });
  await page.fill('#regSearch', 'tunde');
  ok((await page.locator('#regBody tr[id^=det-]').count()) === 1, 'Admin: search narrows to one attendee');
  await page.fill('#regSearch', 'LRCT-001');
  ok((await page.locator('#regBody tr[id^=det-]').count()) === 1 && (await page.locator('#regBody').innerText()).includes('Ada Obi'), 'Admin: search by registration ID works');
  await page.fill('#regSearch', ''); await page.selectOption('#regStatus', 'none');
  ok((await page.locator('#regBody tr[id^=det-]').count()) === 1, 'Admin: status filter "No payment record" works');
  await page.selectOption('#regStatus', 'paid');
  ok((await page.locator('#regBody tr[id^=det-]').count()) === 3, 'Admin: status filter "Paid" works (3 paid)');
  await page.selectOption('#regStatus', 'free');
  ok((await page.locator('#regBody tr[id^=det-]').count()) === 1, 'Admin: status filter "Free (confirmed)" works');
  await page.selectOption('#regStatus', 'paid');
  await page.locator('[data-detail]').first().click();
  ok((await page.locator('#regBody tr:not(.hidden) dl').count()) >= 1, 'Admin: Details row expands');
  await page.screenshot({ path: SHOTS + '/07-admin-details.png' });
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#exportCsv').click()]);
  const csv = fs.readFileSync(await download.path(), 'utf8');
  ok(csv.includes('registration_number') && csv.includes('LRCT-001') && !csv.includes('LRCT-999') && !csv.includes('Legacy Person'), 'Admin: CSV export contains the filtered (Paid) records only');
  state.registrations.push({ id: 'evil', full_name: '=HYPERLINK("http://x")', email: 'e@e.com', created_at: '2026-03-01T00:00:00Z' });
  await page.locator('[data-view=registrations]').click(); await page.waitForSelector('#regBody tr');
  const [d2] = await Promise.all([page.waitForEvent('download'), page.locator('#exportCsv').click()]);
  ok(fs.readFileSync(await d2.path(), 'utf8').includes(`"'=HYPERLINK`), 'Admin: CSV neutralises spreadsheet formulas');
  // Verify button on a pending registration
  state.registrations.unshift({ id: 'p9', event_id: EVENT_ID, edition_id: null, full_name: 'Pending Pat', email: 'pat@example.com', phone: '1', registration_number: 'LRCT-009', payment_status: 'pending', payment_reference: 'LR-PPPPPPPPPPPPPPPP', amount_kobo: 150000, created_at: '2026-03-02T00:00:00Z' });
  state.tx.push({ reference: 'LR-PPPPPPPPPPPPPPPP', reg: state.registrations[0] }); state.paystackPaid.add('LR-PPPPPPPPPPPPPPPP');
  await page.locator('[data-view=registrations]').click(); await page.waitForSelector('#regBody tr');
  await page.locator('[data-verify]').first().click();
  await page.waitForFunction(() => document.getElementById('regMsg') && document.getElementById('regMsg').textContent.includes('payment confirmed'));
  ok(state.registrations.find((r) => r.id === 'p9').payment_status === 'paid', 'Admin: "Verify" button confirms a pending payment with Paystack');
  await page.locator('[data-view=events]').click(); await page.waitForSelector('#itemForm');
  const labels = await page.locator('#itemForm').innerText();
  ok(labels.includes('Registration ID prefix') && labels.includes('Amount (₦)') && labels.includes('How attendees pay') && labels.includes('Maximum attendees') && labels.includes('Theme'), 'Admin: events form has the new Theme / prefix / minimum payment fields');
  await page.screenshot({ path: SHOTS + '/08-admin-events-form.png' });

  const pageErrors = page.errors;
  ok(pageErrors.length === 0, 'No JavaScript errors in admin (' + pageErrors.join('; ') + ')');

  await browser.close(); server.close();
  console.log(failures ? '\n' + failures + ' CHECK(S) FAILED' : '\nALL END-TO-END CHECKS PASSED');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
