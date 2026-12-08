'use strict';
/*
 * Registration form rules, built from an event/edition's form_config (set in the admin dashboard).
 * The server is the authority: it decides which fields exist, which are required, and what a valid answer is.
 * Anything the browser sends outside these rules is ignored.
 */
const BUILTIN_DEFAULTS = {
  phone: { show: true, required: true },
  institution: { show: true, required: false },
  department: { show: true, required: false },
  reason: { show: true, required: false }
};
const FIELD_LIMITS = { phone: 25, institution: 200, department: 200, reason: 1000 };
const PHONE_RE = /^[0-9+()\-\s]{7,25}$/;

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Merge the stored config with the defaults. Missing/odd config behaves exactly like the original form.
function resolveForm(config) {
  const cfg = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const builtin = {};
  for (const k of Object.keys(BUILTIN_DEFAULTS)) {
    const s = cfg.builtin && cfg.builtin[k] && typeof cfg.builtin[k] === 'object' ? cfg.builtin[k] : {};
    const show = typeof s.show === 'boolean' ? s.show : BUILTIN_DEFAULTS[k].show;
    const required = show && (typeof s.required === 'boolean' ? s.required : BUILTIN_DEFAULTS[k].required);
    builtin[k] = { show, required };
  }
  const fields = Array.isArray(cfg.fields) ? cfg.fields.filter((f) => f && typeof f.key === 'string' && typeof f.label === 'string' && ['text', 'textarea', 'select', 'checkbox'].includes(f.type)) : [];
  return { builtin, fields };
}

const bad = (code, message) => ({ error: { code, message } });
// Only plain text/number values are accepted. Arrays/objects (e.g. ["200L"]) are rejected, never silently converted.
const isPlain = (v) => v === undefined || v === null || typeof v === 'string' || typeof v === 'number';

/*
 * Validate what the visitor submitted against the form rules.
 * Returns { values: {phone, institution, department, reason}, answers: {...} } or { error: {code, message} }.
 */
function validateSubmission(form, body) {
  const values = {};
  for (const k of Object.keys(BUILTIN_DEFAULTS)) {
    const rule = form.builtin[k];
    if (rule.show && !isPlain(body[k])) return bad('invalid_' + k, 'Please check the ' + labelOf(k) + ' you entered.');
    const v = rule.show ? clean(body[k], FIELD_LIMITS[k]) : '';      // hidden fields are discarded even if sent
    if (rule.required && v === '') {
      return bad('missing_' + k, k === 'phone' ? 'Please enter your phone number.' : 'Please fill in the required field: ' + labelOf(k) + '.');
    }
    if (k === 'phone' && v !== '' && !PHONE_RE.test(v)) return bad('invalid_phone', 'Please enter a valid phone number.');
    values[k] = v;
  }

  const sent = body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers) ? body.answers : {};
  const answers = {};
  for (const f of form.fields) {
    const raw = Object.prototype.hasOwnProperty.call(sent, f.key) ? sent[f.key] : undefined;
    if (f.type !== 'checkbox' && !isPlain(raw)) return bad('invalid_answer', 'Please check your answer for: ' + clean(f.label, 120));
    if (f.type === 'checkbox') {
      const ticked = raw === true || raw === 'true' || raw === 'on';
      if (f.required && !ticked) return bad('missing_answer', 'Please tick: ' + clean(f.label, 120));
      answers[f.key] = ticked;
    } else if (f.type === 'select') {
      const v = clean(raw, 60);
      if (v === '') { if (f.required) return bad('missing_answer', 'Please choose an option for: ' + clean(f.label, 120)); answers[f.key] = ''; continue; }
      if (!Array.isArray(f.options) || !f.options.includes(v)) return bad('invalid_answer', 'Please choose one of the listed options for: ' + clean(f.label, 120));
      answers[f.key] = v;
    } else {
      const v = clean(raw, f.type === 'textarea' ? 1000 : 200);
      if (f.required && v === '') return bad('missing_answer', 'Please answer: ' + clean(f.label, 120));
      answers[f.key] = v;
    }
  }
  if (JSON.stringify(answers).length > 6000) return bad('too_long', 'Your answers are too long.');
  return { values, answers };
}

function labelOf(k) { return { phone: 'phone number', institution: 'institution', department: 'department / course', reason: 'what you hope to gain' }[k] || k; }

module.exports = { BUILTIN_DEFAULTS, resolveForm, validateSubmission, clean };
