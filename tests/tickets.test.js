'use strict';
// node --test tests/tickets.test.js
// Real SMTP (a local test mail server receives the real emails), real QR generation and decoding.
// Supabase and Paystack are simulated with a stateful fake that mirrors the database rules tested in tests/db/.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { SMTPServer } = require('smtp-server');
const { simpleParser } = require('mailparser');
const jsQR = require('jsqr');
const { PNG } = require('pngjs');

const SERVICE = 'sb_secret_unit_service', PAYSTACK = 'sk_test_unit_secret';
const SITE = 'https://lr.example';
const U = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const EVENT = '11111111-1111-4111-8111-111111111111';
const CODE_A = 'a'.repeat(32), CODE_B = 'b'.repeat(32);

/* ---------- a real local SMTP server ---------- */
async function smtp(opts = {}) {
  const inbox = [];
  const server = new SMTPServer({ authOptional: false, disabledCommands: ['STARTTLS'], allowInsecureAuth: true, logger: false,
    onAuth(auth, session, cb) { if (opts.failAuth || auth.password !== 'abcdabcdabcdabcd') return cb(new Error('535-5.7.8 Username and Password not accepted')); cb(null, { user: auth.username }); },
    onData(stream, session, cb) { simpleParser(stream).then((m) => { inbox.push(m); setTimeout(() => cb(), opts.delayMs || 0); }).catch(cb); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.server.address().port, inbox, close: () => new Promise((r) => server.close(r)) };
}
function env(port, over) {
  Object.assign(process.env, { SUPABASE_URL: 'https://proj.supabase.co', SUPABASE_SERVICE_ROLE_KEY: SERVICE, PAYSTACK_SECRET_KEY: PAYSTACK, SITE_URL: SITE,
    SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port || 1), GMAIL_USER: 'sender@gmail.test', GMAIL_APP_PASSWORD: 'abcd abcd abcd abcd' }, over || {});
  delete process.env.SMTP_SECURE; delete process.env.EMAIL_REPLY_TO;
  if (over && over.GMAIL_USER === null) { delete process.env.GMAIL_USER; delete process.env.GMAIL_APP_PASSWORD; }
}
const decodeQr = (buf) => { const png = PNG.sync.read(buf); const r = jsQR(new Uint8ClampedArray(png.data), png.width, png.height); return r && r.data; };

/* ---------- a stateful fake of Supabase (REST + RPC) and Paystack ---------- */
function fake() {
  const st = { regs: [], tx: [], events: [{ id: EVENT, title: 'Campus Tour 2027', event_date: '2027-03-14', venue: 'Ago-Iwoye' }], audit: [], calls: [], sessions: {}, admins: {}, scopes: [], records: [] };
  const json = (s, j) => ({ ok: s < 300, status: s, text: async () => (j === undefined ? '' : JSON.stringify(j)) });
  const confirmed = ['paid', 'free', 'complimentary'];
  st.addReg = (over) => { const r = Object.assign({ id: U(st.regs.length + 1), full_name: 'Ada Obi', email: 'ada@example.com', registration_number: 'LRCT-00' + (st.regs.length + 1), payment_status: 'free', ticket_code: null, event_id: EVENT, edition_id: null, emailed_at: null, email_claimed_at: null, email_status: null }, over || {}); if (confirmed.includes(r.payment_status) && !r.ticket_code) r.ticket_code = (String(st.regs.length + 1).repeat(32)).slice(0, 32).replace(/[^0-9a-f]/g, 'c'); st.regs.push(r); return r; };
  const parse = (qs) => { const f = []; for (const [k, v] of new URLSearchParams(qs)) { if (k === 'select' || k === 'order') continue; if (v.startsWith('eq.')) f.push((r) => String(r[k]) === decodeURIComponent(v.slice(3))); else if (v.startsWith('in.(')) { const set = v.slice(4, -1).split(','); f.push((r) => set.includes(String(r[k]))); } } return (r) => f.every((x) => x(r)); };
  global.fetch = async (url, o = {}) => {
    url = String(url); const method = o.method || 'GET'; const body = o.body ? JSON.parse(o.body) : undefined; st.calls.push({ url, method, body });
    const path = url.replace('https://proj.supabase.co', '');
    if (url === 'https://proj.supabase.co/auth/v1/user') { const t = String(o.headers.Authorization).replace('Bearer ', ''); return st.sessions[t] ? json(200, { id: st.sessions[t], email: 'who@x.test' }) : json(401, {}); }
    if (url.startsWith('https://api.paystack.co/transaction/verify/')) { const ref = decodeURIComponent(url.split('/').pop()); const t = st.tx.find((x) => x.reference === ref); return t ? json(200, { status: true, data: { status: t.paystack || 'success', reference: ref, amount: t.amount_kobo, currency: 'NGN', id: 99, channel: 'card', paid_at: new Date().toISOString() } }) : json(404, { status: false }); }
    let m = /^\/rest\/v1\/rpc\/([a-z_]+)$/.exec(path);
    if (m) {
      if (m[1] === 'claim_ticket_email') { // mirrors the SQL function
        const r = st.regs.find((x) => x.id === body.p_registration); if (!r || !confirmed.includes(r.payment_status) || !r.ticket_code) return json(200, null);
        const now = Date.now(); const claimedRecently = r.email_claimed_at && now - r.email_claimed_at < 120000;
        const ok = !claimedRecently && (!r.emailed_at || (body.p_resend && now - r.emailed_at >= Math.max(body.p_gap_seconds, 0) * 1000)); if (!ok) return json(200, null);
        r.email_claimed_at = now; return json(200, { registration_id: r.id, full_name: r.full_name, email: r.email, registration_number: r.registration_number, ticket_code: r.ticket_code, payment_status: r.payment_status, event_id: r.event_id, edition_id: r.edition_id });
      }
      if (m[1] === 'record_ticket_email') { const r = st.regs.find((x) => x.id === body.p_registration); st.records.push(body.p_status + (body.p_error ? ':' + body.p_error : '')); r.email_status = body.p_status; r.email_claimed_at = null; if (body.p_status === 'sent') r.emailed_at = Date.now(); return json(200, null); }
      if (m[1] === 'record_payment_result') { const t = st.tx.find((x) => x.reference === body.p_reference); const r = st.regs.find((x) => x.id === t.registration_id);
        if (body.p_status === 'success' && r.payment_status !== 'paid') { r.payment_status = 'paid'; r.ticket_code = r.ticket_code || 'd'.repeat(32); }
        return json(200, { result: body.p_status === 'success' ? 'paid' : 'pending', transaction_status: body.p_status === 'success' ? 'paid' : 'pending', amount_kobo: t.amount_kobo, registration_number: r.registration_number, full_name: r.full_name, item_type: 'event', item_id: EVENT }); }
      throw new Error('Unexpected rpc ' + m[1]);
    }
    m = /^\/rest\/v1\/([a-z_]+)(\?(.*))?$/.exec(path);
    if (m) { const table = m[1]; const f = parse(m[3] || '');
      if (table === 'registrations') return json(200, st.regs.filter(f));
      if (table === 'payment_transactions') return json(200, st.tx.filter(f));
      if (table === 'events') return json(200, st.events.filter(f));
      if (table === 'editions') return json(200, []);
      if (table === 'admin_users') { const id = /user_id=eq\.([0-9a-f-]+)/.exec(url)[1]; return json(200, st.admins[id] ? [Object.assign({ user_id: id }, st.admins[id])] : []); }
      if (table === 'admin_scopes') return json(200, st.scopes.filter(f));
      if (table === 'admin_audit_log' && method === 'POST') { st.audit.push(body); return json(201); } }
    throw new Error('Unexpected fetch ' + method + ' ' + url);
  };
  return st;
}
const fresh = () => { for (const k of Object.keys(require.cache)) if (k.includes('/api/')) delete require.cache[k]; };
const mockRes = () => { const r = { headers: {}, statusCode: 200, body: Buffer.alloc(0) }; r.setHeader = (k, v) => { r.headers[k.toLowerCase()] = v; }; r.end = (b) => { r.body = Buffer.isBuffer(b) ? b : Buffer.from(b || ''); }; Object.defineProperty(r, 'json', { get() { return JSON.parse(r.body.toString()); } }); return r; };
const mockReq = (o = {}) => { const s = Readable.from([]); s.method = o.method || 'GET'; s.url = o.url || '/x'; s.headers = Object.assign({ host: 'lr.example' }, o.headers || {}); s.body = o.body; s.query = o.query; return s; };
const run = async (mod, o) => { const res = mockRes(); await require('../api/' + mod)(mockReq(o), res); return res; };
const waitFor = async (fn, ms = 3000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 25)); } return false; };

