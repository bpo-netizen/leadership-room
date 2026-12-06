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
  events: [{ id: EVENT_ID, title: 'Leadership Room Campus Tour 2027 — Ago-Iwoye Edition', slug: 'campus-tour-ago-iwoye', event_date: null, venue: 'Olabisi Onabanjo University, Ago-Iwoye', description: '', flyer_url: null, registration_type: 'built_in', registration_open: true, status: 'published', min_amount_ngn: 1500, theme: 'The Weight of Influence', registration_prefix: 'LRCT', created_at: '2026-01-01T00:00:00Z' }],
  editions: [], announcements: [], registrations: [], tx: [], counter: 0, paystackPaid: new Set(), webhookLog: []
};

function fakeSupabaseAndPaystack() {
  global.fetch = async (url, opts = {}) => {
    url = String(url);
    const body = opts.body ? JSON.parse(opts.body) : undefined;
    const reply = (status, json) => ({ ok: status < 300, status, text: async () => JSON.stringify(json) });
    if (url.startsWith('https://fake.supabase.co/rest/v1/events?')) return reply(200, state.events.filter((e) => url.includes(e.id)));
    if (url.endsWith('/rpc/start_registration')) {
      const email = body.p_email.toLowerCase();
      let reg = state.registrations.find((r) => r.email.toLowerCase() === email && (r.event_id || r.edition_id) === body.p_item_id);
      if (reg && reg.payment_status === 'paid') return reply(200, { result: 'already_paid', registration_number: reg.registration_number });
      if (!reg) {
        state.counter++;
        reg = { id: 'reg-' + state.counter, event_id: body.p_item_type === 'event' ? body.p_item_id : null, edition_id: body.p_item_type === 'edition' ? body.p_item_id : null, full_name: body.p_full_name, email: body.p_email, phone: body.p_phone, institution: body.p_institution, department: body.p_department, reason: body.p_reason, registration_number: 'LRCT-' + String(state.counter).padStart(3, '0'), created_at: new Date().toISOString() };
        state.registrations.unshift(reg);
      }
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
  '/api/paystack-webhook': require('../api/paystack-webhook.js')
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
    const b={select(c,o){f.count=!!(o&&o.count);return b},eq(k,v){f.filters.push([k,v]);return b},order(){return b},limit(){return b},range(a,z){f.rng=[a,z];return b},
      then(res,rej){return fetch('/__table/'+table).then(r=>r.json()).then(rows=>{rows=rows.filter(r=>f.filters.every(([k,v])=>r[k]===v));const total=rows.length;if(f.rng)rows=rows.slice(f.rng[0],f.rng[1]+1);return {data:rows,error:null,count:total}}).then(res,rej)}};
    return b}
  return {from:q,rpc:async()=>({data:true,error:null}),
    auth:{getSession:async()=>({data:{session:{user:{email:'gift@example.com'}}}}),onAuthStateChange(){},signOut:async()=>({}),signInWithPassword:async()=>({data:{user:{email:'gift@example.com'}},error:null})},
    storage:{from:()=>({list:async()=>({data:[],error:null}),getPublicUrl:()=>({data:{publicUrl:''}})})}}}};`;

let failures = 0;
const ok = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) failures++; };

(async () => {
  await new Promise((r) => server.listen(4173, r));
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const newPage = async (viewport) => {
    const ctx = await browser.newContext({ viewport });
    await ctx.route('https://cdn.jsdelivr.net/**', (r) => r.fulfill({ contentType: 'text/javascript', body: SUPABASE_STUB }));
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
  await Promise.all([page.waitForURL(/payment-complete\.html/), page.locator('#payRegSubmit').click()]);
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
  await Promise.all([page.waitForURL(/payment-complete\.html/), page.locator('#payRegSubmit').click()]);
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
  ok((await page.locator('#regBody .status.yes').count()) === 2, 'Admin: both paid registrations flagged Paid');
  ok(rowsText.includes('No payment'), 'Admin: older registrations without payment data are still listed');
  await page.screenshot({ path: SHOTS + '/06-admin-registrations.png' });
  await page.fill('#regSearch', 'tunde');
  ok((await page.locator('#regBody tr[id^=det-]').count()) === 1, 'Admin: search narrows to one attendee');
  await page.fill('#regSearch', 'LRCT-001');
  ok((await page.locator('#regBody tr[id^=det-]').count()) === 1 && (await page.locator('#regBody').innerText()).includes('Ada Obi'), 'Admin: search by registration ID works');
  await page.fill('#regSearch', ''); await page.selectOption('#regStatus', 'none');
  ok((await page.locator('#regBody tr[id^=det-]').count()) === 1, 'Admin: status filter "No payment record" works');
  await page.selectOption('#regStatus', 'paid');
  ok((await page.locator('#regBody tr[id^=det-]').count()) === 2, 'Admin: status filter "Paid" works');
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
  ok(labels.includes('Registration ID prefix') && labels.includes('Minimum payment') && labels.includes('Theme'), 'Admin: events form has the new Theme / prefix / minimum payment fields');
  await page.screenshot({ path: SHOTS + '/08-admin-events-form.png' });

  const pageErrors = page.errors;
  ok(pageErrors.length === 0, 'No JavaScript errors in admin (' + pageErrors.join('; ') + ')');

  await browser.close(); server.close();
  console.log(failures ? '\n' + failures + ' CHECK(S) FAILED' : '\nALL END-TO-END CHECKS PASSED');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
