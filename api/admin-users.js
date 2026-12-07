'use strict';
/*
 * POST /api/admin-users     (Super Admins only)
 * One endpoint, several actions, so the dashboard can manage administrators without any code:
 *   { action: 'list' }
 *   { action: 'add',            email, full_name, role, scope_all, scopes:[{type:'event'|'edition', id}] }
 *   { action: 'update',         user_id, full_name, role, scope_all, scopes }
 *   { action: 'reset_password', user_id }
 *   { action: 'remove',         user_id }
 * Why a server route: creating sign-in accounts needs the Supabase secret key, which must never reach a browser.
 * The caller is verified from their real session token and their role is read from the database.
 * Every change is written to admin_audit_log. A temporary password is shown to the Super Admin ONCE and is never stored.
 */
const {
  UUID_RE, readEnv, send, supabaseGet, supabaseRest, authAdmin, getAdminCaller, makeTempPassword, readJson, sameOrigin
} = require('./_lib/common');

const ROLES = ['super_admin', 'event_manager', 'checkin_staff'];
const EMAIL_RE = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[^\s@<>()"',;:]{2,}$/;
const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const fail = (res, status, code, message) => send(res, status, { ok: false, error: code, message });

async function audit(env, caller, action, target, details) {
  try {
    await supabaseRest(env, 'POST', 'admin_audit_log', {
      actor_id: caller.user.id, actor_email: caller.admin.email || caller.user.email || null, action, target: target || null, details: details || null
    });
  } catch (e) { console.error('audit log write failed:', e && e.message); }
}

// Validate + normalise the scope list against real events/editions.
async function normaliseScopes(env, role, scopeAll, scopes) {
  if (role === 'super_admin') return { scope_all: false, rows: [] };      // super admins are never scoped
  const list = Array.isArray(scopes) ? scopes : [];
  if (list.length > 200) return { error: 'Too many items selected.' };
  const rows = [];
  const seen = new Set();
  for (const s of list) {
    if (!s || (s.type !== 'event' && s.type !== 'edition') || !UUID_RE.test(String(s.id || ''))) return { error: 'One of the selected editions or events is not valid.' };
    const key = s.type + ':' + String(s.id).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ type: s.type, id: String(s.id).toLowerCase() });
  }
  if (!scopeAll && rows.length === 0) return { error: 'Choose at least one edition or event, or tick "all editions and events".' };
  if (rows.length) {
    const evs = await supabaseGet(env, 'events?select=id');
    const eds = await supabaseGet(env, 'editions?select=id');
    const have = new Set([...(evs || []).map((x) => 'event:' + x.id), ...(eds || []).map((x) => 'edition:' + x.id)]);
    for (const r of rows) if (!have.has(r.type + ':' + r.id)) return { error: 'One of the selected editions or events no longer exists.' };
  }
  return { scope_all: !!scopeAll, rows };
}

const scopeRowsFor = (userId, rows) => rows.map((r) => ({ user_id: userId, event_id: r.type === 'event' ? r.id : null, edition_id: r.type === 'edition' ? r.id : null }));