/* =============== the email itself =============== */
test('the email: correct content, escaped, one inline QR that decodes to the ticket link', async () => {
  env(); fresh(); const { buildTicketEmail } = require('../api/_lib/mail');
  const evil = '<script>alert(1)</script> "Bob" & Co';
  const m = await buildTicketEmail({ site: SITE, fullName: evil, registrationNumber: 'LRCT-007', ticketCode: CODE_A, status: 'paid', programme: { title: '<img src=x onerror=alert(2)>', date: '14 March 2027', venue: 'Ago-Iwoye' } });
  assert.equal(m.subject, 'Your Leadership Room ticket — LRCT-007'); assert.ok(!/[\r\n]/.test(m.subject));
  assert.ok(!m.html.includes('<script>') && !m.html.includes('<img src=x') && m.html.includes('&lt;script&gt;'), 'name and programme are HTML-escaped');
  assert.ok(m.html.includes('LRCT-007') && m.html.includes('14 March 2027') && m.html.includes(SITE + '/ticket.html?t=' + CODE_A) && m.html.includes('cid:ticketqr'));
  assert.ok(m.text.includes('LRCT-007') && m.text.includes(SITE + '/ticket.html?t=' + CODE_A) && m.text.includes('payment has been received'));
  assert.equal(m.attachments.length, 2, 'the QR is both embedded and attached'); assert.equal(m.attachments[0].cid, 'ticketqr'); assert.equal(m.attachments[1].cid, undefined); assert.equal(m.attachments[1].filename, 'QR-LRCT-007.png');
  for (const a of m.attachments) assert.equal(decodeQr(a.content), SITE + '/ticket.html?t=' + CODE_A, 'the QR code decodes to the ticket link');
  assert.ok(m.html.includes('Cannot see the QR code') && m.text.includes('Cannot see the QR code') && m.html.includes('QR-LRCT-007.png'), 'tells people what to do if images are hidden');
});
test('the email wording matches how the person was confirmed', async () => {
  env(); fresh(); const { buildTicketEmail } = require('../api/_lib/mail'); const P = { title: 'T', date: '', venue: '' };
  assert.match((await buildTicketEmail({ site: SITE, fullName: 'A', registrationNumber: 'X-1', ticketCode: CODE_A, status: 'free', programme: P })).text, /free place is confirmed/);
  assert.match((await buildTicketEmail({ site: SITE, fullName: 'A', registrationNumber: 'X-1', ticketCode: CODE_A, status: 'complimentary', programme: P })).text, /complimentary place/);
});

