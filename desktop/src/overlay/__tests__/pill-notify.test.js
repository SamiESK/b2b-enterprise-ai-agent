import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const N = require_(path.join(DESKTOP, 'lib', 'pillNotify.js'));

const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');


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
    expect(N.TIERS.failure.residual).toBeUndefined();
  });

  it('FAILURE and ACTIONABLE are sticky — they are never the ones dropped', () => {
    expect(N.TIERS.failure.sticky).toBe(true);
    expect(N.TIERS.actionable.sticky).toBe(true);
    expect(N.TIERS.informational.sticky).toBe(false);
  });

  it('speaks the vocabularies already in the codebase', () => {
    expect(N.tierFor('error').id).toBe('failure');
    expect(N.tierFor('info').id).toBe('informational');
    expect(N.tierFor('ok').id).toBe('ambient');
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
    expect(opsOf()).toEqual(['open']);
    t += 2600;
    q.tick();
    const ops = q.drain();
    expect(ops.map((o) => o.op)).toEqual(['done', 'swap']);
    expect(ops[1].item.title).toBe('second');
    expect(ops.map((o) => o.op)).not.toContain('close');
  });

  it('AMBIENT never queues behind anything and cannot interrupt', () => {
    q.push(mk({ title: 'informational' }));
    expect(opsOf()).toEqual(['open']);
    const r = q.push({ tier: 'ambient', title: 'word learned' });
    expect(r.route).toBe('ambient');
    expect(opsOf()).toEqual(['ambient']);
    expect(q.peek().title).toBe('informational');
    expect(q.waiting()).toBe(0);
  });

  it('ambient still plays while the surface is unavailable (it takes no rung)', () => {
    q.setAvailable(false);
    q.push(mk({ title: 'waits' }));
    expect(opsOf()).toEqual([]);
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

  it('a stood-down item is not current: a repeat of it queues, it is not drawn', () => {
    q.push(mk({ tier: 'failure', key: 'mic-error', title: 'Nothing heard' }));
    expect(opsOf()).toEqual(['open']);
    q.setAvailable(false);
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
    expect(q.tick()).toBe(false);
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
    t += 100_000;
    expect(q.tick()).toBe(false);
    q.resume();
    t += 1599;
    expect(q.tick()).toBe(false);
    t += 1;
    expect(q.tick()).toBe(true);
  });

  it('hover cannot pause an ACTIONABLE (there is no timer to pause)', () => {
    q.push({ tier: 'actionable', title: 'x', actions: [{ id: 'a', label: 'A' }] });
    q.drain();
    expect(q.pause()).toBe(false);
  });
});


describe('sizing — the toast measures its own text', () => {
  it('the shell is never narrower than the card it has to contain', () => {
    for (const w of [10, 100, 200, 340, 480, 900]) {
      const card = { w, h: 30 };
      const shell = N.shellBox(card, { capW: N.contentCapWidth(N.BOX.windowMax) });
      const fits = N.canReveal(shell, card);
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
    expect(p.close.fadeOutMs).toBeGreaterThan(0);
    expect(p.close.fadeOutMs).toBeLessThan(p.close.settleMs);
  });

  it('a SWAP fades the outgoing text out FIRST, then reveals', () => {
    const item = N.normalize({ tier: 'informational', title: 'x' });
    const same = N.plan(item, { swap: true });
    expect(same.swellMs).toBe(0);
    expect(same.fadeOutFirstMs).toBe(N.TIMING.fadeOutMs);
    expect(same.revealDelayMs).toBe(N.TIMING.fadeOutMs + N.TIMING.swapMs);

    const moved = N.plan(item, { swap: true, boxMoved: true });
    expect(moved.swellMs).toBe(N.TIMING.swellMs);
    expect(moved.revealDelayMs).toBe(N.TIMING.fadeOutMs + N.revealDelayMs());
    expect(moved.revealDelayMs).toBeGreaterThan(same.revealDelayMs);
  });
});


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
    onPillNotify: (cb) => { calls.deliver = cb; },
    notifyTrace: (d) => calls.trace.push(d),
  };
  const driver = N.installPillDriver(document, window);
  return { driver, calls, surface: document.getElementById('pill'), card: document.getElementById('qnCard') };
}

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
    expect(seen[0].width).toBe('');
    expect(seen[0].measuring).toBe(true);
    expect(parseInt(surface.style.width, 10)).toBe(260);
    expect(region.classList.contains('qn-measure')).toBe(false);
  });

  it('does not reveal the text until the box can contain it', () => {
    const { driver, surface, card } = fixture();
    driver.push({ tier: 'informational', title: 'hello there' });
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
    vi.advanceTimersByTime(N.TIERS.informational.holdMs - N.revealDelayMs() - 10 + 5);
    expect(card.classList.contains('in')).toBe(false);
    expect(surface.style.width).not.toBe('');
    expect(calls.setState).toHaveLength(0);

    vi.advanceTimersByTime(N.TIMING.fadeOutMs + 5);
    expect(surface.style.width).toBe('');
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
    for (let i = 0; i < 40; i++) {
      vi.advanceTimersByTime(80);
      widths.push(surface.style.width);
    }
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
    expect(res.classList.contains('on'), 'and gone once it returns').toBe(false);
  });

  it('stands down when the user takes the pill for something of their own', () => {
    const { driver } = fixture();
    driver.push({ tier: 'informational', title: 'hello' });
    expect(driver.owns()).toBe(true);
    driver.onSurfaceState('dictation');
    expect(driver.owns()).toBe(false);
    expect(document.getElementById('regionNotify').classList.contains('visible')).toBe(false);
  });

  it('a repeat of a stood-down notice is not drawn over the user\'s rung', () => {
    const { driver, calls, card } = fixture();
    const nothingHeard = { tier: 'failure', icon: 'micOff', key: 'mic-error', title: 'Nothing heard', sub: 'No speech detected' };
    driver.push(nothingHeard);
    vi.advanceTimersByTime(N.revealDelayMs() + 10);
    expect(card.classList.contains('in')).toBe(true);

    window.QMSurface.state = 'dictation';
    driver.onSurfaceState('dictation');
    calls.setState.length = 0;

    driver.push(nothingHeard);
    vi.advanceTimersByTime(N.revealDelayMs() + 10);
    expect(card.classList.contains('in'), 'drawn over the listening pill').toBe(false);
    expect(document.getElementById('regionNotify').classList.contains('visible')).toBe(false);

    vi.advanceTimersByTime(N.TIERS.failure.holdMs + N.TIMING.fadeOutMs + 100);
    expect(calls.setState.map(([s]) => s), 'nothing put the bar back mid-dictation').not.toContain('bar');
  });
});


