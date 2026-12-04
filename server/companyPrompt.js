'use strict';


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
  [/\s*Free plan: [^.\n]*\./g, ''],
  [/\s*On Free there is no memory; say so and mention Pro\./g, ''],
  [/\bon Pro and Max yes: /g, 'yes: '],
];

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

function cleanName(name) {
  const s = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f<>`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return s || null;
}

function companyPrompt(text, companyName) {
  const name = cleanName(companyName);
  if (!name || typeof text !== 'string') return text;
  const blocks = text.split(/\n{2,}/).filter((b) => ![...DROP_BLOCKS, ...FEATURE_BLOCKS].some((re) => re.test(b.trimStart())));
  let out = blocks.join('\n\n');
  for (const [re, to] of [...PHRASES, ...FEATURE_PHRASES]) out = out.replace(re, to);
  out = out.replace(PLAN_PARENS, '');
  out = out.split('\n').filter((line) => !DROP_LINE.test(line) && !FEATURE_LINE.test(line) && !/^\s*-\s*$/.test(line)).join('\n');
  const upper = name.toUpperCase();
  out = out
    .replace(/\bQUICKMIND\b/g, () => upper)
    .replace(/\bQuick\s?Mind\b/gi, () => name)
    .replace(/\bQuick\s?Dot\b/gi, 'MagicDot');
  return out;
}

module.exports = { companyPrompt, cleanName, FEATURE_BLOCKS, FEATURE_LINE, FEATURE_PHRASES };
