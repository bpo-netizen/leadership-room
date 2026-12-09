'use strict';
/*
 * POST /api/paystack-webhook
 * Paystack calls this URL automatically after a payment.
 *  - The request is rejected unless its x-paystack-signature matches an HMAC-SHA512 of the
 *    exact request body, made with your Paystack secret key.
 *  - For a signed "charge.success" event we ask Paystack to verify the transaction again
 *    before anything is saved (defence in depth), then record it once in Supabase.
 */
const { readEnv, send, readRawBody, verifyPaystackSignature, verifyAndRecord, REFERENCE_RE, getSiteUrl } = require('./_lib/common');
const { deliverByReference } = require('./_lib/mail');

async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { ok: false });
  }
  const env = readEnv();
  if (env.missing.length) {
    console.error('Webhook: missing environment variables:', env.missing.join(', '));
    return send(res, 500, { ok: false });
  }

  const raw = await readRawBody(req);
  const signature = req.headers['x-paystack-signature'];
  if (!verifyPaystackSignature(raw, signature, env.paystackKey)) {
    console.warn('Webhook: rejected request with invalid signature');
    return send(res, 401, { ok: false });
  }

  let event;
  try { event = JSON.parse(raw.toString('utf8')); } catch (_) { return send(res, 400, { ok: false }); }

  if (!event || event.event !== 'charge.success' || !event.data || !event.data.reference) {
    return send(res, 200, { ok: true, ignored: true });
  }
  const reference = String(event.data.reference);
  if (!REFERENCE_RE.test(reference)) {
    return send(res, 200, { ok: true, ignored: true }); // not a Leadership Room payment
  }

  try {
    const s = await verifyAndRecord(env, reference);
    // Email the ticket for a confirmed payment. This can never fail the webhook (it records its own problems).
    if (s.transaction_status === 'paid' || s.transaction_status === 'duplicate_paid') await deliverByReference(env, reference, { site: getSiteUrl(req, env) });
    return send(res, 200, { ok: true, result: s.result });
  } catch (err) {
    console.error('Webhook processing error:', err && err.message);
    return send(res, 500, { ok: false }); // Paystack will retry later
  }
}

module.exports = handler;
// Required so the raw request body is available for signature checking.
module.exports.config = { api: { bodyParser: false } };
