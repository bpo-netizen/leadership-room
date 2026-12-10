'use strict';
/*
 * Ticket emails, sent through a Gmail account with an App Password (no domain needed).
 *
 *   GMAIL_USER          the Gmail address that sends the email            (Vercel environment variable)
 *   GMAIL_APP_PASSWORD  a 16-character Google "App Password" (never the normal password)
 *   EMAIL_REPLY_TO      optional; replies go here (default elevatesummit001@gmail.com)
 *
 * Rules that protect the business:
 *   - Email can NEVER break a payment or a registration. Every failure is caught, recorded and shown to admins.
 *   - Each confirmation is emailed once: the database "claims" the send, so the Paystack webhook and the
 *     attendee's return page cannot both send it.
 *   - Everything inserted into the HTML is escaped.
 */
const nodemailer = require('nodemailer');
const { supabaseGet, supabaseRpc } = require('./common');
const { ticketUrl, qrPng } = require('./ticket');

const SEND_CAP_MS = 6500;     // stay inside the serverless time limit

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function mailConfig() {
  const user = String(process.env.GMAIL_USER || '').trim();
  const pass = String(process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');   // Google shows it in 4 groups
  if (!user || !pass) return null;
  const custom = !!process.env.SMTP_HOST;                                          // only used by automated tests
  return {
    user, pass,
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: Number(process.env.SMTP_PORT) || 465,
    secure: custom ? process.env.SMTP_SECURE === 'true' : true,
    ignoreTLS: custom,
    replyTo: String(process.env.EMAIL_REPLY_TO || 'elevatesummit001@gmail.com').trim()
  };
}

function formatDate(d) {
  if (!d || !/^\d{4}-\d{2}-\d{2}/.test(String(d))) return '';
  try { return new Date(String(d).slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }); } catch (_) { return ''; }
}

async function loadProgramme(env, claim) {
  const fallback = { title: 'Leadership Room', date: '', venue: '' };
  try {
    const table = claim.event_id ? 'events' : claim.edition_id ? 'editions' : null;
    const id = claim.event_id || claim.edition_id;
    if (!table) return fallback;
    const rows = await supabaseGet(env, table + '?id=eq.' + id + '&select=title,event_date,venue');
    const r = Array.isArray(rows) ? rows[0] : null;
    return r ? { title: r.title || fallback.title, date: formatDate(r.event_date), venue: r.venue || '' } : fallback;
  } catch (_) { return fallback; }
}

