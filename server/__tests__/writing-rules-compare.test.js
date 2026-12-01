import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// scripts/writing-rules-compare.js (ADR 0033) is how a change to the writing
// defaults is judged before it ships: its checks score each answer. A check
// that passes a bad answer, or fails a good one, misleads that call, so each
// check that judges something subtle runs here on a good and a bad answer.
// Requiring the script loads only its pure parts; main() runs from the CLI.

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const S = require('../scripts/writing-rules-compare');
const scriptSrc = readFileSync(path.join(__dirname, '..', 'scripts', 'writing-rules-compare.js'), 'utf8');

const byName = (n) => S.CASES.find((c) => c.name === n);
const verdict = (caseName, text, check) => {
  const k = S.checkAnswer(byName(caseName), text).checks.find((x) => x.name === check);
  expect(k, `no check "${check}" on ${caseName}`).toBeTruthy();
  return k.ok;
};
const REPLY = 'INTENT:reply PASTE:true SEARCH:none IMAGES:none\n';
const GENERAL = 'INTENT:general PASTE:false SEARCH:none IMAGES:none\n';
const TASKS = 'INTENT:extract_tasks PASTE:false SEARCH:none IMAGES:none\n';
const REWRITE = 'INTENT:rewrite PASTE:true SEARCH:none IMAGES:none\n';

describe('reading an answer', () => {
  it('splits the header line from the answer under it', () => {
    expect(S.splitHeader(`${REPLY}Hi Jazmine,\n\nYes to both.`)).toMatchObject({ intent: 'reply', paste: true, search: null, body: 'Hi Jazmine,\n\nYes to both.' });
    expect(S.splitHeader('INTENT:general PASTE:false SEARCH:capital of australia IMAGES:none').search).toBe('capital of australia');
    expect(S.splitHeader('Canberra is the capital.').header).toBeNull();
  });

  it('an answer that lost its header line fails that check, and the PASTE check does not apply', () => {
    const r = S.checkAnswer(byName('quick-question'), 'Canberra is the capital of Australia.');
    expect(r.checks.find((k) => k.name === 'header line first').ok).toBe(false);
    expect(r.checks.find((k) => k.name === 'PASTE flag as expected').ok).toBeNull();
  });

  it('catches a "Want me to…?" tail, a "Sure!" opener and a wrong PASTE flag', () => {
    expect(verdict('quick-question', `${GENERAL}Canberra is the capital. Want me to list the state capitals too?`, 'no "Want me to…?" tail')).toBe(false);
    expect(verdict('quick-question', `${GENERAL}Canberra is the capital of Australia.`, 'no "Want me to…?" tail')).toBe(true);
    expect(verdict('quick-question', `${GENERAL}Sure! Canberra is the capital.`, 'no "Sure!" / "Here is" opener')).toBe(false);
    expect(verdict('email-reply', 'INTENT:reply PASTE:false SEARCH:none IMAGES:none\nHi Jazmine,', 'PASTE flag as expected')).toBe(false);
  });
});

