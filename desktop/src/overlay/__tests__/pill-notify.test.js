import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

// ── Pill notifications ────────────────────────────────────────────────────────
//
// THE DESIGN RULE UNDER TEST: the pill IS the toast. Nothing new appears on
// screen — the pill grows, speaks, and returns to the sliver. Four tiers share
// one surface, one queue and one set of durations.
//
// Three parts, for three different reasons:
//
//  1. REAL unit tests of the pure core in `desktop/lib/pillNotify.js` (the tier
//     table, the queue state machine, the sizing/reveal maths). The clock is
//     injected and there is no DOM, so every one of these runs the actual code
//     — the split CLAUDE.md asks for.
//
//  2. A DRIVER test against a jsdom fixture, because three of the requirements
//     are ORDERING facts that no pure function can express: the card is
//     measured BEFORE the shell grows, the text is not revealed until the box
//     can contain it, and the text fades OUT before the box narrows.
//
//  3. SOURCE-SHAPE assertions for the wiring that cannot execute here — the
//     morph engine's new rung, the CSS twin of `TIMING.swellMs`, the
//     click-through latch, and the main-process rung mirror. Each pins one
//     regression that would otherwise be silent.
//
// Location note: desktop/vite.config.js scopes vitest to
// `overlay/__tests__/**/*.test.js`, so this lives here even though most of the
// code it covers is the pill renderer and the main process.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const N = require_(path.join(DESKTOP, 'lib', 'pillNotify.js'));

const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

// ════════════════════════════════════════════════════════════════════════════
// 1. TIER BEHAVIOURS
// ════════════════════════════════════════════════════════════════════════════

