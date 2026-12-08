'use strict';
// Run with:  node --test tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const SECRET = 'sk_test_unit_test_secret_value';
const SERVICE = 'sb_secret_unit_test_value';
const EVENT_ID = '11111111-2222-4333-8444-555555555555';

function setEnv(over) {
  process.env.SUPABASE_URL = 'https://proj.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE;
  process.env.PAYSTACK_SECRET_KEY = SECRET;
  process.env.SITE_URL = 'https://leadership-room.example';
  Object.assign(process.env, over || {});
  for (const k of Object.keys(over || {})) if (over[k] === null) delete process.env[k];
}

function mockRes() {
  const res = { headers: {}, statusCode: 200, body: '' };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.end = (b) => { res.body = b || ''; res.done = true; };
  Object.defineProperty(res, 'json', { get() { return JSON.parse(res.body); } });
  return res;
}
function mockReq({ method = 'POST', headers = {}, body, rawBody, query, url } = {}) {
  let stream;
  if (rawBody !== undefined) stream = Readable.from([Buffer.from(rawBody)]);
  else stream = Readable.from([]);
  stream.method = method;
  stream.headers = Object.assign({ host: 'leadership-room.example' }, headers);
  stream.body = body;
  stream.query = query;
  stream.url = url || '/api/x';
  return stream;
}

/* A scripted fake of global fetch. Every call is recorded in `calls`. */
function installFetch(handlers) {
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    const call = { url: String(url), method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body ? JSON.parse(opts.body) : undefined };
    calls.push(call);
    for (const h of handlers) {
      const out = await h(call);
      if (out) {
        return {
          ok: out.status >= 200 && out.status < 300,
          status: out.status,
          text: async () => (out.json === undefined ? '' : JSON.stringify(out.json))
        };
      }
    }
    throw new Error('Unexpected fetch: ' + call.method + ' ' + call.url);
  };
  return calls;
}

const openEvent = { id: EVENT_ID, title: 'Leadership Room Campus Tour 2027 — Ago-Iwoye Edition', status: 'published', registration_type: 'built_in', registration_open: true, min_amount_ngn: 1500 };
const eventLookup = (ev) => (c) => c.url.includes('/rest/v1/events?') ? { status: 200, json: ev ? [ev] : [] } : null;
const validForm = (over) => Object.assign({
  item_type: 'event', item_id: EVENT_ID, full_name: 'Ada Obi', email: 'Ada@Example.com',
  phone: '+234 916 714 9012', institution: 'OOU', department: 'Computer Science', reason: 'Learn', amount_ngn: 1500
}, over || {});

function fresh() {
  for (const m of Object.keys(require.cache)) if (m.includes('/api/')) delete require.cache[m];
}

/* ===================== /api/register ===================== */
test('register: rejects non-POST', async () => {
  setEnv(); fresh(); installFetch([]);
  const res = mockRes(); await require('../api/register.js')(mockReq({ method: 'GET' }), res);
  assert.equal(res.statusCode, 405);
});

test('register: stops safely when environment variables are missing', async () => {
  setEnv({ PAYSTACK_SECRET_KEY: null }); fresh(); installFetch([]);
  const res = mockRes(); await require('../api/register.js')(mockReq({ body: validForm() }), res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.json.error, 'not_configured');
  assert.ok(!res.body.includes(SECRET));
});

test('register: blocks cross-site browser requests', async () => {
  setEnv(); fresh(); installFetch([]);
  const res = mockRes(); await require('../api/register.js')(mockReq({ headers: { origin: 'https://evil.example' }, body: validForm() }), res);
  assert.equal(res.statusCode, 403);
});

