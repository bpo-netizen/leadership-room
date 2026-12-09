'use strict';
/*
 * GET /api/verify-payment?reference=LR-XXXXXXXXXXXXXXXX
 * Called by the payment-complete page after Paystack sends the attendee back, and by the
 * "Verify" button in the admin dashboard. It asks Paystack directly (never trusts the browser),
 * records the result in Supabase, and returns only non-sensitive details.
 */
const {
  UUID_RE, REFERENCE_RE, readEnv, send, supabaseGet, verifyAndRecord, getSiteUrl
} = require('./_lib/common');
const { deliverByReference, ticketInfoFor } = require('./_lib/mail');

function getReference(req) {
  if (req.query && req.query.reference) return String(req.query.reference);
  try { return new URL(req.url, 'http://localhost').searchParams.get('reference') || ''; } catch (_) { return ''; }
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return send(res, 405, { ok: false, error: 'method_not_allowed', message: 'Method not allowed.' });
  }
  const env = readEnv();
  if (env.missing.length) {
    console.error('Leadership Room API is missing environment variables:', env.missing.join(', '));
    return send(res, 500, { ok: false, error: 'not_configured', message: 'Payment checking is not available right now.' });
  }

  const reference = getReference(req).trim();
  if (!REFERENCE_RE.test(reference)) {
    return send(res, 400, { ok: false, error: 'invalid_reference', message: 'That payment reference is not valid.' });
  }

  try {
    const s = await verifyAndRecord(env, reference);
    if (s.result === 'unknown_reference') {
      return send(res, 404, { ok: false, status: 'not_found', message: 'We could not find that payment.' });
    }

    const tx = s.transaction_status;
    const status = (tx === 'paid' || tx === 'duplicate_paid') ? 'paid'
      : tx === 'failed' ? 'failed'
      : tx === 'amount_mismatch' ? 'review'
      : 'pending';

    let programme = null;
    if (s.item_id && UUID_RE.test(String(s.item_id)) && (s.item_type === 'event' || s.item_type === 'edition')) {
      try {
        const rows = await supabaseGet(env, (s.item_type === 'event' ? 'events' : 'editions') + '?id=eq.' + s.item_id + '&select=title');
        programme = rows && rows[0] ? rows[0].title : null;
      } catch (_) { /* the title is optional */ }
    }

    // A confirmed payment gets its ticket emailed once (the database prevents a double send). Never blocks the page.
    let ticketUrl = null; let emailed = false;
    if (status === 'paid') {
      const site = getSiteUrl(req, env);
      const d = await deliverByReference(env, reference, { site });
      if (d.registration_id) { const t = await ticketInfoFor(env, d.registration_id, site); ticketUrl = t.url; emailed = t.emailed; }
    }

    return send(res, 200, {
      ok: true,
      status,
      ticket_url: ticketUrl,
      emailed,
      registration_number: s.registration_number || null,
      full_name: s.full_name || null,
      amount_ngn: Number.isFinite(Number(s.amount_kobo)) ? Number(s.amount_kobo) / 100 : null,
      programme
    });
  } catch (err) {
    console.error('verify-payment error:', err && err.message);
    return send(res, 502, { ok: false, error: 'verify_failed', message: 'We could not confirm the payment just now. Please try again shortly.' });
  }
};
