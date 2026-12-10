'use strict';
/*
 * POST /api/checkin     (any signed-in administrator; the DATABASE decides what each person may do)
 *   { action: 'programmes' }
 *   { action: 'stats',   scope: {type, id} }
 *   { action: 'scan',    scope: {type, id}, code }            code = whatever the QR scanner read (the ticket link or the bare code)
 *   { action: 'lookup',  scope: {type, id}, query }           find someone by name / email / registration number
 *   { action: 'checkin', scope: {type, id}, registration_id } manual check-in of a person found by look-up
 *   { action: 'undo',    registration_id }                    Event Managers and Super Admins only
 *
 * Who is checking people in comes ONLY from the verified sign-in token, never from the request body.
 * The one-time rule, the permission rules and the audit log all live in the database (migration V14_04).
 */
const { UUID_RE, readEnv, send, supabaseRpc, getAdminCaller, readJson, sameOrigin } = require('./_lib/common');
const { CODE_RE } = require('./_lib/ticket');

const fail = (res, status, code, message) => send(res, status, { ok: false, error: code, message });

// The QR holds the ticket link (https://…/ticket.html?t=<code>); a typed or pasted bare code also works.
function extractCode(raw) {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (t.length === 0 || t.length > 2048) return null;
  if (CODE_RE.test(t.toLowerCase())) return t.toLowerCase();
  const m = /[?&]t=([0-9a-fA-F]{32})(?![0-9a-fA-F])/.exec(t);
  return m ? m[1].toLowerCase() : null;
}

function readScope(body) {
  const s = body && body.scope;
  if (!s || typeof s !== 'object' || (s.type !== 'event' && s.type !== 'edition') || typeof s.id !== 'string' || !UUID_RE.test(s.id)) return null;
  return { type: s.type, id: s.id.toLowerCase() };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return fail(res, 405, 'method_not_allowed', 'Method not allowed.'); }
  if (!sameOrigin(req)) return fail(res, 403, 'forbidden', 'Request not allowed.');
  const env = readEnv();
  if (env.missing.length) { console.error('checkin: missing env', env.missing.join(', ')); return fail(res, 500, 'not_configured', 'The server is not fully configured.'); }

  try {
    const caller = await getAdminCaller(env, req);
    if (caller.error) return fail(res, caller.error.status, caller.error.code, caller.error.message);
    const who = { p_user: caller.user.id, p_email: caller.admin.email || caller.user.email || null };

    const body = await readJson(req);
    if (!body || typeof body !== 'object') return fail(res, 400, 'bad_json', 'Invalid request.');
    const action = body.action;

    if (action === 'programmes') {
      const list = await supabaseRpc(env, 'checkin_programmes', { p_user: who.p_user });
      return send(res, 200, { ok: true, programmes: Array.isArray(list) ? list : [] });
    }

    if (action === 'undo') {
      const id = typeof body.registration_id === 'string' ? body.registration_id : '';
      if (!UUID_RE.test(id)) return fail(res, 400, 'invalid_registration', 'Please choose a person.');
      const r = await supabaseRpc(env, 'undo_checkin', { p_registration: id, p_user: who.p_user, p_email: who.p_email });
      if (r && r.result === 'forbidden') return fail(res, 403, 'forbidden', 'Only an Event Manager or Super Admin can undo a check-in for this programme.');
      return send(res, 200, Object.assign({ ok: true }, r));
    }

    const scope = readScope(body);
    if (!scope) return fail(res, 400, 'choose_programme', 'Please choose which programme you are checking in.');

    if (action === 'stats') {
      const r = await supabaseRpc(env, 'checkin_stats', { p_user: who.p_user, p_scope_type: scope.type, p_scope_id: scope.id });
      if (r && r.result === 'forbidden') return fail(res, 403, 'forbidden', 'You are not assigned to this programme.');
      return send(res, 200, Object.assign({ ok: true }, r));
    }

    if (action === 'lookup') {
      if (typeof body.query !== 'string') return fail(res, 400, 'invalid_query', 'Please type a name, email or registration number.');
      const r = await supabaseRpc(env, 'checkin_lookup', { p_user: who.p_user, p_scope_type: scope.type, p_scope_id: scope.id, p_query: body.query.slice(0, 80) });
      if (r && r.result === 'forbidden') return fail(res, 403, 'forbidden', 'You are not assigned to this programme.');
      return send(res, 200, Object.assign({ ok: true }, r));
    }

    if (action === 'scan' || action === 'checkin') {
      let args;
      if (action === 'scan') {
        const code = extractCode(body.code);
        if (!code) return send(res, 200, { ok: true, result: 'not_a_ticket' });          // a QR that is not one of ours: a normal scan outcome
        args = { p_code: code, p_registration: null, p_method: 'qr' };
      } else {
        const id = typeof body.registration_id === 'string' ? body.registration_id : '';
        if (!UUID_RE.test(id)) return fail(res, 400, 'invalid_registration', 'Please choose a person.');
        args = { p_code: null, p_registration: id, p_method: 'manual' };
      }
      const r = await supabaseRpc(env, 'perform_checkin', Object.assign({}, args, who, { p_scope_type: scope.type, p_scope_id: scope.id }));
      if (r && r.result === 'forbidden') return send(res, 200, { ok: true, result: 'forbidden' });
      let counts = null;
      if (r && (r.result === 'checked_in' || r.result === 'already_checked_in')) {
        try { const st = await supabaseRpc(env, 'checkin_stats', { p_user: who.p_user, p_scope_type: scope.type, p_scope_id: scope.id }); if (st && st.result === 'ok') counts = { confirmed: st.confirmed, checked_in: st.checked_in }; } catch (_) { /* counts are a nicety */ }
      }
      return send(res, 200, Object.assign({ ok: true }, r, counts ? { counts } : {}));
    }

    return fail(res, 400, 'unknown_action', 'Unknown action.');
  } catch (err) {
    console.error('checkin error:', err && err.message);
    return fail(res, 500, 'server_error', 'Something went wrong on our side. Please try again.');
  }
};
module.exports.extractCode = extractCode;
