'use strict';
/*
 * GET /api/ticket-qr?t=<ticket code>[&download=1]
 * A PNG of the ticket's QR code. The QR encodes the ticket page link, so scanning it with a phone camera opens
 * the ticket, and the door scanner (Stage 4) reads the same code.
 */
const { readEnv, send, supabaseGet, getSiteUrl } = require('./_lib/common');
const { CODE_RE, ticketUrl, qrPng } = require('./_lib/ticket');

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(res, 405, { ok: false }); }
  const env = readEnv();
  if (env.missing.length) return send(res, 500, { ok: false, error: 'not_configured' });
  let code = ''; let download = false;
  try { const u = new URL(req.url, 'http://localhost'); code = String((req.query && req.query.t) || u.searchParams.get('t') || '').trim().toLowerCase(); download = u.searchParams.get('download') === '1'; } catch (_) { /* ignore */ }
  if (!CODE_RE.test(code)) return send(res, 404, { ok: false, error: 'not_found' });
  try {
    const rows = await supabaseGet(env, 'registrations?ticket_code=eq.' + code + '&payment_status=in.(paid,free,complimentary)&select=registration_number');
    const r = Array.isArray(rows) ? rows[0] : null;
    if (!r) return send(res, 404, { ok: false, error: 'not_found' });
    const png = await qrPng(ticketUrl(getSiteUrl(req, env), code));
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex');
    if (download) res.setHeader('Content-Disposition', 'attachment; filename="ticket-' + String(r.registration_number).replace(/[^A-Za-z0-9-]/g, '') + '.png"');
    return res.end(png);
  } catch (err) {
    console.error('ticket-qr error:', err && err.message);
    return send(res, 502, { ok: false, error: 'server_error' });
  }
};
