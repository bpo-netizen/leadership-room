'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const SERVICE = 'sb_secret_unit_service';
const U = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const SCOPE = { type: 'event', id: '11111111-1111-4111-8111-111111111111' };
const CODE = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
function env() { Object.assign(process.env, { SUPABASE_URL: 'https://proj.supabase.co', SUPABASE_SERVICE_ROLE_KEY: SERVICE, PAYSTACK_SECRET_KEY: 'sk_test_x', SITE_URL: 'https://lr.example' }); }
const mockRes = () => { const r = { headers: {}, statusCode: 200, body: '' }; r.setHeader = (k, v) => { r.headers[k] = v; }; r.end = (b) => { r.body = b || ''; }; Object.defineProperty(r, 'json', { get() { return JSON.parse(r.body); } }); return r; };
const mockReq = (o = {}) => { const s = Readable.from([]); s.method = o.method || 'POST'; s.url = '/x'; s.headers = Object.assign({ host: 'lr.example' }, o.headers || {}); if (o.token) s.headers.authorization = 'Bearer ' + o.token; s.body = o.body; return s; };
function backend(rpcs = {}) {
  const st = { calls: [], rpc: [] };
  global.fetch = async (url, o = {}) => { url = String(url); const body = o.body ? JSON.parse(o.body) : undefined; st.calls.push({ url, body });
    const json = (s, j) => ({ ok: s < 300, status: s, text: async () => (j === undefined ? '' : JSON.stringify(j)) });
    if (url.endsWith('/auth/v1/user')) { const t = String(o.headers.Authorization).replace('Bearer ', ''); return t.startsWith('tok-') ? json(200, { id: U(Number(t.slice(4, 5)) + 100), email: 'jwt-email@x.test' }) : json(401, {}); }
    if (url.includes('/rest/v1/admin_users?')) { const id = /user_id=eq\.([0-9a-f-]+)/.exec(url)[1]; return json(200, [{ user_id: id, role: ['super_admin', 'event_manager', 'checkin_staff'][Number(id.slice(-3)) - 101], scope_all: false, email: 'db-email@x.test' }]); }
    const m = /\/rpc\/([a-z_]+)$/.exec(url);
    if (m) { st.rpc.push({ fn: m[1], args: body }); const r = rpcs[m[1]]; return json(200, typeof r === 'function' ? r(body) : r === undefined ? null : r); }
    throw new Error('Unexpected fetch ' + url); };
  return st;
}
const T1 = 'tok-0-aaaaaaaaaaaaaaaaaaaaaaaa', T2 = 'tok-1-bbbbbbbbbbbbbbbbbbbbbbbb', T3 = 'tok-2-cccccccccccccccccccccccc';   // super, manager, staff
const call = async (o) => { for (const k of Object.keys(require.cache)) if (k.includes('/api/')) delete require.cache[k]; const res = mockRes(); await require('../api/checkin.js')(mockReq(o), res); return res; };

test('extractCode: the QR link, a bare code, capitals and surrounding text all work; everything else does not', () => {
  env(); const { extractCode } = require('../api/checkin.js');
  for (const ok of ['https://lr.example/ticket.html?t=' + CODE, ' ' + CODE + ' ', CODE.toUpperCase(), 'http://localhost:3000/ticket.html?x=1&t=' + CODE + '&y=2', 'https://other.example/ticket.html?t=' + CODE.toUpperCase()]) assert.equal(extractCode(ok), CODE, ok);
  for (const bad of ['', '   ', 'hello', CODE.slice(1), CODE + 'a', 'https://lr.example/ticket.html?t=' + CODE + '0', 'https://lr.example/?t=' + CODE.slice(0, 31), 'https://lr.example/ticket.html?token=' + CODE, null, undefined, 5, [CODE], { t: CODE }, 'x'.repeat(5000)]) assert.equal(extractCode(bad), null, String(bad).slice(0, 40));
});

test('requires POST, same origin and a signed-in administrator', async () => {
  env(); backend();
  assert.equal((await call({ method: 'GET', token: T3 })).statusCode, 405);
  assert.equal((await call({ token: T3, body: { action: 'programmes' }, headers: { origin: 'https://evil.example' } })).statusCode, 403);
  assert.equal((await call({ body: { action: 'programmes' } })).statusCode, 401);
  assert.equal((await call({ token: 'bad-token-aaaaaaaaaaaaaaaaaaaaaaa', body: { action: 'programmes' } })).statusCode, 401);
});

