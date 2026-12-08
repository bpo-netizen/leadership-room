'use strict';
// node --test tests/admin-users.test.js     (Supabase + Auth are simulated; no network)
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const SERVICE = 'sb_secret_unit_test_value';
const U = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const SUPER = U(1), MGR = U(2), STAFF = U(3), NOADMIN = U(4);
const EV_A = '11111111-1111-4111-8111-111111111111', ED_1 = '22222222-2222-4222-8222-222222222222';
const GHOST = '33333333-3333-4333-8333-333333333333';

function env() {
  process.env.SUPABASE_URL = 'https://proj.supabase.co'; process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE;
  process.env.PAYSTACK_SECRET_KEY = 'sk_test_x'; process.env.SITE_URL = 'https://lr.example';
}
function mockRes() {
  const res = { headers: {}, statusCode: 200, body: '' };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.end = (b) => { res.body = b || ''; };
  Object.defineProperty(res, 'json', { get() { return JSON.parse(res.body); } });
  return res;
}
function mockReq({ method = 'POST', token, body, origin } = {}) {
  const s = Readable.from([]); s.method = method; s.url = '/api/admin-users';
  s.headers = { host: 'lr.example' };
  if (token) s.headers.authorization = 'Bearer ' + token;
  if (origin) s.headers.origin = origin;
  s.body = body; return s;
}

/* A stateful fake of Supabase REST + Auth. */
function fakeBackend(opts = {}) {
  const st = {
    sessions: { 'token-super-aaaaaaaaaaaaaaaa': SUPER, 'token-mgr-bbbbbbbbbbbbbbbbbbb': MGR, 'token-staff-ccccccccccccccccc': STAFF, 'token-noadmin-dddddddddddddd': NOADMIN },
    authUsers: [
      { id: SUPER, email: 'gift@example.test' }, { id: MGR, email: 'mgr@example.test' }, { id: STAFF, email: 'staff@example.test' },
      { id: NOADMIN, email: 'existing.person@example.test' }
    ],
    admin_users: [
      { user_id: SUPER, email: 'gift@example.test', full_name: 'Gift', role: 'super_admin', scope_all: false, created_at: '2026-01-01' },
      { user_id: MGR, email: 'mgr@example.test', full_name: 'Mgr', role: 'event_manager', scope_all: false, created_at: '2026-01-02' },
      { user_id: STAFF, email: 'staff@example.test', full_name: 'Staff', role: 'checkin_staff', scope_all: false, created_at: '2026-01-03' }
    ],
    admin_scopes: [{ user_id: MGR, event_id: EV_A, edition_id: null }],
    events: [{ id: EV_A, title: 'Campus Tour' }], editions: [{ id: ED_1, title: 'Edition 1' }],
    audit: [], calls: [], nextUser: 100, failScopeInsert: !!opts.failScopeInsert
  };
  const json = (status, j) => ({ ok: status >= 200 && status < 300, status, text: async () => (j === undefined ? '' : JSON.stringify(j)) });
  global.fetch = async (url, o = {}) => {
    url = String(url); const method = o.method || 'GET'; const body = o.body ? JSON.parse(o.body) : undefined;
    st.calls.push({ url, method, body, headers: o.headers || {} });
    const path = url.replace('https://proj.supabase.co', '');
    if (path === '/auth/v1/user') {
      const tok = String((o.headers.Authorization || '')).replace('Bearer ', ''); const id = st.sessions[tok];
      return id ? json(200, { id, email: (st.authUsers.find((u) => u.id === id) || {}).email }) : json(401, { message: 'bad jwt' });
    }
    if (path.startsWith('/auth/v1/admin/users') ) {
      if (method === 'POST') {
        if (st.authUsers.some((u) => u.email === body.email)) return json(422, { error_code: 'email_exists', msg: 'exists' });
        const u = { id: U(st.nextUser++), email: body.email, password: body.password }; st.authUsers.push(u); return json(200, { id: u.id, email: u.email });
      }
      if (method === 'GET') return json(200, { users: st.authUsers });
      if (method === 'PUT') { const id = path.split('/').pop(); const u = st.authUsers.find((x) => x.id === id); if (!u) return json(404, {}); u.password = body.password; return json(200, { id }); }
      if (method === 'DELETE') { const id = path.split('/').pop(); st.authUsers = st.authUsers.filter((x) => x.id !== id); return json(200, {}); }
    }
    const m = /^\/rest\/v1\/([a-z_]+)(\?(.*))?$/.exec(path);
    if (m) {
      const table = m[1]; const q = new URLSearchParams(m[3] || ''); const rows = st[table];
      const match = (r) => [...q.entries()].every(([k, v]) => !v.startsWith('eq.') || String(r[k]) === decodeURIComponent(v.slice(3)));
      if (method === 'GET') return json(200, rows.filter(match));
      if (method === 'POST') {
        const arr = Array.isArray(body) ? body : [body];
        if (table === 'admin_scopes' && st.failScopeInsert) return json(400, { message: 'scope insert failed' });
        if (table === 'admin_users' && rows.some((r) => r.user_id === arr[0].user_id)) return json(409, { message: 'duplicate' });
        arr.forEach((r) => rows.push(Object.assign({ created_at: 'now' }, r))); if (table === 'admin_log') {} return json(201, null);
      }
      if (method === 'PATCH') {
        const hit = rows.filter(match);
        if (table === 'admin_users' && body.role && body.role !== 'super_admin' && hit.some((h) => h.role === 'super_admin') && rows.filter((r) => r.role === 'super_admin').length <= 1)
          return json(400, { message: 'The last super admin cannot be removed or demoted. Make another super admin first.' });
        hit.forEach((h) => Object.assign(h, body)); return json(200, null);
      }
      if (method === 'DELETE') {
        const hit = rows.filter(match);
        if (table === 'admin_users' && hit.some((h) => h.role === 'super_admin') && rows.filter((r) => r.role === 'super_admin').length <= 1)
          return json(400, { message: 'The last super admin cannot be removed or demoted. Make another super admin first.' });
        st[table] = rows.filter((r) => !hit.includes(r)); if (table === 'admin_users') st.admin_scopes = st.admin_scopes.filter((s) => !hit.some((h) => h.user_id === s.user_id)); return json(200, null);
      }
    }
    throw new Error('Unexpected fetch: ' + method + ' ' + url);
  };
  // audit table is named admin_audit_log in the real API
  Object.defineProperty(st, 'admin_audit_log', { get() { return st.audit; }, set(v) { st.audit = v; } });
  return st;
}
function load() { for (const k of Object.keys(require.cache)) if (k.includes('/api/')) delete require.cache[k]; return require('../api/admin-users.js'); }
async function call(over) { const res = mockRes(); await load()(mockReq(over), res); return res; }
const SUPERTOK = 'token-super-aaaaaaaaaaaaaaaa';

