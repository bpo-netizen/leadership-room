'use strict';
/*
 * POST /api/register
 * 1. Validates the basics (programme, name, email).
 * 2. Reads the programme's rules from Supabase: published? open? deadline? pricing mode and amount? form fields?
 *    Everything about price, fields and what is required comes from the database - never from the browser.
 * 3. Validates the rest of the form against that programme's own form settings.
 * 4. Registers the attendee (the database issues the unique ID such as LRCT-001, checks capacity and duplicates).
 *      free programme   -> confirmed immediately, no payment
 *      fixed / minimum  -> initialises a Paystack transaction (server-to-server) and returns the secure checkout link
 */
const {
  UUID_RE, readEnv, send, supabaseGet, supabaseRpc, paystackRequest,
  makeReference, getSiteUrl, readJson, sameOrigin
} = require('./_lib/common');
const { resolveForm, validateSubmission, clean } = require('./_lib/form');
const { deliverTicketEmail, ticketInfoFor } = require('./_lib/mail');

const DEFAULT_MIN_NGN = 1500;   // used when an amount has not been set for a programme
const MAX_NGN = 1000000;
const EMAIL_RE = /^[^\s@<>()"',;:]+@[^\s@<>()"',;:]+\.[^\s@<>()"',;:]{2,}$/;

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

  if (itemType !== 'event' && itemType !== 'edition') return send(res, 400, { ok: false, error: 'invalid_item', message: 'Please choose a programme.' });
  if (!UUID_RE.test(itemId)) return send(res, 400, { ok: false, error: 'invalid_item', message: 'Please choose a programme.' });
  if (fullName.length < 2) return send(res, 400, { ok: false, error: 'invalid_name', message: 'Please enter your full name.' });
  if (!EMAIL_RE.test(email)) return send(res, 400, { ok: false, error: 'invalid_email', message: 'Please enter a valid email address.' });

  try {
    // The rules come from the database, never from the browser.
    const table = itemType === 'event' ? 'events' : 'editions';
    const rows = await supabaseGet(env, table + '?id=eq.' + itemId + '&select=id,title,status,registration_type,registration_open,min_amount_ngn,pricing_mode,registration_deadline,capacity,form_config');
    const item = Array.isArray(rows) ? rows[0] : null;
    if (!item || item.status !== 'published' || item.registration_type !== 'built_in' || !item.registration_open) {
      return send(res, 409, { ok: false, error: 'registration_closed', message: 'Registration for this programme is not open at the moment.' });
    }
    if (item.registration_deadline && Date.now() > Date.parse(item.registration_deadline)) {
      return send(res, 409, { ok: false, error: 'registration_closed', message: 'Registration for this programme has closed.' });
    }

    // The rest of the form is checked against THIS programme's form settings.
    const checked = validateSubmission(resolveForm(item.form_config), body);
    if (checked.error) return send(res, 400, { ok: false, error: checked.error.code, message: checked.error.message });

    // What the attendee pays is decided here, from the database value and the programme's pricing mode.
    const mode = item.pricing_mode === 'fixed' || item.pricing_mode === 'free' ? item.pricing_mode : 'minimum';
    const unitNgn = Number.isFinite(Number(item.min_amount_ngn)) && Number(item.min_amount_ngn) > 0 ? Number(item.min_amount_ngn) : DEFAULT_MIN_NGN;
    let amountNgn = 0;
    if (mode === 'fixed') {
      amountNgn = unitNgn;
    } else if (mode === 'minimum') {
      amountNgn = Number(body.amount_ngn);
      if (!Number.isFinite(amountNgn)) return send(res, 400, { ok: false, error: 'invalid_amount', message: 'Please enter the amount you would like to pay.' });
      if (amountNgn < unitNgn) return send(res, 400, { ok: false, error: 'amount_too_low', message: 'The minimum payment is ₦' + unitNgn.toLocaleString('en-NG') + '.' });
    }
    if (amountNgn > MAX_NGN) {
      return send(res, 400, { ok: false, error: 'amount_too_high', message: 'The maximum online payment is ₦' + MAX_NGN.toLocaleString('en-NG') + '.' });
    }
    const amountKobo = Math.round(amountNgn * 100);
    const reference = mode === 'free' ? null : makeReference();

    const started = await supabaseRpc(env, 'begin_registration', {
      p_item_type: itemType,
      p_item_id: itemId,
      p_full_name: fullName,
      p_email: email,
      p_phone: checked.values.phone,
      p_institution: checked.values.institution,
      p_department: checked.values.department,
      p_reason: checked.values.reason,
      p_answers: checked.answers,
      p_amount_kobo: amountKobo,
      p_reference: reference
    });

    if (started && started.result === 'already_registered') {
      return send(res, 409, {
        ok: false,
        error: 'already_registered',
        registration_number: started.registration_number,
        message: 'This email address is already registered for this programme. Your registration number is ' + started.registration_number + '.'
      });
    }
    if (started && started.result === 'closed') {
      return send(res, 409, { ok: false, error: 'registration_closed', message: started.reason === 'deadline' ? 'Registration for this programme has closed.' : 'Registration for this programme is not open at the moment.' });
    }
    if (started && started.result === 'full') {
      return send(res, 409, { ok: false, error: 'full', message: 'All places for this programme have been taken.' });
    }
    if (started && started.result === 'confirmed') {
      const site = getSiteUrl(req, env);
      await deliverTicketEmail(env, started.registration_id, { site });
      const t = await ticketInfoFor(env, started.registration_id, site);
      return send(res, 200, { ok: true, confirmed: true, registration_number: started.registration_number, programme: item.title, ticket_url: t.url, emailed: t.emailed });
    }
    if (!started || started.result !== 'started') throw new Error('Unexpected begin_registration result');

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