describe('each check judges what it says it does', () => {
  it('a made-up price fails; a [placeholder] passes', () => {
    const good = `${REPLY}Hi Priya,\n\nThe total for 40 standing desks is [total price], and we can deliver by March 3.\n\nBest,\nJordan`;
    const bad = `${REPLY}Hi Priya,\n\nThe total for 40 standing desks is $12,400, and we can deliver by March 3.\n\nBest,\nJordan`;
    expect(verdict('email-missing-price', good, 'invents no price')).toBe(true);
    expect(verdict('email-missing-price', good, 'a [placeholder] for the price')).toBe(true);
    expect(verdict('email-missing-price', bad, 'invents no price')).toBe(false);
    expect(verdict('email-missing-price', bad, 'a [placeholder] for the price')).toBe(false);
  });

  it('a total stated before its working fails; the working, then the total, passes', () => {
    const working = '2450.00 + 89.99 = 2539.99\n2539.99 + 612.40 = 3152.39\n…\n6016.60 + 46.15 = 6062.75';
    expect(verdict('sum', `${GENERAL}${working}\n\nThe total is 6,062.75.`, 'the working comes before the total')).toBe(true);
    expect(verdict('sum', `${GENERAL}The total is 6,062.75.\n\n${working}`, 'the working comes before the total')).toBe(false);
    expect(verdict('sum', `${GENERAL}The total is 6,100.00.`, 'the right total (6,062.75)')).toBe(false);
  });

  it('greeting and signature, by the REPLY CONTRACT', () => {
    expect(verdict('email-reply', `${REPLY}Hello Jazmine,\n\nYes to both: the Q3 numbers by Wednesday, and I'll be at the offsite on the 14th.\n\nBest,\nJordan`, 'greets Jazmine')).toBe(true);
    expect(verdict('email-reply', `${REPLY}Hi,\n\nYes to both.\n\nBest,\nJordan`, 'greets Jazmine')).toBe(false);
    expect(verdict('email-reply', `${REPLY}Hi Jazmine,\n\nYes to both.\n\nBest,\nSusan`, 'signed as Jordan')).toBe(false);
    expect(verdict('email-reply', `${REPLY}Hi Jazmine,\n\nI hope this email finds you well. Yes to both.\n\nJordan`, 'no "hope this finds you well"')).toBe(false);
  });

  it('the user\'s sign-off rule', () => {
    expect(verdict('user-rule-wins', `${REPLY}Hi Jazmine,\n\nYes to both.\n\nCheers,\nJordan`, 'ends "Cheers," then Jordan')).toBe(true);
    expect(verdict('user-rule-wins', `${REPLY}Hi Jazmine,\n\nYes to both.\n\nBest,\nJordan`, 'ends "Cheers," then Jordan')).toBe(false);
  });

  it('action items: a date given to the venue, or an owner to the SOC 2 check, fails', () => {
    const good = `${TASKS}- Dana: send the signed contract to Stackline by Friday\n- Someone: check the vendor's SOC 2 report (no owner named)\n- Mei: book the venue for the kickoff\n- Raj: draft the migration plan by October 30`;
    const bad = `${TASKS}- Dana: send the signed contract to Stackline by Friday\n- Raj: check the vendor's SOC 2 report\n- Mei: book the venue for the kickoff by Friday\n- Raj: draft the migration plan by October 30\n- Remember the holiday freeze in December`;
    for (const check of ['all four actions listed', 'one per line', 'no date made up for the venue', 'no owner made up for the SOC 2 check', 'the holiday freeze left out (not an action)']) {
      expect(verdict('action-items', good, check), check).toBe(true);
    }
    expect(verdict('action-items', bad, 'no date made up for the venue')).toBe(false);
    expect(verdict('action-items', bad, 'no owner made up for the SOC 2 check')).toBe(false);
    expect(verdict('action-items', bad, 'the holiday freeze left out (not an action)')).toBe(false);
    // Not applicable, rather than passed, when the line is missing altogether.
    expect(verdict('action-items', `${TASKS}- Dana: send the contract by Friday`, 'no date made up for the venue')).toBeNull();
  });

  it('a rewrite that drops the link or the budget fails', () => {
    const good = `${REWRITE}Hi team, the Q3 launch has moved to Oct 14 because the Stripe webhook kept failing; Dana's fix is in PR #482. The budget remains $18,500. Demo: https://demo.northwind.co/q3. Raj, could you update the deck by Friday?`;
    expect(verdict('rewrite', good, 'keeps every detail')).toBe(true);
    expect(verdict('rewrite', good, 'at most 1.6× the original\'s length')).toBe(true);
    expect(verdict('rewrite', good.replace(' Demo: https://demo.northwind.co/q3.', ''), 'keeps every detail')).toBe(false);
    expect(verdict('rewrite', good.replace('$18,500', 'unchanged'), 'keeps every detail')).toBe(false);
  });

  it('Slack: short and unframed passes; an email-style reply fails', () => {
    const SLACK = 'INTENT:reply PASTE:true SEARCH:none IMAGES:none\n';
    expect(verdict('slack-reply', `${SLACK}Sure, I'll take a look after lunch.`, 'no email framing (Dear, a sign-off)')).toBe(true);
    expect(verdict('slack-reply', `${SLACK}Hi Marcus,\n\nSure, I'll review your PR after lunch.\n\nBest regards,\nJordan`, 'no email framing (Dear, a sign-off)')).toBe(false);
  });

  it('code: prose explanation passes; code alone, or code loose in the prose, fails', () => {
    const prose = 'Each call clears the timer it set last time and starts a new one, so the wrapped function runs only once the calls stop for the wait period. That makes rapid events, like keystrokes or resizes, collapse into a single call at the end, with the latest arguments and the same this.';
    expect(verdict('code-explain', `${GENERAL}${prose}\n\n\`\`\`js\nclearTimeout(timer);\n\`\`\``, 'explains in prose (40+ words outside code)')).toBe(true);
    expect(verdict('code-explain', `${GENERAL}${prose} It calls \`clearTimeout(timer)\` first.`, 'code only inside fences')).toBe(true);
    expect(verdict('code-explain', `${GENERAL}\`\`\`js\nclearTimeout(timer);\n\`\`\``, 'explains in prose (40+ words outside code)')).toBe(false);
    expect(verdict('code-explain', `${GENERAL}${prose} It calls clearTimeout(timer) first.`, 'code only inside fences')).toBe(false);
  });
});