test('rejects non-POST, cross-origin, missing/invalid token', async () => {
  env(); fakeBackend();
  assert.equal((await call({ method: 'GET', token: SUPERTOK })).statusCode, 405);
  assert.equal((await call({ token: SUPERTOK, body: { action: 'list' }, origin: 'https://evil.example' })).statusCode, 403);
  assert.equal((await call({ body: { action: 'list' } })).statusCode, 401);
  assert.equal((await call({ token: 'nonsense-token-not-in-sessions-xx', body: { action: 'list' } })).statusCode, 401);
});

test('signed-in non-admin gets 403; event_manager and checkin_staff get 403', async () => {
  env(); fakeBackend();
  assert.equal((await call({ token: 'token-noadmin-dddddddddddddd', body: { action: 'list' } })).statusCode, 403);
  assert.equal((await call({ token: 'token-mgr-bbbbbbbbbbbbbbbbbbb', body: { action: 'list' } })).statusCode, 403);
  assert.equal((await call({ token: 'token-staff-ccccccccccccccccc', body: { action: 'add', email: 'a@b.co', role: 'super_admin' } })).statusCode, 403);
});

test('a role claimed in the request body is ignored; role comes from the database', async () => {
  env(); fakeBackend();
  const r = await call({ token: 'token-mgr-bbbbbbbbbbbbbbbbbbb', body: { action: 'list', role: 'super_admin', caller_role: 'super_admin' } });
  assert.equal(r.statusCode, 403);
});

test('list returns admins with their scopes and the items to choose from', async () => {
  env(); fakeBackend();
  const r = await call({ token: SUPERTOK, body: { action: 'list' } });
  assert.equal(r.statusCode, 200); const j = r.json;
  assert.equal(j.admins.length, 3); assert.equal(j.me, SUPER);
  assert.deepEqual(j.admins.find((a) => a.user_id === MGR).scopes, [{ type: 'event', id: EV_A }]);
  assert.equal(j.events.length, 1); assert.equal(j.editions.length, 1);
});

