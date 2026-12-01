import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { creditState, resetDayLabel, NEAR_AT } from '../../shared/credits-state.js';
import { creditsOutCopy } from '../../shared/credits-out.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../../../..');
const src = (p) => readFileSync(path.join(ROOT, p), 'utf8');

/**
 * The credits card used to show three pack buttons to every paying user, at
 * 21% used as much as at 99%. Now (the approved option A): nothing under 80%,
 * a one-line notice with an "Add credits" link from 80%, packs open at 100%.
 * And option D: running out on a model the user PICKED puts a card under the
 * answer, which still comes, on Auto.
 */
describe('creditState: when the card offers packs', () => {
  it('stays quiet under 80%', () => {
    expect(creditState({ used: 431, available: 2000 })).toEqual({ state: 'ok', frac: 431 / 2000 });
    expect(creditState({ used: 1599, available: 2000 }).state).toBe('ok');
  });

  it('warns from 80%', () => {
    expect(NEAR_AT).toBe(0.8);
    expect(creditState({ used: 1600, available: 2000 }).state).toBe('near');
    expect(creditState({ used: 1999, available: 2000 }).state).toBe('near');
  });

  it('is out at the allowance, bought credits included', () => {
    expect(creditState({ used: 2000, available: 2000 })).toEqual({ state: 'out', frac: 1 });
    expect(creditState({ used: 2100, available: 3500 }).state).toBe('ok');   // a pack made room
  });

  it('never divides by zero', () => {
    expect(creditState({ used: 5, available: 0 })).toEqual({ state: 'ok', frac: 0 });
    expect(creditState({})).toEqual({ state: 'ok', frac: 0 });
  });

  it('names the reset day, or nothing', () => {
    expect(resetDayLabel('2026-10-12T15:00:00Z', { locale: 'en-US', timeZone: 'UTC' })).toBe('Oct 12');
    expect(resetDayLabel(null)).toBe(null);
    expect(resetDayLabel('not a date')).toBe(null);
  });
});

describe('the Subscription card follows it', () => {
  const p = src('desktop/src/overlay/profile.js');

  it('hides the packs until the user is out, and opens them there', () => {
    expect(p).toMatch(/const \{ state, frac \} = creditState\(\{ used, available \}\);/);
    expect(p).toMatch(/<div data-credit-packs style="[^"]*"\$\{state === 'out' \? '' : ' hidden'\}>/);
  });

  it('offers "Add credits" only on the 80% notice, and it toggles the packs in place', () => {
    expect(p).toMatch(/\} else if \(state === 'near'\) \{/);
    expect(p).toMatch(/data-credits-toggle/);
    expect(p).toMatch(/const toggle = e\.target\.closest\('\[data-credits-toggle\]'\);/);
    expect(p).toMatch(/packsEl\.hidden = !packsEl\.hidden;/);
  });

  it('offers Max next to the packs when a Pro user is out', () => {
    expect(p).toMatch(/const maxOffer = state === 'out' && plan === 'pro';/);
    expect(p).toMatch(/data-plan-cta="max"/);
  });

  it('restores a pack tile\'s markup after "Opening…"', () => {
    expect(p).toMatch(/const prev = packBtn\.innerHTML;/);
    expect(p).toMatch(/packBtn\.innerHTML = prev;/);
  });
});

describe('out of credits on a picked model: the card under the answer', () => {
  it('says when it resets and what answered instead', () => {
    const c = creditsOutCopy({ model: 'Claude Opus', resetsAt: '2026-10-12T15:00:00Z' }, { locale: 'en-US', timeZone: 'UTC' });
    expect(c.title).toBe('Out of premium credits until Oct 12');
    expect(c.detail).toBe('Auto answered this one. Add credits to keep using Claude Opus.');
    expect(creditsOutCopy({}).title).toBe('Out of premium credits');
  });

  it('travels main → strip and main → main window', () => {
    expect(src('desktop/ipc/strip.js')).toMatch(/event\.type === "premium_exhausted"\) \{[\s\S]{0,300}sendToStrip\("strip-premium-exhausted"/);
    expect(src('desktop/ipc/pill.js')).toMatch(/event\.type === "premium_exhausted"\) \{\s*\n\s*sendToStrip\("strip-premium-exhausted"/);
    expect(src('desktop/ipc/conversations.js')).toMatch(/event\.type === 'premium_exhausted'\) \{\s*\n\s*state\.sendToWindow\(win, 'overlay-chat:premium-exhausted'/);
    expect(src('desktop/preload-strip.js')).toMatch(/onPremiumExhausted: \(cb\) => ipcRenderer\.on\("strip-premium-exhausted"/);
    expect(src('desktop/preload.js')).toMatch(/onOverlayChatPremiumExhausted:\(cb\) => ipcRenderer\.on\('overlay-chat:premium-exhausted'/);
  });

  it('both windows build the same card, under the answer', () => {
    const strip = src('desktop/src/strip/conv-renderer.js');
    expect(strip).toMatch(/import \{ buildCreditsOutCard \} from '\.\.\/shared\/credits-out\.js';/);
    expect(strip.indexOf('buildCreditsOutCard({')).toBeGreaterThan(strip.indexOf('_streamingBubbleEl.appendChild(mdDiv);'));
    const overlay = src('desktop/src/overlay/ipc-handlers.js');
    expect(overlay).toMatch(/import \{ buildCreditsOutCard \} from '\.\.\/shared\/credits-out\.js';/);
    expect(overlay.indexOf('buildCreditsOutCard({')).toBeGreaterThan(overlay.indexOf('_finishOverlayDone();'));
  });
});
