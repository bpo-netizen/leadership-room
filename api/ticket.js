'use strict';
/*
 * GET /api/ticket?t=<ticket code>
 * Returns what the ticket page shows. The code is a long random value that only the attendee (and admins) have,
 * so it is the "key" to the ticket. Never returns the email address or phone number.
 * Anything that is not a valid, confirmed ticket gets the same 404 (no hints about what exists).
 */
const { readEnv, send, supabaseGet } = require('./_lib/common');
const { CODE_RE } = require('./_lib/ticket');
const { loadProgramme } = require('./_lib/mail');

const notFound = (res) => send(res, 404, { ok: false, error: 'not_found', message: 'We could not find that ticket.' });

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { ok: false, error: 'method_not_allowed' }); }
  res.setHeader('X-Robots-Tag', 'noindex');
  const env = readEnv();
  if (env.missing.length) { console.error('ticket: missing env', env.missing.join(', ')); return send(res, 500, { ok: false, error: 'not_configured', message: 'Tickets are not available right now.' }); }
  let code = '';
  try { code = String((req.query && req.query.t) || new URL(req.url, 'http://localhost').searchParams.get('t') || '').trim().toLowerCase(); } catch (_) { /* ignore */ }
  if (!CODE_RE.test(code)) return notFound(res);
  try {
    const rows = await supabaseGet(env, 'registrations?ticket_code=eq.' + code + '&payment_status=in.(paid,free,complimentary)&select=registration_number,full_name,payment_status,event_id,edition_id');
    const r = Array.isArray(rows) ? rows[0] : null;
    if (!r) return notFound(res);
    const p = await loadProgramme(env, r);
    return send(res, 200, { ok: true, registration_number: r.registration_number, full_name: r.full_name, status: r.payment_status, programme: p.title, date: p.date, venue: p.venue, qr_url: '/api/ticket-qr?t=' + code });
  } catch (err) {
    console.error('ticket error:', err && err.message);
    return send(res, 502, { ok: false, error: 'server_error', message: 'We could not load the ticket just now. Please try again.' });
  }
};