test('add: creates a confirmed account, the admin row, scopes and an audit entry; temp password returned once', async () => {
  env(); const st = fakeBackend();
  const r = await call({ token: SUPERTOK, body: { action: 'add', email: ' New.Person@Example.test ', full_name: 'New Person', role: 'event_manager', scope_all: false, scopes: [{ type: 'event', id: EV_A }, { type: 'edition', id: ED_1 }, { type: 'event', id: EV_A }] } });
  assert.equal(r.statusCode, 200); const j = r.json;
  assert.equal(j.existing_account, false); assert.match(j.temp_password, /^[A-Za-z0-9]{16}$/);
  const created = st.calls.find((c) => c.url.endsWith('/auth/v1/admin/users') && c.method === 'POST');
  assert.equal(created.body.email, 'new.person@example.test'); assert.equal(created.body.email_confirm, true);
  const row = st.admin_users.find((a) => a.email === 'new.person@example.test');
  assert.equal(row.role, 'event_manager'); assert.equal(row.scope_all, false); assert.equal(row.created_by, SUPER);
  assert.equal(st.admin_scopes.filter((s) => s.user_id === row.user_id).length, 2, 'duplicates collapsed to 2 scopes');
  assert.equal(st.audit.length, 1); assert.equal(st.audit[0].action, 'admin.add'); assert.equal(st.audit[0].actor_id, SUPER);
  assert.ok(!JSON.stringify(st.audit).includes(j.temp_password), 'password is never written to the audit log');
  assert.ok(!JSON.stringify(st.admin_users).includes(j.temp_password), 'password is never stored in admin_users');
  assert.ok(!r.body.includes(SERVICE), 'secret key never in a response');
});

test('add: a super admin is never scoped; scope_all manager needs no items', async () => {
  env(); const st = fakeBackend();
  let r = await call({ token: SUPERTOK, body: { action: 'add', email: 'boss@example.test', role: 'super_admin', scope_all: true, scopes: [{ type: 'event', id: EV_A }] } });
  assert.equal(r.statusCode, 200);
  const boss = st.admin_users.find((a) => a.email === 'boss@example.test');
  assert.equal(boss.scope_all, false); assert.equal(st.admin_scopes.filter((s) => s.user_id === boss.user_id).length, 0);
  r = await call({ token: SUPERTOK, body: { action: 'add', email: 'all@example.test', role: 'event_manager', scope_all: true } });
  assert.equal(r.statusCode, 200); assert.equal(st.admin_users.find((a) => a.email === 'all@example.test').scope_all, true);
});

test('add: validation errors', async () => {
  env(); fakeBackend();
  const bad = async (b, code) => { const r = await call({ token: SUPERTOK, body: Object.assign({ action: 'add', email: 'ok@example.test', role: 'event_manager', scope_all: true }, b) }); assert.equal(r.statusCode, code, JSON.stringify(b)); return r.json; };
  await bad({ email: 'not-an-email' }, 400); await bad({ role: 'owner' }, 400); await bad({ role: '' }, 400);
  await bad({ scope_all: false, scopes: [] }, 400);
  await bad({ scope_all: false, scopes: [{ type: 'event', id: 'nope' }] }, 400);
  await bad({ scope_all: false, scopes: [{ type: 'event', id: GHOST }] }, 400);
  await bad({ scope_all: false, scopes: [{ type: 'user', id: EV_A }] }, 400);
  assert.equal((await bad({ email: 'staff@example.test' }, 409)).error, 'already_admin');
});

test('add: an existing sign-in account is linked without issuing a password', async () => {
  env(); const st = fakeBackend();
  const r = await call({ token: SUPERTOK, body: { action: 'add', email: 'Existing.Person@example.test', role: 'checkin_staff', scopes: [{ type: 'event', id: EV_A }] } });
  assert.equal(r.statusCode, 200); assert.equal(r.json.existing_account, true); assert.equal(r.json.temp_password, null);
  assert.equal(st.admin_users.find((a) => a.user_id === NOADMIN).role, 'checkin_staff');
});

test('add: if saving fails halfway, nothing is left behind (no orphan admin or account)', async () => {
  env(); const st = fakeBackend({ failScopeInsert: true });
  const before = { u: st.authUsers.length, a: st.admin_users.length };
  const r = await call({ token: SUPERTOK, body: { action: 'add', email: 'half@example.test', role: 'event_manager', scopes: [{ type: 'event', id: EV_A }] } });
  assert.equal(r.statusCode, 500);
  assert.equal(st.authUsers.length, before.u, 'auth account rolled back'); assert.equal(st.admin_users.length, before.a, 'admin row rolled back');
});

test('update: changes role and replaces scopes; audit written', async () => {
  env(); const st = fakeBackend();
  const r = await call({ token: SUPERTOK, body: { action: 'update', user_id: MGR, full_name: 'Mgr Renamed', role: 'event_manager', scope_all: false, scopes: [{ type: 'edition', id: ED_1 }] } });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(st.admin_scopes.filter((s) => s.user_id === MGR).map((s) => s.edition_id), [ED_1]);
  assert.equal(st.admin_users.find((a) => a.user_id === MGR).full_name, 'Mgr Renamed');
  assert.equal(st.audit[0].action, 'admin.update');
});