/* =============== real delivery over SMTP =============== */
test('delivery: a real email arrives at the attendee, from the configured Gmail, replies go to the team', async () => {
  const s = await smtp(); env(s.port); const st = fake(); const r = st.addReg({ payment_status: 'free' }); fresh();
  const { deliverTicketEmail } = require('../api/_lib/mail');
  const out = await deliverTicketEmail({ supabaseUrl: 'https://proj.supabase.co', supabaseKey: SERVICE }, r.id, { site: SITE });
  assert.equal(out.status, 'sent'); assert.equal(s.inbox.length, 1); const m = s.inbox[0];
  assert.equal(m.to.value[0].address, 'ada@example.com'); assert.equal(m.from.value[0].address, 'sender@gmail.test'); assert.equal(m.from.value[0].name, 'Leadership Room');
  assert.equal(m.replyTo.value[0].address, 'elevatesummit001@gmail.com'); assert.match(m.subject, /LRCT-001/);
  assert.match(m.html, /Campus Tour 2027/); assert.match(m.html, /14 March 2027/); assert.match(m.html, /Ago-Iwoye/);
  assert.equal(m.attachments.length, 2); assert.deepEqual(m.attachments.map((a) => a.contentDisposition).sort(), ['attachment', 'inline']); for (const a of m.attachments) assert.equal(decodeQr(a.content), SITE + '/ticket.html?t=' + r.ticket_code);
  assert.deepEqual(st.records, ['sent']); assert.equal(st.regs[0].email_status, 'sent'); await s.close();
});
test('delivery: the App Password may be pasted with spaces (as Google shows it)', async () => {
  const s = await smtp(); env(s.port, { GMAIL_APP_PASSWORD: ' abcd abcd  abcd abcd ' }); const st = fake(); const r = st.addReg(); fresh();
  assert.equal((await require('../api/_lib/mail').deliverTicketEmail({ supabaseUrl: 'https://proj.supabase.co', supabaseKey: SERVICE }, r.id, { site: SITE })).status, 'sent'); await s.close();
});
test('delivery: EMAIL_REPLY_TO overrides the reply address', async () => {
  const s = await smtp(); env(s.port); process.env.EMAIL_REPLY_TO = 'help@example.org'; const st = fake(); const r = st.addReg(); fresh();
  await require('../api/_lib/mail').deliverTicketEmail({ supabaseUrl: 'https://proj.supabase.co', supabaseKey: SERVICE }, r.id, { site: SITE }); assert.equal(s.inbox[0].replyTo.value[0].address, 'help@example.org'); delete process.env.EMAIL_REPLY_TO; await s.close();
});
test('delivery: each confirmation is emailed once; automatic retries and simultaneous triggers never double-send', async () => {
  const s = await smtp(); env(s.port); const st = fake(); const r = st.addReg(); fresh(); const { deliverTicketEmail } = require('../api/_lib/mail'); const E = { supabaseUrl: 'https://proj.supabase.co', supabaseKey: SERVICE };
  const results = await Promise.all([1, 2, 3, 4].map(() => deliverTicketEmail(E, r.id, { site: SITE })));
  assert.deepEqual(results.map((x) => x.status).sort(), ['sent', 'skipped', 'skipped', 'skipped']); assert.equal(s.inbox.length, 1, 'four simultaneous triggers, one email');
  assert.equal((await deliverTicketEmail(E, r.id, { site: SITE })).status, 'skipped'); assert.equal(s.inbox.length, 1, 'a later automatic trigger does not resend');
  assert.equal((await deliverTicketEmail(E, r.id, { site: SITE, resend: true, gapSeconds: 300 })).status, 'skipped', 'an explicit resend is still limited by its minimum gap');
  assert.equal((await deliverTicketEmail(E, r.id, { site: SITE, resend: true, gapSeconds: 0 })).status, 'sent'); assert.equal(s.inbox.length, 2); await s.close();
});
test('delivery: an unconfirmed registration never gets an email', async () => {
  const s = await smtp(); env(s.port); const st = fake(); const r = st.addReg({ payment_status: 'pending' }); fresh();
  assert.equal((await require('../api/_lib/mail').deliverTicketEmail({ supabaseUrl: 'https://proj.supabase.co', supabaseKey: SERVICE }, r.id, { site: SITE })).status, 'skipped'); assert.equal(s.inbox.length, 0); await s.close();
});
test('failure: Gmail rejecting the login is recorded with a clear reason and no password in it', async () => {
  const s = await smtp({ failAuth: true }); env(s.port); const st = fake(); const r = st.addReg(); fresh();
  const logs = []; const oe = console.error; console.error = (...a) => logs.push(a.join(' '));
  try { const out = await require('../api/_lib/mail').deliverTicketEmail({ supabaseUrl: 'https://proj.supabase.co', supabaseKey: SERVICE }, r.id, { site: SITE });
    assert.equal(out.status, 'failed'); assert.match(out.error, /Gmail rejected the sign-in/); assert.ok(!out.error.includes('abcdabcd'));
    assert.match(st.records[0], /^failed:Gmail rejected/); assert.equal(st.regs[0].email_claimed_at, null, 'the claim is released so it can be retried');
    assert.ok(!logs.join(' ').includes('abcdabcd'), 'the password never reaches the logs'); } finally { console.error = oe; await s.close(); }
  // and a later automatic attempt is allowed because the first never succeeded
  const s2 = await smtp(); env(s2.port); fresh(); assert.equal((await require('../api/_lib/mail').deliverTicketEmail({ supabaseUrl: 'https://proj.supabase.co', supabaseKey: SERVICE }, r.id, { site: SITE })).status, 'sent'); await s2.close();
});
test('failure: Gmail unreachable is reported plainly and does not hang', async () => {
  env(1); const st = fake(); const r = st.addReg(); fresh(); const t = Date.now();
  const out = await require('../api/_lib/mail').deliverTicketEmail({ supabaseUrl: 'https://proj.supabase.co', supabaseKey: SERVICE }, r.id, { site: SITE });
  assert.equal(out.status, 'failed'); assert.match(out.error, /Could not reach Gmail/); assert.ok(Date.now() - t < 7500); assert.match(st.records[0], /^failed:/);
});
test('failure: a very slow Gmail is cut off in time and recorded as failed', async () => {
  const s = await smtp({ delayMs: 9000 }); env(s.port); const st = fake(); const r = st.addReg(); fresh(); const t = Date.now();
  const out = await require('../api/_lib/mail').deliverTicketEmail({ supabaseUrl: 'https://proj.supabase.co', supabaseKey: SERVICE }, r.id, { site: SITE });
  assert.equal(out.status, 'failed'); assert.ok(Date.now() - t < 8500, 'returned in ' + (Date.now() - t) + 'ms'); await s.close();
});
test('not configured: recorded for admins, nothing sent, nothing thrown; a resend does not overwrite a good record', async () => {
  env(1, { GMAIL_USER: null }); const st = fake(); const r = st.addReg(); fresh(); const { deliverTicketEmail } = require('../api/_lib/mail'); const E = { supabaseUrl: 'https://proj.supabase.co', supabaseKey: SERVICE };
  assert.equal((await deliverTicketEmail(E, r.id, { site: SITE })).status, 'not_configured'); assert.deepEqual(st.records, ['not_configured:Email is not set up yet.']);
  st.records.length = 0; assert.equal((await deliverTicketEmail(E, r.id, { site: SITE, resend: true })).status, 'not_configured'); assert.deepEqual(st.records, []);
});
test('delivery never throws, even if the database is down', async () => {
  const s = await smtp(); env(s.port); fake(); global.fetch = async () => { throw new Error('network down'); }; fresh();
  const out = await require('../api/_lib/mail').deliverTicketEmail({ supabaseUrl: 'https://proj.supabase.co', supabaseKey: SERVICE }, U(1), { site: SITE }); assert.equal(out.status, 'failed'); await s.close();
});

