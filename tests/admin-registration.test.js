'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const SERVICE = 'sb_secret_unit_service';
const U = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const ITEM = '11111111-1111-4111-8111-111111111111';
function env() { process.env.SUPABASE_URL = 'https://proj.supabase.co'; process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE; process.env.PAYSTACK_SECRET_KEY = 'sk_test_x'; process.env.SITE_URL = 'https://lr.example'; }
const mockRes = () => { const r = { headers: {}, statusCode: 200, body: '' }; r.setHeader = (k, v) => { r.headers[k] = v; }; r.end = (b) => { r.body = b || ''; }; Object.defineProperty(r, 'json', { get() { return JSON.parse(r.body); } }); return r; };
const mockReq = (token, body, origin) => { const s = Readable.from([]); s.method = 'POST'; s.url = '/x'; s.headers = { host: 'lr.example' }; if (token) s.headers.authorization = 'Bearer ' + token; if (origin) s.headers.origin = origin; s.body = body; return s; };
function backend(rpcResult) {
  const st = { calls: [], audit: [], roles: { 'tok-super-aaaaaaaaaaaaaaaaaaaa': ['s1', 'super_admin'], 'tok-mgr-bbbbbbbbbbbbbbbbbbbbbb': ['m1', 'event_manager'] } };
  global.fetch = async (url, o = {}) => { url = String(url); const method = o.method || 'GET'; const body = o.body ? JSON.parse(o.body) : undefined; st.calls.push({ url, method, body });
    const json = (s, j) => ({ ok: s < 300, status: s, text: async () => (j === undefined ? '' : JSON.stringify(j)) });
    if (url.endsWith('/auth/v1/user')) { const t = String(o.headers.Authorization).replace('Bearer ', ''); const r = st.roles[t]; return r ? json(200, { id: U(r[0] === 's1' ? 1 : 2), email: r[0] + '@x.test' }) : json(401, {}); }
    if (url.includes('/rest/v1/admin_users?')) { const id = /user_id=eq\.([0-9a-f-]+)/.exec(url)[1]; return json(200, id === U(1) ? [{ user_id: U(1), role: 'super_admin', email: 'gift@x.test' }] : [{ user_id: U(2), role: 'event_manager', email: 'm@x.test' }]); }
    if (url.endsWith('/rpc/issue_complimentary_registration')) return json(200, typeof rpcResult === 'function' ? rpcResult(body) : rpcResult);
    if (url.endsWith('/rest/v1/admin_audit_log')) { st.audit.push(body); return json(201); }
    throw new Error('Unexpected fetch ' + method + ' ' + url); };
  return st;
}
const good = (o) => Object.assign({ action: 'complimentary', item_type: 'event', item_id: ITEM, full_name: 'Dr Speaker', email: 'Speaker@Example.com', phone: '0801', note: 'Keynote speaker' }, o || {});
const call = async (token, body, origin) => { delete require.cache[require.resolve('../api/admin-registration.js')]; const res = mockRes(); await require('../api/admin-registration.js')(mockReq(token, body, origin), res); return res; };
const SUPER = 'tok-super-aaaaaaaaaaaaaaaaaaaa', MGR = 'tok-mgr-bbbbbbbbbbbbbbbbbbbbbb';

test('only a signed-in Super Admin may issue complimentary registrations', async () => {
  env(); const st = backend({ result: 'issued', registration_number: 'LRCT-020' });
  assert.equal((await call(undefined, good())).statusCode, 401);
  assert.equal((await call('tok-unknown-ccccccccccccccccccc', good())).statusCode, 401);
  assert.equal((await call(MGR, good())).statusCode, 403);
  assert.equal((await call(SUPER, good(), 'https://evil.example')).statusCode, 403);
  assert.ok(!st.calls.some((c) => c.url.endsWith('/rpc/issue_complimentary_registration')), 'the database function was never reached');
});
test('issues the registration, normalises details, records the issuer, writes the audit log', async () => {
  env(); const st = backend({ result: 'issued', registration_number: 'LRCT-020' });
  const r = await call(SUPER, good({ override_capacity: true })); assert.equal(r.statusCode, 200, r.body); assert.equal(r.json.registration_number, 'LRCT-020');
  const b = st.calls.find((c) => c.url.endsWith('/rpc/issue_complimentary_registration')).body;
  assert.equal(b.p_email, 'speaker@example.com'); assert.equal(b.p_note, 'Keynote speaker'); assert.equal(b.p_issued_by, 'gift@x.test'); assert.equal(b.p_override_capacity, true); assert.deepEqual(b.p_answers, {});
  assert.equal(st.audit.length, 1); assert.equal(st.audit[0].action, 'registration.complimentary'); assert.equal(st.audit[0].details.registration_number, 'LRCT-020');
  assert.ok(!r.body.includes(SERVICE));
});
test('capacity override defaults to off and only an explicit true turns it on', async () => {
  env(); const st = backend({ result: 'issued', registration_number: 'X-1' });
  for (const v of [undefined, false, 'true', 1, 'yes']) { await call(SUPER, good({ override_capacity: v })); }
  assert.deepEqual(st.calls.filter((c) => c.url.endsWith('/issue_complimentary_registration')).map((c) => c.body.p_override_capacity), [false, false, false, false, false]);
});
test('validation: a written reason is mandatory; names, emails, ids and value types are checked', async () => {
  env(); const st = backend({ result: 'issued', registration_number: 'X-1' });
  for (const bad of [good({ note: '  ' }), good({ note: 'ab' }), good({ note: undefined }), good({ full_name: 'A' }), good({ email: 'nope' }), good({ item_type: 'x' }), good({ item_id: 'abc' }), good({ action: 'delete' }), good({ note: ['Keynote speaker'] })]) {
    assert.equal((await call(SUPER, bad)).statusCode, 400, JSON.stringify(bad));
  }
  assert.ok(!st.calls.some((c) => c.url.includes('/rpc/')));
});
test('database verdicts become clear messages and nothing is audited', async () => {
  env();
  for (const [result, status, code] of [[{ result: 'full' }, 409, 'full'], [{ result: 'already_registered', registration_number: 'LRCT-004' }, 409, 'already_registered'], [{ result: 'not_found' }, 404, 'not_found']]) {
    const st = backend(result); const r = await call(SUPER, good()); assert.equal(r.statusCode, status); assert.equal(r.json.error, code); assert.equal(st.audit.length, 0);
  }
  backend({ result: 'weird' }); const r = await call(SUPER, good()); assert.equal(r.statusCode, 500); assert.ok(!r.body.includes('weird'));
});
