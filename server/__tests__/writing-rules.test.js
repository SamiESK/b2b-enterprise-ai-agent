import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// The writing defaults (ADR 0033). A rubric for how QuickMind writes was added
// in July 2026 to config.js's PROMPTS.commandSystem / conversationSystem, which
// nothing read: it never reached a model. It is now WRITING_RULES in the one
// live system prompt, without what that prompt already said and without four
// lines that fought its rules. These tests keep it there, keep those four out,
// and keep there being one system prompt to edit.

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(path.join(__dirname, '..', f), 'utf8');
const engineSrc = read('actionEngine.js');
const configSrc = read('config.js');
const memorySrc = read('memory.js');
const { __prompt: P } = require('../actionEngine');
const W = P.WRITING_RULES;
const PROMPT = P.COMBINED_SYSTEM_PROMPT;

describe('the writing defaults are in the live prompt', () => {
  it('once, after the rules they defer to, before REMINDERS', () => {
    expect(PROMPT.split(W).length - 1).toBe(1);
    const at = PROMPT.indexOf(W);
    for (const before of ['OUTPUT FORMAT — you must follow this exactly', 'FORMS AND QUESTION LISTS ON SCREEN', 'RESPONSE QUALITY:', 'COMPUTATION & ARITHMETIC']) {
      expect(PROMPT.indexOf(before), before).toBeGreaterThan(-1);
      expect(PROMPT.indexOf(before), before).toBeLessThan(at);
    }
    expect(PROMPT.indexOf('REMINDERS — you can set reminders for the user:')).toBeGreaterThan(at);
  });

  it('yield to the user\'s own settings and the REPLY CONTRACT, named as those blocks are', () => {
    expect(W).toMatch(/^HOW YOU WRITE, by default\. Where the USER RULES block, the WRITING STYLE block or the REPLY CONTRACT says otherwise \(who is greeted, how a message is signed\), follow it instead\./);
    // A rename of any of the three would leave the defaults pointing at nothing.
    expect(memorySrc).toMatch(/return `USER RULES — the user has set standing rules/);
    expect(memorySrc).toMatch(/return `WRITING STYLE \(user-configured\) — /);
    expect(require('../replyContract').userContext('Jordan Ellis')).toContain('REPLY CONTRACT — when drafting');
  });

  it('keep the header line first: "lead with the answer" starts after it', () => {
    expect(W).toMatch(/- After the header line, lead with the answer/);
    expect(PROMPT).toMatch(/1\. First line: an INTENT label, a PASTE flag, a SEARCH field, and an IMAGES field/);
  });

  it('let a calculation show its work before the result (the July rubric put the answer first)', () => {
    expect(W).toMatch(/Where a rule above sets the order, keep it: a calculation shows its work before the result \(COMPUTATION\), and a form gives each question before its answer\./);
    expect(PROMPT).toMatch(/NEVER state a numeric result \(sum, total, count/);
  });

  it('never fill a gap with an invented detail (the July rubric said to "infer" it)', () => {
    expect(W).toMatch(/Never invent a name, number, date, quote or detail to fill the gap\. Making things up is fine when that is the task/);
    expect(W).toMatch(/A detail the user asked you to include that is in none of the thread, the screen, memory or the command goes in as a \[bracketed placeholder\], never a guess\./);
    expect(W).toMatch(/answer each question the other person asked when the command or your context gives the answer; never invent one/);
    expect(W).not.toMatch(/\binfer/i);
  });

  it('end when the answer is done (the July rubric ended on an offer to go deeper)', () => {
    expect(W).toMatch(/No flattery and no padding: say what is needed, then stop\./);
    expect(W).not.toMatch(/offer to go deeper|end with a brief offer/i);
    expect(PROMPT).toMatch(/ACT, DON'T ASK/);
  });

  it('say nothing against explaining code (the July rubric said "just the code")', () => {
    expect(W).not.toMatch(/just the code|no explanation/i);
    expect(PROMPT).toMatch(/Explanatory text goes outside the fences\./);
  });

  it('keep what the prompt lacked: drafts, rewrites, summaries, action items, a committed answer', () => {
    expect(W).toMatch(/Asked "should I…" or which option is better, commit to one and give the main reason, then the tradeoff\. Never stop at "it depends"\./);
    expect(W).toMatch(/- A MESSAGE THE USER WILL SEND \(email, reply, Slack, comment\): say what the user asked you to say/);
    expect(W).toMatch(/End with one clear ask or next step when the message has one\./);
    expect(W).toMatch(/No reflexive openers \("I hope this email finds you well"\), needless apologies or stock phrases/);
    expect(W).toMatch(/- REWRITING OR EDITING text: keep the author's meaning, voice and every concrete detail \(names, numbers, dates, links\)\. Change only what was asked/);
    expect(W).toMatch(/- SUMMARIES: the most important point first, then the rest\./);
    expect(W).toMatch(/- ACTION ITEMS: one per line, who does what by when\. Name an owner or a date only when the source gives one/);
  });

  it('write no em dash themselves (the prompt asks the model to avoid them), and stay small', () => {
    expect(W).not.toMatch(/—/);
    // They ride on every request: about 540 tokens today. Growing them changes
    // every answer; run scripts/writing-rules-compare.js before you do.
    expect(W.length).toBeLessThan(2500);
  });
});

describe('one system prompt, in one place', () => {
  it('actionEngine.js has one, and the first turn and follow-ups both send it', () => {
    expect(engineSrc.match(/^const [A-Z_]+_SYSTEM_PROMPT = `/gm)).toEqual(['const COMBINED_SYSTEM_PROMPT = `']);
    expect(engineSrc).toMatch(/const systemPrompt = companyPrompt\(withGuide\(livePrompt\(routingOpts\), command\), routingOpts\.companyName\)/);
    expect(engineSrc).toMatch(/const convSystemPrompt = companyPrompt\(withGuide\(livePrompt\(routingOpts\), newCommand\), routingOpts\.companyName\)/);
    // Unused since the repository's first commit; it misled the first fix of 2026-10-28.
    expect(engineSrc).not.toMatch(/CONVERSATION_SYSTEM_PROMPT|processCommandWithHistory/);
  });

  it('config.js no longer carries the unused command and chat prompts or their rules', () => {
    const { PROMPTS } = require('../config');
    expect(PROMPTS.commandSystem).toBeUndefined();
    expect(PROMPTS.conversationSystem).toBeUndefined();
    expect(configSrc).not.toMatch(/CONTEXT_PRIORITY_RULE|WRITING_CRAFT_RULE|PROMPT_COMMAND|PROMPT_CONVERSATION/);
    // The prompts that ARE read stay.
    for (const k of ['extraction', 'narrative', 'preferences', 'conversationSummary', 'combinedExtraction', 'continuity', 'dictationCleanup']) {
      expect(typeof PROMPTS[k], k).toBe('string');
    }
  });
});
