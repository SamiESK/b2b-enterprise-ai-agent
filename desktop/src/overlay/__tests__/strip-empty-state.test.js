import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { pickGreeting, _firstName } from '../../strip/greeting.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (r) => readFileSync(path.join(D, r), 'utf8');
const HTML = read('mini-strip.html');
const SM = read('src/strip/state-machine.js');
const CSS = read('css/strip/05-result.css');

/**
 * THE STRIP OPENED BLANK, AND THE FIX WAS ALREADY IN THE DOM.
 *
 * #resultPlaceholder existed — a lightning bolt and "Pick a command or type
 * below" — but state-machine.js only displayed it in S.TRANSCRIBED, a state a
 * new chat never passes through. So the element was rendered, styled, and never
 * once seen. The empty panel was not a missing feature; it was a condition that
 * could not be true.
 */
describe('the empty-state greeting', () => {
  it('varies with the time of day and never says the wrong one', () => {
    const at = (hour) => pickGreeting('', { hour, seed: 0 });
    expect(at(9)).toMatch(/morning/i);
    expect(at(14)).toMatch(/afternoon/i);
    expect(at(20)).toMatch(/evening/i);
    // 2am is "still going", not "good morning".
    expect(at(2)).not.toMatch(/morning/i);
  });

  it('actually varies — the pool is not one string', () => {
    const seen = new Set();
    for (let i = 0; i < 12; i++) seen.add(pickGreeting('', { hour: 10, seed: i / 12 }));
    expect(seen.size).toBeGreaterThan(2);
  });

  it('uses a first name when there is a plausible one', () => {
    expect(pickGreeting('Sami Eskirjeh', { hour: 9, seed: 0 })).toMatch(/, Sami$/);
  });

  it('says nothing rather than something wrong when the name is not a name', () => {
    // A blank field, an email typed into it, or a wall of text all read worse
    // than no name at all — and the line is complete without one.
    for (const bad of ['', '   ', 'a@b.com', 'x'.repeat(40), '12345']) {
      expect(_firstName(bad), JSON.stringify(bad)).toBeNull();
      expect(pickGreeting(bad, { hour: 9, seed: 0 })).not.toMatch(/,/);
    }
  });

  it('is deterministic given a seed, which is why it can be tested at all', () => {
    expect(pickGreeting('Sami', { hour: 9, seed: 0.3 })).toBe(pickGreeting('Sami', { hour: 9, seed: 0.3 }));
  });
});

describe('the empty state is reachable', () => {
  it('shows on the states a new chat actually passes through', () => {
    const line = SM.slice(SM.indexOf('const empty = convThread.children.length === 0'));
    const cond = line.slice(0, line.indexOf(';'));
    expect(cond).toMatch(/S\.IDLE/);
    // …and not under a streaming answer, where a greeting reads as a bug.
    expect(cond).not.toMatch(/S\.THINKING/);
    expect(cond).not.toMatch(/S\.DONE/);
  });

  it('only ever shows with nothing in the thread', () => {
    expect(SM).toMatch(/convThread\.children\.length === 0/);
  });

  it('carries the mark and the greeting', () => {
    expect(HTML).toMatch(/class="empty-logo"/);
    expect(HTML).toMatch(/id="stripGreeting"/);
    expect(CSS).toMatch(/\.result-placeholder \.empty-logo \{/);
  });

  it('scales the mark with the strip rather than pinning one size', () => {
    const logo = CSS.slice(CSS.indexOf('.result-placeholder .empty-logo {'));
    expect(logo.slice(0, logo.indexOf('}'))).toMatch(/clamp\(.*--qm-vwb/s);
  });
});