test('the person checking in is taken from the verified token, never from the request body', async () => {
  env(); const st = backend({ perform_checkin: { result: 'checked_in', full_name: 'Ada' }, checkin_stats: { result: 'ok', confirmed: 10, checked_in: 3 } });
  const r = await call({ token: T3, body: { action: 'scan', scope: SCOPE, code: CODE, p_user: U(999), user_id: U(999), p_email: 'evil@x.test', email: 'evil@x.test', role: 'super_admin' } });
  assert.equal(r.statusCode, 200); const a = st.rpc.find((x) => x.fn === 'perform_checkin').args;
  assert.equal(a.p_user, U(102)); assert.equal(a.p_email, 'db-email@x.test'); assert.equal(a.p_code, CODE); assert.equal(a.p_method, 'qr'); assert.equal(a.p_scope_type, 'event'); assert.equal(a.p_scope_id, SCOPE.id); assert.equal(a.p_registration, null);
});

test('scan: success returns the person and live counts; secrets are never exposed', async () => {
  env(); backend({ perform_checkin: { result: 'checked_in', full_name: 'Ada Obi', registration_number: 'LRCT-001', programme: 'Campus Tour' }, checkin_stats: { result: 'ok', confirmed: 120, checked_in: 37, recent: [] } });
  const r = await call({ token: T3, body: { action: 'scan', scope: SCOPE, code: 'https://lr.example/ticket.html?t=' + CODE } }); const j = r.json;
  assert.deepEqual([r.statusCode, j.ok, j.result, j.full_name, j.registration_number, j.counts], [200, true, 'checked_in', 'Ada Obi', 'LRCT-001', { confirmed: 120, checked_in: 37 }]);
  assert.ok(!r.body.includes(SERVICE) && !r.body.includes('recent'));
});

test('scan: every outcome the door can meet is passed through as a normal result', async () => {
  env();
  for (const result of ['already_checked_in', 'not_found', 'not_confirmed', 'wrong_programme']) {
    backend({ perform_checkin: { result, full_name: 'X', checked_in_at: '2026-12-09T10:00:00Z', checked_in_by: 'a@b.c' }, checkin_stats: { result: 'ok', confirmed: 5, checked_in: 2 } });
    const r = await call({ token: T3, body: { action: 'scan', scope: SCOPE, code: CODE } }); assert.equal(r.statusCode, 200); assert.equal(r.json.result, result);
  }
  backend({ perform_checkin: { result: 'forbidden' } }); const f = await call({ token: T3, body: { action: 'scan', scope: SCOPE, code: CODE } }); assert.deepEqual([f.statusCode, f.json.result], [200, 'forbidden']);
});

test('scan: a QR that is not a Leadership Room ticket never reaches the database', async () => {
  env(); const st = backend({});
  for (const code of ['https://example.com/menu', 'hello', '', null, 42, { t: CODE }, ['x']]) { const r = await call({ token: T3, body: { action: 'scan', scope: SCOPE, code } }); assert.equal(r.statusCode, 200); assert.equal(r.json.result, 'not_a_ticket'); }
  assert.ok(!st.rpc.some((x) => x.fn === 'perform_checkin'));
});

test('a programme must be chosen and must be valid, for every action that needs one', async () => {
  env(); const st = backend({});
  for (const action of ['scan', 'lookup', 'checkin', 'stats']) for (const scope of [undefined, null, 'event', {}, { type: 'event' }, { type: 'event', id: 'x' }, { type: 'user', id: SCOPE.id }, { type: ['event'], id: SCOPE.id }, { type: 'event', id: [SCOPE.id] }]) {
    const r = await call({ token: T3, body: { action, scope, code: CODE, query: 'ada', registration_id: U(5) } }); assert.equal(r.statusCode, 400, action + ' ' + JSON.stringify(scope)); assert.equal(r.json.error, 'choose_programme'); }
  assert.equal(st.rpc.length, 0);
});

test('manual check-in: needs a valid registration id; records the manual method', async () => {
  env(); const st = backend({ perform_checkin: { result: 'checked_in' }, checkin_stats: { result: 'ok', confirmed: 1, checked_in: 1 } });
  for (const registration_id of [undefined, 'x', 5, [U(5)], null]) assert.equal((await call({ token: T3, body: { action: 'checkin', scope: SCOPE, registration_id } })).statusCode, 400);
  const r = await call({ token: T3, body: { action: 'checkin', scope: SCOPE, registration_id: U(5) } }); assert.equal(r.statusCode, 200);
  const a = st.rpc.find((x) => x.fn === 'perform_checkin').args; assert.equal(a.p_method, 'manual'); assert.equal(a.p_registration, U(5)); assert.equal(a.p_code, null);
});

