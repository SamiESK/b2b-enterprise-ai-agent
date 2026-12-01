'use strict';

/**
 * secretScrub.js — take secrets out of text before memory STORES it (ADR 0021).
 *
 * Memory keeps the user's own messages verbatim and retrieves them into later
 * prompts and the AI-apps connector's memory search. A key, a card number or a
 * password pasted into a chat would otherwise be kept for months and handed back
 * whenever it scored as relevant. This runs only on what is SAVED: the command
 * the user is running still sees the secret, because it may be the point of it.
 *
 * Deliberately narrow. Each pattern is a format that is a secret by itself (a
 * vendor key prefix, a card number that passes the checksum) or a value that a
 * label says is one ("password: …"). A bare one-time code ("your code is
 * 482913") is NOT matched: it looks like any other number, so catching it would
 * mangle real numbers, and it expires in minutes anyway.
 */

const PLACEHOLDER = '[secret removed]';

// Self-identifying formats: the text is a secret wherever it appears.
const TOKEN_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g,                 // OpenAI, Anthropic
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,                           // AWS access key id
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,                          // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,                        // GitHub fine-grained
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,                          // Slack
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,            // Stripe secret/restricted
  /\bwhsec_[A-Za-z0-9]{16,}\b/g,                              // Stripe webhook secret
  /\bAIza[0-9A-Za-z_-]{35}\b/g,                               // Google API key
  /\bsb_secret_[A-Za-z0-9_-]{16,}/g,                          // Supabase-style secret key
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
];

// "label: value", on one line. The label stays so the sentence still reads;
// the value goes.
// After ":" or "=" any token is the value. After "is" it must not be a plain
// word, so "my password is too weak" survives while "password is hunter2!" does not.
const LABELLED = /\b(passwords?|passcodes?|passwd|pwd|api[ _-]?key|secret(?:[ _-]?key)?|access[ _-]?token|auth[ _-]?token|client[ _-]?secret)([ \t]*(?:[:=]|\bis\b)[ \t]*)(["'`]?)([^\s"'`]+)\3/gi;
const PIN = /\b(pin(?: code| number)?)([ \t]*(?:[:=]|\bis\b)[ \t]*)(\d{4,8})\b/gi;

// 13–19 digits, optionally grouped by spaces or dashes, starting like a card.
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
  if (/^(\d)\1+$/.test(digits)) return false;      // 4444 4444 … passes Luhn, is not a card
  return luhnOk(digits);
}

/**
 * @param {string} text
 * @returns {{ text: string, removed: number }}
 */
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
    // After "is", a plain lowercase word is prose, not a secret value.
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

/** Convenience: the scrubbed string only. */
function scrub(text) {
  return scrubSecrets(text).text;
}

module.exports = { scrubSecrets, scrub, PLACEHOLDER, _luhnOk: luhnOk };