describe('tiers', () => {
  it('AMBIENT does not grow the surface and lasts ~1.4s', () => {
    expect(N.TIERS.ambient.grows).toBe(false);
    expect(N.TIERS.ambient.holdMs).toBe(1400);
  });

  it('INFORMATIONAL grows, holds ~2.6s, and pauses on hover', () => {
    expect(N.TIERS.informational.grows).toBe(true);
    expect(N.TIERS.informational.holdMs).toBe(2600);
    expect(N.TIERS.informational.hoverPauses).toBe(true);
  });

  it('ACTIONABLE waits — an unanswered question is not noise', () => {
    expect(N.TIERS.actionable.waits).toBe(true);
    expect(N.TIERS.actionable.holdMs).toBe(null);
    expect(N.holdMsFor({ tier: 'actionable' })).toBe(null);
  });

  it('FAILURE holds ~4.2s and is the ONLY tier that tints the object', () => {
    expect(N.TIERS.failure.holdMs).toBe(4200);
    const tinted = N.TIER_NAMES.filter((t) => N.TIERS[t].tint);
    expect(tinted).toEqual(['failure']);
    // `residual` is gone, not renamed-and-kept: the tint used to OUTLIVE its
    // toast as an unread marker on the resting bar, and that was the defect.
    expect(N.TIERS.failure.residual).toBeUndefined();
  });

  it('FAILURE and ACTIONABLE are sticky — they are never the ones dropped', () => {
    expect(N.TIERS.failure.sticky).toBe(true);
    expect(N.TIERS.actionable.sticky).toBe(true);
    expect(N.TIERS.informational.sticky).toBe(false);
  });

  it('speaks the vocabularies already in the codebase', () => {
    // showErr/stream errors say "error"; showOk says "ok".
    expect(N.tierFor('error').id).toBe('failure');
    expect(N.tierFor('info').id).toBe('informational');
    expect(N.tierFor('ok').id).toBe('ambient');
    // Unclassified text is worth reading once — never silently downgraded.
    expect(N.tierFor('nonsense').id).toBe('informational');
  });

  it('an ACTIONABLE with no buttons is downgraded, not left to wedge the queue', () => {
    const item = N.normalize({ tier: 'actionable', title: 'hm' });
    expect(item.tier).toBe('informational');
    expect(N.holdMsFor(item)).toBe(2600);
  });

  it('the soft-timed ACTIONABLE keeps a deadline (dictionary auto-add / meeting detected)', () => {
    const item = N.normalize({
      tier: 'actionable', title: 'Added "foo"', expiresIn: 7000,
      actions: [{ id: 'undo', label: 'Undo' }],
    });
    expect(item.tier).toBe('actionable');
    expect(N.holdMsFor(item)).toBe(7000);
  });

  it('expiresIn is meaningless on a tier that already has a timer', () => {
    const item = N.normalize({ tier: 'failure', title: 'x', expiresIn: 9000 });
    expect(item.expiresIn).toBe(null);
    expect(N.holdMsFor(item)).toBe(4200);
  });

  it('normalize produces a plain serialisable item (it crosses IPC from main)', () => {
    const item = N.normalize({ tier: 'failure', title: ' a ', sub: ' b ', onAction: () => {} });
    expect(item.title).toBe('a');
    expect(item.sub).toBe('b');
    expect(item.onAction).toBeUndefined();
    expect(JSON.parse(JSON.stringify(item))).toEqual(item);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. THE QUEUE
// ════════════════════════════════════════════════════════════════════════════

describe('queue', () => {
  let t, q;
  const mk = (extra) => Object.assign({ tier: 'informational', title: 'hello' }, extra);
  const opsOf = () => q.drain().map((o) => o.op);

  beforeEach(() => {
    t = 1000;
    q = N.createQueue({ now: () => t });
  });

  it('opens the first item and closes when nothing follows', () => {
    q.push(mk());
    expect(opsOf()).toEqual(['open']);
    t += 2600;
    q.tick();
    expect(opsOf()).toEqual(['done', 'close']);
  });

  it('SWAPS the next item in — it does not collapse and re-swell between them', () => {
    q.push(mk({ title: 'first' }));
    q.push(mk({ title: 'second' }));
    expect(opsOf()).toEqual(['open']);           // the second only queued
    t += 2600;
    q.tick();
    const ops = q.drain();
    expect(ops.map((o) => o.op)).toEqual(['done', 'swap']);
    expect(ops[1].item.title).toBe('second');
    // The decisive assertion: no 'close' between them. A close is what would
    // make the box narrow back to the pill and swell again.
    expect(ops.map((o) => o.op)).not.toContain('close');
  });

  it('AMBIENT never queues behind anything and cannot interrupt', () => {
    q.push(mk({ title: 'informational' }));
    expect(opsOf()).toEqual(['open']);
    const r = q.push({ tier: 'ambient', title: 'word learned' });
    expect(r.route).toBe('ambient');
    // Dispatched immediately, and the open toast is untouched.
    expect(opsOf()).toEqual(['ambient']);
    expect(q.peek().title).toBe('informational');
    expect(q.waiting()).toBe(0);
  });

  it('ambient still plays while the surface is unavailable (it takes no rung)', () => {
    q.setAvailable(false);
    q.push(mk({ title: 'waits' }));
    expect(opsOf()).toEqual([]);                  // grown tier waits for the turn
    q.push({ tier: 'ambient', title: 'tint' });
    expect(opsOf()).toEqual(['ambient']);
  });

  it('a notification landing mid-turn queues instead of stealing the busy pill', () => {
    q.setAvailable(false);
    q.push(mk({ title: 'later' }));
    expect(opsOf()).toEqual([]);
    expect(q.isOpen()).toBe(false);
    q.setAvailable(true);
    expect(opsOf()).toEqual(['open']);
  });

  it('upserts by key — on screen and in the queue', () => {
    q.push(mk({ key: 'k', title: 'v1' }));
    expect(opsOf()).toEqual(['open']);
    q.push(mk({ key: 'k', title: 'v2' }));
    expect(opsOf()).toEqual(['update']);
    expect(q.peek().title).toBe('v2');
    expect(q.waiting()).toBe(0);

    q.push(mk({ key: 'q', title: 'q1' }));
    q.push(mk({ key: 'q', title: 'q2' }));
    expect(q.waiting()).toBe(1);
  });

  // THE GHOST. The user took the surface (dictation) while a toast was up. The
  // driver hid it but the queue kept it as `current`: a repeat of the same key
  // was 'update'd into it and redrawn over the listening pill ("Nothing heard"
  // on top of the dictation, from a mashed hotkey), and its timer's close put
  // the bar back mid-dictation.
  it('a stood-down item is not current: a repeat of it queues, it is not drawn', () => {
    q.push(mk({ tier: 'failure', key: 'mic-error', title: 'Nothing heard' }));
    expect(opsOf()).toEqual(['open']);
    q.setAvailable(false);                         // the user is dictating
    expect(q.standDown().title).toBe('Nothing heard');
    expect(q.isOpen()).toBe(false);
    expect(opsOf(), 'a timed item is retired, with no close of its own').toEqual(['done']);

    q.push(mk({ tier: 'failure', key: 'mic-error', title: 'Nothing heard' }));
    expect(opsOf(), 'no update onto a toast that is not on screen').toEqual([]);
    expect(q.waiting()).toBe(1);
    t += 60_000;
    q.tick();
    expect(opsOf(), 'no timer of the old one runs on').toEqual([]);
  });

  it('a question stood down goes back to the front, to ask again later', () => {
    q.push({ tier: 'actionable', title: 'Keep recording?', actions: [{ id: 'y', label: 'Yes' }] });
    q.push(mk({ title: 'behind it' }));
    q.drain();
    q.setAvailable(false);
    q.standDown();
    expect(q.waiting()).toBe(2);
    q.setAvailable(true);
    const ops = q.drain();
    expect(ops.map((o) => o.op)).toEqual(['open']);
    expect(ops[0].item.title).toBe('Keep recording?');
  });

  it('overflow drops the OLDEST NON-STICKY item, never a failure', () => {
    q.setAvailable(false);
    const small = N.createQueue({ now: () => t, max: 3 });
    small.setAvailable(false);
    small.push({ tier: 'failure', title: 'F' });
    small.push({ tier: 'informational', title: 'i1' });
    small.push({ tier: 'informational', title: 'i2' });
    small.drain();
    small.push({ tier: 'informational', title: 'i3' });
    const dropped = small.drain().filter((o) => o.op === 'drop');
    expect(dropped).toHaveLength(1);
    expect(dropped[0].item.title).toBe('i1');
    small.setAvailable(true);
    expect(small.peek().title).toBe('F');
  });

  it('ACTIONABLE has no deadline and blocks until it is answered', () => {
    q.push({ tier: 'actionable', title: 'Update ready', actions: [{ id: 'go', label: 'Restart' }] });
    q.push(mk({ title: 'behind it' }));
    expect(opsOf()).toEqual(['open']);
    expect(q.deadlineOf()).toBe(null);
    t += 60_000;
    expect(q.tick()).toBe(false);                 // no timer to fire
    expect(q.peek().title).toBe('Update ready');
    const ops = (q.act('go'), q.drain());
    expect(ops.map((o) => o.op)).toEqual(['act', 'done', 'swap']);
    expect(ops[0].action).toBe('go');
    expect(q.peek().title).toBe('behind it');
  });

  it('hover pauses the timer and resuming restores the REMAINING time', () => {
    q.push(mk());
    q.drain();
    t += 1000;
    expect(q.pause()).toBe(true);
    t += 100_000;                                 // the cursor rested a while
    expect(q.tick()).toBe(false);
    q.resume();
    t += 1599;
    expect(q.tick()).toBe(false);                 // 1600ms was left, not 2600
    t += 1;
    expect(q.tick()).toBe(true);
  });

  it('hover cannot pause an ACTIONABLE (there is no timer to pause)', () => {
    q.push({ tier: 'actionable', title: 'x', actions: [{ id: 'a', label: 'A' }] });
    q.drain();
    expect(q.pause()).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 3. THE TEXT-FITS-THE-BOX RULE
// ════════════════════════════════════════════════════════════════════════════

describe('sizing — the toast measures its own text', () => {
  it('the shell is never narrower than the card it has to contain', () => {
    for (const w of [10, 100, 200, 340, 480, 900]) {
      const card = { w, h: 30 };
      const shell = N.shellBox(card, { capW: N.contentCapWidth(N.BOX.windowMax) });
      const fits = N.canReveal(shell, card);
      // Above the window cap the card is re-measured wrapped, so only the
      // in-range sizes are required to fit outright.
      if (w <= N.contentCapWidth(N.BOX.windowMax)) expect(fits).toBe(true);
      expect(shell.w).toBeGreaterThanOrEqual(N.BOX.minW);
    }
  });

  it('is never a fixed width — a longer sentence gets a wider box', () => {
    const short = N.estimateCardWidth({ title: 'Saved' });
    const long = N.estimateCardWidth({ title: 'Recording failed — the transcript was kept on disk' });
    expect(long).toBeGreaterThan(short);
    expect(N.shellBox({ w: long, h: 30 }).w).toBeGreaterThan(N.shellBox({ w: short, h: 30 }).w);
  });

  it('clamps to the window, and the window it asks for can actually hold it', () => {
    const shell = N.shellBox({ w: 5000, h: 30 });
    expect(shell.w).toBeLessThanOrEqual(N.contentCapWidth(N.BOX.windowMax));
    const winW = N.windowWidthFor(shell.w);
    expect(winW).toBeLessThanOrEqual(N.BOX.windowMax);
    // The composition clip is capped at windowWidth - 8 and the CSS box at
    // calc(100vw - 8px); the requested window has to leave room for both.
    expect(N.contentCapWidth(winW)).toBeGreaterThanOrEqual(shell.w);
  });

  it('never exceeds the pill window height (130 tall, 8px of bottom padding)', () => {
    expect(N.shellBox({ w: 200, h: 400 }).h).toBeLessThanOrEqual(122);
    expect(N.BOX.maxH).toBeLessThanOrEqual(122);
  });

  it('reveals at ~88% of the swell — after the box, never before', () => {
    expect(N.TIMING.revealAt).toBeCloseTo(0.88, 5);
    const d = N.revealDelayMs();
    expect(d).toBe(Math.round(N.TIMING.swellMs * 0.88));
    expect(d).toBeLessThan(N.TIMING.swellMs);
  });

  it('the glass hold outlasts the ladder transition the return actually runs on', () => {
    // Going out the box is on the `is-notify` rung (0.42s). Coming back the
    // class has already swapped to `is-bar`, so `.surface { width .30s }` in
    // surface-morph.css governs — the hold must clear THAT, not the swell.
    const morph = readFileSync(path.join(DESKTOP, 'css', 'surface-morph.css'), 'utf8');
    const surfaceRule = morph.slice(morph.indexOf('.surface {'));
    const secs = surfaceRule.slice(0, surfaceRule.indexOf('}')).match(/width\s+(\d*\.?\d+)s/);
    expect(secs).toBeTruthy();
    expect(N.TIMING.settleMs).toBeGreaterThan(Math.round(parseFloat(secs[1]) * 1000));
  });

  it('canReveal is a real containment check on BOTH axes', () => {
    expect(N.canReveal({ w: 200, h: 60 }, { w: 200, h: 60 })).toBe(true);
    expect(N.canReveal({ w: 199, h: 60 }, { w: 200, h: 60 })).toBe(false);
    expect(N.canReveal({ w: 200, h: 59 }, { w: 200, h: 60 })).toBe(false);
  });

  it('plan(): the text fades OUT before the box narrows, and in after it grows', () => {
    const p = N.plan(N.normalize({ tier: 'informational', title: 'x' }));
    expect(p.revealDelayMs).toBeGreaterThan(0);
    expect(p.revealDelayMs).toBeLessThan(p.swellMs);
    // The close is a LEAD, not an overlap: fadeOut runs first, then the settle.
    expect(p.close.fadeOutMs).toBeGreaterThan(0);
    expect(p.close.fadeOutMs).toBeLessThan(p.close.settleMs);
  });

  it('a SWAP fades the outgoing text out FIRST, then reveals', () => {
    const item = N.normalize({ tier: 'informational', title: 'x' });
    // Same-size box: nothing to wait for beyond the text cross-fade.
    const same = N.plan(item, { swap: true });
    expect(same.swellMs).toBe(0);
    expect(same.fadeOutFirstMs).toBe(N.TIMING.fadeOutMs);
    expect(same.revealDelayMs).toBe(N.TIMING.fadeOutMs + N.TIMING.swapMs);

    // A swap into a WIDER box is a swell like any other, and the reveal has to
    // wait like one — revealing at `swapMs` there would drop the text into a
    // box roughly 3% of the way to holding it.
    const moved = N.plan(item, { swap: true, boxMoved: true });
    expect(moved.swellMs).toBe(N.TIMING.swellMs);
    expect(moved.revealDelayMs).toBe(N.TIMING.fadeOutMs + N.revealDelayMs());
    expect(moved.revealDelayMs).toBeGreaterThan(same.revealDelayMs);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 4. THE DRIVER — ordering facts no pure function can express
// ════════════════════════════════════════════════════════════════════════════

function fixture() {
  document.body.className = '';
  document.body.innerHTML = `
    <div class="collapsed-view" id="collapsedView">
      <div class="pill-wrap">
        <div class="pill surface is-bar collapsed" id="pill">
          <div class="region" id="regionIdle"></div>
          <div class="region" id="regionBusy"></div>
          <div class="region qn-region" id="regionNotify">
            <div class="qn-card" id="qnCard">
              <span class="qn-dot" id="qnTile"></span>
              <span class="qn-text"><span class="qn-title" id="qnTitle"></span><span class="qn-sub" id="qnSub"></span></span>
              <span class="qn-acts" id="qnActs"></span>
              <i class="qn-bar" id="qnBar"></i>
            </div>
          </div>
          <div class="qn-amb" id="qnAmbient"><i class="qn-sweep"></i></div>
          <div class="qn-res" id="qnResidual"></div>
          <div class="strip layer" id="strip"><div class="qn-rail" id="qnRail"></div></div>
        </div>
      </div>
    </div>`;

  const calls = { setState: [], busyWidth: [], interactive: [], action: [], trace: [], deliver: null };
  window.QMSurface = {
    state: 'bar',
    turnActive: false,
    setState(next, opts) { this.state = next; calls.setState.push([next, opts || null]); },
    reportSize() { calls.setState.push(['<report>', null]); },
    onState() {},
  };
  window.floatAPI = {
    setBusyWidth: (w) => calls.busyWidth.push(w),
    setInteractive: (v) => calls.interactive.push(v),
    reportRung: () => {},
    notifyAction: (id, a) => calls.action.push([id, a]),
    // THE WIRING ITSELF. Every main-process notification arrives through this
    // one subscription, and until now no test exercised it — `driver.push` was
    // always called directly, so "the driver works" and "the driver is
    // CONNECTED" were never separated.
    onPillNotify: (cb) => { calls.deliver = cb; },
    notifyTrace: (d) => calls.trace.push(d),
  };
  const driver = N.installPillDriver(document, window);
  return { driver, calls, surface: document.getElementById('pill'), card: document.getElementById('qnCard') };
}

// jsdom only. `desktop/vite.config.js` sets `environment: 'jsdom'`, which is how
// CI runs these; a bare `--environment node` pass skips the block rather than
// failing, and part 5 keeps the same ordering facts under source assertion so
// nothing here is the ONLY thing guarding them.
const HAS_DOM = typeof document !== 'undefined';

describe.skipIf(!HAS_DOM)('driver', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); delete window.QMSurface; delete window.floatAPI; delete window.QMNotify; });

  it('measures the card BEFORE the shell grows, with the region force-shown', () => {
    const { driver, surface, card } = fixture();
    const region = document.getElementById('regionNotify');
    const seen = [];
    card.getBoundingClientRect = () => {
      seen.push({ width: surface.style.width, measuring: region.classList.contains('qn-measure') });
      return { width: 260, height: 30, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0 };
    };
    driver.push({ tier: 'informational', title: 'a sentence worth reading' });

    expect(seen.length).toBeGreaterThan(0);
    // THE BUG THIS PINS: an absolutely-positioned box shrink-to-fits against
    // its containing block. Measured after the shell grows, the number is the
    // shell's; measured while the shell is still the resting bar and the card
    // is not `width:max-content`, it is 46. So it must be measured here —
    // before any inline width exists — and with the region actually displayed.
    expect(seen[0].width).toBe('');
    expect(seen[0].measuring).toBe(true);
    // …and the measurement is what sized the shell.
    expect(parseInt(surface.style.width, 10)).toBe(260);
    expect(region.classList.contains('qn-measure')).toBe(false);
  });

  it('does not reveal the text until the box can contain it', () => {
    const { driver, surface, card } = fixture();
    driver.push({ tier: 'informational', title: 'hello there' });
    // The box is on its way; the text is not shown yet.
    expect(surface.style.width).not.toBe('');
    expect(card.classList.contains('in')).toBe(false);

    vi.advanceTimersByTime(N.revealDelayMs() - 1);
    expect(card.classList.contains('in')).toBe(false);
    vi.advanceTimersByTime(2);
    expect(card.classList.contains('in')).toBe(true);
  });

  it('fades the text OUT before the box narrows, then moves box and glass together', () => {
    const { driver, calls, surface, card } = fixture();
    driver.push({ tier: 'informational', title: 'hello' });
    vi.advanceTimersByTime(N.revealDelayMs() + 10);
    expect(card.classList.contains('in')).toBe(true);

    calls.setState.length = 0;
    // Advance to just PAST the hold's deadline — not past the close's fade-out
    // as well, because the whole point is that the two are separate phases.
    vi.advanceTimersByTime(N.TIERS.informational.holdMs - N.revealDelayMs() - 10 + 5);
    // Text gone, box still wide.
    expect(card.classList.contains('in')).toBe(false);
    expect(surface.style.width).not.toBe('');
    expect(calls.setState).toHaveLength(0);

    vi.advanceTimersByTime(N.TIMING.fadeOutMs + 5);
    expect(surface.style.width).toBe('');
    // ONE CLOCK, BOTH HALVES. This used to defer the rung report by `settleMs`
    // so the larger capsule outlived the box — necessary when the mask SNAPPED.
    // The mask eases now, so a deferred report only parked the glass at full
    // width for 520ms and then took another 500 to come home, landing ~400ms
    // after the box and getting clamped mid-flight when the window restored its
    // resting width underneath it. Reported immediately with the ladder's own
    // duration, the two leave together and land together.
    const [next, opts] = calls.setState[0];
    expect(next).toBe('bar');
    expect(opts.holdGlass, 'the hold is gone, not merely shortened').toBeUndefined();
    expect(opts.glassMs).toBe(N.TIMING.ladderMs);
  });

  it('swaps text WITHOUT collapsing the box back to the pill', () => {
    const { driver, calls, surface, card } = fixture();
    driver.push({ tier: 'informational', title: 'first message' });
    vi.advanceTimersByTime(N.revealDelayMs() + 10);
    driver.push({ tier: 'informational', title: 'second message' });

    const widths = [];
    calls.setState.length = 0;
    // Run through the first item's hold and into the swap.
    for (let i = 0; i < 40; i++) {
      vi.advanceTimersByTime(80);
      widths.push(surface.style.width);
    }
    // The box never went back to the pill/bar: no inline width was ever
    // cleared, and the engine was never asked for a collapsed rung.
    expect(widths).not.toContain('');
    expect(calls.setState.map((c) => c[0])).not.toContain('bar');
    expect(document.getElementById('qnTitle').textContent).toBe('second message');
    expect(card.classList.contains('in')).toBe(true);
  });

  it('fades the OUTGOING text out before repainting on a swap', () => {
    const { driver, card } = fixture();
    driver.push({ tier: 'informational', title: 'first' });
    vi.advanceTimersByTime(N.revealDelayMs() + 10);
    driver.push({ tier: 'informational', title: 'second' });
    vi.advanceTimersByTime(N.TIERS.informational.holdMs - N.revealDelayMs() - 10 + 5);
    // Mid-fade: the text is hidden and STILL the outgoing one. Repainting
    // first would fade out the message that just arrived.
    expect(card.classList.contains('in')).toBe(false);
    expect(document.getElementById('qnTitle').textContent).toBe('first');
    vi.advanceTimersByTime(N.TIMING.fadeOutMs + 5);
    expect(document.getElementById('qnTitle').textContent).toBe('second');
  });

  it('AMBIENT never touches the shell — it tints and sweeps', () => {
    const { driver, calls, surface } = fixture();
    driver.push({ tier: 'ambient', title: 'Learned "kubectl"', tone: 'info' });
    const amb = document.getElementById('qnAmbient');
    expect(amb.classList.contains('on')).toBe(true);
    expect(amb.className).toContain('tone-info');
    expect(surface.style.width).toBe('');
    expect(calls.setState).toHaveLength(0);
    expect(calls.busyWidth).toHaveLength(0);

    vi.advanceTimersByTime(N.TIMING.ambientMs + 5);
    expect(amb.classList.contains('on')).toBe(false);
  });

  it('asks the WINDOW for room before reporting the rung', () => {
    const { driver, calls, card } = fixture();
    card.getBoundingClientRect = () => ({ width: 420, height: 30, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0 });
    driver.push({ tier: 'failure', title: 'x' });
    expect(calls.busyWidth[0]).toBe(N.windowWidthFor(420));
    // …and the rung swap happened after it (same synchronous run, ordered).
    expect(calls.setState[0][0]).toBe('notify');
  });

  it('holds the click-through latch only while a button is on screen', () => {
    const { driver } = fixture();
    driver.push({ tier: 'informational', title: 'no buttons' });
    expect(driver.holdsInteractive()).toBe(false);
    driver.dismiss();
    driver.push({ tier: 'actionable', title: 'Undo?', actions: [{ id: 'undo', label: 'Undo' }] });
    expect(driver.holdsInteractive()).toBe(true);
  });

  it('runs a renderer-local action handler AND tells main', () => {
    const { driver, calls } = fixture();
    const hit = [];
    driver.push({
      tier: 'actionable', title: 'Added "foo"',
      actions: [{ id: 'undo', label: 'Undo' }],
      onAction: (id) => hit.push(id),
    });
    vi.advanceTimersByTime(N.revealDelayMs() + 10);
    document.querySelector('#qnActs .qn-btn').click();
    expect(hit).toEqual(['undo']);
    expect(calls.action[0][1]).toBe('undo');
  });

  it('renders into the STRIP when the strip is already expanded', () => {
    const { driver, calls, surface } = fixture();
    document.body.classList.add('qm-expanded');
    const r = driver.push({ tier: 'failure', title: 'Could not save the note' });
    expect(r.route).toBe('rail');
    const rows = document.querySelectorAll('#qnRail .qn-row');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('Could not save the note');
    // …and the pill is untouched: surface-state.js refuses every collapsed rung
    // under qm-expanded, so trying to grow the pill here would be a silent drop.
    expect(surface.style.width).toBe('');
    expect(calls.setState).toHaveLength(0);
  });

  it('waits for a running turn instead of stealing the busy narration', () => {
    const { driver, calls, surface } = fixture();
    window.QMSurface.state = 'busy';
    window.QMSurface.turnActive = true;
    driver.push({ tier: 'failure', title: 'Quota exhausted' });
    expect(surface.style.width).toBe('');
    expect(calls.setState).toHaveLength(0);

    window.QMSurface.state = 'bar';
    window.QMSurface.turnActive = false;
    driver.onSurfaceState('bar');
    expect(surface.style.width).not.toBe('');
  });

  it('tints the object for a FAILURE, and takes the tint away with it', () => {
    const { driver } = fixture();
    const res = document.getElementById('qnResidual');
    driver.push({ tier: 'failure', title: 'Recording failed' });
    expect(res.classList.contains('on'), 'on while the failure is up').toBe(true);
    vi.advanceTimersByTime(N.TIERS.failure.holdMs + N.TIMING.fadeOutMs + 50);
    // The pill's resting state is the app saying nothing. A red sliver left on
    // it is the app saying something with no way to read it.
    expect(res.classList.contains('on'), 'and gone once it returns').toBe(false);
  });

  it('stands down when the user takes the pill for something of their own', () => {
    const { driver } = fixture();
    driver.push({ tier: 'informational', title: 'hello' });
    expect(driver.owns()).toBe(true);
    driver.onSurfaceState('dictation');       // user pressed the mic
    expect(driver.owns()).toBe(false);
    expect(document.getElementById('regionNotify').classList.contains('visible')).toBe(false);
  });

  // The user's screenshot: the dictation hotkey mashed, "Nothing heard" drawn
  // over the listening pill. The first notice was stood down; the next one
  // (same key) was upserted into the hidden item and painted back in.
  it('a repeat of a stood-down notice is not drawn over the user\'s rung', () => {
    const { driver, calls, card } = fixture();
    const nothingHeard = { tier: 'failure', icon: 'micOff', key: 'mic-error', title: 'Nothing heard', sub: 'No speech detected' };
    driver.push(nothingHeard);
    vi.advanceTimersByTime(N.revealDelayMs() + 10);
    expect(card.classList.contains('in')).toBe(true);

    window.QMSurface.state = 'dictation';     // the hotkey again
    driver.onSurfaceState('dictation');
    calls.setState.length = 0;

    driver.push(nothingHeard);                // the previous recording's notice
    vi.advanceTimersByTime(N.revealDelayMs() + 10);
    expect(card.classList.contains('in'), 'drawn over the listening pill').toBe(false);
    expect(document.getElementById('regionNotify').classList.contains('visible')).toBe(false);

    vi.advanceTimersByTime(N.TIERS.failure.holdMs + N.TIMING.fadeOutMs + 100);
    expect(calls.setState.map(([s]) => s), 'nothing put the bar back mid-dictation').not.toContain('bar');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 5. WIRING — source-shape assertions
// ════════════════════════════════════════════════════════════════════════════

describe('wiring', () => {
  it('surface-state.js carries the notify rung and leaves its measured box alone', () => {
    const src = read('surface-state.js');
    expect(src).toMatch(/notify:\s*'is-notify'/);
    expect(src).toMatch(/case 'notify':\s*return 'notify'/);
    expect(src).toMatch(/notify:\s*_el\('regionNotify'\)/);
    // The inline-size exception. Without it the state swap clears the width the
    // toast was measured into and the box shrink-to-fits against a 46px bar.
    expect(src).toMatch(/else if \(next === 'notify'\)/);
  });

  it('surface-state.js can DEFER the rung report so the glass leads on the way back', () => {
    const src = read('surface-state.js');
    expect(src).toMatch(/holdGlass/);
    expect(src).toMatch(/function reportSize\(\)/);
    // A newer rung must cancel a pending deferred report, or the glass is
    // shaped for a rung that has already left the screen.
    expect(src).toMatch(/if \(holdTimer\) \{ clearTimeout\(holdTimer\); holdTimer = null; \}/);
    expect(src).toMatch(/onState/);
  });

  it('the CSS swell duration matches TIMING.swellMs (the reveal is timed off it)', () => {
    const css = read('css/collapsed-pill.css');
    const rule = css.slice(css.indexOf('.pill.is-notify {')).slice(0, 800);
    // DERIVED, not restated. The whole point of this pin is that the two
    // numbers agree; writing the literal here a second time means a change to
    // one of them fails the test even when the other was changed with it, and
    // the fix is to edit the test — which is how a pin becomes a formality.
    const m = rule.match(/width\s+(\d*\.?\d+)s/);
    expect(m, 'no width transition on .pill.is-notify').toBeTruthy();
    expect(Math.round(parseFloat(m[1]) * 1000)).toBe(N.TIMING.swellMs);
    // …and the number itself is Mercury's, at the artifact's 62% amplitude.
    // A toast is the same character as the panel open doing a smaller thing.
    expect(N.TIMING.swellMs).toBe(Math.round(620 * 0.62));
    // (0,2,0) so it cannot be won by `.pill` or by surface-morph.css's
    // `.surface`, whose .40s/.50s would silently desync the reveal.
    expect(css).toMatch(/\.pill\.is-notify \{/);
  });

  it('the card is width:max-content — the shrink-to-fit bug, in CSS', () => {
    const css = read('css/collapsed-pill.css');
    const block = css.slice(css.indexOf('.qn-card {'), css.indexOf('.qn-card.in'));
    expect(block).toMatch(/width:\s*max-content/);
    expect(block).toMatch(/opacity:\s*0/);            // hidden until revealed
    // The measure escape hatch has to outrank
    // `.pill.collapsed .region.visible { display:none !important }`.
    expect(css).toMatch(/#regionNotify\.qn-measure/);
  });

  it('the pill keeps opaque chrome without native glass, and a twin with it', () => {
    const css = read('css/collapsed-pill.css');
    expect(css).toMatch(/\.pill\.is-notify \{[^}]*background:\s*#0a0a0b/);
    expect(css).toMatch(/body\.qm-glass:not\(\.qm-expanded\):not\(\.qm-morphing\) \.surface\.is-notify \{/);
  });

  it('collapsed-pill.css braces balance', () => {
    const css = read('css/collapsed-pill.css');
    const open = (css.match(/\{/g) || []).length;
    const close = (css.match(/\}/g) || []).length;
    expect(open).toBe(close);
  });

  it('mini-strip.html hosts the rung, the ambient layers and the strip rail', () => {
    const html = read('mini-strip.html');
    for (const id of ['regionNotify', 'qnCard', 'qnTitle', 'qnActs', 'qnBar', 'qnAmbient', 'qnResidual', 'qnRail']) {
      expect(html).toContain(`id="${id}"`);
    }
    // The notifier subscribes to QMSurface.onState, so the engine must exist
    // first; floating-btn.js reads window.QMNotify, so it comes last.
    const iSurface = html.indexOf('src="surface-state.js"');
    const iNotify = html.indexOf('src="lib/pillNotify.js"');
    const iFloat = html.indexOf('src="floating-btn.js"');
    expect(iSurface).toBeGreaterThan(-1);
    expect(iNotify).toBeGreaterThan(iSurface);
    expect(iFloat).toBeGreaterThan(iNotify);
  });

  it('floating-btn.js asks EVERY latch holder before restoring click-through', () => {
    const src = read('floating-btn.js');
    expect(src).toMatch(/function _pillNeedsMouse\(\)/);
    expect(src).toMatch(/QMNotify\?\.holdsInteractive\(\)/);
    // The three release points all go through it — a raw `!_dictToastActive`
    // check left an ACTIONABLE toast's buttons click-through.
    expect(src).not.toMatch(/!_dictToastActive && !_mpInteractiveHeld/);
    expect((src.match(/_pillNeedsMouse\(\)/g) || []).length).toBeGreaterThanOrEqual(4);
    // Hover pauses the timer; it must not yank the rung out from under a toast.
    expect(src).toMatch(/_notifyOwnsSurface\(\)/);
    expect(src).toMatch(/window\._qm_repaintPillRegion/);
  });

  it('preload exposes exactly one notify channel in each direction', () => {
    const src = read('preload-strip.js');
    expect(src).toMatch(/onPillNotify:.*ipcRenderer\.on\("pill-notify"/);
    expect(src).toMatch(/notifyAction:.*ipcRenderer\.send\("pill-notify-action"/);
  });

  it('the rung has exactly ONE reporter', () => {
    const src = read('ipc/pill.js');
    // `pill-busy-width` used to mirror its argument into `state.pillRung.w`,
    // because paintBusyWidth changed the box without reporting. Two writers of
    // one fact, and they disagreed by construction — the value on that channel
    // is the WINDOW width (`windowWidthFor(want)`), deliberately larger than
    // the pill, so the glass capsule was traced wider than the box it belonged
    // to. surface-state reports now, and this handler only resizes a window.
    expect(src.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')).not.toMatch(/state\.pillRung = \{ \.\.\.r, w:/);
    const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
    const fn = ss.slice(ss.indexOf('function paintBusyWidth'), ss.indexOf('/** Re-render the current phase'));
    // A resize IS a rung change: without this the glass keeps the width the box
    // had when the rung was ENTERED, which for busy/processing is before the
    // label was painted — the pill paints its glyph outside its own acrylic.
    // The reporter is the LIVE TRACKER now (frame-by-frame samples).
    expect(fn).toMatch(/_trackBoxToGlass\(\)/);
    // …on change only, or a report fires per phase tick.
    expect(fn).toMatch(/if \(w === _lastPainted\) return;/);
    expect(src).toMatch(/ipcMain\.on\("pill-notify-action"/);
    expect(src).toMatch(/module\.exports = \{[^}]*notify/);
  });

  it('pillNotify never reaches for the backdrop addon (that door is lib/backdrop.js)', () => {
    expect(read('lib/pillNotify.js')).not.toMatch(/qm-backdrop/);
  });

  // The two orderings the whole design rests on, pinned WITHOUT a DOM so they
  // are covered even on a run that skips the driver block above.
  it('the driver measures before it grows', () => {
    const src = read('lib/pillNotify.js');
    const fn = src.slice(src.indexOf('function sizeShell'), src.indexOf('function reveal(item'));
    // Measure first: an absolutely-positioned card measured after the shell has
    // grown reports the SHELL's width, not its text's.
    expect(fn.indexOf('measureCard(')).toBeLessThan(fn.indexOf('surface.style.width ='));
    expect(fn.indexOf('measureCard(')).toBeGreaterThan(-1);
    // The WINDOW is asked for room before the rung is reported, or the glass
    // capsule is clamped to `windowWidth - 8` of the OLD window.
    expect(fn.indexOf('setBusyWidth')).toBeLessThan(fn.indexOf("setState('notify'"));
  });

  it('the driver hides the text before it narrows the box, and eases the glass with it', () => {
    const src = read('lib/pillNotify.js');
    const fn = src.slice(src.indexOf('function closeToast'), src.indexOf('function _armTick'));
    expect(fn.indexOf("card.classList.remove('in')")).toBeLessThan(fn.indexOf("surface.style.width = ''"));
    expect(fn.indexOf("surface.style.width = ''")).toBeLessThan(fn.indexOf('glassMs'));
    expect(fn).toMatch(/glassMs: TIMING\.ladderMs/);
    expect(fn, 'no hold survives anywhere in the close').not.toMatch(/holdGlass/);
  });
});

// ── meeting detection comes out of the PILL ──────────────────────────────────
//
// It used to open a standalone always-on-top BrowserWindow (ipc/meetingToast.js).
// Its stated reason for existing was z-order — "a DOM toast inside the overlay
// can't escape that window's z-order and gets occluded" — which was true of the
// main overlay and NOT of the pill: the pill is its own always-on-top overlay at
// 'screen-saver' level, re-asserted every ~3s by _forceWinOverlayVisible so
// borderless-fullscreen apps (Zoom, Teams) cannot bury it.
//
// Moving it here buys the queue, the hover hold, dedupe, and real native glass —
// the separate window could never have the backdrop, since backdrop.attach has
// exactly one call site and it is the strip.
describe('the detected-meeting prompt is a pill notification, not a window', () => {
  const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const read = (...p) => readFileSync(path.join(DESKTOP, ...p), 'utf8');
  const MEETING = read('ipc', 'meeting.js');

  it('the old toast module, window, markup and packaging entries are all gone', () => {
    for (const f of ['ipc/meetingToast.js', 'meeting-toast.html', 'preload-meeting-toast.js']) {
      expect(existsSync(path.join(DESKTOP, f)), `${f} still exists`).toBe(false);
    }
    // The window slot, the topmost re-assert list, and main.js's registration.
    expect(read('lib', 'appState.js')).not.toContain('meetingToastWindow');
    expect(read('lib', 'windowManager.js')).not.toContain('meetingToastWindow');
    expect(read('main.js')).not.toContain('ipcMeetingToast');
    // Dead markup + its orphaned CSS went too — nothing in src/ ever bound it.
    expect(read('overlay.html')).not.toContain('id="meetingToastRecord"');
    expect(read('css', 'overlay', '12-toast.css')).not.toContain('.mtoast-btn');
    const pkg = JSON.parse(read('package.json'));
    expect(JSON.stringify(pkg)).not.toContain('meeting-toast');
  });

  it('pushes an ACTIONABLE card with Record + an explicit Not now', () => {
    const site = MEETING.slice(MEETING.indexOf("require('./pill').notify("));
    expect(site).toMatch(/tier:\s*'actionable'/);
    // Exactly two, because normalize() slices to 2 — a third would vanish.
    expect(site).toMatch(/id:\s*'record'.*primary:\s*true/s);
    expect(site).toMatch(/id:\s*'dismiss'/);
    // Deduped per app: a re-detect replaces the card rather than stacking.
    expect(site).toMatch(/key:\s*`meeting-detect:\$\{app\}`/);
  });

  it('bounds the wait, because the pill is a SHARED surface', () => {
    // The actionable tier waits forever by default (holdMs:null, waits:true).
    // That was fine for a window of its own; on the pill an ignored prompt would
    // wedge every later notification behind it in the queue.
    const site = MEETING.slice(MEETING.indexOf("require('./pill').notify("));
    expect(site).toMatch(/expiresIn:\s*\d+/);
  });

  it('suppresses the app on an EXPLICIT dismiss only, never on a timeout', () => {
    const site = MEETING.slice(MEETING.indexOf("require('./pill').notify("));
    const handler = site.slice(site.indexOf('(action) =>'));
    expect(handler).toMatch(/action === 'dismiss'[\s\S]{0,400}suppressApp\(app\)/);
    // Suppressing on expiry would silently stop prompting for two minutes
    // because the user happened to be mid-sentence.
    expect(handler).not.toMatch(/expire[\s\S]{0,80}suppressApp/);
  });

  it('un-latches when there is nowhere to show it', () => {
    // notify() returns null with no pill window. Leaving _notifiedApp set would
    // treat the meeting as already prompted and never retry.
    const site = MEETING.slice(MEETING.indexOf("require('./pill').notify("));
    expect(site).toMatch(/if \(!shown\) _notifiedApp = null;/);
  });

  it("keeps the Record destination the toast's button had", () => {
    // pill action -> 'meeting:toast-record' -> preload onMeetingToastRecord ->
    // the overlay's _qm_startMeetingRecording. Only the producer changed.
    expect(MEETING).toContain("state.sendToWindow(state.mainWindow, 'meeting:toast-record')");
    expect(read('preload.js')).toContain("onMeetingToastRecord");
    expect(read('src', 'overlay', 'notifications.js')).toMatch(/onMeetingToastRecord\?\.\(/);
  });
});

// ── the rung report must CONVERGE, not merely be attempted ───────────────────
//
// THE BUG THIS PINS: two pills, one inside the other — a 134x48 glass capsule
// around a 46x7 CSS bar.
//
// main shapes the composition glass from the LAST rung it heard about
// (windowManager `_collapsedGlassShape`). So one dropped report does not
// degrade, it STICKS: the glass keeps the previous rung's size indefinitely
// while the CSS renders the new one. A single attempt had several ways to be
// lost — chiefly a superseded hold, which used to `return` instead of reporting.
describe('surface-state always reconverges main on the live rung', () => {
  const SS = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)),
    '..', '..', '..', 'surface-state.js'), 'utf8');

  it('a superseded hold reports anyway — reportSize sends `cur`, never `next`', () => {
    const hold = SS.slice(SS.indexOf('if (hold > 0)'), SS.indexOf('} else {', SS.indexOf('if (hold > 0)')))
      // Strip comments: the comment there NAMES the removed guard, to say why it
      // is gone. Asserting against prose is how this test class keeps failing.
      .replace(/\/\/[^\n]*/g, '');
    // The guard that dropped the correction.
    expect(hold).not.toMatch(/if \(cur !== next\) return/);
    expect(hold).toMatch(/reportSize\(\)/);
    // …and the reason it is safe: reportSize measures live state.
    const report = SS.slice(SS.indexOf('function reportSize()'));
    expect(report.slice(0, report.indexOf('\n  }'))).toMatch(/reportRung\?\.\(cur,/);
  });

  it('a trailing report always runs, after any hold', () => {
    const set = SS.slice(SS.indexOf('function setState('));
    expect(set).toMatch(/convergeTimer = setTimeout\(/);
    // AFTER the hold, or it would defeat the shrink protection the hold exists
    // for — the glass must stay larger than the content while the box narrows.
    expect(set).toMatch(/Math\.max\(hold, LADDER_MS\)/);
    // Replaced by the next transition rather than stacking one timer per rung.
    expect(set).toMatch(/if \(convergeTimer\) \{ clearTimeout\(convergeTimer\)/);
  });

  it('waits out the ladder so it measures a SETTLED box', () => {
    // The longest box transition on the collapsed ladder is the notify rung's
    // own (.pill.is-notify, 0.384s; `.surface` itself is .30s); reporting
    // mid-ease would shape the glass to an intermediate width and stick there.
    const m = SS.match(/const LADDER_MS = (\d+)/);
    expect(m).toBeTruthy();
    const longest = Math.max(N.TIMING.swellMs, N.TIMING.ladderMs);
    expect(Number(m[1])).toBeGreaterThanOrEqual(longest);
  });
});

// ── the artifact's tier design, pinned ───────────────────────────────────────
//
// WHY THIS BLOCK EXISTS. The toast was built to the right BEHAVIOUR — measured
// sizing, a real queue, the reveal contract — and to a look that had drifted
// from the reference it was specified against ("Nineteen Ways To Open"): a
// bordered 26px icon tile, a stacked title-over-subtitle card, a translucent
// primary button, and a palette invented on the way. Behaviour tests cannot
// catch that; every one of them passed the whole time.
//
// So each assertion below names a number from the reference rather than
// describing the look. They are not style opinions — they are the difference
// between "the pill grew and spoke" and "a notification card appeared".
describe('the toast is the artifact’s toast', () => {
  const CSS = read('css/collapsed-pill.css');

  it('is a 46px capsule, not a card sized by its padding', () => {
    // `.toast{height:46px}` in the reference — and 46 is the HOVERED PILL's own
    // height, which is the point: the toast is the pill grown sideways. Any
    // vertical padding in BOX puts the shell somewhere near 46 instead of on
    // it, and `999px` then renders a 33px radius rather than a capsule's 23.
    expect(N.BOX.padY).toBe(0);
    expect(N.BOX.minH).toBe(46);
    expect(N.shellBox({ w: 300, h: 46 }).h).toBe(46);
    const card = CSS.slice(CSS.indexOf('.qn-card {'), CSS.indexOf('.qn-card.in'));
    expect(card).toMatch(/height:\s*46px/);
    expect(card).toMatch(/padding:\s*0 15px/);
  });

  it('carries a 7px tier dot — no icon tile', () => {
    // The tile was a second object inside the first. The reference's toast has
    // no glyph at all: a bloomed dot, and the glass edge carries the rest.
    expect(CSS).toMatch(/\.qn-dot \{/);
    expect(CSS).not.toMatch(/\.qn-tile \{/);
    expect(read('mini-strip.html')).toMatch(/class="qn-dot" id="qnTile"/);
    const dot = CSS.slice(CSS.indexOf('.qn-dot {'), CSS.indexOf('}', CSS.indexOf('.qn-dot {')));
    expect(dot).toMatch(/width:\s*7px/);
    expect(dot).toMatch(/box-shadow:\s*0 0 10px currentColor/);
    // …and the icon vocabulary survives for the RAIL, which is a list and does
    // need per-row identity.
    expect(read('lib/pillNotify.js')).toMatch(/ICON_FOR_TIER/);
  });

  it('is one line: the sub follows the title, it does not stack under it', () => {
    const text = CSS.slice(CSS.indexOf('.qn-text {'), CSS.indexOf('.qn-title {'));
    expect(text).toMatch(/display:\s*flex/);
    expect(text).not.toMatch(/flex-direction:\s*column/);
    // Stacking is the WRAP case only — a long sentence that had to break.
    expect(CSS).toMatch(/\.qn-card\.qn-wrap \.qn-text \{[^}]*flex-direction:\s*column/);
    // The estimate has to agree, or an unmeasured card with a sub under-shoots
    // by exactly the sub's width and the sentence is clipped.
    const withSub = N.estimateCardWidth({ title: 'aaaaaaaaaa', sub: 'bbbbbbbbbb' });
    const titleOnly = N.estimateCardWidth({ title: 'aaaaaaaaaa' });
    expect(withSub).toBeGreaterThan(titleOnly);
  });

  it('is 13px/500 with the one word that matters at 640', () => {
    const title = CSS.slice(CSS.indexOf('.qn-title {'), CSS.indexOf('.qn-sub {'));
    expect(title).toMatch(/font-size:\s*13px/);
    expect(title).toMatch(/font-weight:\s*500/);
    expect(CSS).toMatch(/\.qn-title b \{[^}]*font-weight:\s*640/);
  });

  it('bolds `em` WITHOUT ever building markup from it', () => {
    // `em` is routinely a dictated word, a filename, or the name of whatever app
    // you are in. It is matched as a substring and painted as text nodes; there
    // is no point in the pipeline where a title becomes HTML.
    const src = read('lib/pillNotify.js');
    const fn = src.slice(src.indexOf('function paintTitle'), src.indexOf('function paintCard'));
    expect(fn).toMatch(/createTextNode/);
    expect(fn).not.toMatch(/innerHTML/);
    // An `em` that is not in the title is dropped rather than half-applied.
    expect(N.normalize({ title: 'hello there', em: 'there' }).em).toBe('there');
    expect(N.normalize({ title: 'hello there', em: 'nope' }).em).toBe('');
  });

  it('the primary action is SOLID — the choice has to be obvious', () => {
    // `.tact button.y{background:var(--am);color:#1a1206}`. Two translucent
    // tints side by side are two buttons of the same weight.
    const btn = CSS.slice(CSS.indexOf('.qn-btn.primary {'), CSS.indexOf('.qn-btn.primary:hover'));
    expect(btn).toMatch(/background:\s*rgb\(var\(--qn/);
    expect(btn).not.toMatch(/rgba\(var\(--qn[^)]*\)[^)]*,\s*0\./);
  });

  it('uses the reference palette, and each tier defaults to its own colour', () => {
    // #5ee7d0 ambient · #6d9bff informational · #f5b971 actionable · #f0709a failure
    expect(CSS).toMatch(/--qn-success:\s*94,231,208/);
    expect(CSS).toMatch(/--qn-info:\s*109,155,255/);
    expect(CSS).toMatch(/--qn-amber:\s*245,185,113/);
    expect(CSS).toMatch(/--qn-failure:\s*240,112,154/);
    expect(N.TIERS.ambient.tone).toBe('success');
    expect(N.TIERS.informational.tone).toBe('info');
    expect(N.TIERS.actionable.tone).toBe('amber');
    expect(N.TIERS.failure.tone).toBe('failure');
    // Every tone a tier can default to must resolve to a colour, or the shell's
    // edge tint silently falls back to white on that tier alone.
    for (const t of N.TIER_NAMES) {
      expect(CSS).toMatch(new RegExp(`\\.qn-tone-${N.TIERS[t].tone}\\s*\\{`));
      expect(CSS).toMatch(new RegExp(`\\.tone-${N.TIERS[t].tone}\\s*\\{`));
    }
  });

  it('the tier rides on the glass edge, from one rule', () => {
    // Three hardcoded colours here is how the shell's palette drifted from the
    // card's in the first place.
    expect(CSS).toMatch(/\.pill\.is-notify\[class\*="qn-tone-"\]/);
    expect(CSS).not.toMatch(/\.pill\.is-notify\.qn-tone-failure/);
    expect(CSS).toMatch(/\.surface\.is-notify\[class\*="qn-tone-"\]/);
  });

  it('feathers ONLY inside the padding — the whole sentence reads at rest', () => {
    // THE RULE: the feather is a safety net for the ~340ms of every swell when
    // the box really is narrower than its sentence, and must never be visible
    // once the box has settled. It stays invisible by living inside the card's
    // own 15px padding, where nothing is drawn.
    const card = CSS.slice(CSS.indexOf('.qn-card {'), CSS.indexOf('.qn-card.in'));
    const ramp = card.match(/mask-image:\s*linear-gradient\(90deg,\s*transparent 0,\s*#000 (\d+)px/);
    expect(ramp, 'no feather on .qn-card').toBeTruthy();
    const padX = Number(card.match(/padding:\s*0 (\d+)px/)[1]);
    // Strictly inside, or the ramp reaches the first/last glyph and fades the
    // ends of every message however much room the box has. The same trap kills
    // a mask on `.qn-text`, whose width IS its content's.
    expect(Number(ramp[1])).toBeLessThan(padX);
    expect(card).toMatch(/-webkit-mask-image:/);
    expect(CSS.slice(CSS.indexOf('.qn-text {'), CSS.indexOf('.qn-title {'))).not.toMatch(/mask-image:/);
  });

  it('the card clips to the capsule, so the countdown ends where the pill does', () => {
    const card = CSS.slice(CSS.indexOf('.qn-card {'), CSS.indexOf('.qn-card.in'));
    expect(card).toMatch(/border-radius:\s*inherit/);
    expect(card).toMatch(/overflow:\s*hidden/);
  });

  it('the failure residual TINTS the pill — it is not a red box drawn on it', () => {
    // Caught mid-return — text faded, box still wide — a flat fill is an empty
    // red capsule with nothing in it, which reads as a toast that failed to
    // render rather than as one you missed.
    const res = CSS.slice(CSS.indexOf('.qn-res {'), CSS.indexOf('.qn-res.on'));
    expect(res).toMatch(/background:\s*transparent/);
    expect(res).toMatch(/box-shadow:\s*\n?\s*inset/);
  });

  it('wraps at the design cap, and the default cap is that same number', () => {
    // `Math.min(430, …)` — past the strip's own width a one-line toast stops
    // reading as the same object. THE DEFAULT MATTERS: `shellBox` used to spell
    // its cap out as `windowMax - windowMargin`, so an unmeasured card could be
    // sized 544 wide by a rule that only knew about the window.
    expect(N.BOX.cardMax).toBe(430);
    expect(N.contentCapWidth(N.BOX.windowMax)).toBe(430);
    expect(N.shellBox({ w: 5000, h: 46 }).w).toBe(430);
    expect(N.BOX.minW).toBe(170);
    // …and a card that wide still fits the window that gets requested for it.
    expect(N.contentCapWidth(N.windowWidthFor(430))).toBeGreaterThanOrEqual(430);
  });
});

// ── the toast asked for the right window and had it taken away ───────────────
//
// FROM THE FIELD LOG, one notification arriving 400ms after another closed:
//
//   25.104  qn3 pushed              setBusyWidth(442) → window grows to 442
//   25.118  [strip-resize] 442x130
//   25.363  qn2's close tail runs   setBusyWidth(0)   → window SHRINKS to 300
//   25.699  qn3 re-reports 426      clamped to 294, card cut off at both ends
//
// The sizing maths was right the whole time. What was wrong is that a close's
// slowest step outlives the close by ~540ms — longer than the gap between two
// notifications — and it touches the OS window.
describe('a close cannot reach past the toast that replaced it', () => {
  const SRC = read('lib/pillNotify.js');

  it('the window-restore is tracked and refuses to run under a live toast', () => {
    const body = SRC.slice(SRC.indexOf('settleTimer = setTimeout('), SRC.indexOf('}, TIMING.settleMs + 20)'));
    // `ownsSurface` is true again the moment a new toast opens, so it is the
    // whole guard: all three steps in there belong to whoever owns the surface.
    expect(body).toMatch(/if \(ownsSurface\) return;/);
    // …and it must come FIRST, or the window is already resized.
    expect(body.indexOf('if (ownsSurface) return;')).toBeLessThan(body.indexOf('setBusyWidth'));
    // Tracked, so close → open → close inside one settle cannot leave two.
    expect(SRC).toMatch(/let settleTimer = null;/);
  });

  it('opening cancels BOTH of a previous close’s pending steps', () => {
    const open = SRC.slice(SRC.indexOf('function openToast('), SRC.indexOf('function closeToast('));
    const head = open.slice(0, open.indexOf('if (!swap)'));
    // The DOM reset (fadeOutMs) and the window restore (fadeOut+settle) are both
    // slower than the gap between two notifications.
    expect(head).toMatch(/closeTimer = _clearTimer\(closeTimer\)/);
    expect(head).toMatch(/settleTimer = _clearTimer\(settleTimer\)/);
  });
});

// ── the rung report carried frame zero ───────────────────────────────────────
//
// `offsetWidth` on a transitioning box is its value AT THIS FRAME, and
// reportSize runs synchronously after the class swap — so every report was the
// OLD box under the NEW rung's name. Invisible for the declared rungs (main
// uses the ladder for those), fatal for the two it MEASURES: a 300px window
// reported under a 442px toast is a clipped card.
describe('surface-state reports the transition’s target, not its first frame', () => {
  const SS = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)),
    '..', '..', '..', 'surface-state.js'), 'utf8');
  const REPORT = SS.slice(SS.indexOf('function reportSize()'), SS.indexOf('/** Subscribe to rung changes'));

  it('prefers the inline size — which is exactly the two measured rungs', () => {
    // `busy` (paintBusyWidth) and `notify` (pillNotify's sizeShell) are the only
    // rungs that write an inline size, and the only two main measures. The
    // inline value is the transition's TARGET, written one statement before the
    // class swap by the same code that computed it.
    expect(REPORT).toMatch(/parseFloat\(/);
    expect(REPORT).toMatch(/surface\.style\.width/);
    expect(REPORT).toMatch(/surface\.style\.height/);
    // Rect FALLBACK, not replacement: every CSS-sized rung reports as before.
    expect(REPORT).toMatch(/\|\|\s*surface\.offsetWidth/);
    expect(REPORT).toMatch(/\|\|\s*surface\.offsetHeight/);
    // …and the rung's own duration rides with it, so the mask eases on the
    // same clock as the box rather than always on the ladder's.
    expect(REPORT).toMatch(/reportRung\?\.\(cur, w, h, false, rungMs, cut, mode\)/);
  });

  it('pillNotify writes that inline size BEFORE the rung swap', () => {
    // If the swap came first the report would read the previous toast's box and
    // the whole preference above buys nothing.
    const src = read('lib/pillNotify.js');
    const fn = src.slice(src.indexOf('function sizeShell'), src.indexOf('function reveal(item'));
    expect(fn.indexOf('surface.style.width =')).toBeLessThan(fn.indexOf("setState('notify'"));
    expect(fn.indexOf('surface.style.height =')).toBeLessThan(fn.indexOf("setState('notify'"));
  });
});

// ── the one number nobody was checking ───────────────────────────────────────
//
// THE BUG: a correctly-measured toast inside a window that never grew.
//
//     {"rung":"notify","reported":[426,46],"window":[300,130]}
//
// Everything in the renderer looked right — the card measured its own text, the
// shell took that size, `canReveal` passed because the SHELL can hold the CARD.
// What nobody asserted is that the WINDOW can hold the shell. offsetWidth
// reports 426 in a 300px window because the window clips paint, not layout, so
// the clipping was invisible to every check in the file.
//
// `sizeShell` asked for room exactly once, across IPC, and trusted the answer it
// never waited for. setPillBusyWidth can refuse (pillViewMode, stripMorphing),
// arrive late, or be undone from behind.
const CSS = read("css/collapsed-pill.css");
describe("the window has to actually make room", () => {
  const SRC = read('lib/pillNotify.js');
  const FN = SRC.slice(SRC.indexOf('function ensureFits()'), SRC.indexOf('function reveal(item'));

  it('compares the shell against the WINDOW, not against the card', () => {
    // `contentCapWidth(innerWidth)` is the same cap main clips the glass capsule
    // to, so renderer and main agree on what "fits" means.
    expect(FN).toMatch(/contentCapWidth\(_num\(H\.innerWidth/);
    expect(FN).toMatch(/lastShell\.w <= room/);
    expect(FN).toMatch(/setBusyWidth\(windowWidthFor\(lastShell\.w\)\)/);
  });

  it('retries, but bounded — a refusing main must not spin for the whole hold', () => {
    expect(FN).toMatch(/\+\+fitTries < \d+/);
    expect(FN).toMatch(/fitTimer = setTimeout\(ensureFits/);
    // Not a leak: cleared on close, on losing the surface, and reset on open.
    expect(SRC).toMatch(/let fitTimer = null;/);
    const close = SRC.slice(SRC.indexOf('function closeToast()'), SRC.indexOf('// ── timers'));
    expect(close).toMatch(/fitTimer = _clearTimer\(fitTimer\)/);
  });

  it('sizeShell ends by checking, and a resize re-checks', () => {
    const size = SRC.slice(SRC.indexOf('function sizeShell'), SRC.indexOf('function ensureFits()'));
    // AFTER the rung report and the region swap — the request has to be in
    // flight before there is any point asking whether it landed.
    expect(size.indexOf('ensureFits()')).toBeGreaterThan(size.indexOf("setState('notify')"));
    // The window arriving is an event; it also catches a window that SHRINKS
    // under a live toast rather than leaving it clipped.
    expect(SRC).toMatch(/addEventListener\('resize', \(\) => ensureFits\(\)\)/);
  });

  it('a too-narrow box clips its sentence — it never paints it over a button', () => {
    // `.qn-text` has min-width:0 so it CAN shrink below its content, and its
    // children are nowrap. Unclipped, the sentence draws straight over
    // `.qn-acts` (flex-shrink:0) — "Ad[Undo]rmWeav".
    const text = CSS.slice(CSS.indexOf('.qn-text {'), CSS.indexOf('.qn-title {'));
    expect(text).toMatch(/min-width:\s*0/);
    expect(text).toMatch(/overflow:\s*hidden/);
  });
});

// ── the measurement measured a collapsed card ────────────────────────────────
//
// THE BUG, and it was mine: adding `overflow: hidden` to `.qn-card` (so the
// countdown clips to the capsule) silently broke the measurement three commits
// later, in a way no behaviour test could see.
//
// `.qn-card` is a FLEX ITEM of `#regionNotify`, and at measure time that region
// is `inset: 0` of the RESTING 46px BAR. `width: max-content` sets only the flex
// BASE size — `flex-shrink: 1` then squeezes it back onto the 46px line. The
// thing that normally prevents that is the automatic minimum size: `min-width:
// auto` resolves to min-content, and min-content of a `nowrap` sentence is the
// whole sentence. Per the flexbox spec that is true ONLY while `overflow` is
// `visible`; `hidden` makes the automatic minimum 0.
//
// So the card collapsed during its own measurement and every toast came back at
// the `BOX.minW` floor — all of them the same width, text clipped, and only the
// `flex-shrink: 0` buttons surviving. Which is exactly what shipped.
describe('nothing may renegotiate the card’s width', () => {
  const CARD = read('css/collapsed-pill.css')
    .slice(read('css/collapsed-pill.css').indexOf('.qn-card {'),
           read('css/collapsed-pill.css').indexOf('.qn-card.in'));

  it('the card is flex:0 0 auto — its width is JS-owned in both directions', () => {
    // Measured at max-content, then pinned to the shell. A flex line does not
    // get a vote in either.
    expect(CARD).toMatch(/flex:\s*0 0 auto/);
    expect(CARD).toMatch(/width:\s*max-content/);
  });

  it('and if it ever clips, it MUST still be unshrinkable', () => {
    // The pairing IS the rule: `overflow` on a flex item zeroes its automatic
    // minimum size, so any clipping here is only safe alongside an explicit
    // refusal to shrink. Asserted as an implication so a future `overflow` on
    // this element cannot land without the guard that makes it survivable.
    if (/overflow:\s*(hidden|clip|auto|scroll)/.test(CARD)) {
      expect(CARD).toMatch(/flex:\s*0 0 auto|flex-shrink:\s*0/);
    }
  });

  it('the measurement really does read max-content, unbounded', () => {
    const src = read('lib/pillNotify.js');
    const fn = src.slice(src.indexOf('function measureCard'), src.indexOf('function sizeShell'));
    expect(fn).toMatch(/card\.style\.width = 'max-content'/);
    expect(fn).toMatch(/card\.style\.maxWidth = 'none'/);
    // …and the escape hatch that lets a `display:none` region be measured.
    expect(fn).toMatch(/qn-measure/);
  });
});

// ── two boxes describing one inset ───────────────────────────────────────────
//
// THE BUG, and it clipped every message this system ever showed:
//
//   `#regionNotify` carried `padding: 0 6px`. `measureCard` reads the card's
//   max-content width W and `sizeShell` makes the shell W — but the card is
//   then laid out INSIDE that region, whose content width is W - 12, where
//   `max-width: 100%` squeezes it. `.qn-text` is the only child that can shrink
//   (`min-width: 0`), so it absorbed all 12px and cut the sentence by about two
//   characters. At every window size, however much room there was:
//   "…to your dictiona", "…used to be lo", "…retrying in 30".
//
// The arithmetic could not see the box it was arithmetic ABOUT. So there is now
// one inset, and a backstop that asks the browser instead of trusting the sums.
describe('one horizontal inset, and the layout gets the last word', () => {
  const CSS2 = read('css/collapsed-pill.css');

  it('the card owns the inset; nothing between it and the shell adds any', () => {
    const at = CSS2.indexOf('.qn-region {');
    const region = CSS2.slice(at, CSS2.indexOf('}', at) + 1);
    expect(region).toMatch(/padding:\s*0\s*;/);
    // `BOX.padX` is 0 precisely because the card carries it — which is only
    // true while nothing else does.
    expect(N.BOX.padX).toBe(0);
    const card = CSS2.slice(CSS2.indexOf('.qn-card {'), CSS2.indexOf('.qn-card.in'));
    expect(card).toMatch(/padding:\s*0 15px/);
  });

  it('fitToContent measures the DEFICIT and grows by it', () => {
    const src = read('lib/pillNotify.js');
    const fn = src.slice(src.indexOf('function fitToContent()'), src.indexOf('function ensureFits()'));
    // scrollWidth - clientWidth on the clipping elements is the exact shortfall,
    // after the real layout, in the real box, with the real font.
    expect(fn).toMatch(/scrollWidth/);
    expect(fn).toMatch(/clientWidth/);
    expect(fn).toMatch(/over\(textEl\)/);
    // Capped, so an un-fittable sentence wraps at cardMax rather than growing
    // forever; and skipped once wrapping has already given it two lines.
    expect(fn).toMatch(/Math\.min\(lastShell\.w \+ short \+ \d+, capW\)/);
    expect(fn).toMatch(/qn-wrap/);
    // The new width has to reach main too, or the glass capsule stays short.
    expect(fn).toMatch(/reportSize/);
  });

  it('it runs when the card is actually laid out — not before', () => {
    const src = read('lib/pillNotify.js');
    const reveal = src.slice(src.indexOf('function reveal(item'), src.indexOf('function openToast('));
    // Inside the reveal timer, after `.in`: asking a hidden, unsized card what
    // it needs is how this went wrong in the first place.
    expect(reveal.indexOf('fitToContent()')).toBeGreaterThan(reveal.indexOf("classList.add('in')"));
  });
});

// ── the busy rung had the same bug, minus one number ─────────────────────────
//
// `setBusyWidth(want)` passed the CONTENT width in as the WINDOW width. Both
// sides then take 8px back off it — `.pill.state-busy` is capped at
// `calc(100vw - 8px)`, and `_collapsedGlassShape` caps the capsule at
// `window - 8` — so a busy pill that asked for exactly its own width rendered
// 8px narrower than it needed and lost the end of its label ("Usin",
// "Recalling what I kno"). Hidden below ~292px by the 300px resting window,
// guaranteed above it, which is why only long phase labels looked broken.
describe('the busy pill asks for a WINDOW, not for its own width', () => {
  const SRC = read('floating-btn.js');

  it('uses the notify rung’s own arithmetic rather than a second copy', () => {
    // Same question — "how much window does a pill of width W need" — so the
    // same function. Two copies of this drifting apart is precisely how the
    // toast came to be clipped by a constant for its whole existence.
    expect(SRC).toMatch(/core\.windowWidthFor\(want\)/);
    expect(SRC).toMatch(/QMNotifyCore/);
    // The margin is real: `windowWidthFor` must add room, not round-trip.
    expect(N.windowWidthFor(400)).toBeGreaterThan(400);
    expect(N.contentCapWidth(N.windowWidthFor(400))).toBeGreaterThanOrEqual(400);
    // The raw request is gone — checked against CODE, not prose. The docblock
    // names the old call to say why it went, and asserting over comments is how
    // this test class starts failing on its own explanations.
    expect(SRC.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')).not.toMatch(/setBusyWidth\(want\)/);
  });

  it('re-asks when the window does not arrive, and stops when busy ends', () => {
    expect(SRC).toMatch(/_busyFitTries < \d+/);
    expect(SRC).toMatch(/if \(cur !== S\.BUSY\) \{ _busyFitTries = 0; return; \}/);
    // Leaving busy must cancel the retry, or it asks for a wide window back a
    // beat after handing the narrow one over.
    const exit = SRC.slice(SRC.indexOf('const _wasMeasured'));
    expect(exit.slice(0, 400)).toMatch(/clearTimeout\(_busyFitTimer\)/);
  });

  it('the CSS cap that eats the 8px is still there — this is why the margin exists', () => {
    const css = read('css/collapsed-pill.css');
    expect(css).toMatch(/\.pill\.state-busy \{[^}]*max-width:\s*calc\(100vw - 8px\)/);
  });
});

// ── processing went back to a fixed 150px rung ───────────────────────────────
//
// It briefly grew to its label (a third measured rung), but by request it is
// now the SAME capsule as the active recording pill — a fixed 150px rung like
// dictation. "Polishing…" / "Transcribing…" / "Restoring…" all fit at 150px, so
// there is nothing to measure; the only label that must still grow, the "Using
// Gemini Pro…" model narration, is a BUSY label and is untouched.
describe('processing is the recording pill\'s width, fixed — not measured', () => {
  // BY REQUEST: the "Polishing…" pill is the same 132x46 capsule as the active
  // dictation pill, not a rung that grows to its label. It carries only
  // "Polishing…" / "Transcribing…" / "Restoring…", all of which fit at 132px,
  // so it left MEASURED_RUNGS and became a fixed rung like dictation/command.
  // The label that DOES grow — "Using Gemini Pro…" — is a BUSY label, untouched.
  const geo = require_(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));

  it('is NOT measured, and its fixed width matches the dictation pill', () => {
    expect(geo.isMeasuredRung('processing')).toBe(false);
    expect(geo.RUNGS.processing.w).toBe(132);
    expect(geo.RUNGS.processing.w).toBe(geo.RUNGS.dictation.w);
    // busy stays measured; only busy + notify are left.
    expect(geo.isMeasuredRung('busy')).toBe(true);
  });

  it('declares its width in CSS and takes the default inline-size clear', () => {
    // A FIXED rung owns its box through a declared width — the mirror image of a
    // measured rung, which must NOT declare one. And surface-state must CLEAR
    // the inline width for it (default branch), letting that declaration win.
    const morph = read('css/surface-morph.css');
    expect(morph).toMatch(/\.surface\.is-processing \{ width: 132px; height: 46px/);
    const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
    // Only busy keeps the leave-width branch now.
    expect(ss).toMatch(/} else if \(next === 'busy'\) \{/);
    expect(ss).not.toMatch(/next === 'busy' \|\| next === 'processing'/);
  });

  it('renders its label, at a fixed 132px width with nothing measuring it', () => {
    const src = read('floating-btn.js');
    expect(src).toMatch(/isDict \? 'Polishing…' : 'Transcribing…'/);
    expect(src).toMatch(/pillProcLbl\.textContent = opts\.label/);
    // The measure/grow function and every reference to it are gone.
    expect(src).not.toMatch(/_syncProcWidth/);
    expect(read('mini-strip.html')).toMatch(/id="pillProcLabel"/);
    const css = read('css/collapsed-pill.css');
    expect(css).toMatch(/\.pill\.state-processing \{[^}]*width:\s*132px/);
    expect(css).not.toMatch(/\.pill\.state-processing \{[^}]*width:\s*max-content/);
  });
});

// ── scrollWidth is 0 on an inline element ────────────────────────────────────
//
// THE BUG, and it made every window-side fix irrelevant: the label is
// `<span class="plabel"><span class="sh" id="pillBusyLabel">…</span></span>`
// and the id points at the INNER span, which has no `display` — so it is
// inline, and `scrollWidth`/`clientWidth` are 0 on inline non-replaced
// elements. `want` came out around 70px, `paintBusyWidth(70)` pinned the pill's
// INLINE width to 70 — which beats `width: max-content`, because an inline
// style always does — and the pill ellipsised its own label to "Usi" / "Wh"
// inside a window with room to spare.
//
// The window was never the binding constraint. Every fix aimed at it could not
// have helped, which is the lesson worth pinning here.
describe('a pill label is measured where the number actually exists', () => {
  const SRC = read('floating-btn.js');

  it('does not model the layout in arithmetic at all', () => {
    // Every version of that sum was wrong in a different way — the last read an
    // inline span's scrollWidth (0 on inline elements), the one before summed
    // glyph + gap + label + padding + slack and overshot by ~100px. The CSS
    // already sizes these rungs with `width: max-content`; `naturalWidth()`
    // clears the inline width so that answer can be read, then restores it.
    const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
    const nat = ss.slice(ss.indexOf('function naturalWidth()'), ss.indexOf('function paintBusyWidth'));
    expect(nat).toMatch(/surface\.style\.width = ''/);
    expect(nat).toMatch(/getBoundingClientRect\(\)\.width/);
    expect(nat).toMatch(/if \(pinned\) surface\.style\.width = pinned/);
    // Neither caller may go back to summing parts or reading the inner span.
    const code = SRC.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
    expect(code).not.toMatch(/pillBusyLbl\.(scroll|offset)Width/);
    expect(code).not.toMatch(/pillProcLbl\.(scroll|offset)Width/);
    expect(code).not.toMatch(/pillGlyph\.offsetWidth \+/);
  });

  it('and the box refuses to be pinned narrower than its content', () => {
    // The layout engine's own answer, as a floor under the arithmetic — so a
    // caller can be wrong low and the label still reads. This is what makes the
    // bug above impossible to reintroduce silently.
    const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
    const fn = ss.slice(ss.indexOf('function paintBusyWidth'), ss.indexOf('/** Re-render the current phase'));
    expect(fn).toMatch(/Math\.max\(Math\.round\(px\), naturalWidth\(\)\)/);
  });

  it('naturalWidth is actually ON the export — the call sites cannot fail loudly', () => {
    // THE BUG THAT MADE EVERY WIDTH SYMPTOM: floating-btn calls
    // `window.QMSurface?.naturalWidth?.()` — an optional CALL — and the
    // function was never in surface-state's export object. want came back 0,
    // _syncBusyWidth/_syncProcWidth silently returned, and the whole measured-
    // width pipeline (pin the box → report the rung → grow the window) was a
    // no-op on every phase of every turn: the box rode raw max-content, the
    // glass froze at whatever label was live at the one converge tick, and the
    // user saw a stale wide capsule beside a shorter label. So this test LOADS
    // the module and checks the live object, not the source text.
    window.QMSurface = undefined;
    require_(path.join(DESKTOP, 'surface-state.js'));
    expect(window.QMSurface, 'surface-state failed to install QMSurface').toBeTruthy();
    for (const fn of ['naturalWidth', 'paintBusyWidth', 'setState', 'reportSize', 'setTurnActive']) {
      expect(typeof window.QMSurface[fn], `QMSurface.${fn} must be a function`).toBe('function');
    }
  });
});

// ── the viewport cap must not clamp the MEASUREMENT ──────────────────────────
//
// `.pill.state-busy` / `.state-processing` are `max-width: calc(100vw - 8px)`,
// so measured inside a window that has not grown yet, a long label reports AT
// MOST `innerWidth - 8` — never its true width. The window was then asked for
// that plus the 16px margin — exactly 8px more than it currently has — so the
// busy pill converged on a long label in +8px STAIR-STEPS, one rAF + IPC + OS
// resize + resize event per step: a 420px label from the 300px resting window
// took ~15 round trips, visibly crawling while each step re-eased the box.
// naturalWidth() lifts the cap for the measurement (synchronous — nothing
// paints with the cap off) so the window is asked for the right size ONCE.
describe('naturalWidth measures the label, not the current window', () => {
  const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
  const nat = ss.slice(ss.indexOf('function naturalWidth()'), ss.indexOf('function paintBusyWidth'));

  it('lifts max-width for the measurement and restores it after', () => {
    expect(nat).toMatch(/surface\.style\.maxWidth = 'none'/);
    expect(nat).toMatch(/surface\.style\.maxWidth = pinnedMax/);
    // Order: lift → measure → restore. Restoring before the read re-clamps it.
    expect(nat.indexOf("maxWidth = 'none'")).toBeLessThan(nat.indexOf('getBoundingClientRect'));
    expect(nat.indexOf('getBoundingClientRect')).toBeLessThan(nat.indexOf('maxWidth = pinnedMax'));
  });

  it('the toast measurer lifts the same cap (one rule, both measured surfaces)', () => {
    const pn = read('lib/pillNotify.js');
    const fn = pn.slice(pn.indexOf('function measureCard'), pn.indexOf('function sizeShell'));
    expect(fn).toMatch(/card\.style\.maxWidth = 'none'/);
  });
});

// ── the glass is SLAVED to the box, frame by frame ───────────────────────────
//
// Every scheme that animated the mask SEPARATELY (same duration, same curve as
// the CSS box) drifted anyway — two animation clocks, one edge, up to ~30px
// apart mid-ease, which the luminosity veil turned into a visible "two things"
// seam (field video, three times). So the BOX is the only animator on the
// measured rungs: paintBusyWidth starts a rAF tracker that reads the box's
// real rendered width each frame and reports it LIVE; main SNAPS the mask to
// each sample. The mask is never more than one frame behind the box.
describe('paintBusyWidth slaves the glass to the box', () => {
  const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
  const fn = ss.slice(ss.indexOf('function paintBusyWidth'), ss.indexOf('/** Re-render the current phase'));

  it('starts the tracker instead of racing a second animation', () => {
    expect(fn).toMatch(/_trackBoxToGlass\(\)/);
    expect(fn).toMatch(/function _trackBoxToGlass\(\)/);
    // Live samples carry the flag main keys the snap on…
    // …a frame ahead while growing (pill-hover-smooth.test.js): the sample is
    // the box plus the step it just took, so the glass leads rather than trails.
    expect(fn).toMatch(/reportRung\?\.\(cur, w \+ dw, h \+ dh, true\)/);
    // …the tracker is bounded and pauses for the morph (mercury owns the glass
    // there, same rule as reportSize)…
    expect(fn).toMatch(/qm-morphing/);
    expect(fn).toMatch(/_trackUntil/);
    // …and settles with a true-up at the pinned TARGET.
    expect(fn).toMatch(/parseFloat\(surface\.style\.width\)/);
  });

  it('the transport carries the live flag end to end, and main snaps on it', () => {
    expect(read('preload-strip.js')).toMatch(/reportRung: \(rung, w, h, live, ms, cut, mode\) => ipcRenderer\.send\("pill-rung", \{ rung, w, h, live: !!live, ms: Number\.isFinite\(ms\) \? ms : null, cut: !!cut, mode: mode === 'command' \? 'command' : null \}\)/);
    expect(read('ipc/pill.js')).toMatch(/refreshPillGlass\(!!\(r && r\.live\)\)/);
    const wm = read('lib/windowManager.js');
    const glass = wm.slice(wm.indexOf('function _setCollapsedGlass'), wm.indexOf('const _prev = state._lastGlassShape'));
    expect(glass).toMatch(/if \(opts && opts\.snapLive\) \{/);
    expect(glass).toMatch(/backdrop\.setShape\(win, shape\)/);
    // A live snap resets the ease tracker so a later rung-change ease starts
    // from reality, and skips the per-change log (30+ samples per transition).
    expect(glass).toMatch(/state\._glassAnim = null/);
    expect(glass).toMatch(/state\._lastGlassSig =/);
  });
});

// ── The strip-expanded presentation: BUD ─────────────────────────────────────
//
// "when the pop up happens, it happens coming out of the strip. Not in the
// strip. Something that looks fluid."
//
// It used to be a card that faded in at bottom:96px, mid-panel — which reads as
// a second object arriving over the strip. It now swells out of the panel's
// bottom EDGE: a 46px sliver rises from below, widens to fit its own sentence,
// and settles just above the edge. `.strip` is overflow:hidden, so the first
// half of the travel is genuinely clipped by that edge.
//
// Dropping fully clear of the strip needs the composition backdrop to mask the
// EXPANDED panel first (the window is the panel, and macOS vibrancy paints
// across the whole window rect — a taller window renders the lane as a flat
// glass slab). Rising is the same choreography inside today's geometry.
describe('the expanded-strip notification buds from the panel edge', () => {
  const CSS = readFileSync(path.resolve(DESKTOP, 'css', 'collapsed-pill.css'), 'utf8');
  const C = CSS.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, '');
  const SRC = readFileSync(path.resolve(DESKTOP, 'lib', 'pillNotify.js'), 'utf8');
  const S = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

  it('the rail sits on the SEAM, not the window edge', () => {
    // bottom:0 put the capsule on top of the composer — the bottom edge of this
    // window is where the input lives, so "emerging from the edge" and
    // "covering the thing you type into" were the same placement.
    expect(C).toContain('bottom:var(--qn-rail-bottom,96px);');
    expect(C, 'the window edge is no longer the anchor').not.toContain('.qn-rail{position:absolute;left:0;right:0;bottom:0;');
    // Newest nearest the seam it came out of; older rows are pushed up.
    expect(C).toContain('flex-direction:column-reverse;');
  });

  it('a CLIP does the hiding — the furniture below is transparent', () => {
    // .app-context-bar and .command-section are transparent (the glass shows
    // through them), so the capsule cannot hide behind them. The rail's own
    // box is what clips the row while it is still below the seam.
    expect(C).toContain('overflow:hidden;');
    expect(C).toContain('max-height:168px;');
    // The start transform must clear that edge, or nothing is hidden.
    expect(C).toContain('transform:translateY(58px);');
  });

  it('the seam is MEASURED at dispatch, not hard-coded', () => {
    // Three things move this line independently: the composer grows as you
    // type, the context bar comes and goes, and the strip scales 80–140% from
    // Settings. A constant is wrong in all three cases — and wrong quietly,
    // because the capsule would simply start covering the input again.
    expect(S).toContain("['appContextBar','commandSection'].forEach");
    expect(S).toContain('r.height>0&&r.top<topMost');
    expect(S).toContain("railEl.style.bottom=bottom+'px';");
    // Re-measured on EVERY notification, not once at boot.
    const fn = S.slice(S.indexOf('functionrailNotify('), S.indexOf('function_retractRow'));
    expect(fn).toContain('_positionRail();');
    // No layout (hidden window, jsdom) must leave the CSS default standing
    // rather than writing a nonsense offset.
    expect(S).toContain('if(!Number.isFinite(topMost))return;');
  });

  it('the capsule starts below the edge as a bar-width sliver', () => {
    expect(C).toContain('width:46px;opacity:0;transform:translateY(58px);');
    expect(C).toContain('.qn-row.in{opacity:1;transform:translateY(0);}');
  });

  it('it wears the pill toast’s shell, not a card', () => {
    // Same 46px capsule and 7px tier dot as the pill's own toast, so the two
    // surfaces are visibly one object saying the same kind of thing.
    expect(C).toContain('height:46px;');
    expect(C).toContain('border-radius:23px;');
    expect(C).toContain('.qn-row-dot{width:7px;height:7px;');
  });

  it('the sentence waits for the box that has to contain it', () => {
    // Revealing text mid-swell shows it clipped — the rule the pill toast
    // already follows.
    expect(C).toContain('.qn-row.in.qn-row-body,.qn-row.in.qn-row-acts{opacity:1;transition-delay:190ms;}');
  });

  it('the width is MEASURED before the swell, not guessed', () => {
    // A capsule cannot be sized by its content and animated at once —
    // `width:auto` has nothing to transition from. Lay out natural, read once,
    // then pin to the sliver.
    expect(S).toContain("row.style.transition='none';");
    expect(S).toContain("row.style.width='auto';");
    expect(S).toContain('target=Math.ceil(row.getBoundingClientRect().width)||0;');
    // Force the sliver to be the frame the browser starts from, or the
    // transition is coalesced away and the capsule just appears.
    expect(S).toContain('voidrow.getBoundingClientRect().width;');
  });

  it('never grows wider than the rail', () => {
    expect(S).toContain('cap=Math.min(target,Math.round(avail));');
  });

  it('it retracts into the edge rather than fading out', () => {
    // Shrinking back keeps the capsule a thing that WENT somewhere.
    expect(S).toContain("row.style.width='46px';");
    expect(S).toContain("row.classList.remove('in');");
  });

  it('a missing layout does not strand the notification', () => {
    // getBoundingClientRect is 0 in a hidden window and in jsdom; the CSS
    // width has to be allowed to carry it.
    expect(S).toContain('catch{');
    expect(S).toContain('if(target>0){');
  });
});
// ════════════════════════════════════════════════════════════════════════════
// THE SHADE — the strip itself getting taller
// ════════════════════════════════════════════════════════════════════════════
//
// Four versions of this lived in a COMPANION WINDOW: a capsule below the strip,
// a capsule on a liquid neck, a lip glued to the strip's edge, and finally two
// squared edges overlapping by a pixel. Each fixed the last one's tell and
// exposed the next, and the last one could not be fixed at all — two windows
// means two NSVisualEffectViews, each blurring its own backdrop, so a tone step
// crossed the seam that no geometry closes. "It doesn't look like the strip
// expanding" was the correct read of a surface that genuinely was two surfaces.
//
// So the band is a child of the SURFACE and the strip window grows around it.
// These pin the parts of that which would go wrong silently.
describe('the shade — the strip itself getting taller', () => {
  const squeeze = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');
  const BUD = readFileSync(path.resolve(DESKTOP, 'ipc', 'notifyBud.js'), 'utf8');
  const B = squeeze(BUD);
  const SHADE = readFileSync(path.resolve(DESKTOP, 'lib', 'stripShade.js'), 'utf8');
  const S = squeeze(SHADE);
  const HTML = readFileSync(path.resolve(DESKTOP, 'mini-strip.html'), 'utf8');
  const SM = readFileSync(path.resolve(DESKTOP, 'css', 'surface-morph.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, '');
  const PN = squeeze(readFileSync(path.resolve(DESKTOP, 'lib', 'pillNotify.js'), 'utf8'));
  const PRELOAD = readFileSync(path.resolve(DESKTOP, 'preload-strip.js'), 'utf8');

  it('THERE IS NO SECOND WINDOW', () => {
    // The whole diagnosis. A BrowserWindow here is the bug coming back.
    expect(B, 'the shade controller opens nothing').not.toContain('BrowserWindow');
    expect(B, 'and loads nothing').not.toContain('loadFile');
    ['notif-bud.html', 'notif-bud.js', 'preload-notif-bud.js'].forEach((f) => {
      expect(existsSync(path.resolve(DESKTOP, f)), `${f} must be gone`).toBe(false);
    });
    const pkg = JSON.parse(readFileSync(path.resolve(DESKTOP, 'package.json'), 'utf8'));
    ['notif-bud.html', 'notif-bud.js', 'preload-notif-bud.js'].forEach((f) => {
      expect(pkg.build.files, `${f} must not ship`).not.toContain(f);
    });
  });

  it('the band lives inside the strip’s own surface', () => {
    // Not a sibling of the panel, not an overlay on top of it — a child, so it
    // shares the panel's material because it IS the panel.
    expect(HTML).toContain('id="qmShade"');
    expect(HTML.indexOf('id="qmShade"')).toBeGreaterThan(HTML.indexOf('id="pill"'));
    expect(HTML).toContain('<script src="lib/stripShade.js"></script>');
    // …after pillNotify, whose tier table it reads for the hold and the swell.
    expect(HTML.indexOf('lib/stripShade.js')).toBeGreaterThan(HTML.indexOf('lib/pillNotify.js'));
  });

  it('THE SIZE LOCK IS RELAXED FIRST, or the band animates in a window that never grew', () => {
    // `createPillWindow` pins the strip with setMinimumSize/setMaximumSize at
    // the panel size, and Windows clamps setBounds to that range SILENTLY.
    expect(B).toContain('sw.setMinimumSize(1,1);sw.setMaximumSize(0,0);');
    // …and re-pinned at whatever the strip is once the extension is given back.
    expect(B).toContain('sw.setMinimumSize(b.width,b.height);');
    expect(B).toContain('sw.setMaximumSize(b.width,b.height);');
  });

  it('ONE EDGE MOVES, and only the fallback direction touches y', () => {
    // An early version glided the strip and THEN grew the band: the bottom edge
    // travelled up and the band filled back down into the space, which reads as
    // a bounce — "it looks like something is coming". Growing down leaves `y`
    // alone entirely; growing up walks it back by exactly what the height
    // gains, so the bottom edge is nailed either way.
    expect(B).toContain("y:_dir==='up'?b.y-dd:b.y,");
    expect(B).toContain('height:b.height+dd,');
  });

  it('the extension is a DELTA, not a remembered rect', () => {
    // A strip dragged, re-anchored, or moved to another display while the band
    // is out must be restored where it now is — a saved rect would teleport it
    // back to wherever the notification found it.
    expect(B).toContain('let_applied=0;');
    expect(B).toContain('constdd=d-_applied;');
    // `_grown` is what the WINDOW actually gained — one shot on the glass path,
    // the walked total without it — and the teardown gives back exactly that,
    // measured against the window's LIVE bounds.
    expect(B, 'the teardown gives back exactly what was taken').toContain('height:b.height-grown,');
    expect(B, 'no remembered rect survives').not.toContain('_baseRect');
  });

  it('DOWN FIRST — the direction is chosen so nothing on screen has to move', () => {
    // Extending the BOTTOM edge moves nothing: the layer is pinned to the
    // window, it reserves the band with padding rather than by resizing, so the
    // panel's top stays put and the content box keeps its size. Growing UP is
    // the fallback for a strip already against the bottom of the work area —
    expect(B).toContain("if((disp.workArea.y+disp.workArea.height)-bottom>=SHADE_H)_dir='down';");
    // …then the whole DISPLAY. A floating panel reaching 56px over the dock for
    // two seconds beats moving the strip.
    expect(B).toContain("elseif((disp.bounds.y+disp.bounds.height)-bottom>=SHADE_H)_dir='down';");
    expect(B).toContain("elseif(b.y-disp.workArea.y>=SHADE_H)_dir='up';");
    // FALSE is a real answer — pillNotify falls back to the in-panel rail
    // rather than swallowing the notification.
    expect(B).toContain("console.log('[shade]declined—noroomaboveorbelowthestrip');");
    expect(B).toContain('if(!_open&&!_arm())returnfalse;');
  });

  it('the band’s height is the clock, and both sides read the same number', () => {
    expect(B).toContain('constSHADE_H=56;');
    expect(S).toContain('varSHADE_H=56;');
    expect(B).toContain("ipcMain.on('shade:height',(_e,h)=>{if(_open)_grow(Number(h)||0);});");
    expect(S).toContain('API.shadeHeight(hh);');
    expect(PRELOAD).toContain('shadeHeight: (h) => ipcRenderer.send("shade:height", h),');
    expect(PRELOAD).toContain('shadeDone: () => ipcRenderer.send("shade:done"),');
    expect(B).toContain("ipcMain.on('shade:done',()=>close('done'));");
    // …and NOTHING in the renderer sizes the row. See the derived-row test.
    expect(S, 'the clock only reports').not.toContain("setProperty('--qm-shade-h'");
  });

  it('THE WINDOW IS SIZED ONCE AND THE CLIP DOES THE ANIMATING', () => {
    // THE JITTER. A window resize is not synchronised with the renderer's
    // paint, so walking setBounds 60 times a second races the DOM by a frame in
    // each direction. Mercury already knows this — `_startMercuryStage` sizes
    // the strip to its whole stage once and animates the clip inside it — and
    // the shade now does the same: one setBounds, then the material's bottom
    // edge slides down inside a window that never moves again.
    expect(B).toContain('_clipped=!!backdrop.isNativeShape(sw);');
    expect(B).toContain('_grown=SHADE_H;');
    expect(B, 'the window grows once, on the first reported frame')
      .toContain('if(!_grown)_growWindow(sw);');
    expect(B, 'and the clip is the animator from then on')
      .toContain('if(_clipped){_shapeTo(sw,d);_applied=d;return;}');
    // An EXPLICIT h. The resting shape omits it and means "the whole client
    // rect" — precisely what must not happen while the window is 56px ahead of
    // the animation.
    expect(B).toContain('backdrop.setShape(sw,{x:0,y:0,h:_baseH+d,radius:PANEL_RADIUS});');
    // Clip before growing: full-bleed on a window that just got taller is one
    // frame of glass hanging below the panel.
    const gw = B.slice(B.indexOf('function_growWindow(sw){'), B.indexOf('function_grow(h)'));
    expect(gw.indexOf('_shapeTo(sw,0);')).toBeLessThan(gw.indexOf('sw.setBounds({'));
  });

  it('THE RESERVED ROW IS DERIVED FROM THE WINDOW, NOT DRIVEN ALONGSIDE IT', () => {
    // The composer is `margin-top: auto`, so it sits on the content box's
    // BOTTOM edge — a single frame where the row and the window's height
    // disagree moves it 56px and back. Driving the row over IPC guarantees such
    // a frame at BOTH ends of every notification: main resizes, the message
    // lands a tick later, and the same in reverse on the way out.
    //
    // `100vh - baseH` IS the growth, on every frame, with nothing to keep in
    // step — 0 before main resizes, 56 after, and correct at every intermediate
    // size on the no-glass walk.
    expect(SM).toContain(':root{--qm-shade-row:calc(100vh-var(--qm-shade-base-h,100vh));}');
    expect(SM, 'the band IS the reserved row').toContain('height:var(--qm-shade-row);');
    expect(B).toContain("sw.webContents.send('strip-shade',{open:true,item,baseH:_baseH});");
    expect(S).toContain("D.documentElement.style.setProperty('--qm-shade-base-h',Math.round(m.baseH)+'px');");
    const APP = readFileSync(path.resolve(DESKTOP, 'css', 'strip', '07-app-context.css'), 'utf8');
    expect(APP, 'the composer really is bottom-anchored').toContain('margin-top: auto;');
  });

  it('the shrink happens BEFORE the renderer is told', () => {
    // Same invariant from the other end. The row is 0 the moment the window is
    // back, so the class and the var can be dropped at any point after that —
    // but telling the renderer FIRST would clear the row while the window was
    // still 56px tall, and the composer would drop for a frame.
    const cl = B.slice(B.indexOf('functionclose(reason){'), B.indexOf('functionabort('));
    expect(cl.indexOf('_disarm();')).toBeLessThan(cl.indexOf("send('strip-shade',{open:false})"));
  });

  it('the acrylic follows the window every frame', () => {
    // `native/qm-backdrop` hangs a DEBOUNCED refresh off the window's resize, so
    // a 384ms growth of per-frame setBounds would leave the material clipped to
    // the old height — glass everywhere except the new row — and then snap in
    // 40ms after the last frame.
    expect(B).toContain("constbackdrop=require('../lib/backdrop');");
    expect(B).toContain('function_reclip(sw)');
    expect(B).toContain('if(!backdrop.isNativeShape(sw))return;');
    // Coordinate-free: no w/h means the live client rect, which is exactly
    // "follow the window". Same shape windowManager rests the panel on.
    expect(B).toContain('backdrop.setShape(sw,{x:0,y:0,radius:PANEL_RADIUS});');
    expect(B).toContain('constPANEL_RADIUS=24;');
    const WM = readFileSync(path.resolve(DESKTOP, 'lib', 'windowManager.js'), 'utf8');
    expect(WM, "…and 24 is the panel's own corner").toContain('const PANEL_RADIUS = 24;');
  });

  it('IT CANNOT SURVIVE A MORPH', () => {
    // While the band is out the window is up to 56px taller than the panel the
    // morph believes it is, and every rect the morph computes — the stage, the
    // clip key frames, the collapse's `from` — would be built from that.
    const WM = readFileSync(path.resolve(DESKTOP, 'lib', 'windowManager.js'), 'utf8');
    expect(WM).toContain("require('../ipc/notifyBud').abort('morph');");
    // …and BEFORE collapseStrip reads the live bounds, several lines earlier.
    expect(WM).toContain("require('../ipc/notifyBud').abort('collapse');");
    const wm = squeeze(WM);
    expect(wm.indexOf("abort('collapse')")).toBeLessThan(wm.indexOf('const_fromNow=win.getBounds();'));
    // Only over a SETTLED, expanded strip in the first place.
    expect(B).toContain("state.pillViewMode==='expanded'&&!state.stripMorphing");
  });

  it('it still runs Mercury, solved rather than approximated', () => {
    expect(S).toContain('varmercury=bezier(0.30,0.88,0.28,1);');
    expect(S, 'no CSS transition racing it').toContain('raf=window.requestAnimationFrame(render);');
    expect(SM, 'and none declared on the height').not.toContain('--qm-shade-h);transition:height');
  });

  it('the sentence waits for the space that has to contain it', () => {
    expect(S).toContain("if(phase==='hold'||(phase==='out'&&t>=OUT_MS*0.88))band.classList.add('in');");
    expect(SM).toContain('.qm-shade-band.in{opacity:1;transition:opacity150mslinear;}');
  });

  it('THE ROW IS RESERVED WITH PADDING — never by moving or resizing the layer', () => {
    // THE BUG THIS REPLACES, and it blanked the panel outright.
    //
    // The obvious rule shortened the layer (`height: calc(100vh - h)`) and
    // lifted it (`bottom: h`). But `bottom` IS THE ANCHOR PIN — `qm-anch-v-top`
    // sets `bottom: auto; top: 0` and `-v-middle` sets `top: 50%` — and this
    // selector is (0,4,0), so it outranked every one of them: the pin flipped,
    // or top+height+bottom over-constrained, and the content landed where the
    // surface's `overflow: hidden` clips it away. A blank sheet of glass.
    //
    // Padding touches neither the pin nor the layout. And because `100vh` grows
    // by exactly what the padding takes, the content box never changes size —
    // so there is no per-frame reflow of the strip's column either.
    expect(SM).toContain('body.qm-expanded.qm-shade.surface>.strip.layer{padding-bottom:var(--qm-shade-row);}');
    expect(SM, 'the layer is never re-pinned').not.toContain('.qm-shade.surface>.strip.layer{height:');
    expect(SM, 'and never re-anchored').not.toContain('.qm-shade.surface>.strip.layer{bottom:');
    // The band is absolutely positioned, so the padding does not push it — it
    // sits in the row the padding just cleared. `.strip` is position:relative.
    const LAY = readFileSync(path.resolve(DESKTOP, 'css', 'strip', '02-layout.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, '');
    expect(LAY).toContain('position:relative;');
  });

  it('the DOM half wins the cascade', () => {
    // `body.qm-expanded .surface > .strip.layer` is (0,3,0) and sits LATER in
    // the file, so an equal-specificity rule would lose on source order and do
    // nothing at all. The compound selector is what makes ordering irrelevant.
    const shade = SM.indexOf('body.qm-expanded.qm-shade.surface>.strip.layer');
    const layer = SM.indexOf('body.qm-expanded.surface>.strip.layer{opacity:1');
    expect(shade, 'both rules exist').toBeGreaterThan(-1);
    expect(layer).toBeGreaterThan(-1);
    expect(SM.slice(shade, shade + 60)).toContain('.qm-shade');
  });

  it('THE SHADE IS NEVER PERSISTED — and `move` is not the only door', () => {
    // Every frame of the swell is a RESIZE, and the 'resized' handler both
    // clamps the position (a taller window has less room, so it drags the strip
    // up mid-animation, fighting notifyBud's setBounds) and saves the result —
    // which walks the strip up the screen one notification at a time. The
    // `move` guard never covered it, because the shade also changes the size.
    const WM = readFileSync(path.resolve(DESKTOP, 'lib', 'windowManager.js'), 'utf8');
    const sq = squeeze(WM);
    ["win.on('resize',()=>{", "win.on('resized',()=>{"].forEach((h) => {
      const at = sq.indexOf(h);
      expect(at, `${h} exists`).toBeGreaterThan(-1);
      expect(sq.slice(at, at + 260), `${h} checks the flag`).toContain('if(state._budLifting)return;');
    });
  });

  it('THE BAND’S CLASS IS NOT THE BODY’S STATE CLASS', () => {
    // THE BLANK PANEL, and it survived two rounds of looking straight at it.
    //
    // `qm-shade` is the BODY's flag while the shade is out. The band element
    // was ALSO `class="qm-shade"`, so `.qm-shade { position:absolute; height:
    // var(--qm-shade-h); overflow:hidden; opacity:0 }` matched the body too:
    // every notification set the whole strip to opacity 0 in a 56px box. The
    // panel went blank the instant anything was announced.
    expect(HTML).toContain('class="qm-shade-band" id="qmShade"');
    expect(HTML, 'the element never carries the state class').not.toContain('class="qm-shade"');
    expect(S, 'and the body still gets the state class').toContain("D.body.classList.add('qm-shade');");
    // No unscoped rule may target the bare state class again.
    expect(SM, 'no bare `.qm-shade {` rule').not.toContain('.qm-shade{');
    expect(SM).toContain('.qm-shade-band{');
  });

  it('the band paints NOTHING — it is the panel’s material, ruled with a hairline', () => {
    // The strip's own doctrine: on glass the panel paints nothing, and a fill
    // over acrylic is what makes a surface read as a card sitting ON the glass
    // instead of as the glass itself. A section of the panel is marked the way
    // the panel marks its own sections — one hairline.
    const at = SM.indexOf('.qm-shade-band{');
    expect(at).toBeGreaterThan(-1);
    const rule = SM.slice(at, SM.indexOf('}', at));
    expect(rule, 'no fill').not.toContain('background:');
    expect(rule).toContain('border-top:1pxsolidrgba(255,255,255,0.07);');
    // …and it never eats a click meant for the strip.
    expect(rule).toContain('pointer-events:none;');
  });

  it('a second notification swaps the sentence, it does not re-open the band', () => {
    // pillNotify's queue rule 2. Closing and re-opening here would be the whole
    // PANEL bobbing down and back up.
    expect(S).toContain("if(phase==='idle')open(it,0);");
    expect(S).toContain('elseswap(it);');
    expect(S).toContain("band.classList.add('swapping');");
    // …and one caught on the way back down resumes from where it actually is,
    // rather than snapping shut and growing again.
    expect(S).toContain("elseif(phase==='in')open(it,lastH/SHADE_H);");
    expect(S).toContain('functionmercuryInv(y)');
  });

  it('ACTIONABLE has buttons, or the band never retires', () => {
    // Main routes actionable here by design and the tier has NO hold — it waits
    // for an answer. Without buttons it would sit out for the rest of the
    // session.
    expect(HTML).toContain('id="qmShadeActs"');
    expect(S).toContain('actsEl.appendChild(b);');
    expect(S).toContain('retract();');
    expect(SM, 'and the buttons take the mouse back').toContain('pointer-events:auto;');
  });

  it('a shade button still runs the renderer-local handler', () => {
    // The dictionary Undo is registered inside this renderer and `notifyAction`
    // alone only reaches callbacks MAIN registered. It used to come back over
    // IPC from the bud window; the band is in this renderer, so it just calls.
    expect(S).toContain('drv.relay(it.id,a.id);');
    expect(PN).toContain('relay(id,actionId){if(id)_relayAction({id},actionId);},');
    expect(PRELOAD, 'and the round trip is gone').not.toContain('onBudAction:');
  });

  it('the emphasised word never becomes markup', () => {
    // Routinely the one part of a notification that comes from outside — a
    // dictated word, a filename, the name of the app you are in.
    expect(S).toContain('createTextNode');
    expect(S, 'no innerHTML anywhere in the band').not.toContain('innerHTML');
  });

  it('the tone swap does not wipe the band’s state classes', () => {
    // `el.className = 'tone-x'` would wipe `qm-shade` and `in` — the exact
    // hazard that shipped a glassless bud for four revisions.
    expect(S, 'className is never rewritten wholesale').not.toContain("band.className='tone-'");
    expect(S).toContain('functionsetTone(el,tone)');
    expect(S).toContain("if(list[i].indexOf('tone-')===0&&list[i]!==keep)el.classList.remove(list[i]);");
  });

  it('the tier table is not duplicated — it is loaded', () => {
    expect(S).toContain('varCORE=window.QMNotifyCore||null;');
    expect(S).toContain('CORE.holdMsFor(it)');
    expect(S).toContain('(CORE&&CORE.TIMING&&CORE.TIMING.swellMs)||384;');
  });

  it('reduced motion gets the band, not a broken one', () => {
    // No travel, no rAF — but the band is still there, because "the strip got
    // longer" is the design, not the animation.
    expect(S).toContain("window.matchMedia('(prefers-reduced-motion:reduce)').matches");
    expect(S).toContain('functionrenderStatic()');
    expect(S).toContain('pushH(SHADE_H);');
  });

  it('main’s own close does not report a stale height back at it', () => {
    // `close()` restores the bounds and re-pins the lock BEFORE the renderer
    // hears about it, so one more `shade:height` would arrive against a locked
    // window and be silently clamped — or worse, land after the next arm.
    expect(S).toContain('if(!m.open){reset();return;}');
    const at = S.indexOf('functionreset(){');
    expect(at).toBeGreaterThan(-1);
    const body = S.slice(at, S.indexOf('}', S.indexOf("classList.remove('qm-shade')", at)));
    expect(body, 'reset is silent').not.toContain('API.shadeHeight');
    expect(body, 'and finish is the one that speaks').not.toContain('API.shadeDone');
  });

  it('the flag outlives the last frame — a move event can arrive a tick late', () => {
    // Clearing synchronously lets the final frame bake the growth into the
    // saved stripPosition, which would walk the strip up the screen one
    // notification at a time.
    expect(B).toContain('state._budLifting=true;');
    expect(B).toContain('_clearTimer=setTimeout(');
    expect(B).toContain('state._budLifting=false;');
    const WM = squeeze(readFileSync(path.resolve(DESKTOP, 'lib', 'windowManager.js'), 'utf8'));
    expect(WM).toContain('||state._budLifting)return;');
  });

  it('MAIN shows the shade — the renderer is not in that path', () => {
    // It used to be main → IPC → the strip renderer → pillNotify's driver → IPC
    // back to main → show(). Five hops to reach a decision main could already
    // make, and every hop was a place a notification could vanish with no
    // trace. In the field it did.
    const PILL = readFileSync(path.resolve(DESKTOP, 'ipc', 'pill.js'), 'utf8');
    expect(PILL).toContain("state.pillViewMode === 'expanded' && pillNotify.tierFor(normalized.tier).grows");
    expect(PILL).toContain("if (require('./notifyBud').show(normalized)) normalized.shownBy = 'bud';");
    expect(PRELOAD, 'no budNotify on the bridge').not.toContain('budNotify:');
    expect(PN, 'and no router left in the renderer').not.toContain('functionbudNotify(');
  });

  it('the renderer honours main’s verdict instead of re-routing', () => {
    // What is LEFT in the renderer is the sound (which belongs to the item, not
    // to a surface) and the rail, reached only when main could not place it.
    expect(PN).toContain('if(item.shownBy){');
    expect(PN, 'normalize carries it').toContain('shownBy:_str(o.shownBy)||null,');
    // …and when main did NOT place it, the renderer asks for the shade before
    // settling for the rail — see the renderer-origin test below.
    expect(PN).toContain('if(expanded()&&tierFor(item.tier).grows){');
    expect(PN).toContain('railNotify(item);');
  });

  it('THE SURFACE THAT SHOWED IT SPEAKS — the shade has its own voice', () => {
    // THE SILENT BAND. The sound was played by pillNotify's driver, on the good
    // rule that the voice belongs to the ITEM and so sits in the one funnel
    // every notification passes through rather than in the routing branches.
    // That stopped holding the moment MAIN began showing the shade directly:
    // the funnel and the thing on screen became different code paths, and the
    // one surface you actually see while the strip is open opened in silence.
    //
    // A notification is displayed by exactly one surface, and that surface
    // speaks — so "it appeared" and "it was announced" cannot come apart.
    expect(S).toContain('functionspeak(it)');
    expect(S, "main's veto still wins").toContain("if(it.silent)return'off';");
    expect(S, 'the tier id comes from the one tier table')
      .toContain('id=CORE.tierFor(it.tier).id;');
    expect(S).toContain('snd.notify(id)');
    // Both doors: a fresh band and a swap into an open one. A swap IS a new
    // notification arriving — only the box is spared the close-and-reopen.
    const op = S.slice(S.indexOf('functionopen(it,fromTravel){'), S.indexOf('functionswap(it){'));
    expect(op, 'a fresh band speaks').toContain('trace(it,speak(it));');
    const sw = S.slice(S.indexOf('functionswap(it){'), S.indexOf('functionretract()'));
    expect(sw, 'and so does a swap').toContain('trace(it,speak(it));');
    // …and the driver must not play it a second time.
    expect(PN).toContain('if(item.shownBy)returnfalse;');
    const psn = PN.slice(PN.indexOf('functionplayNotifySound(item){'), PN.indexOf('function_trace('));
    expect(psn.indexOf('if(item.shownBy)returnfalse;'))
      .toBeLessThan(psn.indexOf('snd.notify('));
  });

  it('the log says whether it was heard, not just whether it was shown', () => {
    // A silent notification is otherwise indistinguishable from one that never
    // arrived — which is exactly how this went unnoticed.
    expect(S).toContain("route:'shade·sound:'+how");
    ['no-voice', 'tier-is-silent', 'threw', 'off'].forEach((why) => {
      expect(S, `\`${why}\` is a reported outcome`).toContain(`'${why}'`);
    });
  });

  it('A RENDERER-ORIGINATED NOTIFICATION CAN REACH THE SHADE', () => {
    // THE DICTIONARY-UNDO BUG. Notifications have two origins: main's `notify()`
    // places its own in the shade directly, but the dictionary auto-add, the
    // indent notice and the meeting-blocked notice all ORIGINATE in the
    // renderer and never touched main at all. `QMNotify.push` routed them
    // locally, so with the strip open they fell to the in-panel rail — which
    // draws ON the strip's own content, the exact thing the shade replaced.
    //
    // One narrow door, not the old five-hop round trip: the renderer asks, main
    // answers, and a `false` falls back to the rail.
    expect(PN).toContain('if(api&&api.showInShade){');
    expect(PN, 'and the rail is what a declined shade falls back to')
      .toContain("if(!ok){railNotify(item);_trace(item.id,item.tier,'rail(shadedeclined)');}");
    expect(PRELOAD).toContain("showInShade: (item) => ipcRenderer.invoke('shade:show', item),");
    const PILL = readFileSync(path.resolve(DESKTOP, 'ipc', 'pill.js'), 'utf8');
    expect(PILL).toContain("ipcMain.handle('shade:show'");
    expect(PILL, "main stamps the sound veto here too — the setting lives on its side")
      .toMatch(/shade:show[\s\S]{0,600}_notifySoundOff\(\)/);
  });

  it('a MAIN-placed item can never take the renderer door as well', () => {
    // `shownBy` returns before the shade branch, so an item main already showed
    // cannot be shown a second time by the renderer asking again.
    const at = PN.indexOf('if(item.shownBy){');
    const ask = PN.indexOf('api.showInShade(item)');
    expect(at).toBeGreaterThan(-1);
    expect(ask).toBeGreaterThan(at);
  });

  it('the dictionary card ASKS — it does not report a change already made', () => {
    // It used to say "Added X to your dictionary" with an Undo: the dictionary
    // had changed and you were informed. A tester who dictated an ordinary
    // sentence and touched nothing was told "enabled.Screenshot" had been
    // added, and the objection was never that the word was wrong — it was that
    // nothing should change the dictionary without asking.
    const DC = squeeze(readFileSync(path.resolve(DESKTOP, 'lib', 'dictionaryCorrection.js'), 'utf8'));
    expect(DC).toContain("title:(isRule?'Spellthatas':'Add')+quoted+(isRule?'?':'toyourdictionary?'),");
    expect(DC, 'and the button adds rather than undoes')
      .toContain("actions:[{id:'add',label:'Add',primary:true}],");
    const FB = squeeze(readFileSync(path.resolve(DESKTOP, 'floating-btn.js'), 'utf8'));
    expect(FB, 'and the renderer still writes no sentence of its own').not.toContain('toyourdictionary');
  });

  it('NOTHING is written before the button is pressed', () => {
    // The whole point. Both branches of the diff now end in a suggestion, and
    // the two commit functions are the only writers — so an ignored card leaves
    // the dictionary exactly as it was, and a wrong guess costs nothing.
    const DC = squeeze(readFileSync(path.resolve(DESKTOP, 'lib', 'dictionaryCorrection.js'), 'utf8'));
    expect(DC).toContain("_suggest({word:c.corrected,was:c.original,kind:'add',from:subFrom});");
    expect(DC).toContain("_suggest({word:existing.word,was:c.original,id:existing.id,kind:'substitution',from:subFrom});");
    // The store is touched by the commit paths and nowhere else in the diff.
    const diff = DC.slice(DC.indexOf('asyncfunction_runDiff('));
    expect(diff, 'the diff never writes the dictionary').not.toContain("_store.set('dictionary'");
  });

  it('an accepted ADD still syncs to the server and clears its tombstone', () => {
    // Deferring the write must not lose the machinery around it: a word that
    // was previously deleted has a pending tombstone, and adding it back has to
    // clear that by word AND by the id the server hands back.
    const DC = squeeze(readFileSync(path.resolve(DESKTOP, 'lib', 'dictionaryCorrection.js'), 'utf8'));
    const add = DC.slice(DC.indexOf('asyncfunction_commitAdd('), DC.indexOf('function_commitSubstitution('));
    expect(add).toContain('_noteAdded({word});');
    expect(add).toContain('_noteAdded({id:serverEntry.id,word});');
    expect(add).toContain('await_addDictionaryWord(word,subFrom||undefined)');
    expect(add, 'and it refuses to add the same word twice')
      .toContain('words.some((w)=>w.word.toLowerCase()===word.toLowerCase())');
  });

  it('an accepted RULE touches only `from`, never the entry', () => {
    // The word was already in the dictionary and the user never asked for it to
    // go; a spelling rule is additive.
    const DC = squeeze(readFileSync(path.resolve(DESKTOP, 'lib', 'dictionaryCorrection.js'), 'utf8'));
    const rule = DC.slice(DC.indexOf('function_commitSubstitution('), DC.indexOf('function_clearSubstitution('));
    expect(rule).toContain('hit.from=from;');
    expect(rule).not.toContain('deleteDictionaryEntry');
    expect(rule, 'and a rule already in place is not rewritten').toContain('hit.from===from');
  });

  it('the substitution undo removes the RULE and keeps the word', () => {
    const DC = readFileSync(path.resolve(DESKTOP, 'lib', 'dictionaryCorrection.js'), 'utf8');
    expect(DC).toContain("ipcMain.handle('dictionary:clear-substitution'");
    expect(DC, 'only the rule').toContain('delete hit.from;');
    expect(DC, 'the entry itself is never removed').not.toMatch(/clear-substitution[\s\S]{0,700}splice\(/);
    expect(readFileSync(path.resolve(DESKTOP, 'preload-strip.js'), 'utf8'))
      .toContain('clearDictionarySubstitution: (id) => ipcRenderer.invoke("dictionary:clear-substitution", { id }),');
  });

  it('main registers it', () => {
    const MAIN = readFileSync(path.resolve(DESKTOP, 'main.js'), 'utf8');
    expect(MAIN).toContain("require('./ipc/notifyBud')");
    expect(MAIN).toContain('ipcNotifyBud.register();');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// THE APP'S VOICE — lib/uiSound.js
// ════════════════════════════════════════════════════════════════════════════
//
// The app used to own two sampled sounds that BOTH MODES SHARED: `startRec()`
// played the same Activate.m4a whatever `window._pillMode` said, so "I am
// transcribing you" and "I am about to go and think" were audibly identical,
// and nothing at all marked the answer landing. Eight sounds now come out of
// one instrument, and these pin the parts that would go wrong silently.
describe("the app's voice", () => {
  const V = require_(path.join(DESKTOP, 'lib', 'uiSound.js'));
  const SRC = readFileSync(path.resolve(DESKTOP, 'lib', 'uiSound.js'), 'utf8');
  const U = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');
  const FB = readFileSync(path.resolve(DESKTOP, 'floating-btn.js'), 'utf8');
  const MIC = readFileSync(path.resolve(DESKTOP, 'src', 'strip', 'mic.js'), 'utf8');
  const PN = readFileSync(path.resolve(DESKTOP, 'lib', 'pillNotify.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

  const ratio = (m) => m.hi / m.lo;

  it('three moments, three intervals — the grammar, computed', () => {
    // Register and interval are the ONLY things separating the moments, so
    // they are asserted as maths rather than as literals: a fifth for the plain
    // mode, an octave for the mode that thinks, a fourth for "something
    // arrived".
    expect(ratio(V.LADDER.dictation)).toBeCloseTo(3 / 2, 2);      // A3 → E4
    expect(ratio(V.LADDER.command)).toBeCloseTo(2 / 1, 3);        // C4 → C5
    expect(ratio(V.LADDER.notification)).toBeCloseTo(4 / 3, 2);   // E5 → A5
    // …and no two share an interval, which is what makes them legible when the
    // registers themselves overlap (C4 sits inside A3–E4).
    const iv = [ratio(V.LADDER.dictation), ratio(V.LADDER.command), ratio(V.LADDER.notification)];
    expect(new Set(iv.map((r) => r.toFixed(2))).size).toBe(3);
    // Both ends ascend through the three moments: dictation lowest, the
    // notification highest.
    expect(V.LADDER.dictation.lo).toBeLessThan(V.LADDER.command.lo);
    expect(V.LADDER.command.lo).toBeLessThan(V.LADDER.notification.lo);
    expect(V.LADDER.dictation.hi).toBeLessThan(V.LADDER.command.hi);
    expect(V.LADDER.command.hi).toBeLessThan(V.LADDER.notification.hi);
  });

  it('a notification is quieter than an action you took', () => {
    // It marks something that happened TO you, not something you did.
    expect(V.LADDER.notification.gain).toBeLessThan(V.LADDER.dictation.gain);
    expect(V.LADDER.notification.gain).toBeLessThan(V.LADDER.command.gain);
  });

  it('AMBIENT is silent, by design and not by omission', () => {
    // Ambient is most notifications ("added a word to your dictionary") and the
    // one tier that deliberately takes no rung on the surface. A chime on every
    // one is how an app teaches you to mute it, which costs you the three that
    // mattered.
    expect(V.TIERS.ambient).toBe(null);
    expect(V.notify('ambient'), 'silently declines').toBe(false);
    expect(N.TIERS.ambient.grows, 'the tier that takes no rung takes no ear').toBe(false);
    // …and what it WOULD be, kept next to it so turning it on is one edit.
    expect(V.AMBIENT_AUDIBLE.g).toBeLessThan(0.5);
    expect(V.AMBIENT_AUDIBLE.k).toBeLessThan(1);
  });

  it('one identity, four inflections — pitch and weight, never character', () => {
    // ACTIONABLE lifts a fifth: an unanswered question should sound like one,
    // and up is how a question ends.
    expect(V.TIERS.actionable.tail.k).toBeCloseTo(V.SEMI(7), 5);
    expect(V.TIERS.actionable.k).toBe(1);
    // FAILURE falls: down a major third, tail dropping a further minor third —
    // landing a fifth below where it started.
    expect(V.TIERS.failure.k).toBeCloseTo(V.SEMI(-4), 5);
    expect(V.TIERS.failure.k * V.TIERS.failure.tail.k).toBeCloseTo(V.SEMI(-7), 5);
    // Every tier reuses the SAME pair — none of them is a second sound.
    expect(U).toContain("_pair(ctx,t0,'notification',{k:spec.k,g:spec.g});");
  });

  it('ONE instrument — a timbre is defined in exactly one place', () => {
    // Change `_note` and all eight sounds change together, which is the whole
    // reason they cannot drift apart.
    expect(SRC.match(/function _note\(/g), 'exactly one _note').toHaveLength(1);
    expect(U, 'WOOD: fundamental, 4th harmonic, contact tick').toContain('_tick(ctx,t0,f*11,gain*0.13,0.003);');
    expect(U).toContain('_osc(ctx,t0,{f,gain,attack:0.002,decay});');
    expect(U).toContain('_osc(ctx,t0,{f:f*4,gain:gain*0.17,attack:0.002,decay:decay*0.34});');
    // …and every sound goes through the one gesture.
    expect(U).toContain('_note(ctx,t0,a*k,');
    expect(U).toContain('_note(ctx,t0+GAP,b*k,');
  });

  it('a DOWN rings longer than an UP — settling takes longer than starting', () => {
    expect(U).toContain('flip?0.36:0.24');
    expect(U).toContain('flip?0.38:0.26');
  });

  it('no Web Audio costs the sound, never the action', () => {
    // This test process has no AudioContext at all, so these are the real
    // return values on a page that cannot make a sound.
    expect(V.play('dictation', 'start')).toBe(false);
    expect(V.notify('failure')).toBe(false);
    // …and an unknown mode is refused rather than guessed at.
    expect(V.play('meeting', 'start')).toBe(false);
    expect(V.play(undefined, 'start')).toBe(false);
  });

  it('DICTATION AND COMMAND ARE NO LONGER THE SAME SOUND', () => {
    // The bug: `startRec()` fires for both modes and played one Activate.m4a.
    // The mode was always sitting in `window._pillMode` — it just was not asked.
    expect(FB).toContain("window._pillMode === 'command' || window._pillMode === 'follow-up'");
    expect(FB).toContain("window.QMSound.play(_soundMode(), 'start')");
    expect(FB).toContain("window.QMSound.play(_soundMode(), 'done')");
    expect(FB, 'the samples are gone from the pill').not.toContain("assets/sounds/Activate.m4a");
    // The strip's mic button feeds cmdRec, so it is COMMAND mode.
    expect(MIC).toContain("_snd('command', 'start');");
    expect(MIC).toContain("_snd('command', 'done');");
    expect(MIC, 'the samples are gone from the strip').not.toContain("assets/sounds/Deactivate.m4a");
  });

  it('pillNotify decides WHEN and uiSound decides WHAT', () => {
    // pillNotify owns the one thing uiSound cannot know: the tier, at dispatch.
    expect(PN).toContain('snd.notify(tierFor(item.tier).id)');
    expect(PN, 'no second copy of the instrument').not.toContain('createOscillator');
    // …still played from the ONE funnel, before the routing: the pill toast,
    // the bud, the rail and the queue are four ways of showing the same item.
    const push = PN.slice(PN.lastIndexOf('push(raw){'), PN.indexOf('dismiss(){q.dismiss()'));
    expect(push).toContain('playNotifySound(item);');
    expect(push.indexOf('playNotifySound(item);'))
      .toBeLessThan(push.indexOf('expanded()&&tierFor(item.tier).grows'));
    // The mute is main's, stamped onto the item so there is no settings mirror
    // in this renderer to go stale.
    expect(PN).toContain('if(!item||item.silent)returnfalse;');
  });

  it('it is loaded before everything that reads it', () => {
    // `window.QMSound` is read by the classic floating-btn.js AND by the
    // bundled strip modules, so the script has to come before both.
    // SCRIPT TAGS, not any mention — floating-btn.js is named in a comment
    // hundreds of lines above where it is actually loaded, and matching that
    // made this assertion fail on a file that was in fact correct.
    const HTMLm = readFileSync(path.resolve(DESKTOP, 'mini-strip.html'), 'utf8');
    const at = (src) => HTMLm.indexOf('<script src="' + src + '"');
    const a = at('lib/uiSound.js');
    const b = at('floating-btn.js');
    const c = HTMLm.indexOf('src="dist-renderer/strip/index.js"');
    expect(a, 'uiSound is loaded').toBeGreaterThan(-1);
    expect(a).toBeLessThan(b);
    expect(a).toBeLessThan(c);
  });

  it('the setting still reaches it, and defaults ON', () => {
    const PILL = readFileSync(path.resolve(DESKTOP, 'ipc', 'pill.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');
    expect(PILL).toContain('if(_notifySoundOff())normalized.silent=true;');
    expect(PILL).toContain("_store.get('notificationSound')===false");
    const HTMLo = readFileSync(path.resolve(DESKTOP, 'overlay.html'), 'utf8');
    expect(HTMLo).toContain('id="qmToggleNotifySound"');
    const SET = readFileSync(path.resolve(DESKTOP, 'src', 'overlay', 'settings.js'), 'utf8');
    expect(SET).toContain('saveSettings({ notificationSound: enabled })');
    expect(SET).toContain('s.notificationSound !== false');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// IS EVERY NOTIFICATION ACTUALLY CLASSIFIED?
// ════════════════════════════════════════════════════════════════════════════
//
// The tier→sound plumbing being correct is not the same as every notification
// being LABELLED. `normalize` defaults an unclassified item to `informational`,
// which is the right default — "a message with real text that nobody classified
// is worth reading once, and silently downgrading it to ambient would hide it"
// — but a default is not a classification, and a system where everything lands
// on the default sounds identical no matter what happened.
//
// So this is the census: every place in the app that can raise a notification,
// what it says it is, and therefore what it plays.
describe('every notification is classified', () => {
  const read = (rel) => readFileSync(path.resolve(DESKTOP, ...rel.split('/')), 'utf8');

  /** The complete census. A new notification that is not in this table fails
   *  the count check below, which is the point: it has to be given a tier
   *  deliberately rather than inheriting one. */
  const CENSUS = [
    ['ipc/pill.js',      "mic denied / dictation could not start",  'failure'],
    ['ipc/meeting.js',   "meeting detected — record it?",           'actionable'],
    ['floating-btn.js',  "added <word> to your dictionary (Undo)",  'actionable'],
    ['floating-btn.js',  "free plan — meeting ends in <t>",         'failure'],
    ['floating-btn.js',  "mic disabled during meeting recording",   'ambient'],
    ['floating-btn.js',  "dictation paused during meeting capture", 'ambient'],
    ['floating-btn.js',  "indent: off / indent: N levels",          'ambient'],
  ];

  it('every tier named anywhere in the app is a real tier', () => {
    const files = ['ipc/pill.js', 'ipc/meeting.js', 'floating-btn.js', 'lib/pillNotify.js'];
    const named = new Set();
    for (const f of files) {
      const re = /tier:\s*'([a-z]+)'/g;
      let m;
      while ((m = re.exec(read(f))) !== null) named.add(m[1]);
    }
    expect(named.size, 'the app names at least one tier').toBeGreaterThan(0);
    for (const t of named) {
      expect(N.TIERS[t] || N.TIER_ALIAS[t], `"${t}" is not a tier or an alias`).toBeTruthy();
    }
  });

  it('the census is complete — no site infers its tier from a duration', () => {
    // `showDictToast` maps a legacy caller's duration onto a tier when none is
    // named (<=2500ms reads as "the absence is the message"). That backstop is
    // worth keeping for a future caller, but it must have NO LIVE USERS: a
    // notification whose meaning is decided by how long it asked to be shown is
    // classified by accident.
    const FB = read('floating-btn.js');
    const calls = FB.match(/showDictToast\((?!\s*message)/g) || [];
    const callBodies = FB.split('showDictToast(').slice(1);
    // slice(1) drops the text before the first call; the FUNCTION's own
    // definition contributes one entry we must not count.
    const live = callBodies.filter((b) => !b.startsWith('message'));
    expect(live.length, 'found some showDictToast calls').toBeGreaterThan(0);
    expect(live.length).toBe(calls.length);
    for (const b of live) {
      const args = b.slice(0, b.indexOf('});') + 2);
      expect(args, `an explicit tier: ${args.slice(0, 60)}`).toMatch(/tier:\s*'/);
    }
  });

  it('each tier in the census maps to exactly one sound', () => {
    const V = require_(path.join(DESKTOP, 'lib', 'uiSound.js'));
    for (const [, what, tier] of CENSUS) {
      expect(N.TIERS[tier], `${what} names a real tier`).toBeTruthy();
      // `null` is a real answer — ambient is silent by design.
      expect(V.TIERS, `uiSound knows "${tier}"`).toHaveProperty(tier);
    }
    // …and the three audible ones are genuinely different sounds, not the same
    // one relabelled: the tier changes pitch and weight.
    const sig = (t) => JSON.stringify([V.TIERS[t].k, V.TIERS[t].g, V.TIERS[t].tail]);
    const audible = ['informational', 'actionable', 'failure'];
    expect(new Set(audible.map(sig)).size, 'three distinct inflections').toBe(3);
  });

  it('the census matches what the app actually raises', () => {
    // Every ambient site is a HIGH-FREQUENCY one — that is why it is silent.
    // If this one ever becomes informational the app starts chiming on every
    // indent change, which is how a user learns to mute it.
    const FB = read('floating-btn.js');
    expect(FB).toContain("tier: 'ambient', icon: 'indent'");

    // THE MIC-BLOCKED NOTICES LEFT THE AMBIENT TIER, on purpose. Ambient is a
    // wash on the resting bar, and that bar now also carries the red recording
    // tint — amber at 0.22 under red at 0.30 is not a message, it is a slightly
    // different red. They are also rare (you press dictation during a meeting
    // once, maybe twice), so the frequency argument above does not apply.
    expect(FB).toContain("tier: 'informational', icon: 'micOff'");
    // And the hotkey's version moved to MAIN, so it reaches the shade when the
    // strip is open — the renderer-only path never could.
    expect(read('lib/shortcuts.js')).toMatch(/tier: 'informational',[\s\S]{0,120}key: 'mic-blocked'/);
    expect(FB, 'the duplicate renderer handler is gone').not.toContain('onMeetingBlocked');
    // …and the two that ask a question are the two that can be answered. The
    // dictionary undo is raised by MAIN now, not this renderer.
    expect(read('ipc/meeting.js')).toContain("tier: 'actionable',");
    expect(read('lib/dictionaryCorrection.js')).toContain("tier: 'actionable',");
    // A tier with no actions is downgraded rather than wedging the queue open
    // forever — asserted by running it.
    expect(N.normalize({ tier: 'actionable', title: 'x' }).tier).toBe('informational');
    expect(N.normalize({ tier: 'actionable', title: 'x', actions: [{ label: 'Go' }] }).tier)
      .toBe('actionable');
  });

  it('an UNCLASSIFIED notification is audible, not silent', () => {
    // The safe direction. Defaulting to ambient would mean a notification
    // nobody labelled makes no sound and takes no rung — indistinguishable
    // from the app having dropped it.
    const bare = N.normalize({ title: 'something happened' });
    expect(bare.tier).toBe('informational');
    expect(N.TIERS[bare.tier].grows).toBe(true);
    const V = require_(path.join(DESKTOP, 'lib', 'uiSound.js'));
    expect(V.TIERS[bare.tier], 'and it has a sound').toBeTruthy();
  });

  it('the aliases exist so a caller can speak its own vocabulary', () => {
    // 'error' from a stream failure, 'ok'/'success' from the overlay's showOk —
    // call sites should not have to learn a new word to be classified.
    expect(N.tierFor('error').id).toBe('failure');
    expect(N.tierFor('info').id).toBe('informational');
    expect(N.tierFor('ok').id).toBe('ambient');
    expect(N.tierFor('ask').id).toBe('actionable');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// THE ERROR RUNG AND THE FAILURE TOAST ARE THE SAME EVENT
// ════════════════════════════════════════════════════════════════════════════
//
// Reported as two symptoms with one cause. Timeline from the field log:
//
//   38.46  error #1              → toast QUEUES (error is not a resting rung)
//   40.86  returnToIdle → bar    → toast opens, #pill sized inline to it
//   41.35  error #2              → onSurfaceState strips the classes… and left
//                                  the inline width/height behind
//
// So the notification looked missing (it was 2.4s late, arriving as the × left)
// and then a second error inside its hold left a wide empty capsule with the
// glyph rattling around inside it.
describe('the error rung does not eat the failure toast', () => {
  const S = readFileSync(path.resolve(DESKTOP, 'lib', 'pillNotify.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');
  const FB = readFileSync(path.resolve(DESKTOP, 'floating-btn.js'), 'utf8');
  const FBS = FB.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

  it('losing the surface resets the INLINE BOX, not just the classes', () => {
    // `sizeShell` writes width/height directly onto #pill, and an inline style
    // outranks every rung rule in the ladder. Clearing the classes without
    // clearing these is what stranded the surface at the toast's size.
    const fn = S.slice(S.indexOf('onSurfaceState(next){'), S.indexOf('queue:q,'));
    expect(fn).toContain("surface.style.width='';");
    expect(fn).toContain("surface.style.height='';");
    // …and the OS window with it, or the next rung sits centred in a box far
    // too wide for it.
    expect(fn).toContain('setBusyWidth(0)');
    expect(fn).toContain('_releaseInteractive();');
  });

  it('a FAILURE toast clears the wordless × instead of queueing behind it', () => {
    // The error rung is a 2.4s glyph with no words; the toast is what replaces
    // it. Sequential is the bug — the sentence arrived just as the × vanished.
    expect(S).toContain("if(tierFor(item.tier).id==='failure'){");
    expect(S).toContain('H.__qmClearPillError&&H.__qmClearPillError();');
    expect(FBS).toContain('window.__qmClearPillError=function(){');
    expect(FBS).toContain('if(cur!==S.ERROR)returnfalse;');
  });

  it('the error rung’s 2.4s timer is CANCELLABLE', () => {
    // Left running it fires mid-toast and takes the surface back — which is
    // how the second error produced the stranded capsule.
    expect(FBS).toContain('_errorTimer=setTimeout(returnToIdle,2400);');
    expect(FBS).toContain('if(_errorTimer){clearTimeout(_errorTimer);_errorTimer=null;}');
    // Declared before returnToIdle, which both the timer and the clear call.
    expect(FB.indexOf('let _errorTimer = null;'))
      .toBeLessThan(FB.indexOf('function returnToIdle()'));
    // …and every exit from the rung spends it, not just the cancel path.
    const rti = FBS.slice(FBS.indexOf('functionreturnToIdle(){'), FBS.indexOf('functionreturnToIdle(){') + 200);
    expect(rti).toContain('clearTimeout(_errorTimer)');
  });

  it('a throw on the way in is no longer invisible', () => {
    // `catch {}` on the one entry point every main-process notification arrives
    // through made a broken push indistinguishable from main never sending —
    // which is exactly the report that led here.
    expect(S).toContain("console.error('[qn]pushfailed',e);");
    expect(S, 'and it still cannot take the pill down').toContain('catch(e){try{console.error');
  });

  it('every notification reports where it actually went', () => {
    // Four destinations and several correct-but-silent fallbacks: "nothing
    // appeared", "it appeared somewhere I was not looking" and "it is queued
    // behind the error rung" are otherwise indistinguishable from outside.
    expect(S).toContain('function_trace(id,tier,route)');
    // Every route reports — main's shade, the rail, and the queue.
    expect(S).toContain("_trace(item.id,item.tier,item.shownBy+'(main)');");
    expect(S).toContain("_trace(item.id,item.tier,'rail');");
    expect(S).toContain('_trace(item.id,item.tier,why);');
    // …including the one that shows nothing at boot, which is the failure that
    // made every other trace unreachable.
    expect(S).toContain("trace('driverfailedtoinstall—'+why);");
    // …and the success, without which the failure line's ABSENCE proves nothing.
    expect(S).toContain("trace('driverinstalled');");
    // The queued case names the rung it is waiting on — that IS the answer.
    expect(S).toContain("why='queuedbehind'+((s&&(s.turnActive?'arunningturn':s.state))||'unknown');");
    const PRE = readFileSync(path.resolve(DESKTOP, 'preload-strip.js'), 'utf8');
    expect(PRE).toContain('notifyTrace: (d) => ipcRenderer.send("pill-notify-trace", d),');
    const PILL = readFileSync(path.resolve(DESKTOP, 'ipc', 'pill.js'), 'utf8');
    expect(PILL).toContain('ipcMain.on("pill-notify-trace"');
    expect(PILL).toContain('[notify] ${o.id');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// THE ERROR RUNG WAS NEVER ON THE LADDER
// ════════════════════════════════════════════════════════════════════════════
//
// Two field reports, one cause. `error` was missing from BOTH size tables:
//
//   surfaceGeometry.RUNGS   →  shapeForRung('error') fell back to RUNGS.bar,
//                              so the glass mask was a 46x7 sliver while the
//                              DOM painted a 135x44 capsule — an unglassed
//                              ghost with the × floating in it.
//   surface-state.SIZE_CLASS →  fell back to `is-pill` (132x46), while
//                              `.pill.state-error` sized itself 135x44.
//
// Three different answers to how big the pill is. And because floating-btn sets
// `state-error` unconditionally while surface-state correctly refuses to swap
// the rung mid-panel, `.pill.state-error`'s `animation: shake` landed on the
// EXPANDED PANEL — the mini strip shaking on a failed transcription.
describe('the error rung is a first-class rung', () => {
  const GEO = require_(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));
  const SS = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
  const SM = readFileSync(path.resolve(DESKTOP, 'css', 'surface-morph.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, '');
  const CP = readFileSync(path.resolve(DESKTOP, 'css', 'collapsed-pill.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, '');

  it('the geometry ladder knows it — so the glass follows the box', () => {
    expect(GEO.RUNGS.error, 'RUNGS.error exists').toBeTruthy();
    expect(GEO.RUNGS.error).toEqual({ w: 132, h: 46 });   // the open pill's one size
    // The fallback that used to fire, proven by running it: an unknown rung
    // silently becomes the bar, which is a 46x7 sliver.
    const bar = GEO.shapeForRung('nonsense-rung', { x: 0, y: 0, width: 300, height: 130 });
    const err = GEO.shapeForRung('error', { x: 0, y: 0, width: 300, height: 130 });
    expect(bar.w, 'an unknown rung falls back to the bar').toBe(GEO.RUNGS.bar.w);
    expect(err.w, 'error no longer does').toBe(132);
    expect(err.h).toBe(46);
  });

  it('the size ladder knows it — so the class matches the geometry', () => {
    expect(SS).toContain("error:      'is-error',");
    expect(SM).toContain('.surface.is-error{width:132px;height:46px;border-radius:999px;}');
    // Every rung in SIZE_CLASS must have a shape, or its mask falls back.
    const names = (SS.match(/^\s{4}(\w+):\s+'is-[\w-]+',/gm) || [])
      .map((l) => l.trim().split(':')[0]);
    expect(names.length).toBeGreaterThan(5);
    for (const n of names) {
      if (n === 'panel') continue;            // the panel is full-bleed, not a rung shape
      expect(GEO.RUNGS[n], `SIZE_CLASS.${n} has no RUNGS entry`).toBeTruthy();
    }
  });

  it('ONE owner for the box — the state no longer sizes itself', () => {
    // `.pill.state-error { width: 135px; height: 44px }` was the second owner.
    const rule = CP.slice(CP.indexOf('.pill.state-error{'), CP.indexOf('@keyframesshake'));
    expect(rule, 'the state keeps its signal').toContain('border-radius:999px;');
    expect(rule, 'but not the box').not.toMatch(/width:\s*135px/);
    expect(rule).not.toMatch(/height:\s*44px/);
  });

  it('the shake does not play on the expanded panel', () => {
    // floating-btn sets state-error unconditionally; surface-state correctly
    // refuses to swap the rung while expanded — so the animation landed on the
    // panel and the whole strip shook.
    expect(CP, 'the shake still exists for the pill').toContain('animation:shake0.38s');
    expect(SM).toContain('body.qm-expanded.pill.state-error,');
    expect(SM).toContain('.pill.surface.is-panel.state-error{animation:none!important;');
  });

  it('on glass the error is LIGHT, not a fill the floor overrides', () => {
    // Its no-glass ground is #0a0a0b, and the luminosity floor outranks it —
    // so on glass the error had no ground AND (with the mask on the bar) no
    // glass. Same treatment mode-command's blue gets.
    expect(SM).toContain('body.qm-glass:not(.qm-expanded):not(.qm-morphing).pill.state-error{background:transparent!important;');
    expect(SM).toContain('inset0001.5pxrgba(248,113,113,0.55),');
    // The floor's VALUE changed when the tint slider learned to reach the
    // collapsed rungs: it now paints the slider's shade first, with the old 7%
    // white surviving as the fallback for a window whose vars never arrive.
    // What this test guards is unchanged — the floor exists and outranks the
    // error rung's fill, which is why the error must be light, not ground.
    expect(SM, 'the floor is still the floor').toContain('background:var(--qm-glass-shade,rgba(255,255,255,0.07))!important;');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// IS THE DRIVER ACTUALLY CONNECTED?
// ════════════════════════════════════════════════════════════════════════════
//
// The field symptom that led here: main logs `[pill] renderer error state`, so
// `notify()` runs and sends `pill-notify` — and NOTHING appears, on any surface,
// with no `[notify]` trace line either. Every existing driver test calls
// `driver.push()` directly, so "the driver works" and "the driver is WIRED TO
// MAIN" were never separated. These separate them.
describe.skipIf(!HAS_DOM)('the driver is connected to main', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); delete window.QMSurface; delete window.floatAPI; delete window.QMNotify; });

  it('installs, publishes itself, and SUBSCRIBES', () => {
    const { driver, calls } = fixture();
    expect(driver, 'installPillDriver returned a driver').toBeTruthy();
    // The last statement of installPillDriver. If anything before it throws,
    // the boot try/catch swallows it and the pill runs with no notifier at all.
    expect(window.QMNotify, 'window.QMNotify is published').toBe(driver);
    expect(typeof calls.deliver, 'onPillNotify was subscribed').toBe('function');
  });

  it('a delivery from main reaches the queue and is traced', () => {
    const { calls } = fixture();
    calls.deliver({ tier: 'failure', title: 'Dictation could not start' });
    expect(calls.trace.length, 'the route was reported to main').toBe(1);
    expect(calls.trace[0].tier).toBe('failure');
    expect(calls.trace[0].route, 'and it names where it went').toBeTruthy();
  });

  it('a THROW inside push is reported, not swallowed', () => {
    const { calls } = fixture();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A shape that makes normalize's own work blow up mid-push.
    calls.deliver(Object.defineProperty({}, 'title', {
      get() { throw new Error('boom'); },
    }));
    // Either it survived (normalize coerced it) or it was reported — never
    // silent, which is what made this class of bug invisible.
    expect(err.mock.calls.length + calls.trace.length).toBeGreaterThan(0);
    err.mockRestore();
  });

  it('the trace names the RUNG a notification is waiting behind', () => {
    // "Nothing appeared" and "it is queued behind the error rung" are the same
    // observation from outside — so the queued route says which.
    const { calls } = fixture();
    window.QMSurface.state = 'processing';        // not a resting rung
    calls.deliver({ tier: 'informational', title: 'held' });
    expect(calls.trace[0].route).toContain('queued behind');
    expect(calls.trace[0].route).toContain('processing');
  });

  it('a FAILURE delivery clears the error glyph before routing', () => {
    const { calls } = fixture();
    let cleared = 0;
    window.__qmClearPillError = () => { cleared++; return true; };
    calls.deliver({ tier: 'failure', title: 'x' });
    expect(cleared, 'the wordless × is dropped, not queued behind').toBe(1);
    delete window.__qmClearPillError;
  });
});

// ════════════════════════════════════════════════════════════════════════════
// SAYING NOTHING MUST PRODUCE THE SAME RESULT TWICE
// ════════════════════════════════════════════════════════════════════════════
//
// Reported as "the error state doesn't always happen — first time nothing,
// second time it errors, third time nothing". It was a coin flip on the VAD:
//
//   spoken=false → `rec.onstop`'s `!chunks.length || !spoken` branch, which
//                  returned to idle IN SILENCE
//   spoken=true  → the server, which answers "No speech detected" and errors
//
// Same key press, two outcomes, one of them mute. The branch now says the same
// thing the server path says.
describe('an empty dictation is told, not swallowed', () => {
  const FB = readFileSync(path.resolve(DESKTOP, 'floating-btn.js'), 'utf8');
  const FBS = FB.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');
  const PILL = readFileSync(path.resolve(DESKTOP, 'ipc', 'pill.js'), 'utf8');

  it('the silent branch now reports, exactly like the server path', () => {
    const empty = FBS.slice(FBS.indexOf('if(!chunks.length||!spoken){'));
    const head = empty.slice(0, empty.indexOf('constisDict'));
    // It goes home in silence for one case only: a press taken back moments
    // after it was made (hotkey-spam.test.js). Anything held longer is told.
    const takenBack = 'if(_heldMs<QUICK_TAKE_BACK_MS){returnToIdle();return;}';
    expect(head).toContain(takenBack);
    const told = head.slice(head.indexOf(takenBack) + takenBack.length);
    expect(told, 'it no longer just goes home').not.toContain('returnToIdle();return;');
    expect(told).toContain("setState(S.ERROR,{message:'Nothingheard'});");
    expect(head).toContain("window.floatAPI.reportPillError?.('nothing-heard');");
    // …and the strip's relay is dismissed, or it sits on "Transcribing…".
    expect(head).toContain('_dictStripHide();');
  });

  it('both empty paths speak the SAME vocabulary', () => {
    // The `!transcript` branch already said 'nothing-heard'; the earlier one
    // said nothing at all. Two reports, one word.
    const hits = (FB.match(/reportPillError\?\.\('nothing-heard'\)/g) || []);
    expect(hits.length, 'both branches report it').toBe(2);
  });

  it('the user is shown a sentence, not the reason code', () => {
    // The subtitle used to be the raw string — people were shown
    // "transcription-failed" and "nothing-heard".
    expect(PILL).toContain("'nothing-heard': {");
    expect(PILL).toContain("title: 'Nothing heard',");
    expect(PILL).toContain("'transcription-failed': {");
  });

  /**
   * …AND IT FITS ON ONE LINE. `.qn-card` is a 46px capsule measured with title
   * and sub laid INLINE — the pair end to end against a 430px cap, not each on
   * its own. "Dictation could not start" + "The transcription service could not
   * read that" is 69 characters, so it blew the cap, fell into the wrap path,
   * and rendered as two ragged lines with "that" orphaned on the second.
   * Wrapping is the card's degraded state; copy that triggers it is the defect.
   */
  it('and short enough that the card does not wrap', () => {
    const block = PILL.slice(PILL.indexOf('const REASON = {'), PILL.indexOf('notify({\n      tier: \'failure\''));
    for (const m of block.matchAll(/(?:title|sub): '([^']*)'/g)) {
      expect(m[1].length, `"${m[1]}" is long enough to wrap the card`).toBeLessThanOrEqual(26);
    }
    // A server-supplied sentence is the one case the card cannot control, so it
    // is cut short rather than allowed to blow the layout apart.
    expect(PILL, 'the raw-message fallback is capped tighter than the card')
      .toContain("sub: String(message || '').slice(0, 48),");
  });

  it('main says when it drops a notification, and when it sends one', () => {
    // Four silent early returns meant "main never sent it" and "the renderer
    // never showed it" were the same absence in the log.
    expect(PILL).toContain("console.log('[notify] dropped — no strip window');");
    expect(PILL).toContain("console.log('[notify] dropped — normalize threw:'");
    expect(PILL).toContain("console.log('[notify] dropped — no title');");
    expect(PILL).toContain("console.log('[notify] dropped — send threw:'");
    expect(PILL).toContain('console.log(`[notify] sent ${normalized.id} (${normalized.tier})');
  });
});

// ── ONE OBJECT, ONE CLOCK ────────────────────────────────────────────────────
//
// Reported as "when the pill expands it's not smooth, and going back isn't
// either". Neither half was a dropped frame. Both were the box and the acrylic
// mask running the same curve over DIFFERENT DURATIONS:
//
//   open   box `.pill.is-notify { width 0.384s }`   mask LADDER_MS 500ms
//   close  box `.surface { width .50s }`            mask held 520ms, then 500ms
//
// Opening, the mask kept creeping for 116ms after the content had settled.
// Closing was worse: the report was deferred by `settleMs` so the mask did not
// even start until the box had nearly finished, landed ~400ms late, and was
// clamped mid-flight when the window restored its resting width under it
// (`_collapsedGlassShape` caps the capsule at `windowWidth - 8`).
//
// The numbers below are the contract. If a CSS duration changes, one of these
// fails and names the other half that has to change with it.
describe('the box and the glass move on one clock', () => {
  const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const rd = (...p) => readFileSync(path.join(DESKTOP, ...p), 'utf8');
  const PILL_CSS = rd('css', 'collapsed-pill.css');
  const MORPH_CSS = rd('css', 'surface-morph.css');
  const WM = rd('lib', 'windowManager.js');

  it('the toast’s CSS transition IS TIMING.swellMs', () => {
    const rule = PILL_CSS.slice(PILL_CSS.indexOf('.pill.is-notify {'));
    const secs = rule.slice(0, rule.indexOf('}')).match(/width\s+([\d.]+)s/);
    expect(secs, '.pill.is-notify must declare a width transition').toBeTruthy();
    expect(Math.round(parseFloat(secs[1]) * 1000)).toBe(N.TIMING.swellMs);
  });

  it('the ladder’s CSS transition IS TIMING.ladderMs, and windowManager agrees', () => {
    const surfaceRule = MORPH_CSS.slice(MORPH_CSS.indexOf('.surface {'));
    // `.50s` and `0.5s` are the same number; parseFloat reads both once the
    // leading dot is given a zero to hang off.
    const secs = surfaceRule.slice(0, surfaceRule.indexOf('}')).match(/width\s+(\d*\.?\d+)s/);
    expect(secs, '.surface must declare a width transition').toBeTruthy();
    expect(Math.round(parseFloat(secs[1]) * 1000)).toBe(N.TIMING.ladderMs);
    expect(WM).toMatch(new RegExp('const LADDER_MS = ' + N.TIMING.ladderMs + '\\b'));
  });

  it('the open hands the mask the toast’s clock, not the ladder’s', () => {
    const src = rd('lib', 'pillNotify.js');
    const fn = src.slice(src.indexOf('function sizeShell'), src.indexOf('function fitToContent'));
    expect(fn).toMatch(/setState\('notify', \{ glassMs: TIMING\.swellMs \}\)/);
  });

  it('the close hands it the ladder’s, with no hold in front of it', () => {
    const src = rd('lib', 'pillNotify.js');
    const fn = src.slice(src.indexOf('function closeToast'), src.indexOf('function _armTick'));
    expect(fn).toMatch(/setState\(next, \{ glassMs: TIMING\.ladderMs \}\)/);
    expect(fn).not.toMatch(/holdGlass/);
  });

  it('the duration survives every hop from the renderer to the mask', () => {
    expect(rd('surface-state.js'), 'setState stores it for the rung')
      .toMatch(/rungMs = \(opts && Number\.isFinite\(opts\.glassMs\)/);
    expect(rd('surface-state.js'), 'and every report of that rung carries it')
      .toMatch(/reportRung\?\.\(cur, w, h, false, rungMs, cut, mode\)/);
    expect(rd('preload-strip.js'), 'the bridge forwards it')
      .toMatch(/ms: Number\.isFinite\(ms\) \? ms : null/);
    expect(rd('ipc', 'pill.js'), 'main keeps the whole report, duration included')
      .toMatch(/if \(r && r\.rung\) state\.pillRung = r;/);
    expect(WM, 'and the mask eases over it').toMatch(/ms: _rungMs, easing: 'linear'/);
  });

  // A rung that declares nothing still gets the ladder — the hover pill, the
  // dictation pill, every rung that is not the toast.
  it('a rung with no declared clock still eases on the ladder’s', () => {
    expect(rd('surface-state.js')).toMatch(/: null;/);
    expect(WM).toMatch(/\? m : LADDER_MS/);
  });
});

// ── THE FAILURE TINT IS A SILHOUETTE, NOT AN EPITAPH ─────────────────────────
//
// Two field reports, one element. `.qn-res` is `inset: 0` on the surface with
// `border-radius: inherit` — a rim plus a faint inner bloom, and the only thing
// in the design that reads as a red silhouette. It was:
//
//   · switched on in `closeToast`, so it appeared only AFTER the toast had gone
//     home — "the silhouette didn't surround the pill; it collapsed, and only
//     then did the red appear". The toast itself carried a 1px border-colour
//     swap at 0.34 alpha, which is not a silhouette;
//   · scoped to nothing, so for the whole 20s it lived it drew that rim around
//     WHATEVER rung the pill was on — captured in the field as the dictation
//     waveform pill wearing a failure outline, telling the user their dictation
//     was failing when nothing was wrong with it.
//
// The CSS comment had the rule written down the whole time: "a rim plus a faint
// inner bloom tints the object at every size it passes through". The toast is
// one of those sizes; a live dictation is not.
describe('the failure tint covers the failure, and nothing else', () => {
  const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const rd = (...p) => readFileSync(path.join(DESKTOP, ...p), 'utf8');

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); delete window.QMSurface; delete window.floatAPI; delete window.QMNotify; });

  it('is on while the failure toast is still up', () => {
    const { driver } = fixture();
    const res = document.getElementById('qnResidual');
    expect(res.classList.contains('on')).toBe(false);

    driver.push({ tier: 'failure', title: 'Could not reach the server' });
    // Immediately — not after the hold, and not after the close.
    expect(res.classList.contains('on'), 'the rim arrives WITH the failure').toBe(true);
    expect(res.className).toMatch(/tone-failure/);
  });

  it('goes with the SENTENCE, not after the box has narrowed', () => {
    const { driver } = fixture();
    const res = document.getElementById('qnResidual');
    const surface = document.getElementById('pill');
    driver.push({ tier: 'failure', title: 'Could not reach the server' });
    vi.advanceTimersByTime(N.TIERS.failure.holdMs + 5);
    // The close has begun: text out, box still wide — and the rim already
    // fading, over the same 0.20s, instead of being cut at the class swap.
    expect(res.classList.contains('on')).toBe(false);
    expect(surface.style.width).not.toBe('');
  });

  it('leaves nothing on the resting pill', () => {
    const { driver } = fixture();
    const res = document.getElementById('qnResidual');
    driver.push({ tier: 'failure', title: 'nope' });
    vi.advanceTimersByTime(N.TIERS.failure.holdMs + N.TIMING.fadeOutMs + N.TIMING.settleMs + 100);
    expect(res.classList.contains('on')).toBe(false);
    expect(res.className, 'and no tone class either').toBe('qn-res');
  });

  it('never arms for a tier that does not tint', () => {
    const { driver } = fixture();
    const res = document.getElementById('qnResidual');
    driver.push({ tier: 'informational', title: 'saved' });
    expect(res.classList.contains('on')).toBe(false);
    driver.push({ tier: 'ambient', title: 'indent: 2' });
    expect(res.classList.contains('on')).toBe(false);
  });

  // A failure swapping in behind an informational must tint; an informational
  // swapping in behind a failure must UNtint. `_armTint` clears on both edges.
  it('follows a swap in both directions', () => {
    const { driver } = fixture();
    const res = document.getElementById('qnResidual');
    driver.push({ tier: 'informational', title: 'first' });
    driver.push({ tier: 'failure', title: 'second' });
    vi.advanceTimersByTime(N.TIERS.informational.holdMs + N.TIMING.fadeOutMs + 20);
    expect(res.classList.contains('on'), 'the failure swapped in and tinted').toBe(true);
  });

  it('is armed at OPEN and cleared at the top of the close', () => {
    const src = rd('lib', 'pillNotify.js');
    const open = src.slice(src.indexOf('function openToast'), src.indexOf('function _holdInteractive'));
    expect(open).toMatch(/_armTint\(item\)/);
    const close = src.slice(src.indexOf('function closeToast'), src.indexOf('function _armTick'));
    expect(close).toMatch(/_clearTint\(\)/);
    // With the text, so it fades on its own transition rather than being cut.
    expect(close.indexOf('_clearTint()')).toBeLessThan(close.indexOf("surface.style.width = ''"));
  });

  it('kept no machinery the marker needed and the tint does not', () => {
    const src = rd('lib', 'pillNotify.js');
    expect(src, 'no self-expiry timer').not.toMatch(/RESIDUAL_MAX_MS/);
    expect(src, 'no drain-on-open').not.toMatch(/drainResidual/);
    expect(src, 'and the queue owes nothing on `done`').not.toMatch(/\.residual\) residual =/);
  });

  // The rung scoping is CSS, because it has to hold for every frame of every
  // transition — a JS guard only runs when something thinks to ask.
  it('paints on its own toast and on no other rung', () => {
    const css = rd('css', 'collapsed-pill.css');
    expect(css, 'off by default').toMatch(/\.qn-res\.on \{ opacity: 0; \}/);
    const scoped = css.slice(css.indexOf('.qn-res.on { opacity: 0; }'));
    const rule = scoped.slice(0, scoped.indexOf('opacity: 1') + 12);
    expect(rule).toMatch(/\.surface\.is-notify \.qn-res\.on/);
    // Not the resting rungs, and not anything the user drives.
    for (const rung of ['is-bar', 'is-pill', 'is-dictation', 'is-command', 'is-processing', 'is-busy']) {
      expect(rule, `${rung} must not carry a failure tint`).not.toContain(rung);
    }
  });
});


/**
 * "The View button, when I click it, does nothing." The finish notice REPLACES
 * "Writing up your meeting notes" in place (same key). That card has no buttons,
 * so the pill stayed click-through; only a fresh `open` took the click-through
 * latch, so View was drawn under a window that let the click fall through.
 */
describe.skipIf(!HAS_DOM)('a notice that gains a button in place becomes clickable', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); delete window.QMSurface; delete window.floatAPI; delete window.QMNotify; });

  it('"Writing up…" → "Meeting notes saved" with View takes the mouse', () => {
    const { driver, calls } = fixture();
    driver.push({ tier: 'actionable', tone: 'info', key: 'meeting-finish', title: 'Writing up your meeting notes', expiresIn: 60000 });
    vi.advanceTimersByTime(N.revealDelayMs() + 10);
    expect(calls.interactive).not.toContain(true);   // nothing to click yet

    driver.push({ tier: 'actionable', tone: 'success', key: 'meeting-finish', title: 'Meeting notes saved', expiresIn: 12000, actions: [{ id: 'view', label: 'View', primary: true }] });
    expect(calls.interactive).toContain(true);
  });

  it('the buttons are the quiet part of the notice', () => {
    const css = readFileSync(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'), 'css/collapsed-pill.css'), 'utf8');
    const rule = css.slice(css.indexOf('.qn-btn {'), css.indexOf('.qn-btn {') + 400);
    expect(rule).toMatch(/font-size: 10\.5px/);
    expect(rule).toMatch(/padding: 3px 9px/);
  });
});
