'use strict';



const CONTEXT_SEP = /\s+[\u2014\u2013-]\s+/;

const STRONG_MARKERS = {
  email:    /\b(outlook|gmail|thunderbird|superhuman|fastmail)\b/i,
  work:     /\b(slack|mattermost|zulip|discord)\b/i,
  personal: /\b(imessage|whatsapp|telegram|wechat|messenger)\b/i,
};

const WEAK_MARKERS = {
  email:    /\b(mail)\b/i,
  work:     /\b(teams)\b/i,
  personal: /\b(signal|line|messages|sms)\b/i,
};

const CATEGORY_ORDER = ['email', 'work', 'personal'];

function _classifyByAppContext(context) {
  const s = String(context || '');
  if (!s) return 'other';
  const appSegment = s.split(CONTEXT_SEP)[0] || s;

  for (const cat of CATEGORY_ORDER) if (STRONG_MARKERS[cat].test(s)) return cat;
  for (const cat of CATEGORY_ORDER) if (WEAK_MARKERS[cat].test(appSegment)) return cat;
  return 'other';
}


function fieldSignal(fieldContext) {
  const s = String(fieldContext || '');
  if (!s.trim()) return null;

  if (/^\s*On\b[\s\S]{0,200}?\bwrote:\s*$/m.test(s)) return 'email';

  if (/^-{2,}\s*Original Message\s*-{2,}/mi.test(s)) return 'email';
  if (/^\s*(Sent from my \w+|Get Outlook for \w+)\s*$/mi.test(s)) return 'email';

  const quoted = (s.match(/^\s*>/gm) || []).length;
  if (quoted >= 2) return 'email';

  const headers = new Set(
    (s.match(/^\s*(To|Cc|Bcc|Subject|From)\s*:/gmi) || [])
      .map(h => h.trim().replace(/\s*:$/, '').toLowerCase())
  );
  if (headers.size >= 2) return 'email';

  return null;
}

function classifyStyleContext(context = '', fieldContext = '') {
  const byApp = _classifyByAppContext(context);
  if (byApp !== 'other') return byApp;
  return fieldSignal(fieldContext) || 'other';
}


const STYLE_TONES    = new Set(['formal', 'casual', 'very_casual', 'excited']);
const CLEANUP_LEVELS = new Set(['none', 'light', 'medium', 'high']);

/**
 * Resolve { tone, cleanup, context } from the user's saved style settings.
 *
 * Unknown or missing values resolve to a null tone and 'medium' cleanup — the
 * behaviour that predates this feature — so a stale or hand-edited settings
 * blob can never break dictation. A NULL TONE IS NEUTRAL, not casual: it once
 * fell through into the casual branch and quietly stripped capitals, which read
 * as "formal was ignored".
 */
function resolveStylePreset(styleSettings, context = '', fieldContext = '') {
  const s = styleSettings && typeof styleSettings === 'object' ? styleSettings : {};
  const ctx = classifyStyleContext(context, fieldContext);
  return {
    tone: STYLE_TONES.has(s[ctx]) ? s[ctx] : null,
    cleanup: CLEANUP_LEVELS.has(s.cleanup) ? s.cleanup : 'medium',
    context: ctx,
  };
}


function applyVeryCasual(text) {
  if (!text) return text;
  return text
    .replace(/(^|[.!?]\s+)([A-Z])(?=[a-z])/g, (m, pre, ch) => pre + ch.toLowerCase())
    .replace(/\.\s*$/, '');
}

function applyExcited(text) {
  if (!text) return text;
  let t = text.trim();
  t = t.replace(/\.(\s+)(?=\S)/g, '!$1');
  t = t.replace(/\.\s*$/, '!');
  if (!/[!?.]$/.test(t)) t += '!';
  return t.replace(/!{2,}/g, '!');
}

module.exports = {
  classifyStyleContext,
  fieldSignal,
  resolveStylePreset,
  applyVeryCasual,
  applyExcited,
  STYLE_TONES,
  CLEANUP_LEVELS,
};