/* The email itself. Pure function: easy to test. */
async function buildTicketEmail(info) {
  const url = ticketUrl(info.site, info.ticketCode);
  const first = String(info.fullName || '').trim().split(/\s+/)[0] || 'there';
  const png = await qrPng(url);
  const subject = 'Your Leadership Room ticket — ' + info.registrationNumber;
  const lines = [info.programme.date, info.programme.venue].filter(Boolean);
  const how = info.status === 'free' ? 'Your free place is confirmed.' : info.status === 'complimentary' ? 'Your complimentary place is confirmed.' : 'Your payment has been received and your place is confirmed.';
  const text = [
    'Hello ' + first + ',', '', how, '',
    'Programme: ' + info.programme.title, ...(info.programme.date ? ['Date: ' + info.programme.date] : []), ...(info.programme.venue ? ['Venue: ' + info.programme.venue] : []),
    'Registration number: ' + info.registrationNumber, '',
    'Your ticket (with QR code): ' + url, '',
    'Please show the QR code (or tell us your registration number) at the entrance. Keep this email.',
    'Cannot see the QR code? Your email app may be hiding images. Open the link above, or open the attached image (QR-' + info.registrationNumber + '.png).', '',
    'Questions? Just reply to this email.', '', 'Leadership Room — an initiative of Elevate'
  ].join('\n');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f6fb;font-family:Arial,Helvetica,sans-serif;color:#080b32">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6fb;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:20px;overflow:hidden;border:1px solid #e7e7ec">
<tr><td style="background:#080b32;padding:18px 26px;color:#ffffff;font-weight:800;letter-spacing:1px;font-size:14px">LEADERSHIP ROOM <span style="color:#ffcc00">·</span> YOUR TICKET</td></tr>
<tr><td style="padding:28px 26px 8px">
<p style="margin:0 0 12px;font-size:18px"><strong>Hello ${esc(first)},</strong></p>
<p style="margin:0 0 18px;font-size:15px;line-height:1.6;color:#626579">${esc(how)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#080b32;border-radius:14px"><tr><td style="padding:16px 20px">
<div style="font-size:11px;letter-spacing:2px;color:#cbd6ff">REGISTRATION NUMBER</div>
<div style="font-size:32px;font-weight:800;color:#ffcc00;letter-spacing:1px;margin-top:4px">${esc(info.registrationNumber)}</div></td></tr></table>
<p style="margin:18px 0 4px;font-size:16px"><strong>${esc(info.programme.title)}</strong></p>
${lines.length ? `<p style="margin:0 0 4px;font-size:14px;color:#626579">${lines.map(esc).join(' · ')}</p>` : ''}
</td></tr>
<tr><td align="center" style="padding:10px 26px 4px"><img src="cid:ticketqr" width="220" height="220" alt="Your ticket QR code" style="display:block;border:1px solid #e7e7ec;border-radius:12px"></td></tr>
<tr><td align="center" style="padding:6px 26px 22px"><p style="margin:0 0 14px;font-size:13px;color:#626579">Show this QR code at the entrance.</p>
<a href="${esc(url)}" style="display:inline-block;background:#080b32;color:#ffffff;text-decoration:none;font-weight:700;font-size:14px;padding:13px 22px;border-radius:999px">Open my ticket</a>
<p style="margin:14px 0 0;font-size:12px;line-height:1.5;color:#626579">Cannot see the QR code? Your email app may be hiding images. Tap <strong>Open my ticket</strong>, or open the attached image <em>QR-${esc(info.registrationNumber)}.png</em>.</p></td></tr>
<tr><td style="padding:0 26px 24px;font-size:12px;line-height:1.6;color:#8a8da0;border-top:1px solid #f0f0f4"><p style="margin:16px 0 0">If the button does not work, copy this link into your browser:<br><span style="word-break:break-all">${esc(url)}</span></p>
<p style="margin:10px 0 0">Questions? Just reply to this email. · Leadership Room, an initiative of Elevate</p></td></tr>
</table></td></tr></table></body></html>`;
  return { subject, text, html, attachments: [
    { filename: 'ticket-' + info.registrationNumber + '.png', content: png, cid: 'ticketqr', contentType: 'image/png' },          // shown inside the email
    { filename: 'QR-' + info.registrationNumber + '.png', content: png, contentType: 'image/png', contentDisposition: 'attachment' }   // also a normal attachment, for when images are hidden
  ] };
}

function transportFor(cfg) {
  return nodemailer.createTransport({
    host: cfg.host, port: cfg.port, secure: cfg.secure, ignoreTLS: cfg.ignoreTLS,
    auth: { user: cfg.user, pass: cfg.pass },
    connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 6000
  });
}

// A short, safe, human reason. Never includes the password.
function friendlyError(e, cfg) {
  const code = String((e && (e.code || e.responseCode)) || '');
  let msg = String((e && e.message) || 'unknown error');
  if (cfg && cfg.pass) msg = msg.split(cfg.pass).join('***');
  if (code === 'EAUTH' || /535|Username and Password not accepted|Invalid login/i.test(msg)) return 'Gmail rejected the sign-in. Check GMAIL_USER and that GMAIL_APP_PASSWORD is a 16-character App Password.';
  if (/ETIMEDOUT|ECONNECTION|ECONNREFUSED|ESOCKET|ENOTFOUND|timeout/i.test(code + ' ' + msg)) return 'Could not reach Gmail in time. Try again in a moment.';
  if (/550|553|invalid.*(recipient|address)/i.test(msg)) return 'Gmail refused the recipient address.';
  if (/550-5\.4\.5|daily user sending limit/i.test(msg)) return 'Gmail daily sending limit reached. Try again tomorrow.';
  return msg.replace(/\s+/g, ' ').slice(0, 200);
}

const withCap = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), ms))]);

async function recordSafe(env, id, status, error) {
  try { await supabaseRpc(env, 'record_ticket_email', { p_registration: id, p_status: status, p_error: error || null }); }
  catch (e) { console.error('record_ticket_email failed:', e && e.message); }
}

/*
 * Send (or re-send) one registration's ticket email. Never throws.
 *   opts.site       the website address, for the ticket link
 *   opts.resend     true for admin "Resend" / "Find my ticket" (allowed after opts.gapSeconds)
 * Returns { status: 'sent' | 'failed' | 'skipped' | 'not_configured', error? }
 */
async function deliverTicketEmail(env, registrationId, opts) {
  opts = opts || {};
  try {
    const cfg = mailConfig();
    if (!cfg) {
      if (!opts.resend) await recordSafe(env, registrationId, 'not_configured', 'Email is not set up yet.');
      return { status: 'not_configured', error: 'Email is not set up yet.' };
    }
    const claim = await supabaseRpc(env, 'claim_ticket_email', { p_registration: registrationId, p_resend: !!opts.resend, p_gap_seconds: opts.gapSeconds == null ? 10 : opts.gapSeconds });
    if (!claim) return { status: 'skipped' };
    try {
      const programme = await loadProgramme(env, claim);
      const msg = await buildTicketEmail({ site: opts.site, fullName: claim.full_name, registrationNumber: claim.registration_number, ticketCode: claim.ticket_code, status: claim.payment_status, programme });
      await withCap(transportFor(cfg).sendMail({ from: '"Leadership Room" <' + cfg.user + '>', to: claim.email, replyTo: cfg.replyTo, subject: msg.subject, text: msg.text, html: msg.html, attachments: msg.attachments }), SEND_CAP_MS);
      await recordSafe(env, registrationId, 'sent');
      return { status: 'sent' };
    } catch (e) {
      const reason = friendlyError(e, cfg);
      console.error('ticket email failed:', reason);
      await recordSafe(env, registrationId, 'failed', reason);
      return { status: 'failed', error: reason };
    }
  } catch (e) {
    console.error('deliverTicketEmail error:', e && e.message);
    return { status: 'failed', error: 'Could not start the email.' };
  }
}

// After a verified payment: find the registration behind a Paystack reference and email its ticket. Never throws.
async function deliverByReference(env, reference, opts) {
  try {
    const rows = await supabaseGet(env, 'payment_transactions?reference=eq.' + encodeURIComponent(reference) + '&select=registration_id');
    const id = Array.isArray(rows) && rows[0] ? rows[0].registration_id : null;
    if (!id) return { status: 'skipped' };
    const r = await deliverTicketEmail(env, id, opts);
    return Object.assign({ registration_id: id }, r);
  } catch (e) { console.error('deliverByReference error:', e && e.message); return { status: 'failed' }; }
}

// The ticket link for a registration (only exists once it is confirmed).
async function ticketLinkFor(env, registrationId, site) {
  try {
    const rows = await supabaseGet(env, 'registrations?id=eq.' + registrationId + '&select=ticket_code');
    const code = Array.isArray(rows) && rows[0] ? rows[0].ticket_code : null;
    return code ? ticketUrl(site, code) : null;
  } catch (_) { return null; }
}

// The ticket link plus whether the email has actually gone out (so pages only say "we emailed it" when true).
async function ticketInfoFor(env, registrationId, site) {
  try {
    const rows = await supabaseGet(env, 'registrations?id=eq.' + registrationId + '&select=ticket_code,email_status');
    const r = Array.isArray(rows) ? rows[0] : null;
    return { url: r && r.ticket_code ? ticketUrl(site, r.ticket_code) : null, emailed: !!(r && r.email_status === 'sent') };
  } catch (_) { return { url: null, emailed: false }; }
}

// "Send a test email" for admins, to prove Gmail is set up correctly. Never throws.
async function sendTestEmail(to, site) {
  const cfg = mailConfig();
  if (!cfg) return { ok: false, error: 'Email is not set up. Add GMAIL_USER and GMAIL_APP_PASSWORD in Vercel, then redeploy.' };
  try {
    const msg = await buildTicketEmail({ site, fullName: 'Test Person', registrationNumber: 'TEST-001', ticketCode: '0'.repeat(32), status: 'free', programme: { title: 'Test email — this is not a real ticket', date: '', venue: '' } });
    await withCap(transportFor(cfg).sendMail({ from: '"Leadership Room" <' + cfg.user + '>', to, replyTo: cfg.replyTo, subject: 'TEST — ' + msg.subject, text: msg.text, html: msg.html, attachments: msg.attachments }), SEND_CAP_MS + 2000);
    return { ok: true, from: cfg.user };
  } catch (e) { return { ok: false, error: friendlyError(e, cfg) }; }
}

module.exports = { mailConfig, buildTicketEmail, deliverTicketEmail, deliverByReference, ticketLinkFor, ticketInfoFor, sendTestEmail, loadProgramme, formatDate, esc };
