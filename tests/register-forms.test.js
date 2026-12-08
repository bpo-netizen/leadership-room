'use strict';
// node --test tests/register-forms.test.js   (Supabase + Paystack are simulated)
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const SECRET = 'sk_test_unit_secret', SERVICE = 'sb_secret_unit_service';
const EVENT_ID = '11111111-1111-4111-8111-111111111111';
function setEnv() { process.env.SUPABASE_URL = 'https://proj.supabase.co'; process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE; process.env.PAYSTACK_SECRET_KEY = SECRET; process.env.SITE_URL = 'https://lr.example'; }
function mockRes() { const res = { headers: {}, statusCode: 200, body: '' }; res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; }; res.end = (b) => { res.body = b || ''; }; Object.defineProperty(res, 'json', { get() { return JSON.parse(res.body); } }); return res; }
function mockReq(body) { const s = Readable.from([]); s.method = 'POST'; s.headers = { host: 'lr.example' }; s.body = body; s.url = '/api/register'; return s; }
function installFetch(handlers) {
  const calls = [];
  global.fetch = async (url, opts = {}) => { const call = { url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : undefined }; calls.push(call);
    for (const h of handlers) { const out = await h(call); if (out) return { ok: out.status >= 200 && out.status < 300, status: out.status, text: async () => (out.json === undefined ? '' : JSON.stringify(out.json)) }; }
    throw new Error('Unexpected fetch: ' + call.method + ' ' + call.url); };
  return calls;
}
const item = (over) => Object.assign({ id: EVENT_ID, title: 'Campus Tour', status: 'published', registration_type: 'built_in', registration_open: true, min_amount_ngn: 1500, pricing_mode: 'minimum', registration_deadline: null, capacity: null, form_config: {} }, over || {});
const lookup = (it) => (c) => c.url.includes('/rest/v1/events?') ? { status: 200, json: it ? [it] : [] } : null;
const rpc = (result) => (c) => c.url.endsWith('/rpc/begin_registration') ? { status: 200, json: Object.assign({ registration_id: 'rid', registration_number: 'LRCT-001', reference: c.body.p_reference }, result || { result: 'started' }) } : null;
const paystack = (c) => c.url.includes('/transaction/initialize') ? { status: 200, json: { status: true, data: { authorization_url: 'https://checkout.paystack.com/x', reference: c.body.reference } } } : null;
const form = (over) => Object.assign({ item_type: 'event', item_id: EVENT_ID, full_name: 'Ada Obi', email: 'ada@example.com', phone: '08012345678', institution: 'OOU', department: 'CS', reason: 'Learn', amount_ngn: 1500 }, over || {});
const run = async (body) => { delete require.cache[require.resolve('../api/register.js')]; const res = mockRes(); await require('../api/register.js')(mockReq(body), res); return res; };
const beginCall = (calls) => calls.find((c) => c.url.endsWith('/rpc/begin_registration'));

/* ---------- the form rules module ---------- */
test('form rules: no config reproduces the original form exactly', () => {
  const { resolveForm } = require('../api/_lib/form');
  for (const cfg of [undefined, null, {}, [], 'x', 5, { builtin: 'x' }, { fields: 'x' }]) {
    const f = resolveForm(cfg);
    assert.deepEqual(f.builtin, { phone: { show: true, required: true }, institution: { show: true, required: false }, department: { show: true, required: false }, reason: { show: true, required: false } });
    assert.deepEqual(f.fields, []);
  }
});
test('form rules: a hidden field can never be required; malformed custom fields are dropped', () => {
  const { resolveForm } = require('../api/_lib/form');
  const f = resolveForm({ builtin: { phone: { show: false, required: true } }, fields: [{ key: 'a', label: 'A', type: 'text' }, { key: 5, label: 'x', type: 'text' }, { key: 'b', label: 'B', type: 'weird' }, null, 'x'] });
  assert.deepEqual(f.builtin.phone, { show: false, required: false });
  assert.deepEqual(f.fields.map((x) => x.key), ['a']);
});

/* ---------- default form: unchanged behaviour ---------- */
test('default form: phone is still required and format-checked; optional fields stay optional', async () => {
  setEnv();
  for (const phone of ['', 'abc', '12']) { const calls = installFetch([lookup(item())]); const r = await run(form({ phone })); assert.equal(r.statusCode, 400, phone); assert.equal(calls.length, 1); }
  const calls = installFetch([lookup(item()), rpc(), paystack]);
  const r = await run(form({ institution: '', department: '', reason: '' })); assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(beginCall(calls).body.p_answers, {});
});

