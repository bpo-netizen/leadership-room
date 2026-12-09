'use strict';
/*
 * POST /api/find-ticket   { email, registration_number }
 * "I lost my ticket": emails the ticket to the address on the registration.
 *  - It never shows the ticket (or any detail) in the response, and answers the same way whether or not the
 *    details matched, so it cannot be used to find out who is registered.
 *  - A registration can be re-sent at most once every 5 minutes.
 */
const { readEnv, send, supabaseGet, readJson, sameOrigin, getSiteUrl } = require('./_lib/common');
const { CONFIRMED } = require('./_lib/ticket');
const { mailConfig, deliverTicketEmail } = require('./_lib/mail');

const EMAIL_RE = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[^\s@<>()"',;:]{2,}$/;
const REGNO_RE = /^[A-Z]{2,10}-\d{1,6}$/;
const SAME = { ok: true, message: 'If those details match a confirmed registration, we have emailed the ticket to that address. Please check your inbox and spam folder.' };

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return send(res, 405, { ok: false, error: 'method_not_allowed' }); }
  if (!sameOrigin(req)) return send(res, 403, { ok: false, error: 'forbidden', message: 'Request not allowed.' });
  const env = readEnv();
  if (env.missing.length) { console.error('find-ticket: missing env', env.missing.join(', ')); return send(res, 500, { ok: false, error: 'not_configured', message: 'This is not available right now.' }); }
  try {
    const body = await readJson(req);
    if (!body || typeof body !== 'object') return send(res, 400, { ok: false, error: 'bad_json', message: 'Invalid request.' });
    if (typeof body.email !== 'string' || typeof body.registration_number !== 'string') return send(res, 400, { ok: false, error: 'invalid', message: 'Please enter your email address and registration number.' });
    const email = body.email.trim().toLowerCase().slice(0, 254);
    const regNo = body.registration_number.trim().toUpperCase().slice(0, 20);
    if (!EMAIL_RE.test(email) || !REGNO_RE.test(regNo)) return send(res, 400, { ok: false, error: 'invalid', message: 'Please enter your email address and your registration number (for example LRCT-012).' });
    if (body.website) return send(res, 200, SAME);                                           // honeypot: pretend success
    if (!mailConfig()) return send(res, 503, { ok: false, error: 'email_unavailable', message: 'Email is not available at the moment. Please contact the team at elevatesummit001@gmail.com.' });

    const rows = await supabaseGet(env, 'registrations?registration_number=eq.' + encodeURIComponent(regNo) + '&select=id,email,payment_status');
    const hit = (Array.isArray(rows) ? rows : []).find((r) => String(r.email || '').trim().toLowerCase() === email && CONFIRMED.includes(r.payment_status));
    if (hit) await deliverTicketEmail(env, hit.id, { resend: true, gapSeconds: 300, site: getSiteUrl(req, env) });
    return send(res, 200, SAME);
  } catch (err) {
    console.error('find-ticket error:', err && err.message);
    return send(res, 500, { ok: false, error: 'server_error', message: 'Something went wrong on our side. Please try again.' });
  }
};
