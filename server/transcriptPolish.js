'use strict';

// transcriptPolish.js — LLM cleanup pass over a finished meeting transcript.
//
// On-device ASR output is readable but rough: misheard jargon ("Pico ferrets"
// for picofarads), missing punctuation, stutter duplication. The polished feel
// of the best meeting products isn't raw ASR — it's a cheap LLM pass over the
// final transcript. This runs once at save time (post-meeting, latency
// invisible), on the chore model (~a cent per meeting), primed with the user's
// dictionary so their exact terms come out right.
//
// Safety properties (a polish pass must never make things worse):
//   • Line-numbered protocol — the model corrects text per line; it cannot
//     merge, split, reorder, drop, or re-attribute lines.
//   • Per-line application — an unparseable or missing line keeps its original.
//   • Growth guard — a "corrected" line 3×+ longer than the original is
//     rejected (that's invention, not correction).
//   • Any failure anywhere returns the original segments unchanged.
// Kill switch: MEETING_POLISH=false.

const logger = require('./logger');
const { sanitizeOutput } = require('./config');
const { backgroundCompletionWithMessages } = require('./llmClient');

const POLISH_SYSTEM = `You clean up meeting transcripts produced by on-device speech recognition.
You receive numbered transcript lines in the format "N|Speaker|text".
Return the SAME lines with the text corrected:
- Fix obvious mishearings when the intended word is clear from context or the glossary (e.g. "Pico ferrets" -> "picofarads", "Chad JBT" -> "ChatGPT").
- Fix punctuation, capitalization, and stutter duplications ("the the", "we need to fix, we need to fix").
- NEVER invent new content, never summarize, never merge/split/reorder/drop lines, never change who is speaking.
- If you are not confident about a correction, keep the original wording exactly.
- Preserve the original language.
Output ONLY the corrected lines, one per line, in the format "N|text" (line number and corrected text — no speaker). No commentary, no code fences.`;

// Keep each LLM call comfortably inside context + output limits.
const MAX_CHUNK_CHARS = 24000;

function _chunks(segments) {
  const chunks = [];
  let cur = [], curChars = 0, startIdx = 0;
  segments.forEach((s, i) => {
    const len = String(s.text || '').length + 24;
    if (cur.length && curChars + len > MAX_CHUNK_CHARS) {
      chunks.push({ startIdx, items: cur });
      cur = []; curChars = 0;
    }
    if (!cur.length) startIdx = i;
    cur.push(s); curChars += len;
  });
  if (cur.length) chunks.push({ startIdx, items: cur });
  return chunks;
}

/**
 * Polish transcript segments. Returns a NEW segments array with corrected text
 * (same length, same order, same speakers/timestamps) — or the original array
 * untouched on any failure.
 * @param {Array<{speaker:string,text:string}>} segments
 * @param {{userId?:string, glossary?:string[], appContext?:string}} opts
 */
async function polishTranscript(segments, { userId, glossary = [], appContext = null } = {}) {
  try {
    if (process.env.MEETING_POLISH === 'false') return segments;
    if (!Array.isArray(segments) || segments.length < 3) return segments;

    const gloss = glossary.length
      ? `\nGlossary of exact spellings that may appear: ${glossary.slice(0, 120).join(', ')}`
      : '';
    const ctx = appContext ? `\nThe meeting took place over: ${appContext}` : '';
    const t0 = Date.now();

    // Chunks run in parallel (llmQueue caps concurrency) so a long meeting's
    // polish costs one round-trip of latency, not one per chunk.
    const chunks = _chunks(segments);
    const results = await Promise.all(chunks.map(async ({ startIdx, items }) => {
      const body = items.map((s, k) => `${startIdx + k}|${s.speaker}|${s.text}`).join('\n');
      const maxTokens = Math.min(16384, Math.ceil(body.length / 3) + 600);
      try {
        return await backgroundCompletionWithMessages(
          POLISH_SYSTEM,
          [{ role: 'user', content: `Transcript lines:${gloss}${ctx}\n\n${body}` }],
          { maxTokens, label: 'meeting-polish', tier: 'chore', userId, priority: 'normal' }
        ) || '';
      } catch (e) {
        logger.warn('meeting', `polish chunk failed (keeping raw lines): ${e.message}`);
        return '';
      }
    }));

    // Apply corrections line-by-line; anything unparseable keeps the original.
    const fixed = new Map();
    for (const out of results) {
      for (const line of String(out).split('\n')) {
        const m = line.match(/^\s*(\d+)\|(.*)$/);
        if (!m) continue;
        const idx = parseInt(m[1], 10);
        const text = m[2].trim();
        if (!Number.isInteger(idx) || idx < 0 || idx >= segments.length || !text) continue;
        const orig = String(segments[idx].text || '');
        if (text.length > orig.length * 3 + 60) continue;   // growth = invention, reject
        if (text !== orig) fixed.set(idx, sanitizeOutput(text));
      }
    }
    if (!fixed.size) return segments;

    const out = segments.map((s, i) => (fixed.has(i) ? { ...s, text: fixed.get(i) } : s));
    logger.info('meeting', `transcript polish: corrected ${fixed.size}/${segments.length} lines in ${Date.now() - t0}ms`);
    return out;
  } catch (e) {
    logger.warn('meeting', `polish failed (keeping raw transcript): ${e.message}`);
    return segments;
  }
}

module.exports = { polishTranscript };