/* =============== the ticket page's data and QR image =============== */
test('GET /api/ticket: shows the ticket for a valid code, never the email or phone', async () => {
  env(); const st = fake(); st.addReg({ ticket_code: CODE_A, phone: '0801', payment_status: 'paid' }); fresh();
  const r = await run('ticket.js', { query: { t: CODE_A }, url: '/api/ticket?t=' + CODE_A }); assert.equal(r.statusCode, 200); const j = r.json;
  assert.deepEqual([j.registration_number, j.full_name, j.status, j.programme, j.date, j.venue, j.qr_url], ['LRCT-001', 'Ada Obi', 'paid', 'Campus Tour 2027', '14 March 2027', 'Ago-Iwoye', '/api/ticket-qr?t=' + CODE_A]);
  assert.ok(!r.body.toString().includes('ada@example.com') && !r.body.toString().includes('0801') && !r.body.toString().includes(SERVICE)); assert.equal(r.headers['x-robots-tag'], 'noindex');
});
test('GET /api/ticket: every kind of wrong code gets the identical 404', async () => {
  env(); const st = fake(); st.addReg({ ticket_code: CODE_A, payment_status: 'paid' }); st.addReg({ payment_status: 'pending', ticket_code: CODE_B }); fresh(); const bodies = new Set();
  for (const t of [CODE_B, 'c'.repeat(32), 'short', '', CODE_A + '0', "' or 1=1 --", CODE_A.slice(0, 31)]) { const r = await run('ticket.js', { query: { t }, url: '/api/ticket?t=' + encodeURIComponent(t) }); assert.equal(r.statusCode, 404, JSON.stringify(t)); bodies.add(r.body.toString()); }
  assert.equal(bodies.size, 1, 'the responses are identical, so nothing can be learned from them');
  assert.equal((await run('ticket.js', { method: 'POST' })).statusCode, 405);
  assert.equal((await run('ticket.js', { query: { t: CODE_A.toUpperCase() }, url: '/x' })).statusCode, 200, 'the same code in capital letters is accepted (same code, friendlier to retype)');
});
test('GET /api/ticket-qr: a PNG whose QR decodes to the ticket link; download header; 404 otherwise', async () => {
  env(); const st = fake(); st.addReg({ ticket_code: CODE_A, payment_status: 'paid' }); fresh();
  const r = await run('ticket-qr.js', { url: '/api/ticket-qr?t=' + CODE_A, query: { t: CODE_A } }); assert.equal(r.statusCode, 200); assert.equal(r.headers['content-type'], 'image/png'); assert.equal(r.headers['cache-control'], 'no-store');
  assert.deepEqual([...r.body.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]); assert.equal(decodeQr(r.body), SITE + '/ticket.html?t=' + CODE_A);
  const d = await run('ticket-qr.js', { url: '/api/ticket-qr?t=' + CODE_A + '&download=1', query: { t: CODE_A } }); assert.equal(d.headers['content-disposition'], 'attachment; filename="ticket-LRCT-001.png"');
  assert.equal((await run('ticket-qr.js', { url: '/api/ticket-qr?t=' + CODE_B })).statusCode, 404); assert.equal((await run('ticket-qr.js', { url: '/api/ticket-qr' })).statusCode, 404);
});

