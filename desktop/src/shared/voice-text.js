/* ══ VOICE TEXT ══
 *
 * Pure transforms applied to a fresh transcript before anything acts on it.
 * Shared because every voice surface needs the same treatment: the strip's
 * command mic, and the overlay chat's mic — a spoken "scratch that" has to
 * mean the same thing wherever it is spoken.
 *
 * No DOM, no state, no imports — string in, string out, so they can be
 * reasoned about and tested on their own.
 */

/**
 * Capitalise the first LETTER of a fresh transcript — the safety net Deepgram
 * does not provide. smart_format capitalises after a sentence-ending period, so
 * mid-message sentences come back capitalised, but the very FIRST token has no
 * preceding sentence to trigger the rule and streaming Nova routinely returns it
 * lowercase — "bro, I think…" instead of "Bro, I think…" (issue 5). These voice
 * surfaces (the strip's command mic, the overlay chat mic) are always the START
 * of a message with no field to continue, so the first word is always a sentence
 * start. Skips leading quotes/brackets/whitespace; leaves numbers, symbols and
 * already-capital letters untouched, so it can only ever ADD a missing capital.
 */
export function capitalizeFirst(text) {
  if (!text) return text;
  // \p{Ll} (not [a-z]) so an accented opener — "élan", "über" — is capitalised.
  return text.replace(/^([\s"'“”‘’(\[{<]*)(\p{Ll})/u, (_m, pre, ch) => pre + ch.toUpperCase());
}

/**
 * Handle spoken edit commands: "scratch that", "start over", etc.
 *
 * THE BUG THIS REPLACES (2026-10-05): a two-minute message dictated into the
 * chat came back as ", if you could please call me back at 407…". The function
 * kept only what followed the LAST "correction phrase" anywhere in the text,
 * and its list was everyday speech — "I mean", "no wait", "not that", "never
 * mind", "sorry no" — matched with no word boundaries, so "Hi, meaning" was
 * "I mean" and "cannot that" was "not that". One ordinary "…last month, I
 * mean, if you could…" deleted everything before it. The audio and the
 * transcript were whole; this threw them away.
 *
 * Now, only deliberate commands edit, and only as much as they say:
 *   · WIPE — "start over", "scratch all that", "forget what I said": keep
 *     only what follows.
 *   · SCRATCH — "scratch that", "delete that last part"…: drop the sentence
 *     (or the clause, if the sentence is still going) just before it; earlier
 *     sentences stay. "Meeting is Tuesday, scratch that, it's Wednesday" →
 *     "it's Wednesday"; chained commands apply in order.
 *   · Commands that are also ordinary requests ("delete that file", "cancel
 *     that order", "don't forget that…", "we need to start over with them")
 *     count only when spoken on their own: followed by punctuation (a pause)
 *     or the end.
 * Natural self-corrections ("Tuesday, I mean Wednesday") are left in the text:
 * whatever reads it (the AI, or the user) understands them, and guessing
 * wrong deletes what they said.
 */
const _EDIT_COMMANDS = [
  // [phrase, kind, standalone-only]
  ['scratch that last sentence', 'scratch', false],
  ['scratch that last part', 'scratch', false],
  ['scratch the last part', 'scratch', false],
  ['delete that last part', 'scratch', false],
  ['delete the last part', 'scratch', false],
  ['scratch all that', 'wipe', false],
  ['forget what i said', 'wipe', false],
  ['scratch that', 'scratch', false],
  ['start over', 'wipe', true],
  ['delete that', 'scratch', true],
  ['cancel that', 'scratch', true],
  ['forget that', 'scratch', true],
];
const _SEP = '[\\s.,!?;:\\-\u2013\u2014]*';
const _CMD_RES = _EDIT_COMMANDS.map(([phrase, kind, standalone]) => ({
  kind,
  re: new RegExp(
    '(?<![\\p{L}\\p{N}\'])' + phrase.split(' ').map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(_SEP) +
    (standalone ? '(?=\\s*(?:[.,!?;:]|$))' : '(?![\\p{L}\\p{N}\'])') + '[\\s.,!?;:\\-\u2013\u2014]*',
    'giu'),
}));

// Where the sentence (or, mid-sentence, the clause) before `end` starts.
function _clauseStart(text, end) {
  const head = text.slice(0, end).replace(/[\s.,!?;:\-\u2013\u2014]+$/u, '');
  const sentence = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '), head.lastIndexOf('\n'));
  return sentence === -1 ? 0 : sentence + 2;
}

export function applyVoiceEdits(text) {
  if (!text) return text;
  let out = String(text);
  // Apply commands left to right, one at a time, so chains read naturally.
  for (let guard = 0; guard < 50; guard++) {
    let first = null;
    for (const c of _CMD_RES) {
      c.re.lastIndex = 0;
      const m = c.re.exec(out);
      if (m && (!first || m.index < first.index || (m.index === first.index && m[0].length > first.len))) {
        first = { index: m.index, len: m[0].length, kind: c.kind };
      }
    }
    if (!first) break;
    const after = out.slice(first.index + first.len);
    if (first.kind === 'wipe') { out = after; continue; }
    const from = _clauseStart(out, first.index);
    out = (out.slice(0, from) + after).replace(/[ \t]{2,}/g, ' ');
  }
  return out.trim();
}

/**
 * Remove mid-speech disfluencies: consecutive repeated words or short phrases.
 * e.g. "in the in the world" → "in the world"
 *      "and and I said"      → "and I said"
 *      "I I think"           → "I think"
 * Handles 1–4 word runs, case-insensitive. Intentional emphatic repetition
 * ("very very good") is preserved by allowing at most ONE removal pass per run.
 */
export function cleanDisfluencies(text) {
  if (!text) return text;
  // Tokenise preserving punctuation attachment to words
  const tokens = text.split(/(\s+)/);
  const words = tokens.filter((_, i) => i % 2 === 0); // even indices = words
  const spaces = tokens.filter((_, i) => i % 2 === 1); // odd indices = spaces

  const out = [...words];
  // Try phrase lengths from 4 down to 1 so longer matches win
  for (let len = 4; len >= 1; len--) {
    let i = 0;
    while (i <= out.length - len * 2) {
      const phrase     = out.slice(i, i + len).join(' ').toLowerCase().replace(/[.,!?;:]+$/, '');
      const nextPhrase = out.slice(i + len, i + len * 2).join(' ').toLowerCase().replace(/[.,!?;:]+$/, '');
      if (phrase && phrase === nextPhrase) {
        // Remove the duplicate run (second occurrence)
        out.splice(i + len, len);
        // Don't advance i — check again in case of triple repetition
      } else {
        i++;
      }
    }
  }

  // Re-join with original spacing (trailing spaces use a single space fallback)
  return out.map((w, i) => w + (spaces[i] ?? (i < out.length - 1 ? ' ' : ''))).join('').trim();
}
