'use strict';

/**
 * styleContext.js — ONE definition of "which writing situation is the user in,
 * and what tone did they choose for it".
 *
 * WHY THIS FILE EXISTS. This logic had three implementations: the server's
 * regex classifier, the server's LLM-based smart guidance, and a byte-identical
 * copy of the regex in the desktop app's local-cleanup fast path — which even
 * carried a comment saying "Mirrors server applyExcited". A comment is not a
 * test, and two of the three could silently drift apart with nothing to catch
 * it. The regexes and the deterministic transforms now live here once, and the
 * desktop app is handed a copy at build time (scripts/stage-server.js) exactly
 * as it already is for apiClient and auth.
 *
 * WHAT STAYS ELSEWHERE. The LLM-based classifier (_smartStyleGuidance in
 * aiServices.js) is deliberately NOT here — it is a prompt, not a function, and
 * only the server ever builds prompts. What matters is that when both run they
 * are given the SAME context string, so they reach the same conclusion; see the
 * note on classifyStyleContext.
 */

// ── Which situation ──────────────────────────────────────────────────────────

/**
 * Map an app/context string to the Style category the user configured.
 *
 * FEED THIS THE RICHEST STRING YOU HAVE. A bare app name cannot identify a web
 * app: WhatsApp Web, Gmail and Slack in a browser are all just "Google Chrome",
 * and every one of them lands in `other`. The caller should pass the same
 * app-plus-tab string handed to the model ("Google Chrome — WhatsApp"), because
 * a regex that sees less than the model does will disagree with it — and the
 * deterministic transforms below key off THIS answer while the prose keys off
 * the model's. That disagreement was silently half-applying the user's chosen
 * tone in precisely the web-app cases the smart classifier was added for.
 *
 * TWO TIERS OF EVIDENCE. Feeding the rich string to a regex cuts both ways: it
 * is the only way to identify a web app, but it also drags document titles in
 * front of the classifier. So a word that is never prose ("whatsapp", "gmail")
 * counts anywhere in the string, while a word that doubles as English
 * ("signal", "line", "mail") counts only where an app NAME can be — before the
 * separator. That keeps "Google Chrome — WhatsApp" personal without making
 * "Notion — Q3 Timeline" personal too.
 */
// "App — Tab". The app segment is an APP NAME; the tab segment can be arbitrary
// prose, and that difference decides how much each is trusted below.
const CONTEXT_SEP = /\s+[\u2014\u2013-]\s+/;

// STRONG — words that essentially never occur as prose, so a match anywhere in
// the string is evidence. These are what make a web app identifiable at all:
// WhatsApp Web, Gmail and Slack in a browser are all just "Google Chrome" until
// you read the tab.
const STRONG_MARKERS = {
  email:    /\b(outlook|gmail|thunderbird|superhuman|fastmail)\b/i,
  work:     /\b(slack|mattermost|zulip|discord)\b/i,
  personal: /\b(imessage|whatsapp|telegram|wechat|messenger)\b/i,
};

// WEAK — real English words that also happen to name apps. Trusted ONLY in the
// app-name position. "Signal" is an app; "Signal Processing Notes" is a
// document. "Line" is an app; Timeline, Streamline and Deadline are not. A
// document title mentioning one of these must not change how the user's writing
// sounds.
//
// `proton` is deliberately absent: Proton Mail is already caught by `mail`,
// while bare `proton` also claimed Proton Drive and Proton VPN.
const WEAK_MARKERS = {
  email:    /\b(mail)\b/i,
  work:     /\b(teams)\b/i,
  personal: /\b(signal|line|messages|sms)\b/i,
};

// Email before work before personal: a work messenger named in an email subject
// must not flip the category.
const CATEGORY_ORDER = ['email', 'work', 'personal'];

function _classifyByAppContext(context) {
  const s = String(context || '');
  if (!s) return 'other';
  // Everything before the first separator. With no separator this is the whole
  // string, which is the plain bare-app-name case.
  const appSegment = s.split(CONTEXT_SEP)[0] || s;

  for (const cat of CATEGORY_ORDER) if (STRONG_MARKERS[cat].test(s)) return cat;
  for (const cat of CATEGORY_ORDER) if (WEAK_MARKERS[cat].test(appSegment)) return cat;
  return 'other';
}

