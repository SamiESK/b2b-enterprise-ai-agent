'use strict';

/**
 * meetingNotesDistill.js — the saved "Notes" section is a DISTILLATION, not the
 * live log.
 *
 * The live notes (routes/meetings.js LIVE_NOTES_PROMPT) are built to GROW while
 * a meeting runs — add, never delete, never return fewer sections — because a
 * live panel that rewrites itself every tick flickers and loses the reader's
 * place. That is the right contract for the live view and the wrong one for
 * the permanent record: saved as-is, a 40-minute meeting reads as sixty
 * bullets of play-by-play ("The workflow involves…", "The process aims to…")
 * and the two things that mattered are somewhere in the middle.
 *
 * So at save time the summary model also returns `notes` — the same topic
 * sections, rewritten from the FULL transcript with an explicit "only what
 * matters" rule — and this module turns that into what is stored: hard caps on
 * sections and bullets per section (the model is asked for few, the caps make
 * it a guarantee), near-duplicate bullets folded, and the live notes as the
 * fallback when the model gave nothing usable, capped the same way so a bad
 * pass can never make the page worse than the caps allow. Title, summary,
 * decisions and action items still come from the live notes — those were
 * never the problem.
 *
 * Pure: notes in, notes out. Tested directly.
 */

const DEFAULTS = Object.freeze({ maxSections: 8, maxBullets: 5, maxBulletChars: 240, maxHeadingChars: 80 });

const clean = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');

// Two bullets say the same thing when, stripped of case, punctuation and
// filler openers, one is the other or begins with it.
function bulletKey(b) {
  return String(b).toLowerCase()
    .replace(/^(the |a |an |this |that |it |there )/, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeSections(raw, o) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenHeadings = new Set();
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue;
    const heading = clean(s.heading, o.maxHeadingChars);
    if (!heading) continue;
    const hk = heading.toLowerCase();
    if (seenHeadings.has(hk)) continue;
    const bullets = [];
    const keys = [];
    for (const b of Array.isArray(s.bullets) ? s.bullets : []) {
      const text = clean(b, o.maxBulletChars);
      if (!text) continue;
      const k = bulletKey(text);
      if (!k || keys.some((x) => x === k || x.startsWith(k) || k.startsWith(x))) continue;
      keys.push(k);
      bullets.push(text);
      if (bullets.length >= o.maxBullets) break;
    }
    if (!bullets.length) continue;
    seenHeadings.add(hk);
    out.push({ heading, bullets });
    if (out.length >= o.maxSections) break;
  }
  return out;
}

/**
 * @param {Array|null} modelNotes  the summary model's `notes` sections (distilled from the full transcript)
 * @param {object|null} liveNotes  the sanitized live notes (routes/meetings.js _sanitizeLiveNotes) — fallback + metadata
 * @param {object} [opts]          caps (see DEFAULTS)
 * @returns {object|null} a live_notes-shaped object for storage, or null when there is nothing at all
 */
function distillNotes(modelNotes, liveNotes, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const live = liveNotes && typeof liveNotes === 'object' ? liveNotes : {};
  let sections = normalizeSections(modelNotes, o);
  let source = 'model';
  if (!sections.length) { sections = normalizeSections(live.sections, o); source = sections.length ? 'live' : 'none'; }
  const decisions = Array.isArray(live.decisions) ? live.decisions : [];
  const actionItems = Array.isArray(live.action_items) ? live.action_items : [];
  if (!sections.length && !decisions.length && !actionItems.length) return null;
  return {
    title: clean(live.title, 80),
    summary: clean(live.summary, 2000),
    sections,
    decisions,
    action_items: actionItems,
    distilled: source,   // receipt for the log and for tests: which source the sections came from
  };
}

module.exports = { distillNotes, normalizeSections, bulletKey, DEFAULTS };