test('look-up: passes a bounded text query; rejects non-text; maps permission failures', async () => {
  env(); const st = backend({ checkin_lookup: { result: 'ok', matches: [{ full_name: 'Ada', email_hint: 'a***@x.test' }] } });
  const r = await call({ token: T3, body: { action: 'lookup', scope: SCOPE, query: 'ada' } }); assert.equal(r.json.matches.length, 1);
  await call({ token: T3, body: { action: 'lookup', scope: SCOPE, query: 'z'.repeat(500) } }); assert.equal(st.rpc.filter((x) => x.fn === 'checkin_lookup').pop().args.p_query.length, 80);
  for (const query of [undefined, 5, ['a'], { a: 1 }, null]) assert.equal((await call({ token: T3, body: { action: 'lookup', scope: SCOPE, query } })).statusCode, 400);
  backend({ checkin_lookup: { result: 'forbidden' } }); assert.equal((await call({ token: T3, body: { action: 'lookup', scope: SCOPE, query: 'ada' } })).statusCode, 403);
});

test('stats and programmes are passed through; a programme that is not theirs is a 403', async () => {
  env(); backend({ checkin_programmes: [{ type: 'event', id: SCOPE.id, title: 'Campus Tour' }], checkin_stats: { result: 'ok', confirmed: 9, checked_in: 4, recent: [{ full_name: 'Ada' }] } });
  assert.equal((await call({ token: T3, body: { action: 'programmes' } })).json.programmes[0].title, 'Campus Tour');
  assert.equal((await call({ token: T3, body: { action: 'stats', scope: SCOPE } })).json.checked_in, 4);
  backend({ checkin_stats: { result: 'forbidden' } }); assert.equal((await call({ token: T3, body: { action: 'stats', scope: SCOPE } })).statusCode, 403);
  backend({ checkin_programmes: null }); assert.deepEqual((await call({ token: T3, body: { action: 'programmes' } })).json.programmes, []);
});

test('undo: valid id required; the database decides who may; success and forbidden mapped', async () => {
  env(); const st = backend({ undo_checkin: { result: 'undone', full_name: 'Ada' } });
  for (const registration_id of [undefined, 'x', 7, [U(5)]]) assert.equal((await call({ token: T2, body: { action: 'undo', registration_id } })).statusCode, 400);
  const ok = await call({ token: T2, body: { action: 'undo', registration_id: U(5) } }); assert.deepEqual([ok.statusCode, ok.json.result], [200, 'undone']);
  assert.deepEqual(st.rpc.find((x) => x.fn === 'undo_checkin').args, { p_registration: U(5), p_user: U(101), p_email: 'db-email@x.test' });
  backend({ undo_checkin: { result: 'forbidden' } }); const f = await call({ token: T3, body: { action: 'undo', registration_id: U(5) } }); assert.equal(f.statusCode, 403); assert.match(f.json.message, /Event Manager or Super Admin/);
  backend({ undo_checkin: { result: 'not_checked_in' } }); assert.equal((await call({ token: T2, body: { action: 'undo', registration_id: U(5) } })).json.result, 'not_checked_in');
});

test('unknown action, bad body, missing config and database failures never leak details', async () => {
  env(); backend({}); assert.equal((await call({ token: T3, body: { action: 'explode', scope: SCOPE } })).statusCode, 400);
  assert.equal((await call({ token: T3, body: 'nope' })).statusCode, 400);
  const real = global.fetch; global.fetch = async (u, o) => { if (String(u).includes('/rpc/perform_checkin')) throw new Error('boom ' + SERVICE); return real(u, o); };
  const logs = []; const oe = console.error; console.error = (...a) => logs.push(a.join(' '));
  try { const r = await call({ token: T3, body: { action: 'scan', scope: SCOPE, code: CODE } }); assert.equal(r.statusCode, 500); assert.ok(!r.body.includes(SERVICE) && !r.body.includes('boom')); } finally { console.error = oe; }
  delete process.env.SUPABASE_URL; backend({}); const m = await call({ token: T3, body: { action: 'programmes' } }); assert.equal(m.statusCode, 500); assert.ok(!m.body.includes('SUPABASE'));
});

test('the counts are a nicety: if they fail, the check-in result still comes back', async () => {
  env(); backend({ perform_checkin: { result: 'checked_in', full_name: 'Ada' }, checkin_stats: () => { throw new Error('stats down'); } });
  const real = global.fetch; global.fetch = async (u, o) => (String(u).includes('/rpc/checkin_stats') ? { ok: false, status: 500, text: async () => 'down' } : real(u, o));
  const r = await call({ token: T3, body: { action: 'scan', scope: SCOPE, code: CODE } }); assert.equal(r.statusCode, 200); assert.equal(r.json.result, 'checked_in'); assert.equal(r.json.counts, undefined);
});