// ── What the FIELD says ──────────────────────────────────────────────────────

/**
 * What the text already in the field says about where the user is writing.
 *
 * The app name tells you which program is open; the field tells you what the
 * user is actually doing in it, and that is the better evidence — it works for
 * apps nobody has put on a list, including web clients and in-house tools.
 *
 * STRUCTURE ONLY, NEVER CONTENT WORDS. This is up to ~500 characters of the
 * user's own prose, and matching words in it would be a disaster: an email
 * saying "let me know on Slack" is not a work chat. So every marker below is a
 * FORM an email takes and ordinary writing does not — a reply attribution, a
 * quote block, a header pair. A sentence cannot accidentally look like these.
 *
 * Email only. Chat and personal messaging have no distinctive field shape, and
 * a signal that fires on a hunch is worse than no signal: it changes how the
 * user's writing sounds and gives them nothing to point at.
 *
 * @returns {'email'|null}
 */
function fieldSignal(fieldContext) {
  const s = String(fieldContext || '');
  if (!s.trim()) return null;

  // "On Mon, 4 Aug 2025 at 09:12, Bob Smith <bob@x.com> wrote:" — every mail
  // client writes some version of this above a quoted reply.
  if (/^\s*On\b[\s\S]{0,200}?\bwrote:\s*$/m.test(s)) return 'email';

  // Outlook's separator, and the Apple/Gmail mobile signatures.
  if (/^-{2,}\s*Original Message\s*-{2,}/mi.test(s)) return 'email';
  if (/^\s*(Sent from my \w+|Get Outlook for \w+)\s*$/mi.test(s)) return 'email';

  // A quote block: two or more lines led by ">". One could be a chat quote or
  // a code snippet; a run of them is a forwarded thread.
  const quoted = (s.match(/^\s*>/gm) || []).length;
  if (quoted >= 2) return 'email';

  // Two or more compose headers. One alone is too easy to type by accident
  // ("Subject: kick-off" in a note); a pair is a compose window.
  const headers = new Set(
    (s.match(/^\s*(To|Cc|Bcc|Subject|From)\s*:/gmi) || [])
      .map(h => h.trim().replace(/\s*:$/, '').toLowerCase())
  );
  if (headers.size >= 2) return 'email';

  return null;
}

/**
 * @param {string} context       app (+ browser tab) string
 * @param {string} [fieldContext] text already in the focused field
 */
function classifyStyleContext(context = '', fieldContext = '') {
  const byApp = _classifyByAppContext(context);
  // THE FIELD BREAKS TIES, IT DOES NOT OVERRULE. When the app is known —
  // Slack, Gmail, WhatsApp — that is what the user chose a tone for, and a
  // quoted email pasted into a Slack message must not turn the reply formal.
  // The field earns its keep on everything the lists cannot name.
  if (byApp !== 'other') return byApp;
  return fieldSignal(fieldContext) || 'other';
}

// ── What the user chose for it ───────────────────────────────────────────────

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

// ── The mechanical half of a tone ────────────────────────────────────────────
// Deterministic on purpose: lowercasing and exclamation marks are rules, not
// judgement, and asking an LLM to apply them costs a round trip and gets it
// wrong more often than a regex does.

/**
 * very_casual: lowercase sentence starts ("no caps" texting style). "I'll" and
 * ALL-CAPS tokens are untouched — the lookahead requires a following lowercase
 * letter. A trailing period is dropped.
 */
function applyVeryCasual(text) {
  if (!text) return text;
  return text
    .replace(/(^|[.!?]\s+)([A-Z])(?=[a-z])/g, (m, pre, ch) => pre + ch.toLowerCase())
    .replace(/\.\s*$/, '');
}

/**
 * excited: sentence-ending periods become exclamation marks and the text ends
 * emphatically, keeping proper capitalization. Questions stay questions, and a
 * period with no following space (a decimal like "3.5") is left alone.
 */
function applyExcited(text) {
  if (!text) return text;
  let t = text.trim();
  t = t.replace(/\.(\s+)(?=\S)/g, '!$1'); // sentence-break periods → "!"
  t = t.replace(/\.\s*$/, '!');           // final period → "!"
  if (!/[!?.]$/.test(t)) t += '!';        // no terminal punctuation → add "!"
  return t.replace(/!{2,}/g, '!');        // collapse accidental "!!"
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