/* ---------- configurable standard fields ---------- */
test('wrong-typed values (arrays/objects) are rejected for standard fields too', async () => {
  setEnv();
  for (const bad of [{ phone: ['08012345678'] }, { institution: { a: 1 } }, { department: ['x'] }, { reason: [1] }]) {
    const calls = installFetch([lookup(item())]); const r = await run(form(bad));
    assert.equal(r.statusCode, 400, JSON.stringify(bad)); assert.equal(calls.length, 1);
  }
});
test('standard fields: hidden fields are discarded even if a hacker sends them; optional phone may be empty', async () => {
  setEnv();
  const cfg = { builtin: { phone: { show: false }, institution: { show: false }, department: { show: true, required: true }, reason: { show: true, required: false } } };
  const calls = installFetch([lookup(item({ form_config: cfg })), rpc(), paystack]);
  const r = await run(form({ phone: '08099999999', institution: 'Sneaky Uni', department: 'Law' })); assert.equal(r.statusCode, 200, r.body);
  const b = beginCall(calls).body; assert.equal(b.p_phone, ''); assert.equal(b.p_institution, ''); assert.equal(b.p_department, 'Law');
});
test('standard fields: a field the organiser made required is enforced by the server', async () => {
  setEnv();
  const cfg = { builtin: { department: { show: true, required: true }, phone: { show: true, required: false } } };
  let calls = installFetch([lookup(item({ form_config: cfg }))]);
  let r = await run(form({ department: '  ' })); assert.equal(r.statusCode, 400); assert.equal(r.json.error, 'missing_department'); assert.equal(calls.length, 1);
  installFetch([lookup(item({ form_config: cfg })), rpc(), paystack]);
  r = await run(form({ phone: '' })); assert.equal(r.statusCode, 200, 'phone optional here, so empty is fine');
  installFetch([lookup(item({ form_config: cfg }))]);
  r = await run(form({ phone: 'abc' })); assert.equal(r.json.error, 'invalid_phone', 'but a phone that IS given must be valid');
});

/* ---------- custom questions ---------- */
const customCfg = { fields: [
  { key: 'year', label: 'Year of study', type: 'select', required: true, options: ['100L', '200L', '300L'] },
  { key: 'diet', label: 'Dietary needs', type: 'text' },
  { key: 'about', label: 'Tell us more', type: 'textarea' },
  { key: 'consent', label: 'I agree to be photographed', type: 'checkbox', required: true }
] };
test('custom questions: valid answers are saved with the registration, typed correctly', async () => {
  setEnv(); const calls = installFetch([lookup(item({ form_config: customCfg })), rpc(), paystack]);
  const r = await run(form({ answers: { year: '200L', diet: '  Vegetarian ', about: 'x'.repeat(2000), consent: true } })); assert.equal(r.statusCode, 200, r.body);
  const a = beginCall(calls).body.p_answers;
  assert.equal(a.year, '200L'); assert.equal(a.diet, 'Vegetarian'); assert.equal(a.about.length, 1000, 'long text is capped'); assert.strictEqual(a.consent, true);
});
test('custom questions: required ones are enforced; options must match exactly; checkbox must be ticked', async () => {
  setEnv();
  const cases = [
    [{ diet: 'x', consent: true }, 'missing_answer'],                          // select required, missing
    [{ year: '400L', consent: true }, 'invalid_answer'],                       // not a listed option
    [{ year: '200L' }, 'missing_answer'],                                      // consent not ticked
    [{ year: '200L', consent: false }, 'missing_answer'],
    [{ year: ['200L'], consent: true }, 'invalid_answer'],                     // wrong type
    [{ year: { toString: 'x' }, consent: true }, 'invalid_answer']
  ];
  for (const [answers, code] of cases) {
    const calls = installFetch([lookup(item({ form_config: customCfg }))]);
    const r = await run(form({ answers })); assert.equal(r.statusCode, 400, JSON.stringify(answers)); assert.equal(r.json.error, code, JSON.stringify(answers)); assert.equal(calls.length, 1, 'nothing created');
  }
});
test('custom questions: unknown/dangerous answer keys are dropped; non-object answers are treated as empty', async () => {
  setEnv();
  let calls = installFetch([lookup(item({ form_config: customCfg })), rpc(), paystack]);
  let r = await run(form({ answers: JSON.parse('{"year":"100L","consent":"on","__proto__":{"admin":true},"constructor":"x","email":"evil@x.com","sneaky":"y"}') })); assert.equal(r.statusCode, 200, r.body);
  const a = beginCall(calls).body.p_answers; assert.deepEqual(Object.keys(a).sort(), ['about', 'consent', 'diet', 'year']); assert.equal(a.consent, true);
  calls = installFetch([lookup(item({ form_config: customCfg }))]);
  r = await run(form({ answers: 'nope' })); assert.equal(r.statusCode, 400);
  assert.equal(({}).admin, undefined, 'no prototype pollution');
});
test('custom questions: an optional unanswered dropdown is stored as empty, not rejected', async () => {
  setEnv(); const cfg = { fields: [{ key: 'size', label: 'T-shirt size', type: 'select', options: ['S', 'M'] }] };
  const calls = installFetch([lookup(item({ form_config: cfg })), rpc(), paystack]);
  const r = await run(form()); assert.equal(r.statusCode, 200); assert.equal(beginCall(calls).body.p_answers.size, '');
});

