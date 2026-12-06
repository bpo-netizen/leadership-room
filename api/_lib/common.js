'use strict';
/*
 * Shared server-side helpers for the Leadership Room API.
 * This code runs ONLY on Vercel (server). It reads secrets from Vercel Environment Variables.
 * No secret is ever sent to the browser.
 */
const crypto = require('crypto');

const PAYSTACK_BASE = 'https://api.paystack.co';
const REF_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REFERENCE_RE = /^LR-[A-Z0-9]{16}$/;

function readEnv() {
  const supabaseUrl = String(process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const supabaseKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const paystackKey = String(process.env.PAYSTACK_SECRET_KEY || '').trim();
  const siteUrl = String(process.env.SITE_URL || '').trim().replace(/\/+$/, '');
  const missing = [];
  if (!supabaseUrl) missing.push('SUPABASE_URL');
  if (!supabaseKey) missing.push('SUPABASE_SERVICE_ROLE_KEY');
  if (!paystackKey) missing.push('PAYSTACK_SECRET_KEY');
  return { supabaseUrl, supabaseKey, paystackKey, siteUrl, missing };
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

/* ---------- Supabase (REST, using the secret/service-role key) ---------- */
function supabaseHeaders(env, extra) {
  const h = { apikey: env.supabaseKey, 'Content-Type': 'application/json', Accept: 'application/json' };
  // Legacy service_role keys are JWTs and are also sent as a Bearer token. New "sb_secret_..." keys are not.
  if (env.supabaseKey.startsWith('eyJ')) h.Authorization = 'Bearer ' + env.supabaseKey;
  return Object.assign(h, extra || {});
}

async function supabaseGet(env, pathAndQuery) {
  const r = await fetch(env.supabaseUrl + '/rest/v1/' + pathAndQuery, { method: 'GET', headers: supabaseHeaders(env) });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { /* ignore */ }
  if (!r.ok) throw new Error('Supabase GET failed (' + r.status + '): ' + (data && data.message ? data.message : text.slice(0, 200)));
  return data;
}

async function supabaseRpc(env, fn, args) {
  const r = await fetch(env.supabaseUrl + '/rest/v1/rpc/' + fn, {
    method: 'POST',
    headers: supabaseHeaders(env),
    body: JSON.stringify(args)
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { /* ignore */ }
  if (!r.ok) throw new Error('Supabase RPC ' + fn + ' failed (' + r.status + '): ' + (data && data.message ? data.message : text.slice(0, 200)));
  return data;
}

/* ---------- Paystack ---------- */
async function paystackRequest(env, method, path, body) {
  const r = await fetch(PAYSTACK_BASE + path, {
    method,
    headers: { Authorization: 'Bearer ' + env.paystackKey, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { /* ignore */ }
  return { httpStatus: r.status, ok: r.ok, data };
}

/*
 * Ask Paystack what really happened to a reference, then record it in Supabase.
 * Used by BOTH the browser return page (/api/verify-payment) and the webhook.
 * Recording is idempotent inside the database, so calling this repeatedly is safe.
 */
async function verifyAndRecord(env, reference) {
  const v = await paystackRequest(env, 'GET', '/transaction/verify/' + encodeURIComponent(reference));
  let status = 'pending';
  let d = null;
  if (v.ok && v.data && v.data.status === true && v.data.data) {
    d = v.data.data;
    if (d.reference && d.reference !== reference) throw new Error('Paystack returned a different reference');
    if (d.status === 'success') status = 'success';
    else if (d.status === 'failed' || d.status === 'reversed') status = 'failed';
    else status = 'pending'; // abandoned / ongoing / pending / processing / queued
  } else if (v.httpStatus === 404) {
    status = 'pending'; // customer has not reached the Paystack page yet
  } else {
    throw new Error('Paystack verify failed (' + v.httpStatus + ')');
  }
  const summary = await supabaseRpc(env, 'record_payment_result', {
    p_reference: reference,
    p_status: status,
    p_amount_kobo: d && Number.isFinite(Number(d.amount)) ? Math.round(Number(d.amount)) : null,
    p_currency: d && d.currency ? String(d.currency) : null,
    p_paystack_id: d && d.id != null ? String(d.id) : null,
    p_channel: d && d.channel ? String(d.channel) : null,
    p_paid_at: d && d.paid_at ? d.paid_at : null
  });
  return summary || { result: 'unknown_reference' };
}

/* ---------- misc ---------- */
function makeReference() {
  let s = '';
  for (let i = 0; i < 16; i++) s += REF_ALPHABET[crypto.randomInt(REF_ALPHABET.length)];
  return 'LR-' + s;
}

function getSiteUrl(req, env) {
  if (env.siteUrl) return env.siteUrl;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host ? 'https://' + host : '';
}

async function readRawBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  const chunks = [];
  for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  const raw = Buffer.concat(chunks);
  if (raw.length === 0 && req.body && typeof req.body === 'object') return Buffer.from(JSON.stringify(req.body), 'utf8');
  return raw;
}

async function readJson(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  const raw = await readRawBody(req);
  try { return JSON.parse(raw.toString('utf8') || '{}'); } catch (_) { return null; }
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser callers; nothing sensitive is exposed by this route
  try {
    const o = new URL(origin).host;
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return o === host;
  } catch (_) { return false; }
}

function verifyPaystackSignature(rawBody, signature, secret) {
  if (!signature || !secret) return false;
  const expected = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature).trim().toLowerCase(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
  UUID_RE, REFERENCE_RE,
  readEnv, send, supabaseGet, supabaseRpc, paystackRequest, verifyAndRecord,
  makeReference, getSiteUrl, readRawBody, readJson, sameOrigin, verifyPaystackSignature
};