test('update/remove/reset: you cannot demote, remove or reset yourself', async () => {
  env(); fakeBackend();
  assert.equal((await call({ token: SUPERTOK, body: { action: 'update', user_id: SUPER, role: 'event_manager', scope_all: true } })).json.error, 'self_role');
  assert.equal((await call({ token: SUPERTOK, body: { action: 'remove', user_id: SUPER } })).json.error, 'self_remove');
  assert.equal((await call({ token: SUPERTOK, body: { action: 'reset_password', user_id: SUPER } })).json.error, 'self_reset');
});

test('a super admin can demote or remove ANOTHER super admin', async () => {
  env(); const st = fakeBackend();
  st.admin_users.find((a) => a.user_id === MGR).role = 'super_admin';          // two super admins now
  assert.equal((await call({ token: SUPERTOK, body: { action: 'update', user_id: MGR, role: 'event_manager', scope_all: true } })).statusCode, 200);
  assert.equal(st.admin_users.find((a) => a.user_id === MGR).role, 'event_manager');
  st.admin_users.find((a) => a.user_id === MGR).role = 'super_admin';
  assert.equal((await call({ token: SUPERTOK, body: { action: 'remove', user_id: MGR } })).statusCode, 200);
});

test('if the database refuses (last-super-admin guard, e.g. a race), the API returns a friendly 409', async () => {
  // Normally unreachable here (the caller is a different super admin). The guard itself is tested on real PostgreSQL;
  // this only checks that its message is translated for the dashboard.
  env(); const st = fakeBackend();
  st.admin_users.find((a) => a.user_id === MGR).role = 'super_admin';
  const orig = global.fetch; const guard = { ok: false, status: 400, text: async () => JSON.stringify({ message: 'The last super admin cannot be removed or demoted. Make another super admin first.' }) };
  global.fetch = async (u, o = {}) => (String(u).includes('/rest/v1/admin_users?user_id=eq.') && ['PATCH', 'DELETE'].includes(o.method)) ? guard : orig(u, o);
  const upd = await call({ token: SUPERTOK, body: { action: 'update', user_id: MGR, role: 'checkin_staff', scopes: [{ type: 'event', id: EV_A }] } });
  assert.equal(upd.statusCode, 409); assert.equal(upd.json.error, 'last_super_admin');
  const del = await call({ token: SUPERTOK, body: { action: 'remove', user_id: MGR } });
  assert.equal(del.statusCode, 409); assert.equal(del.json.error, 'last_super_admin');
  assert.equal(st.audit.length, 0, 'a refused change is not audited as done');
});

test('reset_password issues a new temporary password via the Auth admin API and audits it', async () => {
  env(); const st = fakeBackend();
  const r = await call({ token: SUPERTOK, body: { action: 'reset_password', user_id: STAFF } });
  assert.equal(r.statusCode, 200); assert.match(r.json.temp_password, /^[A-Za-z0-9]{16}$/);
  assert.equal(st.authUsers.find((u) => u.id === STAFF).password, r.json.temp_password);
  assert.ok(!JSON.stringify(st.audit).includes(r.json.temp_password));
});

test('remove deletes the administrator and their scopes but keeps the audit trail', async () => {
  env(); const st = fakeBackend();
  const r = await call({ token: SUPERTOK, body: { action: 'remove', user_id: MGR } });
  assert.equal(r.statusCode, 200);
  assert.equal(st.admin_users.some((a) => a.user_id === MGR), false); assert.equal(st.admin_scopes.some((s) => s.user_id === MGR), false);
  assert.equal(st.audit[0].action, 'admin.remove');
});

test('unknown action / unknown user / bad ids', async () => {
  env(); fakeBackend();
  assert.equal((await call({ token: SUPERTOK, body: { action: 'explode', user_id: MGR } })).json.error, 'unknown_action');
  assert.equal((await call({ token: SUPERTOK, body: { action: 'remove', user_id: GHOST } })).statusCode, 404);
  assert.equal((await call({ token: SUPERTOK, body: { action: 'remove', user_id: 'x' } })).statusCode, 400);
});

test('missing configuration fails safely without leaking details', async () => {
  env(); delete process.env.SUPABASE_URL; fakeBackend();
  const r = await call({ token: SUPERTOK, body: { action: 'list' } });
  assert.equal(r.statusCode, 500); assert.ok(!r.body.includes('SUPABASE'));
});

test('server errors never include the secret key or stack details', async () => {
  env(); fakeBackend();
  const orig = global.fetch; global.fetch = async (u, o) => { if (String(u).includes('/admin_users?select')) throw new Error('boom ' + SERVICE); return orig(u, o); };
  const logs = []; const oe = console.error; console.error = (...a) => logs.push(a.join(' '));
  try { const r = await call({ token: SUPERTOK, body: { action: 'list' } }); assert.equal(r.statusCode, 500); assert.ok(!r.body.includes(SERVICE)); } finally { console.error = oe; }
});
