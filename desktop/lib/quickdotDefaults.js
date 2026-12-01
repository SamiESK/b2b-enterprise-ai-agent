'use strict';
// ── QUICKDOT'S BUILT-IN PRESETS ───────────────────────────────────────────────
// Polish, Shorten and Explain (2026-10). Polish is the everyday clean-up.
// Shorten is the second most common thing people want from selected text.
// Explain is a READ action, so QuickDot has something to offer on text that
// cannot be edited (a web page, a received email, a PDF), where every Replace
// action is hidden.
//
// They replace Prompt Engineer and Improve. Improve overlapped with Polish
// (both rewrite; Improve just pushed harder toward formal, and over-reached on
// documents); Prompt Engineer was a specialist tool in a top-three slot.
//
// RETIREMENT IS ONLY FOR THE UNTOUCHED. A user whose Prompt Engineer or Improve
// is still exactly as shipped (same name, same prompt) gets it swapped for its
// replacement, in the same position, on the same shortcut. Anyone who edited
// one keeps it; anyone who deleted one is not given anything back.
//
// desktop/lib/quickdotDefaults.js is the app's copy (the desktop cannot require
// the server); desktop/src/overlay/__tests__/quickdot-presets.test.js holds the
// two equal.

const POLISH_PROMPT = "Lightly polish this text — fix awkward phrasing, tighten it up, and correct any errors. Keep the vocabulary, tone, and phrasing natural and casual, exactly how the writer would actually say it. Don't make it sound more formal, sophisticated, or \"written by AI.\" Output only the rewritten text, no preamble.";
const SHORTEN_PROMPT = 'Shorten this text so it says the same thing in fewer words. Keep every key point, the writer\'s voice and tone, and any names, numbers and dates. Cut filler, repetition and hedging. Aim for about half the length. Output only the shortened text, no preamble.';
const EXPLAIN_PROMPT = 'Explain what this text means in plain, simple words, as if to a smart friend who is not an expert in it. Say what it is about, define any jargon, and point out anything important or easy to miss. Keep it brief.';

const DEFAULT_PROMPTS = [
  { id: 'polish',  name: 'Polish',  description: 'Clearer, in your own voice',          shortcut: 'Alt+1', prompt: POLISH_PROMPT,  is_builtin: true, settings: {},               position: 0 },
  { id: 'shorten', name: 'Shorten', description: 'Fewer words, same meaning',            shortcut: 'Alt+2', prompt: SHORTEN_PROMPT, is_builtin: true, settings: {},               position: 1 },
  { id: 'explain', name: 'Explain', description: 'What it means, in plain words',        shortcut: 'Alt+3', prompt: EXPLAIN_PROMPT, is_builtin: true, settings: { kind: 'read' }, position: 2 },
];

// The retired built-ins EXACTLY as they shipped, and what replaces each.
const RETIRED = {
  'prompt-engineer': {
    name: 'Prompt Engineer',
    prompt: '**Title**\n(1 concise line)\n\n**Role & stance**\n(who the model is and how it should behave)\n\n**Task**\n(what the model must do)\n\n**Context**\n(only what the model needs to know)\n\n**Inputs available**\n(explicit list)\n\n**Output format**\n(exact shape of the response)',
    replacement: 'shorten',
  },
  improve: {
    name: 'Improve',
    prompt: 'Rewrite this text in a clear, correct, and professional way. Output only the rewritten text, no preamble.',
    replacement: 'explain',
  },
};

const norm = (s) => String(s == null ? '' : s).replace(/\r\n?/g, '\n').trim();

/**
 * Which stored presets to swap. `rows` are the user's presets ({ id, name,
 * prompt, isBuiltin|is_builtin, ... }). Returns [{ from: row, to: default }]
 * for every retired built-in that is still untouched and whose replacement the
 * user does not already have. Pure, so both the server and the app use it.
 */
function planRetirement(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const have = new Set(list.map((r) => r && r.id));
  const out = [];
  for (const r of list) {
    const old = r && RETIRED[r.id];
    if (!old) continue;
    const builtin = r.is_builtin === true || r.isBuiltin === true;
    if (!builtin) continue;
    if (norm(r.name) !== old.name || norm(r.prompt) !== norm(old.prompt)) continue;   // edited: theirs
    if (have.has(old.replacement)) continue;
    const to = DEFAULT_PROMPTS.find((p) => p.id === old.replacement);
    if (to) out.push({ from: r, to });
  }
  return out;
}

module.exports = { DEFAULT_PROMPTS, RETIRED, planRetirement };
