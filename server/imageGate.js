'use strict';

/**
 * imageGate.js — decides whether a photo grid belongs in an answer.
 *
 * The model proposes (the IMAGES field on its mandatory header) and this
 * disposes. That split exists because the model over-triggers: asked for text to
 * paste into a job-application field, with the page on screen, it answered
 * "IMAGES:openai logo neon sign" and the user got stock photos of a Budweiser
 * sign, an OPEN sign and a Bitcoin sign instead of the paragraph they asked for.
 *
 * The server used to veto exactly ONE family of bad calls — questions about the
 * user's own calendar/inbox/notes — and pass everything else straight through.
 * A denylist of one topic cannot hold back a model that will volunteer images
 * for anything, so this inverts the burden: the vetoes below cover the cases
 * where a stock photo is categorically wrong, and the ONE thing that overrides
 * them is the user actually asking to see pictures. Enrichment for a genuine
 * visual subject ("tell me about Kyoto") is untouched — no veto applies to it.
 *
 * Pure, so every rule is unit-testable without a model or a network call.
 */

// The user asking, in their own words, to SEE something. This is the override:
// nothing below vetoes an explicit request for pictures.
const EXPLICIT_PHOTOS = /\b(photos?|pictures?|pics?|images?|imagery|wallpapers?)\b|\bshow me\b|\blooks? like\b|\b(i want|let me|wanna) see\b/i;

// Composition — the user is asking for TEXT, usually to go somewhere specific.
// A photo grid cannot be pasted into a text field, so it is never part of the
// answer. Backstop for the PASTE/INTENT header fields, which are the primary
// signal but come from the same model that got the IMAGES call wrong.
const COMPOSE = new RegExp([
  /\b(write|draft|compose|rewrite|reword|rephrase|proofread|polish|paraphrase)\b/,
  /\b(reply|respond|answer)\b.{0,30}\b(to|with|this|that|them|it)\b/,
  /\bfill (in|out)\b/,
  /\bput\b.{0,25}\b(here|there|in this|in the (field|box|form))\b/,
  /\bsomething\b.{0,20}\bto (put|write|say|send)\b/,
  /\bmake (this|it)\b.{0,20}\b(sound|more|less|shorter|longer|formal|casual)\b/,
].map(r => r.source).join('|'), 'i');

// INTENT labels that mean "the answer IS text the user will use", not a topic
// they are exploring. See the header spec in actionEngine.js.
const COMPOSE_INTENTS = new Set(['rewrite', 'reply', 'summarize', 'extract_tasks']);

// The user's own data and tools. A stock photo of a generic calendar next to
// "your events today" is noise. (The original veto, kept.)
const PERSONAL_DATA = /\b(calendars?|schedules?|agendas?|inbox|e-?mails?|gmail|outlook|meetings?|reminders?|notes?|tasks?|to-?dos?|files?|folders?|documents?|dictations?|transcripts?|settings|clipboard|passwords?|subscriptions?|billing)\b/i;

/**
 * @param {object}  o
 * @param {string}  o.terms            the model's IMAGES terms (already split off any |mode)
 * @param {string}  o.command          what the user actually said
 * @param {boolean} o.paste            the model's PASTE flag
 * @param {string}  o.intent           the model's INTENT label
 * @param {boolean} o.hasScreenContext a screenshot or extracted screen text is in play
 * @param {boolean} o.isLocalLookup    a nearby/business search, which returns real places
 * @returns {{show: boolean, reason: string}} reason is for the log line, not the user
 */
function shouldShowImages({
  terms, command = '', paste = false, intent = '', hasScreenContext = false, isLocalLookup = false,
} = {}) {
  const t = (terms || '').trim();
  if (!t || t.toLowerCase() === 'none') return { show: false, reason: 'no terms' };

  // The override. Everything below is us second-guessing the model on the user's
  // behalf; when the user said "show me pictures of X" there is nothing to
  // second-guess, and a veto here would be the more annoying failure.
  if (EXPLICIT_PHOTOS.test(command)) return { show: true, reason: 'explicit photo request' };

  if (isLocalLookup)  return { show: false, reason: 'local lookup — real places beat stock photos' };
  if (paste)          return { show: false, reason: 'PASTE:true — the answer is text going into a field' };
  if (COMPOSE_INTENTS.has((intent || '').toLowerCase())) {
    return { show: false, reason: `INTENT:${intent} — the answer is text the user will use` };
  }
  if (COMPOSE.test(command)) return { show: false, reason: 'composition request' };
  // Screen context means the user pointed QuickMind at something and asked it to
  // act on THAT. Whatever the answer is, it is not a grid of unrelated photos
  // from the web. This rule already existed in the code as a comment — "never
  // with a screenshot in play" — but only guarded the off-format fallback, so
  // the path the model actually takes was never covered by it.
  if (hasScreenContext) return { show: false, reason: 'screen context in play' };
  if (PERSONAL_DATA.test(command)) return { show: false, reason: 'question about the user\'s own data' };

  return { show: true, reason: 'model call, no veto' };
}

module.exports = { shouldShowImages, EXPLICIT_PHOTOS, COMPOSE, COMPOSE_INTENTS, PERSONAL_DATA };
