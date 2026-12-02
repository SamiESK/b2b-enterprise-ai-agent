'use strict';


const PLACEHOLDER = '[secret removed]';

const TOKEN_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bwhsec_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bsb_secret_[A-Za-z0-9_-]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

const LABELLED = /\b(passwords?|passcodes?|passwd|pwd|api[ _-]?key|secret(?:[ _-]?key)?|access[ _-]?token|auth[ _-]?token|client[ _-]?secret)([ \t]*(?:[:=]|\bis\b)[ \t]*)(["'`]?)([^\s"'`]+)\3/gi;
const PIN = /\b(pin(?: code| number)?)([ \t]*(?:[:=]|\bis\b)[ \t]*)(\d{4,8})\b/gi;

const CARD = /\b[2-6](?:[ -]?\d){12,18}\b/g;

function luhnOk(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}

function isCardNumber(match) {
  const digits = match.replace(/[ -]/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  return luhnOk(digits);
}

function scrubSecrets(text) {
  if (typeof text !== 'string' || !text) return { text, removed: 0 };
  let removed = 0;
  let out = text;
  for (const re of TOKEN_PATTERNS) {
    out = out.replace(re, () => { removed++; return PLACEHOLDER; });
  }
  out = out.replace(LABELLED, (m, label, sep, quote, value) => {
    if (value === PLACEHOLDER || value.startsWith('[secret')) return m;
    const sepIsWord = /is/i.test(sep);
    if (sepIsWord && /^[a-z]+[.,;:!?]?$/.test(value)) return m;
    removed++;
    return `${label}${sep}${PLACEHOLDER}`;
  });
  out = out.replace(PIN, (m, label, sep) => { removed++; return `${label}${sep}${PLACEHOLDER}`; });
  out = out.replace(CARD, (m) => {
    if (!isCardNumber(m)) return m;
    removed++;
    return PLACEHOLDER;
  });
  return { text: out, removed };
}

function scrub(text) {
  return scrubSecrets(text).text;
}

module.exports = { scrubSecrets, scrub, PLACEHOLDER, _luhnOk: luhnOk };
