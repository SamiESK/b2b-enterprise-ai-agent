'use strict';

/**
 * assistant/recipients.js — who "Mom" is (ADR 0025, first slice).
 *
 * The model names a recipient the way the user said it ("Mom", "Dana Reyes",
 * "+1 555 0142"). The desktop resolves it against the user's own Contacts,
 * which never leave the computer, and decides what to do:
 *
 *   direct   the text already IS a phone number or email: use it.
 *   one      exactly one number/email matches: use it (the user still
 *            confirms the send, with the name and the label on the card).
 *   many     several match ("Mom · mobile", "Mom · work"): ask which.
 *   none     nothing matches: ask for a number or email.
 *
 * Pure: the Contacts lookup itself is an AppleScript (assistant/scripts.js)
 * whose tab-separated output is parsed here.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Digits with the usual separators, at least 7 digits, an optional leading +.
const PHONE_RE = /^\+?[\d\s().-]+$/;

/** Most choices ever offered at once: past this the question is unreadable. */
const MAX_CHOICES = 6;

function _digits(s) {
  return String(s || '').replace(/\D/g, '');
}

/** True when `s` is a phone number or an email address, not a name. */
function isHandle(s) {
  const t = String(s || '').trim();
  if (EMAIL_RE.test(t)) return true;
  return PHONE_RE.test(t) && _digits(t).length >= 7;
}

/** The handle Messages takes: an email as is, a phone number as `+` and digits. */
function normalizeHandle(s) {
  const t = String(s || '').trim();
  if (EMAIL_RE.test(t)) return t.toLowerCase();
  const plus = t.startsWith('+') ? '+' : '';
  return plus + _digits(t);
}

/**
 * Contacts labels come back as `_$!<Mobile>!$_` for the built-in ones and as
 * typed for custom ones ("iPhone"). AppleScript prints a missing label as
 * "missing value".
 */
function cleanLabel(raw, kind) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s || s === 'missing value') return kind === 'email' ? 'email' : 'phone';
  const m = /^_\$!<(.+)>!\$_$/.exec(s);
  if (m) s = m[1];
  return s.toLowerCase() === 'iphone' ? 'iPhone' : s.toLowerCase();
}

/**
 * Parse the lookup script's output: one row per number or email,
 * `name<TAB>phone|email<TAB>label<TAB>value`. Malformed rows are skipped.
 */
function parseContactRows(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n|\r/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 4) continue;
    const [name, kindRaw, label, ...rest] = parts;
    const value = rest.join('\t').trim();
    const kind = kindRaw === 'email' ? 'email' : 'phone';
    if (!name.trim() || !value || value === 'missing value') continue;
    rows.push({ name: name.trim(), kind, label: cleanLabel(label, kind), value });
  }
  return rows;
}

/**
 * Decide who the message goes to. `to` is what the model wrote; `rows` the
 * parsed lookup for it. Returns `{ status, choice?, choices? }`, where a choice
 * is `{ name, label, handle, text }` and `text` is what the user sees
 * ("Mom · mobile").
 */
function resolveRecipient(to, rows) {
  const want = String(to || '').trim();
  if (isHandle(want)) {
    const handle = normalizeHandle(want);
    return { status: 'direct', choice: { name: want, label: '', handle, text: want } };
  }
  const list = Array.isArray(rows) ? rows : [];
  // An exact name beats a partial one: "Sam" should not offer "Samantha" when
  // there is a Sam.
  const exact = list.filter((r) => r.name.toLowerCase() === want.toLowerCase());
  const pool = exact.length ? exact : list;

  const seen = new Set();
  const choices = [];
  for (const r of pool) {
    if (r.kind === 'phone' && _digits(r.value).length < 7) continue;
    if (r.kind === 'email' && !EMAIL_RE.test(r.value.trim())) continue;
    const handle = normalizeHandle(r.value);
    if (!handle || seen.has(handle)) continue;
    seen.add(handle);
    choices.push({ name: r.name, label: r.label, handle, text: `${r.name} · ${r.label}` });
  }
  if (!choices.length) return { status: 'none' };
  if (choices.length === 1) return { status: 'one', choice: choices[0] };
  return { status: 'many', choices: choices.slice(0, MAX_CHOICES) };
}

/**
 * Match a spoken or typed answer to one of the offered choices: an index
 * ("the first one", "2"), a label ("the mobile one", "work"), or the whole
 * text. Returns the choice, or null when the answer names none of them (or
 * more than one).
 */
function matchAnswer(answer, choices) {
  const a = String(answer || '').trim().toLowerCase();
  const list = Array.isArray(choices) ? choices : [];
  if (!a || !list.length) return null;
  const words = a.split(/[^a-z0-9@.+]+/).filter(Boolean);
  const only = (arr) => (arr.length === 1 ? arr[0] : null);

  // The whole choice, as shown or as tapped.
  const byText = only(list.filter((c) => a === c.text.toLowerCase()));
  if (byText) return byText;
  // A label: "the mobile one", "work". Before ordinals, so the "one" in "the
  // mobile one" is never read as "the first".
  const byLabel = only(list.filter((c) => c.label && a.includes(c.label.toLowerCase())));
  if (byLabel) return byLabel;
  // A name, when the choices are different people.
  const byName = only(list.filter((c) => c.name && a.includes(c.name.toLowerCase())));
  if (byName) return byName;
  // The end of a number: "the one ending 0142".
  const digits = _digits(a);
  if (digits.length >= 4) {
    const byHandle = only(list.filter((c) => _digits(c.handle).endsWith(digits)));
    if (byHandle) return byHandle;
  }
  // An ordinal. "first"/"1st" anywhere; a bare number word or digit only when
  // it is the whole answer ("two", "the second one", "2").
  const ORD = [['first', '1st'], ['second', '2nd'], ['third', '3rd'], ['fourth', '4th'], ['fifth', '5th'], ['sixth', '6th']];
  const BARE = [['one', '1'], ['two', '2'], ['three', '3'], ['four', '4'], ['five', '5'], ['six', '6']];
  const core = words.filter((w) => !['the', 'number', 'option', 'choice', 'one'].includes(w) || words.length === 1);
  for (let i = 0; i < list.length && i < ORD.length; i++) {
    if (ORD[i].some((w) => words.includes(w))) return list[i];
    if (core.length === 1 && BARE[i].includes(core[0])) return list[i];
  }
  return null;
}

module.exports = {
  MAX_CHOICES,
  isHandle,
  normalizeHandle,
  cleanLabel,
  parseContactRows,
  resolveRecipient,
  matchAnswer,
};