async function findAuthUserByEmail(env, email) {
  for (let page = 1; page <= 10; page++) {
    const r = await authAdmin(env, 'GET', '/users?page=' + page + '&per_page=1000');
    if (!r.ok || !r.data) throw new Error('Auth user lookup failed (' + r.httpStatus + ')');
    const users = Array.isArray(r.data.users) ? r.data.users : [];
    const hit = users.find((u) => String(u.email || '').toLowerCase() === email);
    if (hit) return hit;
    if (users.length < 1000) return null;
  }
  return null;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return fail(res, 405, 'method_not_allowed', 'Method not allowed.'); }
  if (!sameOrigin(req)) return fail(res, 403, 'forbidden', 'Request not allowed.');
  const env = readEnv();
  if (env.missing.length) { console.error('admin-users: missing env', env.missing.join(', ')); return fail(res, 500, 'not_configured', 'The server is not fully configured.'); }

  try {
    const caller = await getAdminCaller(env, req);
    if (caller.error) return fail(res, caller.error.status, caller.error.code, caller.error.message);
    if (caller.admin.role !== 'super_admin') return fail(res, 403, 'forbidden', 'Only a Super Admin can manage administrators.');

    const body = await readJson(req);
    if (!body || typeof body !== 'object') return fail(res, 400, 'bad_json', 'Invalid request.');
    const action = String(body.action || '');

    if (action === 'list') {
      const [admins, scopes, events, editions] = await Promise.all([
        supabaseGet(env, 'admin_users?select=user_id,email,full_name,role,scope_all,created_at&order=created_at.asc'),
        supabaseGet(env, 'admin_scopes?select=user_id,event_id,edition_id'),
        supabaseGet(env, 'events?select=id,title&order=created_at.desc'),
        supabaseGet(env, 'editions?select=id,title&order=created_at.desc')
      ]);
      return send(res, 200, {
        ok: true,
        me: caller.user.id,
        admins: (admins || []).map((a) => Object.assign({}, a, {
          scopes: (scopes || []).filter((s) => s.user_id === a.user_id).map((s) => (s.event_id ? { type: 'event', id: s.event_id } : { type: 'edition', id: s.edition_id }))
        })),
        events: events || [],
        editions: editions || []
      });
    }

    if (action === 'add') {
      const email = clean(body.email, 254).toLowerCase();
      const fullName = clean(body.full_name, 120);
      const role = String(body.role || '');
      if (!EMAIL_RE.test(email)) return fail(res, 400, 'invalid_email', 'Please enter a valid email address.');
      if (!ROLES.includes(role)) return fail(res, 400, 'invalid_role', 'Please choose a role.');
      const sc = await normaliseScopes(env, role, body.scope_all === true, body.scopes);
      if (sc.error) return fail(res, 400, 'invalid_scope', sc.error);

      const already = await supabaseGet(env, 'admin_users?email=eq.' + encodeURIComponent(email) + '&select=user_id');
      if (already && already.length) return fail(res, 409, 'already_admin', 'That person is already an administrator. Use Edit instead.');

      let userId; let tempPassword = null; let createdAuth = false;
      const tmp = makeTempPassword();
      const created = await authAdmin(env, 'POST', '/users', { email, password: tmp, email_confirm: true, user_metadata: fullName ? { full_name: fullName } : {} });
      if (created.ok && created.data && UUID_RE.test(String(created.data.id || ''))) {
        userId = created.data.id; tempPassword = tmp; createdAuth = true;
      } else {
        const code = created.data && (created.data.error_code || created.data.code);
        if (created.httpStatus === 422 || code === 'email_exists') {
          const existing = await findAuthUserByEmail(env, email);
          if (!existing) throw new Error('Account exists but could not be found');
          userId = existing.id;
        } else {
          throw new Error('Auth create failed (' + created.httpStatus + ')');
        }
      }
      try {
        await supabaseRest(env, 'POST', 'admin_users', {
          user_id: userId, email, full_name: fullName || null, role, scope_all: sc.scope_all, created_by: caller.user.id
        });
        if (sc.rows.length) await supabaseRest(env, 'POST', 'admin_scopes', scopeRowsFor(userId, sc.rows));
      } catch (e) {
        // Undo anything half-made so no orphan administrator or account is left behind.
        try { await supabaseRest(env, 'DELETE', 'admin_users?user_id=eq.' + userId); } catch (_) { /* ignore */ }
        if (createdAuth) { try { await authAdmin(env, 'DELETE', '/users/' + userId); } catch (_) { /* ignore */ } }
        throw e;
      }
      await audit(env, caller, 'admin.add', email, { role, scope_all: sc.scope_all, scopes: sc.rows, new_account: createdAuth });
      return send(res, 200, { ok: true, user_id: userId, email, temp_password: tempPassword, existing_account: !createdAuth });
    }

    // the remaining actions all target an existing administrator
    const targetId = String(body.user_id || '');
    if (!UUID_RE.test(targetId)) return fail(res, 400, 'invalid_user', 'Please choose an administrator.');
    const rows = await supabaseGet(env, 'admin_users?user_id=eq.' + targetId + '&select=user_id,email,role');
    const target = Array.isArray(rows) ? rows[0] : null;
    if (!target) return fail(res, 404, 'not_found', 'That administrator was not found.');
    const isSelf = targetId === caller.user.id;

    if (action === 'update') {
      const role = String(body.role || '');
      if (!ROLES.includes(role)) return fail(res, 400, 'invalid_role', 'Please choose a role.');
      if (isSelf && role !== target.role) return fail(res, 400, 'self_role', 'You cannot change your own role. Ask another Super Admin.');
      const sc = await normaliseScopes(env, role, body.scope_all === true, body.scopes);
      if (sc.error) return fail(res, 400, 'invalid_scope', sc.error);
      const fullName = clean(body.full_name, 120);
      try {
        await supabaseRest(env, 'PATCH', 'admin_users?user_id=eq.' + targetId, { role, scope_all: sc.scope_all, full_name: fullName || null, updated_at: new Date().toISOString() });
      } catch (e) {
        if (/last super admin/i.test(e.supabaseMessage || e.message)) return fail(res, 409, 'last_super_admin', 'There must always be at least one Super Admin.');
        throw e;
      }
      await supabaseRest(env, 'DELETE', 'admin_scopes?user_id=eq.' + targetId);
      if (sc.rows.length) await supabaseRest(env, 'POST', 'admin_scopes', scopeRowsFor(targetId, sc.rows));
      await audit(env, caller, 'admin.update', target.email, { from_role: target.role, role, scope_all: sc.scope_all, scopes: sc.rows });
      return send(res, 200, { ok: true });
    }

    if (action === 'reset_password') {
      if (isSelf) return fail(res, 400, 'self_reset', 'Use "My account" to change your own password.');
      const tmp = makeTempPassword();
      const r = await authAdmin(env, 'PUT', '/users/' + targetId, { password: tmp });
      if (!r.ok) throw new Error('Auth password reset failed (' + r.httpStatus + ')');
      await audit(env, caller, 'admin.reset_password', target.email, null);
      return send(res, 200, { ok: true, temp_password: tmp });
    }

    if (action === 'remove') {
      if (isSelf) return fail(res, 400, 'self_remove', 'You cannot remove yourself.');
      try {
        await supabaseRest(env, 'DELETE', 'admin_users?user_id=eq.' + targetId);
      } catch (e) {
        if (/last super admin/i.test(e.supabaseMessage || e.message)) return fail(res, 409, 'last_super_admin', 'There must always be at least one Super Admin.');
        throw e;
      }
      await audit(env, caller, 'admin.remove', target.email, { role: target.role });
      return send(res, 200, { ok: true });
    }

    return fail(res, 400, 'unknown_action', 'Unknown action.');
  } catch (err) {
    console.error('admin-users error:', err && err.message);
    return fail(res, 500, 'server_error', 'Something went wrong on our side. Please try again.');
  }
};