/* =============== "Find my ticket" =============== */
test('find-ticket: emails a matching confirmed registration; the response is the same whether or not it matched', async () => {
  const s = await smtp(); env(s.port); const st = fake(); st.addReg({ registration_number: 'LRCT-012', email: 'ada@example.com', payment_status: 'paid' }); st.addReg({ registration_number: 'LRCT-013', email: 'pending@example.com', payment_status: 'pending' }); fresh();
  const ask = (b) => run('find-ticket.js', { method: 'POST', body: b });
  const hit = await ask({ email: ' ADA@Example.com ', registration_number: 'lrct-012' }); assert.equal(hit.statusCode, 200);
  const miss = [await ask({ email: 'ada@example.com', registration_number: 'LRCT-099' }), await ask({ email: 'other@example.com', registration_number: 'LRCT-012' }), await ask({ email: 'pending@example.com', registration_number: 'LRCT-013' })];
  for (const m of miss) { assert.equal(m.statusCode, 200); assert.equal(m.body.toString(), hit.body.toString(), 'identical answer: cannot be used to discover registrations'); }
  assert.equal(s.inbox.length, 1, 'only the genuine match was emailed'); assert.equal(s.inbox[0].to.value[0].address, 'ada@example.com');
  assert.ok(!hit.body.toString().includes('ticket.html'), 'the ticket itself is never shown in the response');
  await ask({ email: 'ada@example.com', registration_number: 'LRCT-012' }); assert.equal(s.inbox.length, 1, 'asking again within 5 minutes does not send another'); await s.close();
});
test('find-ticket: validation, honeypot, origin, and email-not-set-up', async () => {
  const s = await smtp(); env(s.port); const st = fake(); st.addReg({ registration_number: 'LRCT-012', payment_status: 'paid' }); fresh(); const ask = (b, h) => run('find-ticket.js', { method: 'POST', body: b, headers: h });
  for (const b of [{}, { email: 'x', registration_number: 'LRCT-012' }, { email: 'ada@example.com', registration_number: 'nope' }, { email: ['ada@example.com'], registration_number: 'LRCT-012' }, { email: 'ada@example.com', registration_number: { a: 1 } }, 'str']) assert.equal((await ask(b)).statusCode, 400, JSON.stringify(b));
  assert.equal((await ask({ email: 'ada@example.com', registration_number: 'LRCT-012', website: 'bot' })).statusCode, 200); assert.equal(s.inbox.length, 0, 'honeypot: looks like success, sends nothing');
  assert.equal((await ask({ email: 'ada@example.com', registration_number: 'LRCT-012' }, { origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await run('find-ticket.js', { method: 'GET' })).statusCode, 405); await s.close();
  env(1, { GMAIL_USER: null }); fresh(); const r = await run('find-ticket.js', { method: 'POST', body: { email: 'ada@example.com', registration_number: 'LRCT-012' } }); assert.equal(r.statusCode, 503); assert.match(r.json.message, /elevatesummit001@gmail.com/);
});

/* =============== hooked into payment, webhook and free registration =============== */
test('a verified payment emails the ticket ONCE even if the return page and webhook run together; the page gets the ticket link', async () => {
  const s = await smtp(); env(s.port); const st = fake(); const r = st.addReg({ payment_status: 'pending', ticket_code: null, registration_number: 'LRCT-020' }); st.tx.push({ reference: 'LR-ABCDEFGH23456789', registration_id: r.id, amount_kobo: 150000 }); fresh();
  const verify = () => run('verify-payment.js', { url: '/api/verify-payment?reference=LR-ABCDEFGH23456789', query: { reference: 'LR-ABCDEFGH23456789' } });
  const [a, b, c] = await Promise.all([verify(), verify(), verify()]);
  for (const x of [a, b, c]) { assert.equal(x.statusCode, 200); assert.equal(x.json.status, 'paid'); assert.equal(x.json.ticket_url, SITE + '/ticket.html?t=' + 'd'.repeat(32)); }
  assert.equal(s.inbox.length, 1, 'three simultaneous confirmations, one email'); assert.match(s.inbox[0].subject, /LRCT-020/); await s.close();
});
test('a payment that is not (yet) paid sends nothing and returns no ticket link', async () => {
  const s = await smtp(); env(s.port); const st = fake(); const r = st.addReg({ payment_status: 'pending', ticket_code: null }); st.tx.push({ reference: 'LR-ABCDEFGH23456789', registration_id: r.id, amount_kobo: 150000, paystack: 'abandoned' }); fresh();
  const x = await run('verify-payment.js', { url: '/x', query: { reference: 'LR-ABCDEFGH23456789' } }); assert.equal(x.json.status, 'pending'); assert.equal(x.json.ticket_url, null); assert.equal(s.inbox.length, 0); await s.close();
});
test('even if email is broken, the payment is still confirmed and the page still works', async () => {
  env(1); const st = fake(); const r = st.addReg({ payment_status: 'pending', ticket_code: null }); st.tx.push({ reference: 'LR-ABCDEFGH23456789', registration_id: r.id, amount_kobo: 150000 }); fresh();
  const x = await run('verify-payment.js', { url: '/x', query: { reference: 'LR-ABCDEFGH23456789' } }); assert.equal(x.statusCode, 200); assert.equal(x.json.status, 'paid'); assert.ok(x.json.ticket_url);
  assert.equal(st.regs[0].payment_status, 'paid'); assert.equal(st.regs[0].email_status, 'failed');
});
test('free registration: the ticket link is returned and the email is sent (paid registrations are NOT emailed at sign-up)', async () => {
  const s = await smtp(); env(s.port); const st = fake(); const reg = st.addReg({ payment_status: 'free', registration_number: 'LRCT-031', email: 'fred@example.com' }); fresh();
  st.events[0].status = 'published'; st.events[0].registration_type = 'built_in'; st.events[0].registration_open = true; st.events[0].pricing_mode = 'free'; st.events[0].form_config = {}; st.events[0].min_amount_ngn = null;
  const orig = global.fetch; global.fetch = async (u, o = {}) => { if (String(u).endsWith('/rpc/begin_registration')) return { ok: true, status: 200, text: async () => JSON.stringify({ result: 'confirmed', registration_id: reg.id, registration_number: 'LRCT-031', status: 'free' }) }; return orig(u, o); };
  const r = await run('register.js', { method: 'POST', body: { item_type: 'event', item_id: EVENT, full_name: 'Fred', email: 'fred@example.com', phone: '08012345678', institution: '', department: '', reason: '' } });
  assert.equal(r.statusCode, 200, r.body.toString()); const j = r.json; assert.equal(j.confirmed, true); assert.equal(j.emailed, true); assert.equal(j.ticket_url, SITE + '/ticket.html?t=' + reg.ticket_code);
  assert.equal(s.inbox.length, 1); assert.equal(s.inbox[0].to.value[0].address, 'fred@example.com'); await s.close();
});

/* =============== admin: resend and test email =============== */
const adminCall = async (st, token, body, extra) => run('admin-registration.js', { method: 'POST', body, headers: Object.assign({ authorization: token ? 'Bearer ' + token : undefined }, extra || {}) });
function admins(st) { st.sessions['t-super-aaaaaaaaaaaaaaaaaaaa'] = U(901); st.sessions['t-mgr-bbbbbbbbbbbbbbbbbbbbbb'] = U(902); st.sessions['t-mgrall-cccccccccccccccccc'] = U(903); st.sessions['t-staff-dddddddddddddddddd'] = U(904);
  st.admins[U(901)] = { role: 'super_admin', scope_all: false, email: 'gift@x.test' }; st.admins[U(902)] = { role: 'event_manager', scope_all: false, email: 'm@x.test' }; st.admins[U(903)] = { role: 'event_manager', scope_all: true, email: 'ma@x.test' }; st.admins[U(904)] = { role: 'checkin_staff', scope_all: false, email: 's@x.test' };
  st.scopes.push({ user_id: U(902), event_id: EVENT, edition_id: null }); }
test('admin resend: Super Admin and a manager assigned to that event may; others may not; the audit log records it', async () => {
  const s = await smtp(); env(s.port); const st = fake(); admins(st); const r = st.addReg({ payment_status: 'paid' }); const other = st.addReg({ payment_status: 'paid', event_id: '99999999-9999-4999-8999-999999999999', email: 'o@example.com' }); fresh();
  assert.equal((await adminCall(st, undefined, { action: 'resend_ticket', registration_id: r.id })).statusCode, 401);
  assert.equal((await adminCall(st, 't-staff-dddddddddddddddddd', { action: 'resend_ticket', registration_id: r.id })).statusCode, 403);
  assert.equal((await adminCall(st, 't-mgr-bbbbbbbbbbbbbbbbbbbbbb', { action: 'resend_ticket', registration_id: other.id })).statusCode, 403, 'a manager cannot resend for a programme they are not assigned to');
  assert.equal(s.inbox.length, 0);
  const ok = await adminCall(st, 't-mgr-bbbbbbbbbbbbbbbbbbbbbb', { action: 'resend_ticket', registration_id: r.id }); assert.equal(ok.statusCode, 200, ok.body.toString()); assert.match(ok.json.message, /ada@example.com/);
  r.emailed_at = Date.now() - 60000;
  assert.equal((await adminCall(st, 't-super-aaaaaaaaaaaaaaaaaaaa', { action: 'resend_ticket', registration_id: other.id })).statusCode, 200); assert.equal(s.inbox.length, 2);
  assert.equal((await adminCall(st, 't-mgrall-cccccccccccccccccc', { action: 'resend_ticket', registration_id: r.id })).statusCode, 200);
  assert.equal(st.audit.filter((a) => a.action === 'registration.resend_ticket').length, 3); await s.close();
});
test('admin resend: unconfirmed, unknown, too-soon, bad id, email-not-set-up and Gmail failure each give a clear answer', async () => {
  const s = await smtp(); env(s.port); const st = fake(); admins(st); const pend = st.addReg({ payment_status: 'pending' }); const ok = st.addReg({ payment_status: 'paid', email: 'q@example.com' }); fresh(); const T = 't-super-aaaaaaaaaaaaaaaaaaaa';
  assert.equal((await adminCall(st, T, { action: 'resend_ticket', registration_id: pend.id })).json.error, 'not_confirmed');
  assert.equal((await adminCall(st, T, { action: 'resend_ticket', registration_id: U(777) })).statusCode, 404);
  assert.equal((await adminCall(st, T, { action: 'resend_ticket', registration_id: 'x' })).statusCode, 400);
  assert.equal((await adminCall(st, T, { action: 'resend_ticket', registration_id: ok.id })).statusCode, 200);
  assert.equal((await adminCall(st, T, { action: 'resend_ticket', registration_id: ok.id })).json.error, 'too_soon', 'a double-click does not send twice'); assert.equal(s.inbox.length, 1); await s.close();
  const bad = await smtp({ failAuth: true }); env(bad.port); fresh(); ok.emailed_at = 1; ok.email_claimed_at = null;
  const f = await adminCall(st, T, { action: 'resend_ticket', registration_id: ok.id }); assert.equal(f.statusCode, 502); assert.match(f.json.message, /Gmail rejected the sign-in/); await bad.close();
  env(1, { GMAIL_USER: null }); fresh(); ok.emailed_at = 1; assert.equal((await adminCall(st, T, { action: 'resend_ticket', registration_id: ok.id })).statusCode, 503);
});
test('admin test email: Super Admin only; reports success or the exact problem', async () => {
  const s = await smtp(); env(s.port); const st = fake(); admins(st); fresh();
  assert.equal((await adminCall(st, 't-mgrall-cccccccccccccccccc', { action: 'test_email', to: 'x@example.com' })).statusCode, 403);
  const ok = await adminCall(st, 't-super-aaaaaaaaaaaaaaaaaaaa', { action: 'test_email', to: 'me@example.com' }); assert.equal(ok.json.ok, true); assert.match(ok.json.message, /me@example.com/);
  assert.equal(s.inbox.length, 1); assert.match(s.inbox[0].subject, /^TEST — /); assert.equal(s.inbox[0].to.value[0].address, 'me@example.com');
  assert.equal((await adminCall(st, 't-super-aaaaaaaaaaaaaaaaaaaa', { action: 'test_email', to: 'not an email' })).statusCode, 400);
  assert.equal((await adminCall(st, 't-super-aaaaaaaaaaaaaaaaaaaa', { action: 'test_email', to: ['a@b.co'] })).statusCode, 400);
  const dflt = await adminCall(st, 't-super-aaaaaaaaaaaaaaaaaaaa', { action: 'test_email' }); assert.match(dflt.json.message, /gift@x.test/, 'defaults to the admin\'s own email'); await s.close();
  const bad = await smtp({ failAuth: true }); env(bad.port); fresh(); const f = await adminCall(st, 't-super-aaaaaaaaaaaaaaaaaaaa', { action: 'test_email', to: 'me@example.com' }); assert.equal(f.json.ok, false); assert.match(f.json.message, /Gmail rejected the sign-in/); await bad.close();
  env(1, { GMAIL_USER: null }); fresh(); assert.match((await adminCall(st, 't-super-aaaaaaaaaaaaaaaaaaaa', { action: 'test_email', to: 'me@example.com' })).json.message, /not set up/);
});
