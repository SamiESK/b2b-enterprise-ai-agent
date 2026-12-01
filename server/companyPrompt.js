'use strict';

/**
 * companyPrompt.js — the system prompt as a company's people get it (ADR 0037).
 *
 * The one prompt (ADR 0033) and the product guide speak as QuickMind and
 * describe QuickMind's plans, prices and the connector inside Claude and
 * ChatGPT. A company's people use the app under their company's name, with
 * no plans to buy and no connector, and nothing they see may say QuickMind.
 * So, for them, before the prompt is sent:
 *
 *   - the guide's blocks about plans, the connector and the phone app go;
 *   - plan qualifiers like "(Pro and Max)" go, and so does any line that is
 *     about buying, credits, prices or the connector;
 *   - QuickMind becomes the company's name, QuickDot becomes MagicDot;
 *   - meetings and MagicDot are not in a company's app at all (2026-11-08,
 *     desktop/lib/companyFeatures.js): the guide's blocks about them and their
 *     lines in the overview go, and every other sentence that mentions one
 *     says what is there instead (FEATURE_PHRASES).
 *
 * Pure, so the result is tested whole (company-prompt.test.js): the prompt a
 * member gets contains none of those words.
 */

const DROP_BLOCKS = [
  /^PLANS\b/,
  /^QUICKMIND IN CLAUDE/i,
  /^PHONE APP\b/,
];

const PLAN_PARENS = /\s*\((?:(?:on|only|the|free|pro|max|bring your own|byo|and|or|plans?)[\s,/]*)+\)/gi;

const PHRASES = [
  [/,?\s*and QuickMind in other AI apps/g, ''],
  [/\s*Subscription and Billing are tabs there\./g, ''],
  [/\s*Check for updates is at the bottom\./g, ''],
  // A Free-plan limit inside a line that is otherwise about a feature.
  [/\s*Free plan: [^.\n]*\./g, ''],
  [/\s*On Free there is no memory; say so and mention Pro\./g, ''],
  [/\bon Pro and Max yes: /g, 'yes: '],
];

// A company's app has no meetings and no MagicDot. Each rewrite names the
// sentence it changes exactly, and company-prompt.test.js holds every one to
// the prompt as it is: a guide reworded later fails a test, never a person.
const FEATURE_BLOCKS = [/^QUICKDOT\b/, /^MEETINGS\b/];
const FEATURE_LINE = /^\s*-\s*(?:Meetings|QuickDot):/;
const FEATURE_PHRASES = [
  [/ from chats and meetings\b/g, ' from chats'],
  [/, meeting notes\)/g, ')'],
  [/\(Settings → Assistant → Quick Dot\)/g, '(Settings → General → Shortcuts)'],
  [/, Morning daily brief and Quick Dot\./g, ' and Morning daily brief.'],
  [/ It cannot be used while a meeting is recording\./g, ''],
  [/, or a file, or meeting notes\./g, ', or a file.'],
  [/\("go through yesterday's meeting, remind me to follow up at 5 and email Dana the notes"\)/g, '("summarize this page, remind me to follow up at 5 and email Dana the summary")'],
  [/, Meetings, Notes, Tasks, QuickDot,/g, ', Notes, Tasks,'],
  [/the daily brief \(yesterday's meetings and action items\)/g, 'the daily brief'],
  [/- Meetings are transcribed on the computer; the transcript goes to QuickMind to write the notes\. /g, '- '],
  [/notes, meetings, snippets, dictionary, reminders and QuickDot prompts/g, 'notes, snippets, dictionary, reminders and note transforms'],
];

const DROP_LINE = /\b(subscription|billing|upgrade|premium credits?|credit packs?|credits)\b|\$\d+(?:\.\d+)? (?:a|per) month|\(\$\d|\bClaude, ChatGPT\b|\bChatGPT and Gemini\b|\bOn Pro and Max\b|\b(free|pro|max) plans?\b|tryquickmind\.com|quickmind:\/\//i;

/** The company's name, safe to put in a prompt: one line, no markup, short. */
function cleanName(name) {
  const s = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f<>`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return s || null;
}

/**
 * `text` as a member of `companyName` gets it. Without a name the text comes
 * back unchanged (a person in no company gets QuickMind's own prompt).
 */
function companyPrompt(text, companyName) {
  const name = cleanName(companyName);
  if (!name || typeof text !== 'string') return text;
  const blocks = text.split(/\n{2,}/).filter((b) => ![...DROP_BLOCKS, ...FEATURE_BLOCKS].some((re) => re.test(b.trimStart())));
  let out = blocks.join('\n\n');
  for (const [re, to] of [...PHRASES, ...FEATURE_PHRASES]) out = out.replace(re, to);
  out = out.replace(PLAN_PARENS, '');
  out = out.split('\n').filter((line) => !DROP_LINE.test(line) && !FEATURE_LINE.test(line) && !/^\s*-\s*$/.test(line)).join('\n');
  out = out
    .replace(/\bQUICKMIND\b/g, name.toUpperCase())
    .replace(/\bQuick\s?Mind\b/gi, name)
    .replace(/\bQuick\s?Dot\b/gi, 'MagicDot');
  return out;
}

module.exports = { companyPrompt, cleanName, FEATURE_BLOCKS, FEATURE_LINE, FEATURE_PHRASES };