/* ---------- pricing modes ---------- */
test('fixed price: the amount comes from the database; whatever the browser sends is ignored', async () => {
  setEnv();
  for (const sent of [1, 1500, 999999, 'abc', undefined]) {
    const calls = installFetch([lookup(item({ pricing_mode: 'fixed', min_amount_ngn: 5000 })), rpc(), paystack]);
    const r = await run(form({ amount_ngn: sent })); assert.equal(r.statusCode, 200, String(sent));
    assert.equal(beginCall(calls).body.p_amount_kobo, 500000); assert.equal(calls.find((c) => c.url.includes('initialize')).body.amount, 500000);
  }
});
test('minimum price: still enforced and may be exceeded (unchanged)', async () => {
  setEnv(); installFetch([lookup(item({ min_amount_ngn: 2000 }))]);
  assert.equal((await run(form({ amount_ngn: 1999 }))).json.error, 'amount_too_low');
  const calls = installFetch([lookup(item({ min_amount_ngn: 2000 })), rpc(), paystack]);
  assert.equal((await run(form({ amount_ngn: 3000 }))).statusCode, 200); assert.equal(beginCall(calls).body.p_amount_kobo, 300000);
});
test('an unrecognised pricing_mode falls back to the safe, original minimum behaviour', async () => {
  setEnv(); installFetch([lookup(item({ pricing_mode: 'whatever' }))]);
  assert.equal((await run(form({ amount_ngn: 100 }))).json.error, 'amount_too_low');
});
test('free programme: confirmed immediately, no Paystack call, no reference, amount forced to zero', async () => {
  setEnv();
  const calls = installFetch([lookup(item({ pricing_mode: 'free', min_amount_ngn: null })), rpc({ result: 'confirmed', registration_number: 'LRCT-012' })]);
  const r = await run(form({ amount_ngn: 99999 })); assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json.confirmed, true); assert.equal(r.json.registration_number, 'LRCT-012'); assert.equal(r.json.authorization_url, undefined);
  const b = beginCall(calls).body; assert.equal(b.p_amount_kobo, 0); assert.equal(b.p_reference, null);
  assert.ok(!calls.some((c) => c.url.includes('paystack')), 'Paystack is never contacted for a free programme');
  assert.ok(!r.body.includes(SERVICE) && !r.body.includes(SECRET));
});
test('free programme: the same custom-question rules still apply', async () => {
  setEnv(); const calls = installFetch([lookup(item({ pricing_mode: 'free', form_config: customCfg }))]);
  assert.equal((await run(form({ answers: {} }))).statusCode, 400); assert.equal(calls.length, 1);
});

/* ---------- deadline, capacity, closed, duplicates ---------- */
test('deadline: a passed deadline is refused before anything is created; a future one is accepted', async () => {
  setEnv(); let calls = installFetch([lookup(item({ registration_deadline: new Date(Date.now() - 60000).toISOString() }))]);
  let r = await run(form()); assert.equal(r.statusCode, 409); assert.match(r.json.message, /closed/); assert.equal(calls.length, 1);
  installFetch([lookup(item({ registration_deadline: new Date(Date.now() + 86400000).toISOString() })), rpc(), paystack]);
  assert.equal((await run(form())).statusCode, 200);
});
test('database verdicts are translated: full, closed (race), already registered (free or paid)', async () => {
  setEnv();
  installFetch([lookup(item({ capacity: 5 })), rpc({ result: 'full' })]);
  let r = await run(form()); assert.equal(r.statusCode, 409); assert.equal(r.json.error, 'full'); assert.match(r.json.message, /taken/);
  installFetch([lookup(item()), rpc({ result: 'closed', reason: 'deadline' })]);
  r = await run(form()); assert.equal(r.statusCode, 409); assert.equal(r.json.error, 'registration_closed');
  const calls = installFetch([lookup(item({ pricing_mode: 'free' })), rpc({ result: 'already_registered', registration_number: 'LRCT-004', status: 'free' })]);
  r = await run(form()); assert.equal(r.statusCode, 409); assert.equal(r.json.error, 'already_registered'); assert.match(r.json.message, /LRCT-004/);
  assert.ok(!calls.some((c) => c.url.includes('paystack')));
});
test('an unexpected database answer becomes a generic error', async () => {
  setEnv(); installFetch([lookup(item()), rpc({ result: 'banana' })]);
  const r = await run(form()); assert.equal(r.statusCode, 500); assert.ok(!r.body.includes('banana'));
});
test('Paystack failure still marks the attempt failed (paid modes)', async () => {
  setEnv(); const calls = installFetch([lookup(item({ pricing_mode: 'fixed', min_amount_ngn: 3000 })), rpc(), (c) => c.url.includes('initialize') ? { status: 400, json: { status: false, message: 'nope' } } : null, (c) => c.url.endsWith('/rpc/record_payment_result') ? { status: 200, json: { result: 'failed' } } : null]);
  const r = await run(form()); assert.equal(r.statusCode, 502); assert.equal(calls.find((c) => c.url.endsWith('/rpc/record_payment_result')).body.p_status, 'failed');
});
