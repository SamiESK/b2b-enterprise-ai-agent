import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require_ = createRequire(import.meta.url);
const { commandReferencesScreen } = require_(path.join(ROOT, 'desktop/lib/screenRef.js'));
const ENGINE = readFileSync(path.join(ROOT, 'server/actionEngine.js'), 'utf8');

/**
 * IT ANSWERED ABOUT A SCREEN THAT HAD MOVED ON.
 *
 * Asked "how many total tables do you see?" over a database client showing two
 * dozen, it answered "4" — the number it had given several turns earlier, about
 * a different view. Two independent faults produced that.
 *
 * FIRST, the capture gate. Follow-ups only re-photograph the screen for an
 * explicit reference, and the list held `(can|do) you see` — which catches
 * "do you see X?" and misses "tell me more of what you see". So the middle of
 * the conversation never re-captured, and a description of one early snapshot
 * became the thread's idea of the screen.
 *
 * SECOND, precedence. The prompt made screen context authoritative over the
 * model's own KNOWLEDGE, but said nothing about it outranking earlier turns —
 * so even once a fresh capture did arrive, agreeing with its own previous answer
 * was the path of least resistance.
 */
describe('screen references that people actually type', () => {
  const keeps = (c) => commandReferencesScreen(c, { isFollowUp: true });

  it('re-captures for any "what you see" phrasing, not just the question form', () => {
    for (const q of [
      'can you tell me more of what you see?',
      'tell me everything you see',
      'what are you seeing',
      'how many total tables do you see?',
    ]) expect(keeps(q), q).toBe(true);
  });

  it('does not fire on an unrelated idiom', () => {
    expect(keeps('as you see fit, pick one')).toBe(false);
  });

  it('still ignores follow-ups that are about the previous answer', () => {
    for (const q of ['expand on that', 'make it shorter', 'thanks']) {
      expect(keeps(q), q).toBe(false);
    }
  });

  it('still treats bare pointing words as a screen reference on the FIRST turn only', () => {
    expect(commandReferencesScreen('what is this?', { isFollowUp: false })).toBe(true);
    expect(commandReferencesScreen('what is this?', { isFollowUp: true })).toBe(false);
  });
});

describe('the prompt says which screen context wins', () => {
  it('ranks this turn above earlier turns, not just above model knowledge', () => {
    expect(ENGINE).toMatch(/outranks your own knowledge AND anything said about the screen earlier in this conversation/);
  });

  it('names the actual failure — carrying a count forward', () => {
    expect(ENGINE).toMatch(/never carry forward a figure, a list, or a count/);
  });

  it('tells it to say it cannot see rather than reuse the old one', () => {
    expect(ENGINE).toMatch(/say you cannot see the screen right now rather than answering from the earlier one/);
    // …but only when the ask needs the screen: "I cannot see your screen right
    // now" opened a reply to "create me an outline in my notes".
    expect(ENGINE).toMatch(/AND the request is about what is on the screen/);
    expect(ENGINE).toMatch(/When the request does not need the screen \(drafting, notes, reminders, questions\), do not mention the screen at all\./);
  });

  it('is in every prompt that carries the source-of-truth rule', () => {
    const truth = (ENGINE.match(/that context is the SOURCE OF TRUTH/g) || []).length;
    const fresh = (ENGINE.match(/The screen context in THIS turn is the only current one/g) || []).length;
    expect(fresh).toBe(truth);
  });
});
