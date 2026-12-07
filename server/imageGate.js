'use strict';


const EXPLICIT_PHOTOS = /\b(photos?|pictures?|pics?|images?|imagery|wallpapers?)\b|\bshow me\b|\blooks? like\b|\b(i want|let me|wanna) see\b/i;

const COMPOSE = new RegExp([
  /\b(write|draft|compose|rewrite|reword|rephrase|proofread|polish|paraphrase)\b/,
  /\b(reply|respond|answer)\b.{0,30}\b(to|with|this|that|them|it)\b/,
  /\bfill (in|out)\b/,
  /\bput\b.{0,25}\b(here|there|in this|in the (field|box|form))\b/,
  /\bsomething\b.{0,20}\bto (put|write|say|send)\b/,
  /\bmake (this|it)\b.{0,20}\b(sound|more|less|shorter|longer|formal|casual)\b/,
].map(r => r.source).join('|'), 'i');

const COMPOSE_INTENTS = new Set(['rewrite', 'reply', 'summarize', 'extract_tasks']);

const PERSONAL_DATA = /\b(calendars?|schedules?|agendas?|inbox|e-?mails?|gmail|outlook|meetings?|reminders?|notes?|tasks?|to-?dos?|files?|folders?|documents?|dictations?|transcripts?|settings|clipboard|passwords?|subscriptions?|billing)\b/i;

function shouldShowImages({
  terms, command = '', paste = false, intent = '', hasScreenContext = false, isLocalLookup = false,
  madeOwnVisual = false,
} = {}) {
  const t = (terms || '').trim();
  if (!t || t.toLowerCase() === 'none') return { show: false, reason: 'no terms' };

  if (madeOwnVisual) return { show: false, reason: 'the answer made its own chart, file or calculation' };

  if (EXPLICIT_PHOTOS.test(command)) return { show: true, reason: 'explicit photo request' };

  if (isLocalLookup)  return { show: false, reason: 'local lookup — real places beat stock photos' };
  if (paste)          return { show: false, reason: 'PASTE:true — the answer is text going into a field' };
  if (COMPOSE_INTENTS.has((intent || '').toLowerCase())) {
    return { show: false, reason: `INTENT:${intent} — the answer is text the user will use` };
  }
  if (COMPOSE.test(command)) return { show: false, reason: 'composition request' };
  if (hasScreenContext) return { show: false, reason: 'screen context in play' };
  if (PERSONAL_DATA.test(command)) return { show: false, reason: 'question about the user\'s own data' };

  return { show: true, reason: 'model call, no veto' };
}

module.exports = { shouldShowImages, EXPLICIT_PHOTOS, COMPOSE, COMPOSE_INTENTS, PERSONAL_DATA };