describe('wiring', () => {
  it('surface-state.js carries the notify rung and leaves its measured box alone', () => {
    const src = read('surface-state.js');
    expect(src).toMatch(/notify:\s*'is-notify'/);
    expect(src).toMatch(/case 'notify':\s*return 'notify'/);
    expect(src).toMatch(/notify:\s*_el\('regionNotify'\)/);
    expect(src).toMatch(/else if \(next === 'notify'\)/);
  });

  it('surface-state.js can DEFER the rung report so the glass leads on the way back', () => {
    const src = read('surface-state.js');
    expect(src).toMatch(/holdGlass/);
    expect(src).toMatch(/function reportSize\(\)/);
    expect(src).toMatch(/if \(holdTimer\) \{ clearTimeout\(holdTimer\); holdTimer = null; \}/);
    expect(src).toMatch(/onState/);
  });

  it('the CSS swell duration matches TIMING.swellMs (the reveal is timed off it)', () => {
    const css = read('css/collapsed-pill.css');
    const rule = css.slice(css.indexOf('.pill.is-notify {')).slice(0, 800);
    const m = rule.match(/width\s+(\d*\.?\d+)s/);
    expect(m, 'no width transition on .pill.is-notify').toBeTruthy();
    expect(Math.round(parseFloat(m[1]) * 1000)).toBe(N.TIMING.swellMs);
    expect(N.TIMING.swellMs).toBe(Math.round(620 * 0.62));
    expect(css).toMatch(/\.pill\.is-notify \{/);
  });

  it('the card is width:max-content — the shrink-to-fit bug, in CSS', () => {
    const css = read('css/collapsed-pill.css');
    const block = css.slice(css.indexOf('.qn-card {'), css.indexOf('.qn-card.in'));
    expect(block).toMatch(/width:\s*max-content/);
    expect(block).toMatch(/opacity:\s*0/);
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
    expect(src).not.toMatch(/!_dictToastActive && !_mpInteractiveHeld/);
    expect((src.match(/_pillNeedsMouse\(\)/g) || []).length).toBeGreaterThanOrEqual(4);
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
    expect(src.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')).not.toMatch(/state\.pillRung = \{ \.\.\.r, w:/);
    const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
    const fn = cutBetween(ss, 'function paintBusyWidth', 'let _repaint = null;');
    expect(fn).toMatch(/_trackBoxToGlass\(\)/);
    expect(fn).toMatch(/if \(w === _lastPainted\) return;/);
    expect(src).toMatch(/ipcMain\.on\("pill-notify-action"/);
    expect(src).toMatch(/module\.exports = \{[^}]*notify/);
  });

  it('pillNotify never reaches for the backdrop addon (that door is lib/backdrop.js)', () => {
    expect(read('lib/pillNotify.js')).not.toMatch(/qm-backdrop/);
  });

  it('the driver measures before it grows', () => {
    const src = read('lib/pillNotify.js');
    const fn = src.slice(src.indexOf('function sizeShell'), src.indexOf('function reveal(item'));
    expect(fn.indexOf('measureCard(')).toBeLessThan(fn.indexOf('surface.style.width ='));
    expect(fn.indexOf('measureCard(')).toBeGreaterThan(-1);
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

describe('the detected-meeting prompt is a pill notification, not a window', () => {
  const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const read = (...p) => readFileSync(path.join(DESKTOP, ...p), 'utf8');
  const MEETING = read('ipc', 'meeting.js');

  it('the old toast module, window, markup and packaging entries are all gone', () => {
    for (const f of ['ipc/meetingToast.js', 'meeting-toast.html', 'preload-meeting-toast.js']) {
      expect(existsSync(path.join(DESKTOP, f)), `${f} still exists`).toBe(false);
    }
    expect(read('lib', 'appState.js')).not.toContain('meetingToastWindow');
    expect(read('lib', 'windowManager.js')).not.toContain('meetingToastWindow');
    expect(read('main.js')).not.toContain('ipcMeetingToast');
    expect(read('overlay.html')).not.toContain('id="meetingToastRecord"');
    expect(read('css', 'overlay', '12-toast.css')).not.toContain('.mtoast-btn');
    const pkg = JSON.parse(read('package.json'));
    expect(JSON.stringify(pkg)).not.toContain('meeting-toast');
  });

  it('pushes an ACTIONABLE card with Record + an explicit Not now', () => {
    const site = MEETING.slice(MEETING.indexOf("require('./pill').notify("));
    expect(site).toMatch(/tier:\s*'actionable'/);
    expect(site).toMatch(/id:\s*'record'.*primary:\s*true/s);
    expect(site).toMatch(/id:\s*'dismiss'/);
    expect(site).toMatch(/key:\s*`meeting-detect:\$\{app\}`/);
  });

  it('bounds the wait, because the pill is a SHARED surface', () => {
    const site = MEETING.slice(MEETING.indexOf("require('./pill').notify("));
    expect(site).toMatch(/expiresIn:\s*\d+/);
  });

  it('suppresses the app on an EXPLICIT dismiss only, never on a timeout', () => {
    const site = MEETING.slice(MEETING.indexOf("require('./pill').notify("));
    const handler = site.slice(site.indexOf('(action) =>'));
    expect(handler).toMatch(/action === 'dismiss'[\s\S]{0,400}suppressApp\(app\)/);
    expect(handler).not.toMatch(/expire[\s\S]{0,80}suppressApp/);
  });

  it('un-latches when there is nowhere to show it', () => {
    const site = MEETING.slice(MEETING.indexOf("require('./pill').notify("));
    expect(site).toMatch(/if \(!shown\) _notifiedApp = null;/);
  });

  it("keeps the Record destination the toast's button had", () => {
    expect(MEETING).toContain("state.sendToWindow(state.mainWindow, 'meeting:toast-record')");
    expect(read('preload.js')).toContain("onMeetingToastRecord");
    expect(read('src', 'overlay', 'notifications.js')).toMatch(/onMeetingToastRecord\?\.\(/);
  });
});

describe('surface-state always reconverges main on the live rung', () => {
  const SS = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)),
    '..', '..', '..', 'surface-state.js'), 'utf8');

  it('a superseded hold reports anyway — reportSize sends `cur`, never `next`', () => {
    const hold = SS.slice(SS.indexOf('if (hold > 0)'), SS.indexOf('} else {', SS.indexOf('if (hold > 0)')))
      .replace(/\/\/[^\n]*/g, '');
    expect(hold).not.toMatch(/if \(cur !== next\) return/);
    expect(hold).toMatch(/reportSize\(\)/);
    const report = SS.slice(SS.indexOf('function reportSize()'));
    expect(report.slice(0, report.indexOf('\n  }'))).toMatch(/reportRung\?\.\(cur,/);
  });

  it('a trailing report always runs, after any hold', () => {
    const set = SS.slice(SS.indexOf('function setState('));
    expect(set).toMatch(/convergeTimer = setTimeout\(/);
    expect(set).toMatch(/Math\.max\(hold, LADDER_MS\)/);
    expect(set).toMatch(/if \(convergeTimer\) \{ clearTimeout\(convergeTimer\)/);
  });

  it('waits out the ladder so it measures a SETTLED box', () => {
    const m = SS.match(/const LADDER_MS = (\d+)/);
    expect(m).toBeTruthy();
    const longest = Math.max(N.TIMING.swellMs, N.TIMING.ladderMs);
    expect(Number(m[1])).toBeGreaterThanOrEqual(longest);
  });
});

describe('the toast is the artifact’s toast', () => {
  const CSS = read('css/collapsed-pill.css');

  it('is a 46px capsule, not a card sized by its padding', () => {
    expect(N.BOX.padY).toBe(0);
    expect(N.BOX.minH).toBe(46);
    expect(N.shellBox({ w: 300, h: 46 }).h).toBe(46);
    const card = CSS.slice(CSS.indexOf('.qn-card {'), CSS.indexOf('.qn-card.in'));
    expect(card).toMatch(/height:\s*46px/);
    expect(card).toMatch(/padding:\s*0 15px/);
  });

  it('carries a 7px tier dot — no icon tile', () => {
    expect(CSS).toMatch(/\.qn-dot \{/);
    expect(CSS).not.toMatch(/\.qn-tile \{/);
    expect(read('mini-strip.html')).toMatch(/class="qn-dot" id="qnTile"/);
    const dot = CSS.slice(CSS.indexOf('.qn-dot {'), CSS.indexOf('}', CSS.indexOf('.qn-dot {')));
    expect(dot).toMatch(/width:\s*7px/);
    expect(dot).toMatch(/box-shadow:\s*0 0 10px currentColor/);
    expect(read('lib/pillNotify.js')).toMatch(/ICON_FOR_TIER/);
  });

  it('is one line: the sub follows the title, it does not stack under it', () => {
    const text = CSS.slice(CSS.indexOf('.qn-text {'), CSS.indexOf('.qn-title {'));
    expect(text).toMatch(/display:\s*flex/);
    expect(text).not.toMatch(/flex-direction:\s*column/);
    expect(CSS).toMatch(/\.qn-card\.qn-wrap \.qn-text \{[^}]*flex-direction:\s*column/);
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
    const src = read('lib/pillNotify.js');
    const fn = src.slice(src.indexOf('function paintTitle'), src.indexOf('function paintCard'));
    expect(fn).toMatch(/createTextNode/);
    expect(fn).not.toMatch(/innerHTML/);
    expect(N.normalize({ title: 'hello there', em: 'there' }).em).toBe('there');
    expect(N.normalize({ title: 'hello there', em: 'nope' }).em).toBe('');
  });

  it('the primary action is SOLID — the choice has to be obvious', () => {
    const btn = CSS.slice(CSS.indexOf('.qn-btn.primary {'), CSS.indexOf('.qn-btn.primary:hover'));
    expect(btn).toMatch(/background:\s*rgb\(var\(--qn/);
    expect(btn).not.toMatch(/rgba\(var\(--qn[^)]*\)[^)]*,\s*0\./);
  });

  it('uses the reference palette, and each tier defaults to its own colour', () => {
    expect(CSS).toMatch(/--qn-success:\s*94,231,208/);
    expect(CSS).toMatch(/--qn-info:\s*109,155,255/);
    expect(CSS).toMatch(/--qn-amber:\s*245,185,113/);
    expect(CSS).toMatch(/--qn-failure:\s*240,112,154/);
    expect(N.TIERS.ambient.tone).toBe('success');
    expect(N.TIERS.informational.tone).toBe('info');
    expect(N.TIERS.actionable.tone).toBe('amber');
    expect(N.TIERS.failure.tone).toBe('failure');
    for (const t of N.TIER_NAMES) {
      expect(CSS).toMatch(new RegExp(`\\.qn-tone-${N.TIERS[t].tone}\\s*\\{`));
      expect(CSS).toMatch(new RegExp(`\\.tone-${N.TIERS[t].tone}\\s*\\{`));
    }
  });

  it('the tier rides on the glass edge, from one rule', () => {
    expect(CSS).toMatch(/\.pill\.is-notify\[class\*="qn-tone-"\]/);
    expect(CSS).not.toMatch(/\.pill\.is-notify\.qn-tone-failure/);
    expect(CSS).toMatch(/\.surface\.is-notify\[class\*="qn-tone-"\]/);
  });

  it('feathers ONLY inside the padding — the whole sentence reads at rest', () => {
    const card = CSS.slice(CSS.indexOf('.qn-card {'), CSS.indexOf('.qn-card.in'));
    const ramp = card.match(/mask-image:\s*linear-gradient\(90deg,\s*transparent 0,\s*#000 (\d+)px/);
    expect(ramp, 'no feather on .qn-card').toBeTruthy();
    const padX = Number(card.match(/padding:\s*0 (\d+)px/)[1]);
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
    const res = CSS.slice(CSS.indexOf('.qn-res {'), CSS.indexOf('.qn-res.on'));
    expect(res).toMatch(/background:\s*transparent/);
    expect(res).toMatch(/box-shadow:\s*\n?\s*inset/);
  });

  it('wraps at the design cap, and the default cap is that same number', () => {
    expect(N.BOX.cardMax).toBe(430);
    expect(N.contentCapWidth(N.BOX.windowMax)).toBe(430);
    expect(N.shellBox({ w: 5000, h: 46 }).w).toBe(430);
    expect(N.BOX.minW).toBe(170);
    expect(N.contentCapWidth(N.windowWidthFor(430))).toBeGreaterThanOrEqual(430);
  });
});

describe('a close cannot reach past the toast that replaced it', () => {
  const SRC = read('lib/pillNotify.js');

  it('the window-restore is tracked and refuses to run under a live toast', () => {
    const body = SRC.slice(SRC.indexOf('settleTimer = setTimeout('), SRC.indexOf('}, TIMING.settleMs + 20)'));
    expect(body).toMatch(/if \(ownsSurface\) return;/);
    expect(body.indexOf('if (ownsSurface) return;')).toBeLessThan(body.indexOf('setBusyWidth'));
    expect(SRC).toMatch(/let settleTimer = null;/);
  });

  it('opening cancels BOTH of a previous close’s pending steps', () => {
    const open = SRC.slice(SRC.indexOf('function openToast('), SRC.indexOf('function closeToast('));
    const head = open.slice(0, open.indexOf('if (!swap)'));
    expect(head).toMatch(/closeTimer = _clearTimer\(closeTimer\)/);
    expect(head).toMatch(/settleTimer = _clearTimer\(settleTimer\)/);
  });
});

describe('surface-state reports the transition’s target, not its first frame', () => {
  const SS = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)),
    '..', '..', '..', 'surface-state.js'), 'utf8');
  const REPORT = cutBetween(SS, 'function reportSize()', 'function onState(fn) {');

  it('prefers the inline size — which is exactly the two measured rungs', () => {
    expect(REPORT).toMatch(/parseFloat\(/);
    expect(REPORT).toMatch(/surface\.style\.width/);
    expect(REPORT).toMatch(/surface\.style\.height/);
    expect(REPORT).toMatch(/\|\|\s*surface\.offsetWidth/);
    expect(REPORT).toMatch(/\|\|\s*surface\.offsetHeight/);
    expect(REPORT).toMatch(/reportRung\?\.\(cur, w, h, false, rungMs, cut, mode\)/);
  });

  it('pillNotify writes that inline size BEFORE the rung swap', () => {
    const src = read('lib/pillNotify.js');
    const fn = src.slice(src.indexOf('function sizeShell'), src.indexOf('function reveal(item'));
    expect(fn.indexOf('surface.style.width =')).toBeLessThan(fn.indexOf("setState('notify'"));
    expect(fn.indexOf('surface.style.height =')).toBeLessThan(fn.indexOf("setState('notify'"));
  });
});

const CSS = read("css/collapsed-pill.css");
describe("the window has to actually make room", () => {
  const SRC = read('lib/pillNotify.js');
  const FN = SRC.slice(SRC.indexOf('function ensureFits()'), SRC.indexOf('function reveal(item'));

  it('compares the shell against the WINDOW, not against the card', () => {
    expect(FN).toMatch(/contentCapWidth\(_num\(H\.innerWidth/);
    expect(FN).toMatch(/lastShell\.w <= room/);
    expect(FN).toMatch(/setBusyWidth\(windowWidthFor\(lastShell\.w\)\)/);
  });

  it('retries, but bounded — a refusing main must not spin for the whole hold', () => {
    expect(FN).toMatch(/\+\+fitTries < \d+/);
    expect(FN).toMatch(/fitTimer = setTimeout\(ensureFits/);
    expect(SRC).toMatch(/let fitTimer = null;/);
    const close = cutBetween(SRC, 'function closeToast()', 'function _armTick() {');
    expect(close).toMatch(/fitTimer = _clearTimer\(fitTimer\)/);
  });

  it('sizeShell ends by checking, and a resize re-checks', () => {
    const size = SRC.slice(SRC.indexOf('function sizeShell'), SRC.indexOf('function ensureFits()'));
    expect(size.indexOf('ensureFits()')).toBeGreaterThan(size.indexOf("setState('notify')"));
    expect(SRC).toMatch(/addEventListener\('resize', \(\) => ensureFits\(\)\)/);
  });

  it('a too-narrow box clips its sentence — it never paints it over a button', () => {
    const text = CSS.slice(CSS.indexOf('.qn-text {'), CSS.indexOf('.qn-title {'));
    expect(text).toMatch(/min-width:\s*0/);
    expect(text).toMatch(/overflow:\s*hidden/);
  });
});

describe('nothing may renegotiate the card’s width', () => {
  const CARD = read('css/collapsed-pill.css')
    .slice(read('css/collapsed-pill.css').indexOf('.qn-card {'),
           read('css/collapsed-pill.css').indexOf('.qn-card.in'));

  it('the card is flex:0 0 auto — its width is JS-owned in both directions', () => {
    expect(CARD).toMatch(/flex:\s*0 0 auto/);
    expect(CARD).toMatch(/width:\s*max-content/);
  });

  it('and if it ever clips, it MUST still be unshrinkable', () => {
    if (/overflow:\s*(hidden|clip|auto|scroll)/.test(CARD)) {
      expect(CARD).toMatch(/flex:\s*0 0 auto|flex-shrink:\s*0/);
    }
  });

  it('the measurement really does read max-content, unbounded', () => {
    const src = read('lib/pillNotify.js');
    const fn = src.slice(src.indexOf('function measureCard'), src.indexOf('function sizeShell'));
    expect(fn).toMatch(/card\.style\.width = 'max-content'/);
    expect(fn).toMatch(/card\.style\.maxWidth = 'none'/);
    expect(fn).toMatch(/qn-measure/);
  });
});

describe('one horizontal inset, and the layout gets the last word', () => {
  const CSS2 = read('css/collapsed-pill.css');

  it('the card owns the inset; nothing between it and the shell adds any', () => {
    const at = CSS2.indexOf('.qn-region {');
    const region = CSS2.slice(at, CSS2.indexOf('}', at) + 1);
    expect(region).toMatch(/padding:\s*0\s*;/);
    expect(N.BOX.padX).toBe(0);
    const card = CSS2.slice(CSS2.indexOf('.qn-card {'), CSS2.indexOf('.qn-card.in'));
    expect(card).toMatch(/padding:\s*0 15px/);
  });

  it('fitToContent measures the DEFICIT and grows by it', () => {
    const src = read('lib/pillNotify.js');
    const fn = src.slice(src.indexOf('function fitToContent()'), src.indexOf('function ensureFits()'));
    expect(fn).toMatch(/scrollWidth/);
    expect(fn).toMatch(/clientWidth/);
    expect(fn).toMatch(/over\(textEl\)/);
    expect(fn).toMatch(/Math\.min\(lastShell\.w \+ short \+ \d+, capW\)/);
    expect(fn).toMatch(/qn-wrap/);
    expect(fn).toMatch(/reportSize/);
  });

  it('it runs when the card is actually laid out — not before', () => {
    const src = read('lib/pillNotify.js');
    const reveal = src.slice(src.indexOf('function reveal(item'), src.indexOf('function openToast('));
    expect(reveal.indexOf('fitToContent()')).toBeGreaterThan(reveal.indexOf("classList.add('in')"));
  });
});

describe('the busy pill asks for a WINDOW, not for its own width', () => {
  const SRC = read('floating-btn.js');

  it('uses the notify rung’s own arithmetic rather than a second copy', () => {
    expect(SRC).toMatch(/core\.windowWidthFor\(want\)/);
    expect(SRC).toMatch(/QMNotifyCore/);
    expect(N.windowWidthFor(400)).toBeGreaterThan(400);
    expect(N.contentCapWidth(N.windowWidthFor(400))).toBeGreaterThanOrEqual(400);
    expect(SRC.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')).not.toMatch(/setBusyWidth\(want\)/);
  });

  it('re-asks when the window does not arrive, and stops when busy ends', () => {
    expect(SRC).toMatch(/_busyFitTries < \d+/);
    expect(SRC).toMatch(/if \(cur !== S\.BUSY\) \{ _busyFitTries = 0; return; \}/);
    const exit = SRC.slice(SRC.indexOf('const _wasMeasured'));
    expect(exit.slice(0, 400)).toMatch(/clearTimeout\(_busyFitTimer\)/);
  });

  it('the CSS cap that eats the 8px is still there — this is why the margin exists', () => {
    const css = read('css/collapsed-pill.css');
    expect(css).toMatch(/\.pill\.state-busy \{[^}]*max-width:\s*calc\(100vw - 8px\)/);
  });
});

describe('processing is the recording pill\'s width, fixed — not measured', () => {
  const geo = require_(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));

  it('is NOT measured, and its fixed width matches the dictation pill', () => {
    expect(geo.isMeasuredRung('processing')).toBe(false);
    expect(geo.RUNGS.processing.w).toBe(132);
    expect(geo.RUNGS.processing.w).toBe(geo.RUNGS.dictation.w);
    expect(geo.isMeasuredRung('busy')).toBe(true);
  });

  it('declares its width in CSS and takes the default inline-size clear', () => {
    const morph = read('css/surface-morph.css');
    expect(morph).toMatch(/\.surface\.is-processing \{ width: 132px; height: 46px/);
    const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
    expect(ss).toMatch(/} else if \(next === 'busy'\) \{/);
    expect(ss).not.toMatch(/next === 'busy' \|\| next === 'processing'/);
  });

  it('renders its label, at a fixed 132px width with nothing measuring it', () => {
    const src = read('floating-btn.js');
    expect(src).toMatch(/isDict \? 'Polishing…' : 'Transcribing…'/);
    expect(src).toMatch(/pillProcLbl\.textContent = opts\.label/);
    expect(src).not.toMatch(/_syncProcWidth/);
    expect(read('mini-strip.html')).toMatch(/id="pillProcLabel"/);
    const css = read('css/collapsed-pill.css');
    expect(css).toMatch(/\.pill\.state-processing \{[^}]*width:\s*132px/);
    expect(css).not.toMatch(/\.pill\.state-processing \{[^}]*width:\s*max-content/);
  });
});

describe('a pill label is measured where the number actually exists', () => {
  const SRC = read('floating-btn.js');

  it('does not model the layout in arithmetic at all', () => {
    const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
    const nat = ss.slice(ss.indexOf('function naturalWidth()'), ss.indexOf('function paintBusyWidth'));
    expect(nat).toMatch(/surface\.style\.width = ''/);
    expect(nat).toMatch(/getBoundingClientRect\(\)\.width/);
    expect(nat).toMatch(/if \(pinned\) surface\.style\.width = pinned/);
    const code = SRC.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '');
    expect(code).not.toMatch(/pillBusyLbl\.(scroll|offset)Width/);
    expect(code).not.toMatch(/pillProcLbl\.(scroll|offset)Width/);
    expect(code).not.toMatch(/pillGlyph\.offsetWidth \+/);
  });

  it('and the box refuses to be pinned narrower than its content', () => {
    const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
    const fn = cutBetween(ss, 'function paintBusyWidth', 'let _repaint = null;');
    expect(fn).toMatch(/Math\.max\(Math\.round\(px\), naturalWidth\(\)\)/);
  });

  it('naturalWidth is actually ON the export — the call sites cannot fail loudly', () => {
    window.QMSurface = undefined;
    require_(path.join(DESKTOP, 'surface-state.js'));
    expect(window.QMSurface, 'surface-state failed to install QMSurface').toBeTruthy();
    for (const fn of ['naturalWidth', 'paintBusyWidth', 'setState', 'reportSize', 'setTurnActive']) {
      expect(typeof window.QMSurface[fn], `QMSurface.${fn} must be a function`).toBe('function');
    }
  });
});

describe('naturalWidth measures the label, not the current window', () => {
  const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
  const nat = ss.slice(ss.indexOf('function naturalWidth()'), ss.indexOf('function paintBusyWidth'));

  it('lifts max-width for the measurement and restores it after', () => {
    expect(nat).toMatch(/surface\.style\.maxWidth = 'none'/);
    expect(nat).toMatch(/surface\.style\.maxWidth = pinnedMax/);
    expect(nat.indexOf("maxWidth = 'none'")).toBeLessThan(nat.indexOf('getBoundingClientRect'));
    expect(nat.indexOf('getBoundingClientRect')).toBeLessThan(nat.indexOf('maxWidth = pinnedMax'));
  });

  it('the toast measurer lifts the same cap (one rule, both measured surfaces)', () => {
    const pn = read('lib/pillNotify.js');
    const fn = pn.slice(pn.indexOf('function measureCard'), pn.indexOf('function sizeShell'));
    expect(fn).toMatch(/card\.style\.maxWidth = 'none'/);
  });
});

describe('paintBusyWidth slaves the glass to the box', () => {
  const ss = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
  const fn = cutBetween(ss, 'function paintBusyWidth', 'let _repaint = null;');

  it('starts the tracker instead of racing a second animation', () => {
    expect(fn).toMatch(/_trackBoxToGlass\(\)/);
    expect(fn).toMatch(/function _trackBoxToGlass\(\)/);
    expect(fn).toMatch(/reportRung\?\.\(cur, w \+ dw, h \+ dh, true\)/);
    expect(fn).toMatch(/qm-morphing/);
    expect(fn).toMatch(/_trackUntil/);
    expect(fn).toMatch(/parseFloat\(surface\.style\.width\)/);
  });

  it('the transport carries the live flag end to end, and main snaps on it', () => {
    expect(read('preload-strip.js')).toMatch(/reportRung: \(rung, w, h, live, ms, cut, mode\) => ipcRenderer\.send\("pill-rung", \{ rung, w, h, live: !!live, ms: Number\.isFinite\(ms\) \? ms : null, cut: !!cut, mode: mode === 'command' \? 'command' : null \}\)/);
    expect(read('ipc/pill.js')).toMatch(/refreshPillGlass\(!!\(r && r\.live\)\)/);
    const wm = read('lib/windowManager.js');
    const glass = wm.slice(wm.indexOf('function _setCollapsedGlass'), wm.indexOf('const _prev = state._lastGlassShape'));
    expect(glass).toMatch(/if \(opts && opts\.snapLive\) \{/);
    expect(glass).toMatch(/backdrop\.setShape\(win, shape\)/);
    expect(glass).toMatch(/state\._glassAnim = null/);
    expect(glass).toMatch(/state\._lastGlassSig =/);
  });
});

describe('the expanded-strip notification buds from the panel edge', () => {
  const CSS = readFileSync(path.resolve(DESKTOP, 'css', 'collapsed-pill.css'), 'utf8');
  const C = CSS.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, '');
  const SRC = readFileSync(path.resolve(DESKTOP, 'lib', 'pillNotify.js'), 'utf8');
  const S = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

  it('the rail sits on the SEAM, not the window edge', () => {
    expect(C).toContain('bottom:var(--qn-rail-bottom,96px);');
    expect(C, 'the window edge is no longer the anchor').not.toContain('.qn-rail{position:absolute;left:0;right:0;bottom:0;');
    expect(C).toContain('flex-direction:column-reverse;');
  });

  it('a CLIP does the hiding — the furniture below is transparent', () => {
    expect(C).toContain('overflow:hidden;');
    expect(C).toContain('max-height:168px;');
    expect(C).toContain('transform:translateY(58px);');
  });

  it('the seam is MEASURED at dispatch, not hard-coded', () => {
    expect(S).toContain("['appContextBar','commandSection'].forEach");
    expect(S).toContain('r.height>0&&r.top<topMost');
    expect(S).toContain("railEl.style.bottom=bottom+'px';");
    const fn = S.slice(S.indexOf('functionrailNotify('), S.indexOf('function_retractRow'));
    expect(fn).toContain('_positionRail();');
    expect(S).toContain('if(!Number.isFinite(topMost))return;');
  });

  it('the capsule starts below the edge as a bar-width sliver', () => {
    expect(C).toContain('width:46px;opacity:0;transform:translateY(58px);');
    expect(C).toContain('.qn-row.in{opacity:1;transform:translateY(0);}');
  });

  it('it wears the pill toast’s shell, not a card', () => {
    expect(C).toContain('height:46px;');
    expect(C).toContain('border-radius:23px;');
    expect(C).toContain('.qn-row-dot{width:7px;height:7px;');
  });

  it('the sentence waits for the box that has to contain it', () => {
    expect(C).toContain('.qn-row.in.qn-row-body,.qn-row.in.qn-row-acts{opacity:1;transition-delay:190ms;}');
  });

  it('the width is MEASURED before the swell, not guessed', () => {
    expect(S).toContain("row.style.transition='none';");
    expect(S).toContain("row.style.width='auto';");
    expect(S).toContain('target=Math.ceil(row.getBoundingClientRect().width)||0;');
    expect(S).toContain('voidrow.getBoundingClientRect().width;');
  });

  it('never grows wider than the rail', () => {
    expect(S).toContain('cap=Math.min(target,Math.round(avail));');
  });

  it('it retracts into the edge rather than fading out', () => {
    expect(S).toContain("row.style.width='46px';");
    expect(S).toContain("row.classList.remove('in');");
  });

  it('a missing layout does not strand the notification', () => {
    expect(S).toContain('catch{');
    expect(S).toContain('if(target>0){');
  });
});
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
    expect(HTML).toContain('id="qmShade"');
    expect(HTML.indexOf('id="qmShade"')).toBeGreaterThan(HTML.indexOf('id="pill"'));
    expect(HTML).toContain('<script src="lib/stripShade.js"></script>');
    expect(HTML.indexOf('lib/stripShade.js')).toBeGreaterThan(HTML.indexOf('lib/pillNotify.js'));
  });

  it('THE SIZE LOCK IS RELAXED FIRST, or the band animates in a window that never grew', () => {
    expect(B).toContain('sw.setMinimumSize(1,1);sw.setMaximumSize(0,0);');
    expect(B).toContain('sw.setMinimumSize(b.width,b.height);');
    expect(B).toContain('sw.setMaximumSize(b.width,b.height);');
  });

  it('ONE EDGE MOVES, and only the fallback direction touches y', () => {
    expect(B).toContain("y:_dir==='up'?b.y-dd:b.y,");
    expect(B).toContain('height:b.height+dd,');
  });

  it('the extension is a DELTA, not a remembered rect', () => {
    expect(B).toContain('let_applied=0;');
    expect(B).toContain('constdd=d-_applied;');
    expect(B, 'the teardown gives back exactly what was taken').toContain('height:b.height-grown,');
    expect(B, 'no remembered rect survives').not.toContain('_baseRect');
  });

  it('DOWN FIRST — the direction is chosen so nothing on screen has to move', () => {
    expect(B).toContain("if((disp.workArea.y+disp.workArea.height)-bottom>=SHADE_H)_dir='down';");
    expect(B).toContain("elseif((disp.bounds.y+disp.bounds.height)-bottom>=SHADE_H)_dir='down';");
    expect(B).toContain("elseif(b.y-disp.workArea.y>=SHADE_H)_dir='up';");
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
    expect(S, 'the clock only reports').not.toContain("setProperty('--qm-shade-h'");
  });

  it('THE WINDOW IS SIZED ONCE AND THE CLIP DOES THE ANIMATING', () => {
    expect(B).toContain('_clipped=!!backdrop.isNativeShape(sw);');
    expect(B).toContain('_grown=SHADE_H;');
    expect(B, 'the window grows once, on the first reported frame')
      .toContain('if(!_grown)_growWindow(sw);');
    expect(B, 'and the clip is the animator from then on')
      .toContain('if(_clipped){_shapeTo(sw,d);_applied=d;return;}');
    expect(B).toContain('backdrop.setShape(sw,{x:0,y:0,h:_baseH+d,radius:PANEL_RADIUS});');
    const gw = B.slice(B.indexOf('function_growWindow(sw){'), B.indexOf('function_grow(h)'));
    expect(gw.indexOf('_shapeTo(sw,0);')).toBeLessThan(gw.indexOf('sw.setBounds({'));
  });

  it('THE RESERVED ROW IS DERIVED FROM THE WINDOW, NOT DRIVEN ALONGSIDE IT', () => {
    expect(SM).toContain(':root{--qm-shade-row:calc(100vh-var(--qm-shade-base-h,100vh));}');
    expect(SM, 'the band IS the reserved row').toContain('height:var(--qm-shade-row);');
    expect(B).toContain("sw.webContents.send('strip-shade',{open:true,item,baseH:_baseH});");
    expect(S).toContain("D.documentElement.style.setProperty('--qm-shade-base-h',Math.round(m.baseH)+'px');");
    const APP = readFileSync(path.resolve(DESKTOP, 'css', 'strip', '07-app-context.css'), 'utf8');
    expect(APP, 'the composer really is bottom-anchored').toContain('margin-top: auto;');
  });

  it('the shrink happens BEFORE the renderer is told', () => {
    const cl = B.slice(B.indexOf('functionclose(reason){'), B.indexOf('functionabort('));
    expect(cl.indexOf('_disarm();')).toBeLessThan(cl.indexOf("send('strip-shade',{open:false})"));
  });

  it('the acrylic follows the window every frame', () => {
    expect(B).toContain("constbackdrop=require('../lib/backdrop');");
    expect(B).toContain('function_reclip(sw)');
    expect(B).toContain('if(!backdrop.isNativeShape(sw))return;');
    expect(B).toContain('backdrop.setShape(sw,{x:0,y:0,radius:PANEL_RADIUS});');
    expect(B).toContain('constPANEL_RADIUS=24;');
    const WM = readFileSync(path.resolve(DESKTOP, 'lib', 'windowManager.js'), 'utf8');
    expect(WM, "…and 24 is the panel's own corner").toContain('const PANEL_RADIUS = 24;');
  });

  it('IT CANNOT SURVIVE A MORPH', () => {
    const WM = readFileSync(path.resolve(DESKTOP, 'lib', 'windowManager.js'), 'utf8');
    expect(WM).toContain("require('../ipc/notifyBud').abort('morph');");
    expect(WM).toContain("require('../ipc/notifyBud').abort('collapse');");
    const wm = squeeze(WM);
    expect(wm.indexOf("abort('collapse')")).toBeLessThan(wm.indexOf('const_fromNow=win.getBounds();'));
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
    expect(SM).toContain('body.qm-expanded.qm-shade.surface>.strip.layer{padding-bottom:var(--qm-shade-row);}');
    expect(SM, 'the layer is never re-pinned').not.toContain('.qm-shade.surface>.strip.layer{height:');
    expect(SM, 'and never re-anchored').not.toContain('.qm-shade.surface>.strip.layer{bottom:');
    const LAY = readFileSync(path.resolve(DESKTOP, 'css', 'strip', '02-layout.css'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, '');
    expect(LAY).toContain('position:relative;');
  });

  it('the DOM half wins the cascade', () => {
    const shade = SM.indexOf('body.qm-expanded.qm-shade.surface>.strip.layer');
    const layer = SM.indexOf('body.qm-expanded.surface>.strip.layer{opacity:1');
    expect(shade, 'both rules exist').toBeGreaterThan(-1);
    expect(layer).toBeGreaterThan(-1);
    expect(SM.slice(shade, shade + 60)).toContain('.qm-shade');
  });

  it('THE SHADE IS NEVER PERSISTED — and `move` is not the only door', () => {
    const WM = readFileSync(path.resolve(DESKTOP, 'lib', 'windowManager.js'), 'utf8');
    const sq = squeeze(WM);
    ["win.on('resize',()=>{", "win.on('resized',()=>{"].forEach((h) => {
      const at = sq.indexOf(h);
      expect(at, `${h} exists`).toBeGreaterThan(-1);
      expect(sq.slice(at, at + 260), `${h} checks the flag`).toContain('if(state._budLifting)return;');
    });
  });

  it('THE BAND’S CLASS IS NOT THE BODY’S STATE CLASS', () => {
    expect(HTML).toContain('class="qm-shade-band" id="qmShade"');
    expect(HTML, 'the element never carries the state class').not.toContain('class="qm-shade"');
    expect(S, 'and the body still gets the state class').toContain("D.body.classList.add('qm-shade');");
    expect(SM, 'no bare `.qm-shade {` rule').not.toContain('.qm-shade{');
    expect(SM).toContain('.qm-shade-band{');
  });

  it('the band paints NOTHING — it is the panel’s material, ruled with a hairline', () => {
    const at = SM.indexOf('.qm-shade-band{');
    expect(at).toBeGreaterThan(-1);
    const rule = SM.slice(at, SM.indexOf('}', at));
    expect(rule, 'no fill').not.toContain('background:');
    expect(rule).toContain('border-top:1pxsolidrgba(255,255,255,0.07);');
    expect(rule).toContain('pointer-events:none;');
  });

  it('a second notification swaps the sentence, it does not re-open the band', () => {
    expect(S).toContain("if(phase==='idle')open(it,0);");
    expect(S).toContain('elseswap(it);');
    expect(S).toContain("band.classList.add('swapping');");
    expect(S).toContain("elseif(phase==='in')open(it,lastH/SHADE_H);");
    expect(S).toContain('functionmercuryInv(y)');
  });

  it('ACTIONABLE has buttons, or the band never retires', () => {
    expect(HTML).toContain('id="qmShadeActs"');
    expect(S).toContain('actsEl.appendChild(b);');
    expect(S).toContain('retract();');
    expect(SM, 'and the buttons take the mouse back').toContain('pointer-events:auto;');
  });

  it('a shade button still runs the renderer-local handler', () => {
    expect(S).toContain('drv.relay(it.id,a.id);');
    expect(PN).toContain('relay(id,actionId){if(id)_relayAction({id},actionId);},');
    expect(PRELOAD, 'and the round trip is gone').not.toContain('onBudAction:');
  });

  it('the emphasised word never becomes markup', () => {
    expect(S).toContain('createTextNode');
    expect(S, 'no innerHTML anywhere in the band').not.toContain('innerHTML');
  });

  it('the tone swap does not wipe the band’s state classes', () => {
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
    expect(S).toContain("window.matchMedia('(prefers-reduced-motion:reduce)').matches");
    expect(S).toContain('functionrenderStatic()');
    expect(S).toContain('pushH(SHADE_H);');
  });

  it('main’s own close does not report a stale height back at it', () => {
    expect(S).toContain('if(!m.open){reset();return;}');
    const at = S.indexOf('functionreset(){');
    expect(at).toBeGreaterThan(-1);
    const body = S.slice(at, S.indexOf('}', S.indexOf("classList.remove('qm-shade')", at)));
    expect(body, 'reset is silent').not.toContain('API.shadeHeight');
    expect(body, 'and finish is the one that speaks').not.toContain('API.shadeDone');
  });

  it('the flag outlives the last frame — a move event can arrive a tick late', () => {
    expect(B).toContain('state._budLifting=true;');
    expect(B).toContain('_clearTimer=setTimeout(');
    expect(B).toContain('state._budLifting=false;');
    const WM = squeeze(readFileSync(path.resolve(DESKTOP, 'lib', 'windowManager.js'), 'utf8'));
    expect(WM).toContain('||state._budLifting)return;');
  });

  it('MAIN shows the shade — the renderer is not in that path', () => {
    const PILL = readFileSync(path.resolve(DESKTOP, 'ipc', 'pill.js'), 'utf8');
    expect(PILL).toContain("state.pillViewMode === 'expanded' && pillNotify.tierFor(normalized.tier).grows");
    expect(PILL).toContain("if (require('./notifyBud').show(normalized)) normalized.shownBy = 'bud';");
    expect(PRELOAD, 'no budNotify on the bridge').not.toContain('budNotify:');
    expect(PN, 'and no router left in the renderer').not.toContain('functionbudNotify(');
  });

  it('the renderer honours main’s verdict instead of re-routing', () => {
    expect(PN).toContain('if(item.shownBy){');
    expect(PN, 'normalize carries it').toContain('shownBy:_str(o.shownBy)||null,');
    expect(PN).toContain('if(expanded()&&tierFor(item.tier).grows){');
    expect(PN).toContain('railNotify(item);');
  });

  it('THE SURFACE THAT SHOWED IT SPEAKS — the shade has its own voice', () => {
    expect(S).toContain('functionspeak(it)');
    expect(S, "main's veto still wins").toContain("if(it.silent)return'off';");
    expect(S, 'the tier id comes from the one tier table')
      .toContain('id=CORE.tierFor(it.tier).id;');
    expect(S).toContain('snd.notify(id)');
    const op = S.slice(S.indexOf('functionopen(it,fromTravel){'), S.indexOf('functionswap(it){'));
    expect(op, 'a fresh band speaks').toContain('trace(it,speak(it));');
    const sw = S.slice(S.indexOf('functionswap(it){'), S.indexOf('functionretract()'));
    expect(sw, 'and so does a swap').toContain('trace(it,speak(it));');
    expect(PN).toContain('if(item.shownBy)returnfalse;');
    const psn = PN.slice(PN.indexOf('functionplayNotifySound(item){'), PN.indexOf('function_trace('));
    expect(psn.indexOf('if(item.shownBy)returnfalse;'))
      .toBeLessThan(psn.indexOf('snd.notify('));
  });

  it('the log says whether it was heard, not just whether it was shown', () => {
    expect(S).toContain("route:'shade·sound:'+how");
    ['no-voice', 'tier-is-silent', 'threw', 'off'].forEach((why) => {
      expect(S, `\`${why}\` is a reported outcome`).toContain(`'${why}'`);
    });
  });

  it('A RENDERER-ORIGINATED NOTIFICATION CAN REACH THE SHADE', () => {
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
    const at = PN.indexOf('if(item.shownBy){');
    const ask = PN.indexOf('api.showInShade(item)');
    expect(at).toBeGreaterThan(-1);
    expect(ask).toBeGreaterThan(at);
  });

  it('the dictionary card ASKS — it does not report a change already made', () => {
    const DC = squeeze(readFileSync(path.resolve(DESKTOP, 'lib', 'dictionaryCorrection.js'), 'utf8'));
    expect(DC).toContain("title:(isRule?'Spellthatas':'Add')+quoted+(isRule?'?':'toyourdictionary?'),");
    expect(DC, 'and the button adds rather than undoes')
      .toContain("actions:[{id:'add',label:'Add',primary:true}],");
    const FB = squeeze(readFileSync(path.resolve(DESKTOP, 'floating-btn.js'), 'utf8'));
    expect(FB, 'and the renderer still writes no sentence of its own').not.toContain('toyourdictionary');
  });

  it('NOTHING is written before the button is pressed', () => {
    const DC = squeeze(readFileSync(path.resolve(DESKTOP, 'lib', 'dictionaryCorrection.js'), 'utf8'));
    expect(DC).toContain("_suggest({word:c.corrected,was:c.original,kind:'add',from:subFrom});");
    expect(DC).toContain("_suggest({word:existing.word,was:c.original,id:existing.id,kind:'substitution',from:subFrom});");
    const diff = DC.slice(DC.indexOf('asyncfunction_runDiff('));
    expect(diff, 'the diff never writes the dictionary').not.toContain("_store.set('dictionary'");
  });

  it('an accepted ADD still syncs to the server and clears its tombstone', () => {
    const DC = squeeze(readFileSync(path.resolve(DESKTOP, 'lib', 'dictionaryCorrection.js'), 'utf8'));
    const add = DC.slice(DC.indexOf('asyncfunction_commitAdd('), DC.indexOf('function_commitSubstitution('));
    expect(add).toContain('_noteAdded({word});');
    expect(add).toContain('_noteAdded({id:serverEntry.id,word});');
    expect(add).toContain('await_addDictionaryWord(word,subFrom||undefined)');
    expect(add, 'and it refuses to add the same word twice')
      .toContain('words.some((w)=>w.word.toLowerCase()===word.toLowerCase())');
  });

  it('an accepted RULE touches only `from`, never the entry', () => {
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
    expect(ratio(V.LADDER.dictation)).toBeCloseTo(3 / 2, 2);
    expect(ratio(V.LADDER.command)).toBeCloseTo(2 / 1, 3);
    expect(ratio(V.LADDER.notification)).toBeCloseTo(4 / 3, 2);
    const iv = [ratio(V.LADDER.dictation), ratio(V.LADDER.command), ratio(V.LADDER.notification)];
    expect(new Set(iv.map((r) => r.toFixed(2))).size).toBe(3);
    expect(V.LADDER.dictation.lo).toBeLessThan(V.LADDER.command.lo);
    expect(V.LADDER.command.lo).toBeLessThan(V.LADDER.notification.lo);
    expect(V.LADDER.dictation.hi).toBeLessThan(V.LADDER.command.hi);
    expect(V.LADDER.command.hi).toBeLessThan(V.LADDER.notification.hi);
  });

  it('a notification is quieter than an action you took', () => {
    expect(V.LADDER.notification.gain).toBeLessThan(V.LADDER.dictation.gain);
    expect(V.LADDER.notification.gain).toBeLessThan(V.LADDER.command.gain);
  });

  it('AMBIENT is silent, by design and not by omission', () => {
    expect(V.TIERS.ambient).toBe(null);
    expect(V.notify('ambient'), 'silently declines').toBe(false);
    expect(N.TIERS.ambient.grows, 'the tier that takes no rung takes no ear').toBe(false);
    expect(V.AMBIENT_AUDIBLE.g).toBeLessThan(0.5);
    expect(V.AMBIENT_AUDIBLE.k).toBeLessThan(1);
  });

  it('one identity, four inflections — pitch and weight, never character', () => {
    expect(V.TIERS.actionable.tail.k).toBeCloseTo(V.SEMI(7), 5);
    expect(V.TIERS.actionable.k).toBe(1);
    expect(V.TIERS.failure.k).toBeCloseTo(V.SEMI(-4), 5);
    expect(V.TIERS.failure.k * V.TIERS.failure.tail.k).toBeCloseTo(V.SEMI(-7), 5);
    expect(U).toContain("_pair(ctx,t0,'notification',{k:spec.k,g:spec.g});");
  });

  it('ONE instrument — a timbre is defined in exactly one place', () => {
    expect(SRC.match(/function _note\(/g), 'exactly one _note').toHaveLength(1);
    expect(U, 'WOOD: fundamental, 4th harmonic, contact tick').toContain('_tick(ctx,t0,f*11,gain*0.13,0.003);');
    expect(U).toContain('_osc(ctx,t0,{f,gain,attack:0.002,decay});');
    expect(U).toContain('_osc(ctx,t0,{f:f*4,gain:gain*0.17,attack:0.002,decay:decay*0.34});');
    expect(U).toContain('_note(ctx,t0,a*k,');
    expect(U).toContain('_note(ctx,t0+GAP,b*k,');
  });

  it('a DOWN rings longer than an UP — settling takes longer than starting', () => {
    expect(U).toContain('flip?0.36:0.24');
    expect(U).toContain('flip?0.38:0.26');
  });

  it('no Web Audio costs the sound, never the action', () => {
    expect(V.play('dictation', 'start')).toBe(false);
    expect(V.notify('failure')).toBe(false);
    expect(V.play('meeting', 'start')).toBe(false);
    expect(V.play(undefined, 'start')).toBe(false);
  });

  it('DICTATION AND COMMAND ARE NO LONGER THE SAME SOUND', () => {
    expect(FB).toContain("window._pillMode === 'command' || window._pillMode === 'follow-up'");
    expect(FB).toContain("window.QMSound.play(_soundMode(), 'start')");
    expect(FB).toContain("window.QMSound.play(_soundMode(), 'done')");
    expect(FB, 'the samples are gone from the pill').not.toContain("assets/sounds/Activate.m4a");
    expect(MIC).toContain("_snd('command', 'start');");
    expect(MIC).toContain("_snd('command', 'done');");
    expect(MIC, 'the samples are gone from the strip').not.toContain("assets/sounds/Deactivate.m4a");
  });

  it('pillNotify decides WHEN and uiSound decides WHAT', () => {
    expect(PN).toContain('snd.notify(tierFor(item.tier).id)');
    expect(PN, 'no second copy of the instrument').not.toContain('createOscillator');
    const push = PN.slice(PN.lastIndexOf('push(raw){'), PN.indexOf('dismiss(){q.dismiss()'));
    expect(push).toContain('playNotifySound(item);');
    expect(push.indexOf('playNotifySound(item);'))
      .toBeLessThan(push.indexOf('expanded()&&tierFor(item.tier).grows'));
    expect(PN).toContain('if(!item||item.silent)returnfalse;');
  });

  it('it is loaded before everything that reads it', () => {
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

describe('every notification is classified', () => {
  const read = (rel) => readFileSync(path.resolve(DESKTOP, ...rel.split('/')), 'utf8');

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
    const FB = read('floating-btn.js');
    const calls = FB.match(/showDictToast\((?!\s*message)/g) || [];
    const callBodies = FB.split('showDictToast(').slice(1);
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
      expect(V.TIERS, `uiSound knows "${tier}"`).toHaveProperty(tier);
    }
    const sig = (t) => JSON.stringify([V.TIERS[t].k, V.TIERS[t].g, V.TIERS[t].tail]);
    const audible = ['informational', 'actionable', 'failure'];
    expect(new Set(audible.map(sig)).size, 'three distinct inflections').toBe(3);
  });

  it('the census matches what the app actually raises', () => {
    const FB = read('floating-btn.js');
    expect(FB).toContain("tier: 'ambient', icon: 'indent'");

    expect(FB).toContain("tier: 'informational', icon: 'micOff'");
    expect(read('lib/shortcuts.js')).toMatch(/tier: 'informational',[\s\S]{0,120}key: 'mic-blocked'/);
    expect(FB, 'the duplicate renderer handler is gone').not.toContain('onMeetingBlocked');
    expect(read('ipc/meeting.js')).toContain("tier: 'actionable',");
    expect(read('lib/dictionaryCorrection.js')).toContain("tier: 'actionable',");
    expect(N.normalize({ tier: 'actionable', title: 'x' }).tier).toBe('informational');
    expect(N.normalize({ tier: 'actionable', title: 'x', actions: [{ label: 'Go' }] }).tier)
      .toBe('actionable');
  });

  it('an UNCLASSIFIED notification is audible, not silent', () => {
    const bare = N.normalize({ title: 'something happened' });
    expect(bare.tier).toBe('informational');
    expect(N.TIERS[bare.tier].grows).toBe(true);
    const V = require_(path.join(DESKTOP, 'lib', 'uiSound.js'));
    expect(V.TIERS[bare.tier], 'and it has a sound').toBeTruthy();
  });

  it('the aliases exist so a caller can speak its own vocabulary', () => {
    expect(N.tierFor('error').id).toBe('failure');
    expect(N.tierFor('info').id).toBe('informational');
    expect(N.tierFor('ok').id).toBe('ambient');
    expect(N.tierFor('ask').id).toBe('actionable');
  });
});

describe('the error rung does not eat the failure toast', () => {
  const S = readFileSync(path.resolve(DESKTOP, 'lib', 'pillNotify.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');
  const FB = readFileSync(path.resolve(DESKTOP, 'floating-btn.js'), 'utf8');
  const FBS = FB.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

  it('losing the surface resets the INLINE BOX, not just the classes', () => {
    const fn = S.slice(S.indexOf('onSurfaceState(next){'), S.indexOf('queue:q,'));
    expect(fn).toContain("surface.style.width='';");
    expect(fn).toContain("surface.style.height='';");
    expect(fn).toContain('setBusyWidth(0)');
    expect(fn).toContain('_releaseInteractive();');
  });

  it('a FAILURE toast clears the wordless × instead of queueing behind it', () => {
    expect(S).toContain("if(tierFor(item.tier).id==='failure'){");
    expect(S).toContain('H.__qmClearPillError&&H.__qmClearPillError();');
    expect(FBS).toContain('window.__qmClearPillError=function(){');
    expect(FBS).toContain('if(cur!==S.ERROR)returnfalse;');
  });

  it('the error rung’s 2.4s timer is CANCELLABLE', () => {
    expect(FBS).toContain('_errorTimer=setTimeout(returnToIdle,2400);');
    expect(FBS).toContain('if(_errorTimer){clearTimeout(_errorTimer);_errorTimer=null;}');
    expect(FB.indexOf('let _errorTimer = null;'))
      .toBeLessThan(FB.indexOf('function returnToIdle()'));
    const rti = FBS.slice(FBS.indexOf('functionreturnToIdle(){'), FBS.indexOf('functionreturnToIdle(){') + 200);
    expect(rti).toContain('clearTimeout(_errorTimer)');
  });

  it('a throw on the way in is no longer invisible', () => {
    expect(S).toContain("console.error('[qn]pushfailed',e);");
    expect(S, 'and it still cannot take the pill down').toContain('catch(e){try{console.error');
  });

  it('every notification reports where it actually went', () => {
    expect(S).toContain('function_trace(id,tier,route)');
    expect(S).toContain("_trace(item.id,item.tier,item.shownBy+'(main)');");
    expect(S).toContain("_trace(item.id,item.tier,'rail');");
    expect(S).toContain('_trace(item.id,item.tier,why);');
    expect(S).toContain("trace('driverfailedtoinstall—'+why);");
    expect(S).toContain("trace('driverinstalled');");
    expect(S).toContain("why='queuedbehind'+((s&&(s.turnActive?'arunningturn':s.state))||'unknown');");
    const PRE = readFileSync(path.resolve(DESKTOP, 'preload-strip.js'), 'utf8');
    expect(PRE).toContain('notifyTrace: (d) => ipcRenderer.send("pill-notify-trace", d),');
    const PILL = readFileSync(path.resolve(DESKTOP, 'ipc', 'pill.js'), 'utf8');
    expect(PILL).toContain('ipcMain.on("pill-notify-trace"');
    expect(PILL).toContain('[notify] ${o.id');
  });
});

describe('the error rung is a first-class rung', () => {
  const GEO = require_(path.join(DESKTOP, 'lib', 'surfaceGeometry.js'));
  const SS = readFileSync(path.resolve(DESKTOP, 'surface-state.js'), 'utf8');
  const SM = readFileSync(path.resolve(DESKTOP, 'css', 'surface-morph.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, '');
  const CP = readFileSync(path.resolve(DESKTOP, 'css', 'collapsed-pill.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, '');

  it('the geometry ladder knows it — so the glass follows the box', () => {
    expect(GEO.RUNGS.error, 'RUNGS.error exists').toBeTruthy();
    expect(GEO.RUNGS.error).toEqual({ w: 132, h: 46 });
    const bar = GEO.shapeForRung('nonsense-rung', { x: 0, y: 0, width: 300, height: 130 });
    const err = GEO.shapeForRung('error', { x: 0, y: 0, width: 300, height: 130 });
    expect(bar.w, 'an unknown rung falls back to the bar').toBe(GEO.RUNGS.bar.w);
    expect(err.w, 'error no longer does').toBe(132);
    expect(err.h).toBe(46);
  });

  it('the size ladder knows it — so the class matches the geometry', () => {
    expect(SS).toContain("error:      'is-error',");
    expect(SM).toContain('.surface.is-error{width:132px;height:46px;border-radius:999px;}');
    const names = (SS.match(/^\s{4}(\w+):\s+'is-[\w-]+',/gm) || [])
      .map((l) => l.trim().split(':')[0]);
    expect(names.length).toBeGreaterThan(5);
    for (const n of names) {
      if (n === 'panel') continue;
      expect(GEO.RUNGS[n], `SIZE_CLASS.${n} has no RUNGS entry`).toBeTruthy();
    }
  });

  it('ONE owner for the box — the state no longer sizes itself', () => {
    const rule = CP.slice(CP.indexOf('.pill.state-error{'), CP.indexOf('@keyframesshake'));
    expect(rule, 'the state keeps its signal').toContain('border-radius:999px;');
    expect(rule, 'but not the box').not.toMatch(/width:\s*135px/);
    expect(rule).not.toMatch(/height:\s*44px/);
  });

  it('the shake does not play on the expanded panel', () => {
    expect(CP, 'the shake still exists for the pill').toContain('animation:shake0.38s');
    expect(SM).toContain('body.qm-expanded.pill.state-error,');
    expect(SM).toContain('.pill.surface.is-panel.state-error{animation:none!important;');
  });

  it('on glass the error is LIGHT, not a fill the floor overrides', () => {
    expect(SM).toContain('body.qm-glass:not(.qm-expanded):not(.qm-morphing).pill.state-error{background:transparent!important;');
    expect(SM).toContain('inset0001.5pxrgba(248,113,113,0.55),');
    expect(SM, 'the floor is still the floor').toContain('background:var(--qm-glass-shade,rgba(255,255,255,0.07))!important;');
  });
});

describe.skipIf(!HAS_DOM)('the driver is connected to main', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); delete window.QMSurface; delete window.floatAPI; delete window.QMNotify; });

  it('installs, publishes itself, and SUBSCRIBES', () => {
    const { driver, calls } = fixture();
    expect(driver, 'installPillDriver returned a driver').toBeTruthy();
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
    calls.deliver(Object.defineProperty({}, 'title', {
      get() { throw new Error('boom'); },
    }));
    expect(err.mock.calls.length + calls.trace.length).toBeGreaterThan(0);
    err.mockRestore();
  });

  it('the trace names the RUNG a notification is waiting behind', () => {
    const { calls } = fixture();
    window.QMSurface.state = 'processing';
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

describe('an empty dictation is told, not swallowed', () => {
  const FB = readFileSync(path.resolve(DESKTOP, 'floating-btn.js'), 'utf8');
  const FBS = FB.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');
  const PILL = readFileSync(path.resolve(DESKTOP, 'ipc', 'pill.js'), 'utf8');

  it('the silent branch now reports, exactly like the server path', () => {
    const empty = FBS.slice(FBS.indexOf('if(!chunks.length||!spoken){'));
    const head = empty.slice(0, empty.indexOf('constisDict'));
    const takenBack = 'if(_heldMs<QUICK_TAKE_BACK_MS){returnToIdle();return;}';
    expect(head).toContain(takenBack);
    const told = head.slice(head.indexOf(takenBack) + takenBack.length);
    expect(told, 'it no longer just goes home').not.toContain('returnToIdle();return;');
    expect(told).toContain("setState(S.ERROR,{message:'Nothingheard'});");
    expect(head).toContain("window.floatAPI.reportPillError?.('nothing-heard');");
    expect(head).toContain('_dictStripHide();');
  });

  it('both empty paths speak the SAME vocabulary', () => {
    const hits = (FB.match(/reportPillError\?\.\('nothing-heard'\)/g) || []);
    expect(hits.length, 'both branches report it').toBe(2);
  });

  it('the user is shown a sentence, not the reason code', () => {
    expect(PILL).toContain("'nothing-heard': {");
    expect(PILL).toContain("title: 'Nothing heard',");
    expect(PILL).toContain("'transcription-failed': {");
  });

  it('and short enough that the card does not wrap', () => {
    const block = PILL.slice(PILL.indexOf('const REASON = {'), PILL.indexOf('notify({\n      tier: \'failure\''));
    for (const m of block.matchAll(/(?:title|sub): '([^']*)'/g)) {
      expect(m[1].length, `"${m[1]}" is long enough to wrap the card`).toBeLessThanOrEqual(26);
    }
    expect(PILL, 'the raw-message fallback is capped tighter than the card')
      .toContain("sub: String(message || '').slice(0, 48),");
  });

  it('main says when it drops a notification, and when it sends one', () => {
    expect(PILL).toContain("console.log('[notify] dropped — no strip window');");
    expect(PILL).toContain("console.log('[notify] dropped — normalize threw:'");
    expect(PILL).toContain("console.log('[notify] dropped — no title');");
    expect(PILL).toContain("console.log('[notify] dropped — send threw:'");
    expect(PILL).toContain('console.log(`[notify] sent ${normalized.id} (${normalized.tier})');
  });
});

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

  it('a rung with no declared clock still eases on the ladder’s', () => {
    expect(rd('surface-state.js')).toMatch(/: null;/);
    expect(WM).toMatch(/\? m : LADDER_MS/);
  });
});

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
    expect(res.classList.contains('on'), 'the rim arrives WITH the failure').toBe(true);
    expect(res.className).toMatch(/tone-failure/);
  });

  it('goes with the SENTENCE, not after the box has narrowed', () => {
    const { driver } = fixture();
    const res = document.getElementById('qnResidual');
    const surface = document.getElementById('pill');
    driver.push({ tier: 'failure', title: 'Could not reach the server' });
    vi.advanceTimersByTime(N.TIERS.failure.holdMs + 5);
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
    expect(close.indexOf('_clearTint()')).toBeLessThan(close.indexOf("surface.style.width = ''"));
  });

  it('kept no machinery the marker needed and the tint does not', () => {
    const src = rd('lib', 'pillNotify.js');
    expect(src, 'no self-expiry timer').not.toMatch(/RESIDUAL_MAX_MS/);
    expect(src, 'no drain-on-open').not.toMatch(/drainResidual/);
    expect(src, 'and the queue owes nothing on `done`').not.toMatch(/\.residual\) residual =/);
  });

  it('paints on its own toast and on no other rung', () => {
    const css = rd('css', 'collapsed-pill.css');
    expect(css, 'off by default').toMatch(/\.qn-res\.on \{ opacity: 0; \}/);
    const scoped = css.slice(css.indexOf('.qn-res.on { opacity: 0; }'));
    const rule = scoped.slice(0, scoped.indexOf('opacity: 1') + 12);
    expect(rule).toMatch(/\.surface\.is-notify \.qn-res\.on/);
    for (const rung of ['is-bar', 'is-pill', 'is-dictation', 'is-command', 'is-processing', 'is-busy']) {
      expect(rule, `${rung} must not carry a failure tint`).not.toContain(rung);
    }
  });
});


describe.skipIf(!HAS_DOM)('a notice that gains a button in place becomes clickable', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); delete window.QMSurface; delete window.floatAPI; delete window.QMNotify; });

  it('"Writing up…" → "Meeting notes saved" with View takes the mouse', () => {
    const { driver, calls } = fixture();
    driver.push({ tier: 'actionable', tone: 'info', key: 'meeting-finish', title: 'Writing up your meeting notes', expiresIn: 60000 });
    vi.advanceTimersByTime(N.revealDelayMs() + 10);
    expect(calls.interactive).not.toContain(true);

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
