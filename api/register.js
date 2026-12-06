'use strict';
/*
 * POST /api/register
 * 1. Validates the form.
 * 2. Reads the event's rules from Supabase (published? registration open? minimum amount?).
 * 3. Creates the registration (the database issues the unique LRCT-### number) + a unique payment reference.
 * 4. Initialises a Paystack transaction (server-to-server) and returns the secure Paystack checkout link.
 */
const {
  UUID_RE, readEnv, send, supabaseGet, supabaseRpc, paystackRequest,
  makeReference, getSiteUrl, readJson, sameOrigin
} = require('./_lib/common');

const DEFAULT_MIN_NGN = 1500;
const MAX_NGN = 1000000;
const EMAIL_RE = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[^\s@<>()"',;:]{2,}$/;

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { ok: false, error: 'method_not_allowed', message: 'Method not allowed.' });
  }
  if (!sameOrigin(req)) return send(res, 403, { ok: false, error: 'forbidden', message: 'Request not allowed.' });

  const env = readEnv();
  if (env.missing.length) {
    console.error('Leadership Room API is missing environment variables:', env.missing.join(', '));
    return send(res, 500, { ok: false, error: 'not_configured', message: 'Online registration is not available right now. Please contact the team.' });
  }

  const body = await readJson(req);
  if (!body) return send(res, 400, { ok: false, error: 'bad_json', message: 'Invalid request.' });

  // Hidden "honeypot" field: real people never fill it in.
  if (body.website) return send(res, 400, { ok: false, error: 'rejected', message: 'Request rejected.' });

  const itemType = body.item_type;
  const itemId = String(body.item_id || '');
  const fullName = clean(body.full_name, 120);
  const email = clean(body.email, 254).toLowerCase();
  const phone = clean(body.phone, 25);
  const institution = clean(body.institution, 200);
  const department = clean(body.department, 200);
  const reason = clean(body.reason, 1000);
  const amountNgn = Number(body.amount_ngn);

  if (itemType !== 'event' && itemType !== 'edition') return send(res, 400, { ok: false, error: 'invalid_item', message: 'Please choose a programme.' });
  if (!UUID_RE.test(itemId)) return send(res, 400, { ok: false, error: 'invalid_item', message: 'Please choose a programme.' });
  if (fullName.length < 2) return send(res, 400, { ok: false, error: 'invalid_name', message: 'Please enter your full name.' });
  if (!EMAIL_RE.test(email)) return send(res, 400, { ok: false, error: 'invalid_email', message: 'Please enter a valid email address.' });
  if (!/^[0-9+()\-\s]{7,25}$/.test(phone)) return send(res, 400, { ok: false, error: 'invalid_phone', message: 'Please enter a valid phone number.' });
  if (!Number.isFinite(amountNgn)) return send(res, 400, { ok: false, error: 'invalid_amount', message: 'Please enter the amount you would like to pay.' });

  try {
    // The rules come from the database, never from the browser.
    const table = itemType === 'event' ? 'events' : 'editions';
    const rows = await supabaseGet(env, table + '?id=eq.' + itemId + '&select=id,title,status,registration_type,registration_open,min_amount_ngn');
    const item = Array.isArray(rows) ? rows[0] : null;
    if (!item || item.status !== 'published' || item.registration_type !== 'built_in' || !item.registration_open) {
      return send(res, 409, { ok: false, error: 'registration_closed', message: 'Registration for this programme is not open at the moment.' });
    }

    const minNgn = Number.isFinite(Number(item.min_amount_ngn)) && Number(item.min_amount_ngn) > 0 ? Number(item.min_amount_ngn) : DEFAULT_MIN_NGN;
    if (amountNgn < minNgn) {
      return send(res, 400, { ok: false, error: 'amount_too_low', message: 'The minimum payment is ₦' + minNgn.toLocaleString('en-NG') + '.' });
    }
    if (amountNgn > MAX_NGN) {
      return send(res, 400, { ok: false, error: 'amount_too_high', message: 'The maximum online payment is ₦' + MAX_NGN.toLocaleString('en-NG') + '.' });
    }
    const amountKobo = Math.round(amountNgn * 100);
    const reference = makeReference();

    const started = await supabaseRpc(env, 'start_registration', {
      p_item_type: itemType,
      p_item_id: itemId,
      p_full_name: fullName,
      p_email: email,
      p_phone: phone,
      p_institution: institution,
      p_department: department,
      p_reason: reason,
      p_amount_kobo: amountKobo,
      p_reference: reference
    });

    if (started && started.result === 'already_paid') {
      return send(res, 409, {
        ok: false,
        error: 'already_registered',
        registration_number: started.registration_number,
        message: 'This email address is already registered and paid for this programme. Your registration number is ' + started.registration_number + '.'
      });
    }
    if (!started || started.result !== 'started') throw new Error('Unexpected start_registration result');

    const site = getSiteUrl(req, env);
    const init = await paystackRequest(env, 'POST', '/transaction/initialize', {
      email,
      amount: amountKobo,
      currency: 'NGN',
      reference,
      callback_url: site + '/payment-complete.html',
      metadata: {
        registration_id: started.registration_id,
        registration_number: started.registration_number,
        programme: item.title,
        full_name: fullName,
        custom_fields: [
          { display_name: 'Registration number', variable_name: 'registration_number', value: started.registration_number },
          { display_name: 'Attendee', variable_name: 'attendee', value: fullName },
          { display_name: 'Programme', variable_name: 'programme', value: item.title }
        ]
      }
    });

    const ok = init.ok && init.data && init.data.status === true && init.data.data &&
      init.data.data.authorization_url && init.data.data.reference === reference;
    if (!ok) {
      console.error('Paystack initialise failed:', init.httpStatus, init.data && init.data.message);
      try {
        await supabaseRpc(env, 'record_payment_result', {
          p_reference: reference, p_status: 'failed', p_amount_kobo: null, p_currency: null,
          p_paystack_id: null, p_channel: null, p_paid_at: null
        });
      } catch (e) { console.error('Could not mark failed initialisation:', e.message); }
      return send(res, 502, { ok: false, error: 'payment_unavailable', message: 'We could not start the payment. Please try again in a moment.' });
    }

    return send(res, 200, {
      ok: true,
      authorization_url: init.data.data.authorization_url,
      reference,
      registration_number: started.registration_number
    });
  } catch (err) {
    console.error('register error:', err && err.message);
    return send(res, 500, { ok: false, error: 'server_error', message: 'Something went wrong on our side. Please try again, or contact the team.' });
  }
};