test('register: validates the form before touching any service', async () => {
  setEnv(); fresh(); const calls = installFetch([]);
  const h = require('../api/register.js');
  for (const bad of [
    validForm({ website: 'http://spam' }), validForm({ email: 'nope' }), validForm({ full_name: 'A' }),
    validForm({ item_type: 'general' }), validForm({ item_id: 'not-a-uuid' })
  ]) {
    const res = mockRes(); await h(mockReq({ body: bad }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(bad));
  }
  assert.equal(calls.length, 0);
});

test('register: a malformed phone number or amount is refused after the programme is looked up, before anything is created', async () => {
  setEnv(); fresh();
  for (const bad of [validForm({ phone: 'abc' }), validForm({ phone: '' }), validForm({ amount_ngn: 'abc' })]) {
    const calls = installFetch([eventLookup(openEvent)]);
    const res = mockRes(); await require('../api/register.js')(mockReq({ body: bad }), res);
    assert.equal(res.statusCode, 400, JSON.stringify(bad));
    assert.equal(calls.length, 1, 'only the programme lookup; no registration, no payment');
  }
});

test('register: refuses closed / unpublished / unknown events', async () => {
  setEnv(); fresh();
  for (const ev of [null, { ...openEvent, registration_open: false }, { ...openEvent, status: 'draft' }, { ...openEvent, registration_type: 'external' }]) {
    installFetch([eventLookup(ev)]);
    const res = mockRes(); await require('../api/register.js')(mockReq({ body: validForm() }), res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.json.error, 'registration_closed');
  }
});

test('register: enforces the ₦1,500 minimum using the database value, not the browser', async () => {
  setEnv(); fresh();
  const calls = installFetch([eventLookup(openEvent)]);
  const res = mockRes(); await require('../api/register.js')(mockReq({ body: validForm({ amount_ngn: 1499 }) }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.json.error, 'amount_too_low');
  assert.equal(calls.length, 1); // only the event lookup; no registration created
  // an event with no minimum set falls back to 1500
  installFetch([eventLookup({ ...openEvent, min_amount_ngn: null })]);
  const res2 = mockRes(); await require('../api/register.js')(mockReq({ body: validForm({ amount_ngn: 1000 }) }), res2);
  assert.equal(res2.statusCode, 400);
  // a ceiling protects against typos
  installFetch([eventLookup(openEvent)]);
  const res3 = mockRes(); await require('../api/register.js')(mockReq({ body: validForm({ amount_ngn: 5000000 }) }), res3);
  assert.equal(res3.json.error, 'amount_too_high');
});

test('register: happy path (₦1,500) creates registration, initialises Paystack, hides secrets', async () => {
  setEnv(); fresh();
  const calls = installFetch([
    eventLookup(openEvent),
    (c) => c.url.endsWith('/rpc/begin_registration') ? { status: 200, json: { result: 'started', registration_id: 'rid-1', registration_number: 'LRCT-001', reference: c.body.p_reference } } : null,
    (c) => c.url === 'https://api.paystack.co/transaction/initialize' ? { status: 200, json: { status: true, data: { authorization_url: 'https://checkout.paystack.com/abc', access_code: 'abc', reference: c.body.reference } } } : null
  ]);
  const res = mockRes(); await require('../api/register.js')(mockReq({ body: validForm() }), res);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.authorization_url, 'https://checkout.paystack.com/abc');
  assert.equal(res.json.registration_number, 'LRCT-001');
  assert.match(res.json.reference, /^LR-[A-Z0-9]{16}$/);
  assert.ok(!res.body.includes(SECRET) && !res.body.includes(SERVICE));

  const rpc = calls.find((c) => c.url.endsWith('/rpc/begin_registration'));
  assert.equal(rpc.body.p_amount_kobo, 150000);
  assert.equal(rpc.body.p_email, 'ada@example.com');
  assert.equal(rpc.body.p_reference, res.json.reference);
  assert.equal(rpc.headers.apikey, SERVICE);
  assert.equal(rpc.headers.Authorization, undefined); // sb_secret_ keys are not sent as Bearer

  const init = calls.find((c) => c.url.includes('/transaction/initialize'));
  assert.equal(init.body.amount, 150000);
  assert.equal(init.body.currency, 'NGN');
  assert.equal(init.body.reference, res.json.reference); // same reference stored in Supabase and sent to Paystack
  assert.equal(init.body.callback_url, 'https://leadership-room.example/payment-complete.html');
  assert.equal(init.body.metadata.registration_number, 'LRCT-001');
  assert.equal(init.headers.Authorization, 'Bearer ' + SECRET);
});

test('register: attendee may pay more than the minimum', async () => {
  setEnv(); fresh();
  const calls = installFetch([
    eventLookup(openEvent),
    (c) => c.url.endsWith('/rpc/begin_registration') ? { status: 200, json: { result: 'started', registration_id: 'r', registration_number: 'LRCT-002', reference: c.body.p_reference } } : null,
    (c) => c.url.includes('/transaction/initialize') ? { status: 200, json: { status: true, data: { authorization_url: 'https://checkout.paystack.com/x', reference: c.body.reference } } } : null
  ]);
  const res = mockRes(); await require('../api/register.js')(mockReq({ body: validForm({ amount_ngn: '2750.50' }) }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.find((c) => c.url.includes('initialize')).body.amount, 275050);
});

test('register: every registration gets its own unique reference', async () => {
  setEnv(); fresh();
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    installFetch([eventLookup(openEvent),
      (c) => c.url.endsWith('/rpc/begin_registration') ? { status: 200, json: { result: 'started', registration_id: 'r', registration_number: 'LRCT-001', reference: c.body.p_reference } } : null,
      (c) => c.url.includes('/transaction/initialize') ? { status: 200, json: { status: true, data: { authorization_url: 'u', reference: c.body.reference } } } : null]);
    const res = mockRes(); await require('../api/register.js')(mockReq({ body: validForm() }), res);
    seen.add(res.json.reference);
  }
  assert.equal(seen.size, 200);
});

test('register: already-paid attendee is told their number and no payment is started', async () => {
  setEnv(); fresh();
  const calls = installFetch([eventLookup(openEvent),
    (c) => c.url.endsWith('/rpc/begin_registration') ? { status: 200, json: { result: 'already_registered', registration_number: 'LRCT-007' } } : null]);
  const res = mockRes(); await require('../api/register.js')(mockReq({ body: validForm() }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.json.error, 'already_registered');
  assert.match(res.json.message, /LRCT-007/);
  assert.ok(!calls.some((c) => c.url.includes('paystack')));
});

test('register: if Paystack cannot initialise, the attempt is marked failed and the user gets a safe message', async () => {
  setEnv(); fresh();
  const calls = installFetch([eventLookup(openEvent),
    (c) => c.url.endsWith('/rpc/begin_registration') ? { status: 200, json: { result: 'started', registration_id: 'r', registration_number: 'LRCT-003', reference: c.body.p_reference } } : null,
    (c) => c.url.includes('/transaction/initialize') ? { status: 400, json: { status: false, message: 'Invalid key' } } : null,
    (c) => c.url.endsWith('/rpc/record_payment_result') ? { status: 200, json: { result: 'failed' } } : null]);
  const res = mockRes(); await require('../api/register.js')(mockReq({ body: validForm() }), res);
  assert.equal(res.statusCode, 502);
  assert.ok(!res.body.includes('Invalid key'));
  assert.equal(calls.find((c) => c.url.endsWith('/rpc/record_payment_result')).body.p_status, 'failed');
});

test('register: a Supabase failure returns a generic error (no internals leaked)', async () => {
  setEnv(); fresh();
  installFetch([eventLookup(openEvent), (c) => c.url.endsWith('/rpc/begin_registration') ? { status: 500, json: { message: 'relation secret_table missing' } } : null]);
  const res = mockRes(); await require('../api/register.js')(mockReq({ body: validForm() }), res);
  assert.equal(res.statusCode, 500);
  assert.ok(!res.body.includes('secret_table'));
});

/* ===================== /api/verify-payment ===================== */
const REF = 'LR-ABCDEFGH23456789';
const paystackVerify = (data, status = 200) => (c) => c.url.includes('/transaction/verify/') ? { status, json: status === 200 ? { status: true, data } : { status: false, message: 'Transaction reference not found' } } : null;
const recordRpc = (summary) => (c) => c.url.endsWith('/rpc/record_payment_result') ? { status: 200, json: summary } : null;
const titleLookup = (c) => c.url.includes('/rest/v1/events?') ? { status: 200, json: [{ title: 'Campus Tour' }] } : null;

test('verify: rejects malformed references without calling Paystack', async () => {
  setEnv(); fresh(); const calls = installFetch([]);
  for (const r of ['', 'abc', '../../etc', 'LR-short', 'lr-abcdefgh23456789']) {
    const res = mockRes(); await require('../api/verify-payment.js')(mockReq({ method: 'GET', query: { reference: r } }), res);
    assert.equal(res.statusCode, 400, r);
  }
  assert.equal(calls.length, 0);
});

test('verify: successful payment is confirmed with Paystack, recorded in Supabase and reported as paid', async () => {
  setEnv(); fresh();
  const calls = installFetch([
    paystackVerify({ id: 4099260516, status: 'success', reference: REF, amount: 150000, currency: 'NGN', channel: 'card', paid_at: '2027-01-02T10:00:00.000Z' }),
    recordRpc({ result: 'paid', transaction_status: 'paid', amount_kobo: 150000, registration_number: 'LRCT-001', full_name: 'Ada Obi', item_type: 'event', item_id: EVENT_ID }),
    titleLookup]);
  const res = mockRes(); await require('../api/verify-payment.js')(mockReq({ method: 'GET', query: { reference: REF } }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual({ s: res.json.status, n: res.json.registration_number, a: res.json.amount_ngn }, { s: 'paid', n: 'LRCT-001', a: 1500 });
  assert.ok(!('email' in res.json));
  const rpc = calls.find((c) => c.url.endsWith('/rpc/record_payment_result'));
  assert.deepEqual(rpc.body, { p_reference: REF, p_status: 'success', p_amount_kobo: 150000, p_currency: 'NGN', p_paystack_id: '4099260516', p_channel: 'card', p_paid_at: '2027-01-02T10:00:00.000Z' });
});

test('verify: abandoned, failed, mismatch and not-yet-started payments map to the right status', async () => {
  setEnv(); fresh();
  const cases = [
    [{ status: 'abandoned', reference: REF, amount: 150000, currency: 'NGN', id: 1 }, 200, 'pending', 'pending', 'pending'],
    [{ status: 'failed', reference: REF, amount: 150000, currency: 'NGN', id: 1 }, 200, 'failed', 'failed', 'failed'],
    [{ status: 'success', reference: REF, amount: 100, currency: 'NGN', id: 1 }, 200, 'success', 'amount_mismatch', 'review'],
    [null, 404, 'pending', 'pending', 'pending']
  ];
  for (const [data, http, sentStatus, txStatus, expected] of cases) {
    const calls = installFetch([paystackVerify(data, http), recordRpc({ result: txStatus, transaction_status: txStatus, amount_kobo: 150000, registration_number: 'LRCT-001' })]);
    const res = mockRes(); await require('../api/verify-payment.js')(mockReq({ method: 'GET', query: { reference: REF } }), res);
    assert.equal(res.json.status, expected);
    assert.equal(calls.find((c) => c.url.endsWith('/rpc/record_payment_result')).body.p_status, sentStatus);
  }
});

test('verify: unknown reference -> 404; Paystack outage -> 502 with nothing recorded', async () => {
  setEnv(); fresh();
  installFetch([paystackVerify({ status: 'success', reference: REF, amount: 1, currency: 'NGN', id: 1 }), recordRpc({ result: 'unknown_reference' })]);
  let res = mockRes(); await require('../api/verify-payment.js')(mockReq({ method: 'GET', query: { reference: REF } }), res);
  assert.equal(res.statusCode, 404);
  const calls = installFetch([(c) => c.url.includes('/transaction/verify/') ? { status: 500, json: {} } : null]);
  res = mockRes(); await require('../api/verify-payment.js')(mockReq({ method: 'GET', query: { reference: REF } }), res);
  assert.equal(res.statusCode, 502);
  assert.equal(calls.length, 1);
});

test('verify: refuses a Paystack response for a different reference', async () => {
  setEnv(); fresh();
  const calls = installFetch([paystackVerify({ status: 'success', reference: 'LR-ZZZZZZZZZZZZZZZZ', amount: 150000, currency: 'NGN', id: 1 }), recordRpc({ result: 'paid' })]);
  const res = mockRes(); await require('../api/verify-payment.js')(mockReq({ method: 'GET', query: { reference: REF } }), res);
  assert.equal(res.statusCode, 502);
  assert.ok(!calls.some((c) => c.url.endsWith('/rpc/record_payment_result')));
});

/* ===================== /api/paystack-webhook ===================== */
const sign = (raw) => crypto.createHmac('sha512', SECRET).update(raw).digest('hex');
const chargeSuccess = (ref) => JSON.stringify({ event: 'charge.success', data: { id: 1, reference: ref, amount: 150000, status: 'success', customer: { email: 'ada@example.com' }, note: 'Ünicode ₦ and "quotes"' } }, null, 2);

test('webhook: rejects missing or wrong signatures and does nothing', async () => {
  setEnv(); fresh(); const calls = installFetch([]);
  const h = require('../api/paystack-webhook.js');
  const raw = chargeSuccess(REF);
  for (const headers of [{}, { 'x-paystack-signature': 'deadbeef' }, { 'x-paystack-signature': sign(raw + ' ') }, { 'x-paystack-signature': crypto.createHmac('sha512', 'wrong').update(raw).digest('hex') }]) {
    const res = mockRes(); await h(mockReq({ headers, rawBody: raw }), res);
    assert.equal(res.statusCode, 401);
  }
  assert.equal(calls.length, 0);
});

test('webhook: valid signed charge.success is re-verified with Paystack and recorded once per call', async () => {
  setEnv(); fresh();
  const calls = installFetch([
    paystackVerify({ id: 1, status: 'success', reference: REF, amount: 150000, currency: 'NGN', channel: 'card', paid_at: '2027-01-02T10:00:00Z' }),
    recordRpc({ result: 'paid', transaction_status: 'paid' })]);
  const raw = chargeSuccess(REF);
  const res = mockRes(); await require('../api/paystack-webhook.js')(mockReq({ headers: { 'x-paystack-signature': sign(raw) }, rawBody: raw }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.result, 'paid');
  assert.ok(calls[0].url.includes('/transaction/verify/' + REF));
  assert.equal(calls.filter((c) => c.url.endsWith('/rpc/record_payment_result')).length, 1);
});

test('webhook: a repeated delivery is acknowledged and reported as already processed', async () => {
  setEnv(); fresh();
  installFetch([paystackVerify({ id: 1, status: 'success', reference: REF, amount: 150000, currency: 'NGN' }), recordRpc({ result: 'already_processed', transaction_status: 'paid' })]);
  const raw = chargeSuccess(REF);
  const res = mockRes(); await require('../api/paystack-webhook.js')(mockReq({ headers: { 'x-paystack-signature': sign(raw) }, rawBody: raw }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.json.result, 'already_processed');
});

test('webhook: ignores other events and foreign references (always 200 so Paystack stops retrying)', async () => {
  setEnv(); fresh(); const calls = installFetch([]);
  const h = require('../api/paystack-webhook.js');
  for (const raw of [JSON.stringify({ event: 'transfer.success', data: { reference: REF } }), chargeSuccess('SOMEONE-ELSES-REF')]) {
    const res = mockRes(); await h(mockReq({ headers: { 'x-paystack-signature': sign(raw) }, rawBody: raw }), res);
    assert.equal(res.statusCode, 200); assert.equal(res.json.ignored, true);
  }
  assert.equal(calls.length, 0);
});

test('webhook: if processing fails the response is 500 so Paystack retries', async () => {
  setEnv(); fresh();
  installFetch([(c) => c.url.includes('/transaction/verify/') ? { status: 503, json: {} } : null]);
  const raw = chargeSuccess(REF);
  const res = mockRes(); await require('../api/paystack-webhook.js')(mockReq({ headers: { 'x-paystack-signature': sign(raw) }, rawBody: raw }), res);
  assert.equal(res.statusCode, 500);
});

test('webhook: works when the platform hands over an already-read raw Buffer body', async () => {
  setEnv(); fresh();
  installFetch([paystackVerify({ id: 1, status: 'success', reference: REF, amount: 150000, currency: 'NGN' }), recordRpc({ result: 'paid', transaction_status: 'paid' })]);
  const raw = chargeSuccess(REF);
  const res = mockRes(); await require('../api/paystack-webhook.js')(mockReq({ headers: { 'x-paystack-signature': sign(raw) }, body: Buffer.from(raw) }), res);
  assert.equal(res.statusCode, 200);
});

test('webhook: exports bodyParser:false so Vercel gives us the untouched raw body', () => {
  fresh();
  assert.equal(require('../api/paystack-webhook.js').config.api.bodyParser, false);
});

test('no API file ever sends the secrets to the browser or puts them in logs', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const dir = path.join(__dirname, '..', 'api');
  const files = [...fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f)), path.join(dir, '_lib', 'common.js')];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    assert.ok(!/sk_(test|live)_[A-Za-z0-9]/.test(src), f + ' contains a hard-coded Paystack key');
    assert.ok(!/console\.\w+\([^)]*(paystackKey|supabaseKey|SECRET)/.test(src), f + ' logs a secret');
  }
});
