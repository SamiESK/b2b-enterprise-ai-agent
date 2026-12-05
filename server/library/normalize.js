'use strict';

const TASHKEEL_RE = /[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g;
const TATWEEL_RE = /\u0640/g;
const ALEF_RE = /[\u0622\u0623\u0625\u0671]/g;
const ARTICLE_RE = /^(?:\u0648\u0627\u0644|\u0628\u0627\u0644|\u0643\u0627\u0644|\u0641\u0627\u0644|\u0644\u0644|\u0627\u0644)(?=[\u0621-\u064A]{3,}$)/;
const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const MAX_QUERY_WORDS = 16;
const MAX_TOKEN = 100;

const STOP = new Set([
  'the', 'and', 'for', 'are', 'was', 'what', 'which', 'who', 'how', 'our', 'your', 'with', 'from', 'that', 'this', 'into', 'does', 'about', 'there', 'their', 'have', 'has', 'any', 'can', 'its', 'not', 'but', 'you', 'all', 'is', 'of', 'to', 'in', 'on', 'at', 'by', 'an', 'or', 'be', 'do', 'we', 'it', 'as',
  'في', 'من', 'على', 'الى', 'إلى', 'عن', 'مع', 'هذا', 'هذه', 'ذلك', 'التي', 'الذي', 'ما', 'هل', 'او', 'أو', 'ثم', 'كل', 'لا', 'كيف', 'ماذا', 'هو', 'هي',
]);

function clean(text) {
  return String(text == null ? '' : text)
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[ \t\u00A0]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function _letters(s) {
  return String(s == null ? '' : s)
    .normalize('NFKC')
    .replace(TASHKEEL_RE, '')
    .replace(TATWEEL_RE, '')
    .replace(ALEF_RE, '\u0627')
    .replace(/\u0649/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(/\u0624/g, '\u0648')
    .replace(/\u0626/g, '\u064A')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0))
    .toLowerCase();
}

function tokens(text) {
  return (_letters(text).match(TOKEN_RE) || []).map((t) => t.replace(ARTICLE_RE, ''));
}

function forSearch(text) {
  return tokens(text).filter((t) => t.length <= MAX_TOKEN).join(' ');
}

function queryWords(text) {
  const out = [];
  for (const t of tokens(text)) {
    if (t.length < 2 || t.length > MAX_TOKEN || STOP.has(t) || out.includes(t)) continue;
    out.push(t);
    if (out.length >= MAX_QUERY_WORDS) break;
  }
  return out;
}

function tsQuery(words) {
  return (words || []).map((w) => String(w).replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean).map((w) => `'${w}':*`).join(' | ');
}

module.exports = { clean, tokens, forSearch, queryWords, tsQuery };
