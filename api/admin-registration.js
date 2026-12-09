'use strict';
/*
 * POST /api/admin-registration
 *   { action: 'complimentary', item_type, item_id, full_name, email, phone?, institution?, department?, reason?,
 *     note (required: why this person is complimentary), override_capacity? }          Super Admins only
 *   { action: 'resend_ticket', registration_id }       Super Admins, and Event Managers for their own programmes
 *   { action: 'test_email', to? }                      Super Admins only (proves the Gmail setup works)
 * Complimentary issues a confirmed registration with no payment (speakers, sponsors, guests), with a normal ID and ticket.
 * Server-side because only the server may use the database function that does this; the caller is verified from
 * their real session and their role is read from the database. Every use is written to admin_audit_log.
 */
const { UUID_RE, readEnv, send, supabaseRpc, supabaseRest, supabaseGet, getAdminCaller, readJson, sameOrigin, getSiteUrl } = require('./_lib/common');
const { deliverTicketEmail, sendTestEmail, mailConfig } = require('./_lib/mail');
const { CONFIRMED } = require('./_lib/ticket');
const { clean } = require('./_lib/form');

const EMAIL_RE = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[^\s@<>()"',;:]{2,}$/;
const fail = (res, status, code, message) => send(res, status, { ok: false, error: code, message });

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return fail(res, 405, 'method_not_allowed', 'Method not allowed.'); }
  if (!sameOrigin(req)) return fail(res, 403, 'forbidden', 'Request not allowed.');
  const env = readEnv();
  if (env.missing.length) { console.error('admin-registration: missing env', env.missing.join(', ')); return fail(res, 500, 'not_configured', 'The server is not fully configured.'); }

  try {
    const caller = await getAdminCaller(env, req);
    if (caller.error) return fail(res, caller.error.status, caller.error.code, caller.error.message);
    const isSuper = caller.admin.role === 'super_admin';

    const body = await readJson(req);
    if (!body || typeof body !== 'object') return fail(res, 400, 'unknown_action', 'Unknown action.');
    const site = getSiteUrl(req, env);

    if (body.action === 'test_email') {
      if (!isSuper) return fail(res, 403, 'forbidden', 'Only a Super Admin can send a test email.');
      const to = String(body.to == null ? (caller.admin.email || caller.user.email || '') : body.to).trim().toLowerCase();
      if (typeof (body.to == null ? '' : body.to) !== 'string' || !EMAIL_RE.test(to)) return fail(res, 400, 'invalid_email', 'Please enter a valid email address.');
      const r = await sendTestEmail(to, site);
      if (!r.ok) return send(res, 200, { ok: false, error: 'email_failed', message: r.error });
      return send(res, 200, { ok: true, message: 'Test email sent to ' + to + ' from ' + r.from + '. Check the inbox (and spam folder).' });
    }

    if (body.action === 'resend_ticket') {
      const regId = String(body.registration_id || '');
      if (!UUID_RE.test(regId)) return fail(res, 400, 'invalid_registration', 'Please choose a registration.');
      const rows = await supabaseGet(env, 'registrations?id=eq.' + regId + '&select=id,email,registration_number,payment_status,event_id,edition_id');
      const reg = Array.isArray(rows) ? rows[0] : null;
      if (!reg) return fail(res, 404, 'not_found', 'That registration was not found.');
      if (!isSuper) {
        if (caller.admin.role !== 'event_manager') return fail(res, 403, 'forbidden', 'You do not have permission to resend tickets.');
        let allowed = caller.admin.scope_all === true;
        if (!allowed) {
          const sc = await supabaseGet(env, 'admin_scopes?user_id=eq.' + caller.user.id + '&select=event_id,edition_id');
          allowed = (sc || []).some((x) => (reg.event_id && x.event_id === reg.event_id) || (reg.edition_id && x.edition_id === reg.edition_id));
        }
        if (!allowed) return fail(res, 403, 'forbidden', 'You do not have permission to resend tickets for this programme.');
      }
      if (!CONFIRMED.includes(reg.payment_status)) return fail(res, 409, 'not_confirmed', 'Only confirmed registrations have a ticket.');
      if (!mailConfig()) return fail(res, 503, 'email_unavailable', 'Email is not set up yet. Add GMAIL_USER and GMAIL_APP_PASSWORD in Vercel, then redeploy.');
      const r = await deliverTicketEmail(env, reg.id, { resend: true, gapSeconds: 10, site });
      if (r.status === 'skipped') return fail(res, 429, 'too_soon', 'An email was sent a moment ago. Please wait a few seconds and try again.');
      if (r.status !== 'sent') return fail(res, 502, 'email_failed', 'The email could not be sent: ' + (r.error || 'unknown problem') );
      try { await supabaseRest(env, 'POST', 'admin_audit_log', { actor_id: caller.user.id, actor_email: caller.admin.email || caller.user.email || null, action: 'registration.resend_ticket', target: reg.registration_number, details: { registration_id: reg.id } }); } catch (e) { console.error('audit log write failed:', e && e.message); }
      return send(res, 200, { ok: true, message: 'Ticket emailed to ' + reg.email + '.' });
    }

    if (body.action !== 'complimentary') return fail(res, 400, 'unknown_action', 'Unknown action.');
    if (!isSuper) return fail(res, 403, 'forbidden', 'Only a Super Admin can issue complimentary registrations.');

    const itemType = body.item_type; const itemId = String(body.item_id || '');
    const plain = (v) => v === undefined || v === null || typeof v === 'string' || typeof v === 'number';
    for (const k of ['full_name', 'email', 'phone', 'institution', 'department', 'reason', 'note']) if (!plain(body[k])) return fail(res, 400, 'invalid_' + k, 'Please check the details you entered.');
    const fullName = clean(body.full_name, 120); const email = clean(body.email, 254).toLowerCase(); const note = clean(body.note, 300);
    if (itemType !== 'event' && itemType !== 'edition') return fail(res, 400, 'invalid_item', 'Please choose a programme.');
    if (!UUID_RE.test(itemId)) return fail(res, 400, 'invalid_item', 'Please choose a programme.');
    if (fullName.length < 2) return fail(res, 400, 'invalid_name', 'Please enter the guest\'s full name.');
    if (!EMAIL_RE.test(email)) return fail(res, 400, 'invalid_email', 'Please enter a valid email address.');
    if (note.length < 3) return fail(res, 400, 'note_required', 'Please say why this registration is complimentary (for example "Keynote speaker").');

    const issuedBy = caller.admin.email || caller.user.email || 'an administrator';
    const r = await supabaseRpc(env, 'issue_complimentary_registration', {
      p_item_type: itemType, p_item_id: itemId, p_full_name: fullName, p_email: email,
      p_phone: clean(body.phone, 25), p_institution: clean(body.institution, 200), p_department: clean(body.department, 200), p_reason: clean(body.reason, 1000),
      p_answers: {}, p_note: note, p_override_capacity: body.override_capacity === true, p_issued_by: issuedBy
    });

    if (r && r.result === 'already_registered') return fail(res, 409, 'already_registered', 'This email is already registered for this programme (' + r.registration_number + ').');
    if (r && r.result === 'full') return fail(res, 409, 'full', 'This programme is full. Tick "Allow even if full" to add this person anyway.');
    if (r && r.result === 'not_found') return fail(res, 404, 'not_found', 'That programme was not found.');
    if (!r || r.result !== 'issued') throw new Error('Unexpected issue_complimentary_registration result');

    try {
      await supabaseRest(env, 'POST', 'admin_audit_log', { actor_id: caller.user.id, actor_email: issuedBy, action: 'registration.complimentary', target: email,
        details: { registration_number: r.registration_number, item_type: itemType, item_id: itemId, note, override_capacity: body.override_capacity === true } });
    } catch (e) { console.error('audit log write failed:', e && e.message); }
    // A complimentary guest gets their ticket by email straight away (best effort; the result is shown on the Registrations page).
    const mailed = await deliverTicketEmail(env, r.registration_id, { site });
    return send(res, 200, { ok: true, registration_number: r.registration_number, emailed: mailed.status === 'sent', email_note: mailed.status === 'sent' ? null : (mailed.error || null) });
  } catch (err) {
    console.error('admin-registration error:', err && err.message);
    return fail(res, 500, 'server_error', 'Something went wrong on our side. Please try again.');
  }
};
