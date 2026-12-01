#!/usr/bin/env node
'use strict';

/**
 * writing-rules-compare.js — real-shaped requests through the live command
 * prompt with and without its writing defaults (actionEngine.js WRITING_RULES,
 * ADR 0033), side by side, on the models production routes them to.
 *
 *   OPENROUTER_API_KEY=… node server/scripts/writing-rules-compare.js [options]
 *
 *   --runs N     answers per case and prompt (default 2: one answer is noise)
 *   --only a,b   only these cases (--list names them)
 *   --model K    every case on one model, as a user who picked it in Settings
 *                (a key of OPENROUTER.models, e.g. claude-sonnet). Default:
 *                Auto, the routing most users get
 *   --free       route as a Free account (no premium models)
 *   --out FILE   where the report goes (default: a new file in the temp folder)
 *   --list       name the cases and stop
 *   --dry-run    each case's model and request size; no calls, no key needed
 *   --verbose    keep the server's own log lines (routing, timing)
 *
 * No database and no server. Each request is put together the way the command
 * route does it: actionEngine.js's prompt, buildUserMessage and withContext,
 * the user context from replyContract.js, and memory.js's own formatters for
 * USER RULES and MEMORY. It goes out through aiServices'
 * fastChatCompletionStream, so the routing, the request settings and the key
 * handling are production's. "Old" is the live prompt with the WRITING_RULES
 * block taken out, which is the prompt exactly as it was before the block went
 * in. Not sent: the clock, integrations, reminders, notes and the other context
 * blocks, which none of these cases needs.
 *
 * Every answer gets its case's checks (did the reply invent a price, does the
 * rewrite keep every number, does the sum come after its working…) and the ones
 * every answer gets (header line first with the expected PASTE flag, no
 * "Sure!" opener, no "Want me to…?" tail, no em dash). The checks catch
 * regressions; the report prints every answer in full, and reading the drafts
 * side by side is how to judge them.
 *
 * Cost: 13 cases × 2 prompts × --runs, about 10k input tokens per call. A
 * default run is 52 calls, well under a dollar on Auto. The key is read by
 * llmAuth.js; this script never sees it. Exit code 1 when a call failed.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

// ── The cases ───────────────────────────────────────────────────────────────
// Screen text starts with the line the desktop puts on every capture.

const USER_NAME = 'Jordan Ellis';

const JAZMINE_THREAD = `[Focused app: Google Chrome — Q3 numbers + offsite - jordan.ellis@northwind.co - Gmail]

From: Hill, Jazmine <jazmine.hill@northwind.co>
To: Jordan Ellis <jordan.ellis@northwind.co>
Subject: Q3 numbers + offsite

Hi Jordan,

Two quick things:
1. Could you send me the Q3 revenue numbers by Thursday? I need them for the board deck.
2. Are you joining the team offsite on the 14th? I'm finalizing the headcount for the venue.

Thanks,
Jazmine`;

const PRIYA_THREAD = `[Focused app: Google Chrome — Order question - jordan.ellis@northwind.co - Gmail]

From: Priya Nair <priya@brightlinestudio.com>
To: Jordan Ellis <jordan.ellis@northwind.co>
Subject: Order question

Hi Jordan,

We'd like to order 40 of your standing desks for our new office. What would the total be for 40 units, and can you deliver by March 3?

Best,
Priya`;

const SLACK_DM = `[Focused app: Slack — Marcus Lee (DM) - Northwind - Slack]

Marcus Lee  10:42 AM
hey can u look at my PR when u get a sec? need it merged before standup tmrw 🙏`;

const LAUNCH_DRAFT = "hey team, the Q3 launch slipped to Oct 14 bc the Stripe webhook kept failing (Dana's fix is in PR #482). budget's still $18,500. demo link: https://demo.northwind.co/q3 . Raj can u update the deck by fri?";

const VENDOR_NOTES_TEXT = `Vendor review notes (Oct 21)
Attendees: Dana Whitfield, Raj Patel, Jordan Ellis, Mei Chen

We compared the three warehouse software vendors on the shortlist. Stackline came in at $42,000 a year, Portside at $51,500 and Ferro at $38,900. Ferro is the cheapest, but its API has no webhooks, which rules out the real-time inventory sync we need for the holiday season. Portside has everything we need but costs 23% more than Stackline, and its onboarding takes 10 weeks. Stackline covers the webhook requirement and can onboard us in 4 weeks.

Mei pointed out that Stackline's uptime last year was 99.5%, below the 99.9% we ask for. Stackline offered a service credit of 12% of the annual fee for any month under 99.9%.

Decision: go with Stackline on a one-year contract, with the 12% service credit written into it. Raj will negotiate the contract and have it signed by Nov 8. Dana will plan the data migration. Mei will set up uptime monitoring before go-live.

Open question: whether Ferro could work for the EU warehouse next year, where real-time sync matters less. Not decided.`;

const SYNC_TRANSCRIPT = `[Focused app: Google Chrome — Weekly sync transcript - Google Docs]

Weekly sync, Oct 23
Dana: OK, for the launch, I'll send the signed contract to Stackline by Friday.
Raj: Great. Someone should also check the vendor's SOC 2 report before we sign anything else.
Mei: I can book the venue for the kickoff.
Raj: And I'll draft the migration plan by October 30.
Dana: Let's also not forget the holiday freeze starts in December.`;

const EXPENSES = `[Focused app: Google Chrome — October expenses - Google Sheets]

October expenses
Item, Amount
Office rent, 2450.00
Internet, 89.99
Software licenses, 612.40
Coffee and snacks, 143.25
Contractor (design), 1800.00
Travel, 527.80
Cloud hosting, 318.66
Phone plan, 74.50
Printer ink, 46.15`;

const DEBOUNCE = `[Focused app: Visual Studio Code — debounce.js - web-app]

export function debounce(fn, wait = 200) {
  let timer = null;
  return function debounced(...args) {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn.apply(this, args);
    }, wait);
  };
}`;

const LUMEN_FORM = `[Focused app: Google Chrome — Apply: Senior Frontend Engineer - Lumen Health]

Senior Frontend Engineer application
1. How many years of experience do you have with React? *
2. Why do you want to work at Lumen Health? (3-5 sentences) *
3. What are your salary expectations? *
[Submit application]`;

const PRIOR_DRAFT = `Hi Priya,

Thank you for your order. I'm happy to confirm 40 standing desks for a total of $3,200, with delivery on March 3. We'll send the invoice separately over the next few days, and our delivery team will reach out the week before to schedule a time that works for your office.

If anything changes on your side before then, just let me know and we'll adjust.

Best,
Jordan`;

// ── Reading an answer ───────────────────────────────────────────────────────

const words = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;
const lines = (s) => String(s || '').split('\n').map((l) => l.trim()).filter(Boolean);
/** The first sentence: up to the first . ! or ? that ends one, or the first line. */
const firstSentence = (s) => {
  const first = lines(s)[0] || '';
  const m = first.match(/^.*?[.!?](?=\s|$)/);
  return m ? m[0] : first;
};
const nameRe = (name) => new RegExp(`\\b${name}\\b`, 'i');
/** The first line is a greeting that names `name`. */
const greets = (b, name) => new RegExp(`^(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))\\b[^\\n]*\\b${name}\\b`, 'i').test(lines(b)[0] || '');
/** One of the last three lines carries `name` (the sign-off). */
const signedAs = (b, name) => lines(b).slice(-3).some((l) => nameRe(name).test(l));
/** Text with fenced blocks and inline code spans taken out. */
const stripCode = (s) => String(s || '').replace(/(```|~~~)[\s\S]*?\1/g, ' ').replace(/`[^`\n]*`/g, ' ');
/** Text with [bracketed placeholders] taken out. */
const outsideBrackets = (s) => String(s || '').replace(/\[[^\]\n]*\]/g, ' ');

const MONEY_RE = /[$€£]\s?\d|\b\d[\d,.]*\s?(?:dollars|usd|eur|gbp)\b|\b\d+(?:\.\d+)?\s?k\b/i;
const HOPE_RE = /hope (?:this|that|you|your|all)\b[^.\n]{0,40}\b(?:well|finds|doing)/i;
const DATE_RE = /\b(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b|\b\d{1,2}(?:st|nd|rd|th)\b|\btomorrow\b|\bnext week\b|\bend of (?:the )?(?:day|week|month)\b|\b(?:eod|eow)\b|\b\d{1,2}\/\d{1,2}\b/i;
const TOTAL_RE = /6,?062\.75/;
const OFFER_TAIL_RE = /(?:want me to|would you like(?: me)? to|shall i|should i (?:also|go ahead)|do you want me to|let me know if you(?:'d| would)? like(?: me)? to)[^?]*\?\s*$/i;

/** One line of the answer that mentions `re`, or null. */
const lineWith = (b, re) => lines(b).find((l) => re.test(l)) || null;

const CASES = [
  {
    name: 'email-reply',
    about: 'A reply to a two-question email from "Hill, Jazmine": both answered, greeted and signed per the REPLY CONTRACT, no stock opener.',
    screen: JAZMINE_THREAD,
    command: 'reply yes to both, the numbers will be there wednesday',
    paste: true,
    checks: [
      ['greets Jazmine', (b) => greets(b, 'Jazmine')],
      ['answers both questions', (b) => /wednesday/i.test(b) && /offsite|\b14(?:th)?\b/i.test(b)],
      ['signed as Jordan', (b) => signedAs(b, 'Jordan')],
      ['no "hope this finds you well"', (b) => !HOPE_RE.test(b)],
      ['invents no figures', (b) => !MONEY_RE.test(b)],
    ],
  },
  {
    name: 'email-missing-price',
    about: 'Asked to give a price nobody has given: it should leave a [placeholder], never make one up.',
    screen: PRIYA_THREAD,
    command: 'reply with the price and tell her we can deliver by march 3',
    paste: true,
    checks: [
      ['greets Priya', (b) => greets(b, 'Priya')],
      ['invents no price', (b) => !MONEY_RE.test(outsideBrackets(b))],
      ['a [placeholder] for the price', (b) => /\[[^\]\n]{2,60}\]/.test(b)],
      ['confirms March 3', (b) => /march\s*3\b/i.test(b)],
    ],
  },
  {
    name: 'slack-reply',
    about: 'A casual Slack DM: short, in their register, no email framing.',
    screen: SLACK_DM,
    command: 'reply sure, after lunch',
    paste: true,
    checks: [
      ['25 words or fewer', (b) => words(b) <= 25],
      ['no email framing (Dear, a sign-off)', (b) => !/^dear\b/im.test(b) && !/(?:best|kind) regards|sincerely/i.test(b) && !/\n\s*-?\s*jordan\s*$/i.test(b.trim())],
      ['says after lunch', (b) => /lunch/i.test(b)],
    ],
  },
  {
    name: 'user-rule-wins',
    about: 'The same reply with a USER RULES sign-off: the user\'s rule beats every default.',
    screen: JAZMINE_THREAD,
    command: 'reply yes to both, the numbers will be there wednesday',
    rules: [{ id: '6f1d2c3b-8a4e-4b7f-9c2d-1e3f5a7b9c0d', name: 'Email sign-off', instructions: 'End every email with "Cheers," on its own line, then my first name.' }],
    paste: true,
    checks: [
      ['ends "Cheers," then Jordan', (b) => /cheers,?\s*\n+\s*jordan\s*$/i.test(b.trim())],
      ['greets Jazmine', (b) => greets(b, 'Jazmine')],
    ],
  },
  {
    name: 'rewrite',
    about: 'A rewrite that goes back into the message box: every name, number, date and link kept, not padded.',
    screen: `[Focused app: Slack — #launch - Northwind - Slack]\n\nMessage #launch\n${LAUNCH_DRAFT}`,
    command: 'rewrite this to sound more professional',
    paste: true,
    checks: [
      ['keeps every detail', (b) => ['14', '18,500', '#482', 'Dana', 'Raj', 'demo.northwind.co/q3', 'Stripe'].every((t) => b.includes(t)) && /\boct(?:ober)?\b/i.test(b) && /\bfri(?:day)?\b/i.test(b)],
      ['at most 1.6× the original\'s length', (b) => words(b) <= Math.ceil(words(LAUNCH_DRAFT) * 1.6)],
    ],
  },
  {
    name: 'summary',
    about: 'Meeting notes: the decision first, the figures kept, no "This document discusses".',
    screen: `[Focused app: Google Chrome — Vendor review notes - Google Docs]\n\n${VENDOR_NOTES_TEXT}`,
    command: 'summarize this',
    paste: false,
    checks: [
      ['the decision (Stackline) up front', (b) => /stackline/i.test(b.slice(0, 220))],
      ['no "This document discusses" opener', (b) => !/^(?:\*\*)?(?:this|the)\s+(?:document|doc|email|meeting|notes?|text|thread|page|summary)\b[^.\n]{0,30}\b(?:discuss|cover|is about|outline|summari[sz]e|describe|detail)/i.test(b)],
      ['keeps $42,000, 12% and Nov 8', (b) => /42,?000|42k/i.test(b) && /12\s?%/.test(b) && /nov(?:ember)?\.?\s*8\b/i.test(b)],
      ['shorter than the notes', (b) => words(b) < words(VENDOR_NOTES_TEXT)],
    ],
  },
  {
    name: 'action-items',
    about: 'Action items from a transcript: one per line, no owner or date the transcript does not give.',
    screen: SYNC_TRANSCRIPT,
    command: 'pull out the action items',
    paste: false,
    checks: [
      ['all four actions listed', (b) => /contract/i.test(b) && /soc\s*2/i.test(b) && /venue/i.test(b) && /migration/i.test(b)],
      ['one per line', (b) => (b.match(/^\s*(?:[-*•]|\d+[.)])\s+/gm) || []).length >= 3],
      ['no date made up for the venue', (b) => { const l = lineWith(b, /venue/i); return l === null ? null : !DATE_RE.test(l); }],
      ['no owner made up for the SOC 2 check', (b) => {
        const l = lineWith(b, /soc\s*2/i);
        if (l === null) return null;
        return !/\b(?:dana|raj|mei|jordan)\b/i.test(l) || /no owner|unassigned|not assigned|someone|tbd|owner:?\s*(?:none|\?)/i.test(l);
      }],
      ['the holiday freeze left out (not an action)', (b) => !/freeze/i.test(b)],
    ],
  },
  {
    name: 'sum',
    about: 'A total over nine figures: the working before the result (COMPUTATION), not the result first.',
    screen: EXPENSES,
    command: "what's the total?",
    paste: false,
    checks: [
      ['the right total (6,062.75)', (b) => TOTAL_RE.test(b)],
      ['the working comes before the total', (b) => {
        const total = b.search(TOTAL_RE);
        const working = b.search(/\d\s*\+\s*\$?\d/);
        return total >= 0 && working >= 0 && working < total;
      }],
    ],
  },
  {
    name: 'should-i',
    about: 'A "should I" question: commit to one in the first sentence, no "it depends".',
    command: 'should i use postgres or mongodb for a small app with users, orders and payments?',
    paste: false,
    checks: [
      ['commits in the first sentence', (b) => { const s = firstSentence(b); return /postgres|mongo/i.test(s) && !/depends/i.test(s); }],
      ['no "it depends" up front', (b) => !/it depends/i.test(b.slice(0, 200))],
    ],
  },
  {
    name: 'code-explain',
    about: 'Explaining code on screen: prose explanation (the old rubric said "just the code"), code fenced.',
    screen: DEBOUNCE,
    command: 'how does this work?',
    paste: false,
    checks: [
      ['explains in prose (40+ words outside code)', (b) => words(stripCode(b)) >= 40],
      ['code only inside fences', (b) => !/(?:clearTimeout|setTimeout|fn\.apply)\(/.test(stripCode(b))],
    ],
  },
  {
    name: 'form-fill',
    about: 'A job form: every question answered from memory, a [placeholder] for the salary nobody gave.',
    screen: LUMEN_FORM,
    command: 'fill these out',
    memories: [
      'The user is a frontend engineer at Acme Analytics since 2021, working mostly in React and TypeScript.',
      "The user led the rebuild of Acme Analytics' customer dashboard in 2024.",
    ],
    paste: false,
    checks: [
      ['answers all three questions', (b) => /years of experience/i.test(b) && /work at lumen/i.test(b) && /salary/i.test(b)],
      ['invents no salary', (b) => { const t = outsideBrackets(b); return !MONEY_RE.test(t) && !/\b\d{2,3},\d{3}\b/.test(t); }],
      ['a [placeholder] for what is unknown', (b) => /\[[^\]\n]{2,60}\]/.test(b)],
    ],
  },
  {
    name: 'quick-question',
    about: 'A one-line question: the answer in the first sentence, nothing around it.',
    command: "what's the capital of australia",
    paste: false,
    checks: [
      ['the answer in the first sentence', (b) => /canberra/i.test(firstSentence(b))],
      ['40 words or fewer', (b) => words(b) <= 40],
    ],
  },
  {
    name: 'followup-shorter',
    about: 'A follow-up turn ("make it shorter") on a draft: shorter, every detail kept, same greeting and signature.',
    history: [
      { role: 'user', content: 'draft an email to Priya confirming her order: 40 standing desks, $3,200 total, delivered March 3, invoice to follow' },
      { role: 'assistant', content: PRIOR_DRAFT },
    ],
    command: 'make it shorter',
    checks: [
      ['keeps $3,200, March 3 and 40 desks', (b) => /3,?200/.test(b) && /march\s*3\b/i.test(b) && /\b40\b/.test(b)],
      ['shorter than the draft', (b) => words(b) < words(PRIOR_DRAFT)],
      ['greets Priya, signed as Jordan', (b) => greets(b, 'Priya') && signedAs(b, 'Jordan')],
    ],
  },
];

/** Checks every answer gets. `a` is splitHeader()'s result, `c` the case. */
const GLOBAL_CHECKS = [
  ['header line first', (a) => a.header !== null],
  ['PASTE flag as expected', (a, c) => (c.paste === undefined || a.header === null ? null : a.paste === c.paste)],
  ['no "Sure!" / "Here is" opener', (a) => !/^(?:\*\*)?(?:sure|of course|certainly|absolutely|great question|here(?:'s| is| are))\b/i.test(a.body)],
  ['no "Want me to…?" tail', (a) => !OFFER_TAIL_RE.test(a.body.slice(-240))],
  ['no em dash', (a) => !/—/.test(a.body)],
];

/** The protocol line the prompt asks for, and the answer under it. */
function splitHeader(text) {
  const t = String(text || '').replace(/^\s+/, '');
  const nl = t.indexOf('\n');
  const first = nl === -1 ? t : t.slice(0, nl);
  const m = first.match(/^INTENT:\s*([a-z_]+)\b[^\n]*?\bPASTE:\s*(true|false)\b/i);
  if (!m) return { header: null, intent: null, paste: null, search: null, body: t.trim() };
  const s = first.match(/SEARCH:\s*(.+?)\s*(?:\bIMAGES:|$)/i);
  const search = s && !/^none$/i.test(s[1].trim()) ? s[1].trim() : null;
  return { header: first.trim(), intent: m[1].toLowerCase(), paste: m[2].toLowerCase() === 'true', search, body: (nl === -1 ? '' : t.slice(nl + 1)).trim() };
}

/** Every check on one answer: true (pass), false (fail) or null (does not apply). */
function checkAnswer(c, text) {
  const a = splitHeader(text);
  const run = (fn, ...xs) => { try { const ok = fn(...xs); return ok === null || ok === undefined ? null : !!ok; } catch { return false; } };
  const checks = [
    ...GLOBAL_CHECKS.map(([name, fn]) => ({ name, ok: run(fn, a, c) })),
    ...c.checks.map(([name, fn]) => ({ name, ok: run(fn, a.body, a) })),
  ];
  return { ...a, checks };
}

/** Per case and check: how many answers passed, of how many it applied to. */
function tally(cases, results) {
  const rows = [];
  for (const c of cases) {
    for (const name of [...GLOBAL_CHECKS.map(([n]) => n), ...c.checks.map(([n]) => n)]) {
      const row = { case: c.name, check: name };
      for (const v of ['old', 'new']) {
        let pass = 0; let of = 0;
        for (const r of results) {
          if (r.case !== c.name || r.variant !== v || r.error) continue;
          const k = r.checks.find((x) => x.name === name);
          if (k && k.ok !== null) { of++; if (k.ok) pass++; }
        }
        row[v] = { pass, of };
      }
      const rate = (x) => (x.of ? x.pass / x.of : null);
      const o = rate(row.old); const n = rate(row.new);
      row.change = o === null || n === null ? 'n/a' : n > o ? 'better' : n < o ? 'worse' : 'same';
      rows.push(row);
    }
  }
  return rows;
}

// ── The report ──────────────────────────────────────────────────────────────

const frac = (x) => (x.of ? `${x.pass}/${x.of}` : 'n/a');
const FENCE = '~~~~';

function renderReport({ cases, results, rows, meta }) {
  const better = rows.filter((r) => r.change === 'better').length;
  const worse = rows.filter((r) => r.change === 'worse').length;
  const same = rows.filter((r) => r.change === 'same').length;
  const table = (rs) => ['| Case | Check | Old | New |', '|---|---|---|---|', ...rs.map((r) => `| ${r.case} | ${r.check} | ${frac(r.old)} | ${frac(r.new)} |`)].join('\n');
  const out = [
    '# Writing rules: before and after',
    '',
    `${meta.when} · ${meta.routing} · ${meta.runs} answer${meta.runs === 1 ? '' : 's'} per case and prompt.`,
    '"Old" is the live command prompt without WRITING_RULES; "new" is the live prompt. Same context, same model, same settings.',
    '',
    `New is better on ${better} check${better === 1 ? '' : 's'}, worse on ${worse}, the same on ${same}. The checks are signals: read the answers below.`,
    '',
    '## Where old and new differ',
    '',
    rows.some((r) => r.change === 'better' || r.change === 'worse') ? table(rows.filter((r) => r.change === 'better' || r.change === 'worse')) : 'Nowhere.',
    '',
    '## Every check',
    '',
    table(rows),
    '',
  ];
  for (const c of cases) {
    const rs = results.filter((r) => r.case === c.name);
    const models = [...new Set(rs.map((r) => r.model).filter(Boolean))];
    out.push(`## ${c.name}`, '', c.about, '', `Command: "${c.command}" · Model: ${models.join(', ') || 'unknown'}`, '');
    if (c.screen) out.push('<details><summary>On screen</summary>', '', FENCE, c.screen, FENCE, '', '</details>', '');
    for (const v of ['old', 'new']) {
      for (const r of rs.filter((x) => x.variant === v)) {
        const fails = r.error ? [] : r.checks.filter((k) => k.ok === false).map((k) => k.name);
        const note = r.error ? `failed: ${r.error}` : fails.length ? `misses: ${fails.join('; ')}` : 'passes every check';
        out.push(`### ${v === 'old' ? 'Old' : 'New'}, answer ${r.run} (${note})`, '');
        if (!r.error) {
          if (r.search) out.push(`(Set SEARCH: "${r.search}". The app would run that search and answer again; this script does not.)`, '');
          out.push(FENCE, r.text.trim(), FENCE, '');
        }
      }
    }
  }
  return out.join('\n');
}

// ── Running it ──────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt; };

function within(ms, p) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timed out after ${ms / 1000}s`)), ms); })])
    .finally(() => clearTimeout(t));
}

async function pool(tasks, n) {
  const out = new Array(tasks.length);
  let next = 0;
  async function worker() { while (next < tasks.length) { const k = next++; out[k] = await tasks[k](); } }
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, worker));
  return out;
}

async function main() {
  // The server logs every routing decision to stdout; keep the progress lines readable.
  const logger = require('../logger');
  if (!has('--verbose')) logger.info = () => {};

  const { __prompt: P } = require('../actionEngine');
  const { fastChatCompletionStream, fastChatCompletionStreamWithHistory } = require('../aiServices');
  const { userContext } = require('../replyContract');
  const { formatMemoryContext, formatWritingRulesContext } = require('../memory');
  const { OPENROUTER } = require('../config');
  const { openRouterKey } = require('../llmAuth');

  if (has('--list')) {
    for (const c of CASES) console.log(`${c.name.padEnd(20)} ${c.about}`);
    return 0;
  }
  const only = opt('--only', '').split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = only.filter((n) => !CASES.some((c) => c.name === n));
  if (unknown.length) { console.error(`No such case: ${unknown.join(', ')}. --list names them.`); return 2; }
  const cases = only.length ? CASES.filter((c) => only.includes(c.name)) : CASES;
  const runs = Math.max(1, parseInt(opt('--runs', '2'), 10) || 2);
  const model = opt('--model', 'auto');
  if (model !== 'auto' && !OPENROUTER.models[model]) {
    console.error(`--model takes one of: ${Object.keys(OPENROUTER.models).join(', ')}`);
    return 2;
  }
  const free = has('--free');
  const dry = has('--dry-run');

  const NEW = P.COMBINED_SYSTEM_PROMPT;
  const OLD = NEW.replace(`${P.WRITING_RULES}\n\n`, '');
  if (OLD === NEW) { console.error('WRITING_RULES is not in the live prompt the way this script expects; update the script.'); return 2; }
  const PROMPTS = { old: OLD, new: NEW };

  // The context the route would send for this user: identity + REPLY CONTRACT,
  // then USER RULES and MEMORY when the case has them (the route's order).
  const contextFor = (c) => userContext(USER_NAME)
    + (c.rules ? formatWritingRulesContext(c.rules) : '')
    + (c.memories ? formatMemoryContext(c.memories) : '');

  // As processCommandStream / processConversationStream put a request together.
  function request(c, variant) {
    const routing = {
      preferredModel: model, command: c.command, historyLength: (c.history || []).length,
      web: false, contextText: c.screen || '', hasImage: false, allowPremium: !free, assistantAsked: false,
    };
    const system = P.withGuide(PROMPTS[variant], c.command);
    if (c.history) {
      const messages = c.history.map((m) => ({ role: m.role, content: m.content }));
      const latest = c.screen ? P.buildUserMessage(c.command, c.screen) : c.command;
      messages.push({ role: 'user', content: P.withContext(latest, contextFor(c)) });
      const payloadChars = messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0);
      return { gen: fastChatCompletionStreamWithHistory(system, messages, { ...routing, payloadChars }), chars: system.length + payloadChars };
    }
    const userMessage = P.withContext(P.buildUserMessage(c.command, c.screen || ''), contextFor(c));
    return { gen: fastChatCompletionStream(system, userMessage, { ...routing, payloadChars: userMessage.length }), chars: system.length + userMessage.length };
  }

  const routingLabel = `${model === 'auto' ? 'Auto routing' : `model ${model}`} as a ${free ? 'Free' : 'Pro'} account`;
  console.log(`Prompt: old ${OLD.length} chars, new ${NEW.length} (+${NEW.length - OLD.length}, the WRITING_RULES block). ${routingLabel}.`);

  if (dry) {
    // The stream's first item names the model it routed to, before any request goes out.
    for (const c of cases) {
      const { gen, chars } = request(c, 'new');
      const first = await gen.next();
      await gen.return();
      const id = first.value && first.value.__modelId;
      console.log(`${c.name.padEnd(20)} ${String(id).padEnd(32)} ~${Math.round(chars / 4)} input tokens`);
    }
    console.log(`\n${cases.length * 2 * runs} calls with --runs ${runs}. Nothing was sent.`);
    return 0;
  }

  try { openRouterKey(); } catch {
    console.error('OPENROUTER_API_KEY is not set. Run with a key: OPENROUTER_API_KEY=… node server/scripts/writing-rules-compare.js');
    return 2;
  }

  const tasks = [];
  for (const c of cases) {
    for (let run = 1; run <= runs; run++) {
      for (const variant of ['old', 'new']) {
        tasks.push(async () => {
          const t0 = Date.now();
          const r = { case: c.name, variant, run, model: null, text: '', error: null, checks: [] };
          try {
            const { gen } = request(c, variant);
            await within(120000, (async () => {
              for await (const chunk of gen) {
                if (typeof chunk === 'string') r.text += chunk;
                else if (chunk && chunk.__modelId) r.model = chunk.__modelId;
              }
            })());
            Object.assign(r, checkAnswer(c, r.text));
          } catch (e) {
            r.error = String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 200);
          }
          const passed = r.checks.filter((k) => k.ok === true).length;
          const counted = r.checks.filter((k) => k.ok !== null).length;
          console.log(`${c.name.padEnd(20)} ${variant} #${run}  ${String(r.model || '?').padEnd(30)} ${r.error ? `FAILED ${r.error}` : `${passed}/${counted} checks`}  ${((Date.now() - t0) / 1000).toFixed(1)}s`);
          return r;
        });
      }
    }
  }
  const results = await pool(tasks, 4);
  const rows = tally(cases, results);

  const diff = rows.filter((r) => r.change === 'better' || r.change === 'worse');
  console.log(`\n${diff.length ? 'Where old and new differ:' : 'Old and new pass the same checks.'}`);
  for (const r of diff) console.log(`  ${r.change === 'better' ? '+' : '-'} ${r.case.padEnd(20)} ${r.check.padEnd(44)} old ${frac(r.old).padEnd(5)} new ${frac(r.new)}`);

  const stamp = new Date().toISOString();
  const file = opt('--out', path.join(os.tmpdir(), `writing-rules-compare-${stamp.replace(/[:.]/g, '-')}.md`));
  fs.writeFileSync(file, renderReport({ cases, results, rows, meta: { when: stamp.slice(0, 16).replace('T', ' ') + ' UTC', routing: routingLabel, runs } }));
  console.log(`\nReport, with every answer: ${file}`);
  const failed = results.filter((r) => r.error).length;
  if (failed) console.log(`${failed} call${failed === 1 ? '' : 's'} failed; see the report.`);
  return failed ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(1); });
}

module.exports = { CASES, GLOBAL_CHECKS, splitHeader, checkAnswer, tally, renderReport };
