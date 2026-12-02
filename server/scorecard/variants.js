'use strict';


const P = require('../actionEngine').__prompt;
const { resultsContext } = require('../agent/lookups');
const { liveDataBlock } = require('../agent/liveData');

const _meaningAt = P.LOOKUP_RULES.indexOf('\n\nWHAT THE USER MEANS');
const NO_MEANING_RULES = _meaningAt > 0 ? P.LOOKUP_RULES.slice(0, _meaningAt) : P.LOOKUP_RULES;

function withoutDrafts(prompt) {
  let out = prompt.split(`\n\n${P.DRAFT_RULES}`).join('');
  out = out.split(' (only its [DRAFT] block when it has one: see DRAFTS)').join('');
  out = out.split(' When you also have something to tell them (what you did, a question), say it outside the message\'s [DRAFT] block (see DRAFTS).').join('');
  if (out.includes('[DRAFT]')) throw new Error('variants: the prompt still names [DRAFT] after the draft rules were taken out');
  return out;
}
const NO_DRAFTS = withoutDrafts(P.COMBINED_SYSTEM_PROMPT);

const RULE_AND_NOW_LINE = '- A request can set a standing rule AND ask for something now ("from now on keep my emails under five lines, and shorten this one"; "always call me Sam, and redo that reply"): do both in this one reply. A new standing instruction that changes a listed rule is an explicit ask to UPDATE that rule; with no listed rule to change, SUGGEST one. Then do what they asked, the new way.\n';
const RULE_ANCHOR = '- After any [RULE_*] block, confirm naturally.';
function withRuleAndNow(prompt) {
  if (!prompt.includes(RULE_ANCHOR)) throw new Error('variants: the RULES section moved; rule-and-now has nowhere to go');
  return prompt.split(RULE_ANCHOR).join(RULE_AND_NOW_LINE + RULE_ANCHOR);
}
const RULE_AND_NOW = withRuleAndNow(P.COMBINED_SYSTEM_PROMPT);

const REPLY_HERE_LINE = '- A reply to the email, chat or thread open on screen is a draft for them to send from there, with PASTE:true when they told you what to say ("let her know we accept", "say no thanks"). Never an ACTION_JSON email for it: that would start a new thread. Anything they should know first (a clash on their calendar, a detail the message lacks) goes beside the draft, never instead of it.\n';
const REPLY_ANCHOR = '- A corrected or changed version of a draft from earlier in this conversation';
function withReplyHere(prompt) {
  if (!prompt.includes(REPLY_ANCHOR)) throw new Error('variants: the DRAFTS section moved; reply-here has nowhere to go');
  return prompt.split(REPLY_ANCHOR).join(REPLY_HERE_LINE + REPLY_ANCHOR);
}
const REPLY_HERE = withReplyHere(P.COMBINED_SYSTEM_PROMPT);

const SHORT_RULES = `LOOKUP field: how you READ more of the user's own QuickMind data than your context holds. NOTES shows each saved note's title and first words only; MEETINGS each recorded meeting's title, date and who was there, never what was said in it.
- When the request needs more of that data (a note's details, a meeting's notes or decisions, what someone said or promised), set LOOKUP to what you need in a few words and output nothing after the header line: you answer on the next turn with the results.
- Otherwise LOOKUP:none, which is most turns. Never LOOKUP what the Screen Context shows. Never SEARCH the web for the user's own notes, meetings or plans.`;

const VARIANTS = {
  current: {
    label: 'as on this branch',
  },
  'no-meaning': {
    label: 'without "what the user means"',
    why: 'That section says "my notes" often means the screen. "Save a note" with lecture notes open, and "remind me about this", came back as replies with no block.',
    prompt: P.withLookups(P.COMBINED_SYSTEM_PROMPT, NO_MEANING_RULES),
  },
  short: {
    label: 'a three-line LOOKUP section',
    why: 'Whether any added rule costs the cheapest model its blocks, or only that section.',
    prompt: P.withLookups(P.COMBINED_SYSTEM_PROMPT, SHORT_RULES),
  },
  'today-results': {
    label: "results worded as today's are",
    why: 'After a lookup, "add … to my Acme note" said it was added with no [NOTE_UPDATE] in 4 runs of 4; today\'s wording of the same kind of data, 3 of 4 right.',
    results: (r, q) => (r && Array.isArray(r.lines) && r.lines.length ? liveDataBlock(r.lines) : resultsContext(r, q)),
  },
  'flash-lite': {
    label: 'on Flash-Lite, no floor',
    why: 'The new way on the cheapest model, as it ran before the Flash floor: 22 of 32 against 27 (2026-11-03).',
    floor: 'gemini-flash-lite',
  },
  'haiku-floor': {
    label: 'Claude Haiku 5.5 for Flash-Lite',
    why: 'A base model priced like Flash-Lite. The Assistant runs on Claude Haiku because it keeps to the action format.',
    floor: 'dictation',
  },
  'luna-floor': {
    label: 'GPT-6 Luna for Flash-Lite',
    why: 'Priced like Flash-Lite ($0.10/$0.50).',
    floor: 'gpt-mini',
  },
  'on-gpt-4o': {
    label: 'answered by GPT-4o, as email replies were',
    why: 'Auto read an email on screen as code and gave it to GPT-4o, which fixed the email and saved no rule.',
    model: 'gpt-4o',
  },
  'rule-and-now': {
    label: 'a rule and the thing asked, in one reply',
    why: '"always sign off … and fix this one": the email was fixed, the rule never saved.',
    prompt: P.withLookups(RULE_AND_NOW),
    plainPrompt: RULE_AND_NOW,
  },
  'reply-here': {
    label: 'a reply to the open email is drafted there',
    why: 'On Gemini Flash, "tell him Thursday at 3 works for me" came back once as a Gmail send card and once as a question about a calendar clash, with no reply.',
    prompt: P.withLookups(REPLY_HERE),
    plainPrompt: REPLY_HERE,
  },
  'before-drafts': {
    label: 'without drafts',
    why: 'A reply was pasted whole or not at all: a corrected email with a line about a rule around it was pasted nowhere.',
    prompt: P.withLookups(NO_DRAFTS),
    plainPrompt: NO_DRAFTS,
  },
  'today-before-drafts': {
    label: "today's word lists, without drafts",
    why: 'Production before drafts, side by side with it after.',
    flow: 'today',
    plainPrompt: NO_DRAFTS,
  },
  'today-flash': {
    label: "today's word lists, Gemini Flash for Flash-Lite",
    why: 'Separates the two decisions: the model, and the model deciding what to look up.',
    flow: 'today',
    floor: 'gemini-flash',
  },
};

for (const [id, v] of Object.entries(VARIANTS)) v.id = id;

module.exports = { VARIANTS, SHORT_RULES, NO_MEANING_RULES, NO_DRAFTS, withoutDrafts };