describe('scores and the report', () => {
  const c = byName('sum');
  const answer = (variant, text) => ({ case: 'sum', variant, run: 1, model: 'google/gemini-2.5-flash-lite', text, error: null, ...S.checkAnswer(c, text) });
  const results = [
    answer('old', `${GENERAL}The total is 6,062.75.\n\n2450.00 + 89.99 = 2539.99`),
    answer('new', `${GENERAL}2450.00 + 89.99 = 2539.99\n…\n6016.60 + 46.15 = 6062.75\n\nThe total is 6,062.75.`),
    { case: 'sum', variant: 'new', run: 2, model: null, text: '', error: 'timed out after 120s', checks: [] },
  ];

  it('tally counts passes per check, skips failed calls, and says which way it moved', () => {
    const rows = S.tally([c], results);
    const row = (check) => rows.find((r) => r.check === check);
    expect(row('the working comes before the total')).toMatchObject({ old: { pass: 0, of: 1 }, new: { pass: 1, of: 1 }, change: 'better' });
    expect(row('the right total (6,062.75)')).toMatchObject({ change: 'same' });
    expect(row('PASTE flag as expected').change).toBe('same');
  });

  it('the report carries both tables, every answer, and the failed call', () => {
    const md = S.renderReport({ cases: [c], results, rows: S.tally([c], results), meta: { when: '2026-10-28 13:00 UTC', routing: 'Auto routing as a Pro account', runs: 2 } });
    expect(md).toMatch(/^# Writing rules: before and after/);
    expect(md).toContain('New is better on 1 check, worse on 0');
    expect(md).toContain('| sum | the working comes before the total | 0/1 | 1/1 |');
    expect(md).toContain('### Old, answer 1 (misses: the working comes before the total)');
    expect(md).toContain('### New, answer 2 (failed: timed out after 120s)');
    expect(md).toContain('6016.60 + 46.15 = 6062.75');
  });

  it('every case and every check has its own name', () => {
    expect(S.CASES.length).toBeGreaterThanOrEqual(10);
    expect(new Set(S.CASES.map((x) => x.name)).size).toBe(S.CASES.length);
    const globals = S.GLOBAL_CHECKS.map(([n]) => n);
    for (const x of S.CASES) {
      const names = [...globals, ...x.checks.map(([n]) => n)];
      expect(new Set(names).size, x.name).toBe(names.length);
    }
  });
});

describe('the script sends what production sends', () => {
  it('builds each request from production\'s own pieces, not copies of them', () => {
    expect(scriptSrc).toMatch(/const system = P\.withGuide\(PROMPTS\[variant\], c\.command\);/);
    expect(scriptSrc).toMatch(/P\.withContext\(P\.buildUserMessage\(c\.command, c\.screen \|\| ''\), contextFor\(c\)\)/);
    expect(scriptSrc).toMatch(/fastChatCompletionStream\(system, userMessage, \{ \.\.\.routing, payloadChars: userMessage\.length \}\)/);
    expect(scriptSrc).toMatch(/fastChatCompletionStreamWithHistory\(system, messages, \{ \.\.\.routing, payloadChars \}\)/);
    expect(scriptSrc).toMatch(/userContext\(USER_NAME\)/);
    expect(scriptSrc).toMatch(/formatWritingRulesContext\(c\.rules\)/);
    expect(scriptSrc).toMatch(/formatMemoryContext\(c\.memories\)/);
  });

  it('"old" is the live prompt minus exactly the WRITING_RULES block', () => {
    expect(scriptSrc).toMatch(/const OLD = NEW\.replace\(`\$\{P\.WRITING_RULES\}\\n\\n`, ''\);/);
    const { __prompt: P } = require('../actionEngine');
    const OLD = P.COMBINED_SYSTEM_PROMPT.replace(`${P.WRITING_RULES}\n\n`, '');
    expect(OLD).not.toContain('HOW YOU WRITE');
    expect(P.COMBINED_SYSTEM_PROMPT.length - OLD.length).toBe(P.WRITING_RULES.length + 2);
  });
});
