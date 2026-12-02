'use strict';


const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[\d\s().-]+$/;

const MAX_CHOICES = 6;

function _digits(s) {
  return String(s || '').replace(/\D/g, '');
}

function isHandle(s) {
  const t = String(s || '').trim();
  if (EMAIL_RE.test(t)) return true;
  return PHONE_RE.test(t) && _digits(t).length >= 7;
}

function normalizeHandle(s) {
  const t = String(s || '').trim();
  if (EMAIL_RE.test(t)) return t.toLowerCase();
  const plus = t.startsWith('+') ? '+' : '';
  return plus + _digits(t);
}

function cleanLabel(raw, kind) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s || s === 'missing value') return kind === 'email' ? 'email' : 'phone';
  const m = /^_\$!<(.+)>!\$_$/.exec(s);
  if (m) s = m[1];
  return s.toLowerCase() === 'iphone' ? 'iPhone' : s.toLowerCase();
}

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

function resolveRecipient(to, rows) {
  const want = String(to || '').trim();
  if (isHandle(want)) {
    const handle = normalizeHandle(want);
    return { status: 'direct', choice: { name: want, label: '', handle, text: want } };
  }
  const list = Array.isArray(rows) ? rows : [];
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

function matchAnswer(answer, choices) {
  const a = String(answer || '').trim().toLowerCase();
  const list = Array.isArray(choices) ? choices : [];
  if (!a || !list.length) return null;
  const words = a.split(/[^a-z0-9@.+]+/).filter(Boolean);
  const only = (arr) => (arr.length === 1 ? arr[0] : null);

  const byText = only(list.filter((c) => a === c.text.toLowerCase()));
  if (byText) return byText;
  const byLabel = only(list.filter((c) => c.label && a.includes(c.label.toLowerCase())));
  if (byLabel) return byLabel;
  const byName = only(list.filter((c) => c.name && a.includes(c.name.toLowerCase())));
  if (byName) return byName;
  const digits = _digits(a);
  if (digits.length >= 4) {
    const byHandle = only(list.filter((c) => _digits(c.handle).endsWith(digits)));
    if (byHandle) return byHandle;
  }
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
