import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * STRIP AUTO-DISMISS. Field report: "make sure that works" — it did not.
 * The countdown started only on mouseleave, so a strip the pointer never
 * entered never minimized. Now it starts when the answer lands, a bar drains
 * along the top edge, the pointer on the strip holds it (the bar refills and
 * waits for as long as the pointer stays), and leaving restarts the FULL
 * countdown. Driven against the real fade.js with a fake clock.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

let fade, state, closeStrip, bar, strip, hoverFromMain;
// The cursor, as main reports it (windowManager _stripHoverTick).
const enter = () => hoverFromMain(true);
const leave = () => hoverFromMain(false);

beforeAll(async () => {
  document.body.innerHTML = `
    <div class="strip layer" id="strip">
      <div class="fade-timer" id="fadeTimer"></div>
      <div id="cmdInput" contenteditable="true"></div>
      <div id="resultSection"></div><div id="commandSection"></div><div id="convThread"></div>
      <div class="action-confirm-card" id="actionConfirmCard" style="display:none;"></div>
      <button id="minimizeBtn"></button>
    </div>`;
  closeStrip = vi.fn();
  window.stripAPI = {
    closeStrip, setHeight: () => {}, onApplyHeight: () => {},
    onStripHover: (cb) => { hoverFromMain = cb; },
  };
  state = await import('../../strip/state.js');
  fade = await import('../../strip/fade.js');
  bar = document.getElementById('fadeTimer');
  strip = document.getElementById('strip');
});

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); await vi.advanceTimersByTimeAsync(0); };

beforeEach(() => {
  vi.useFakeTimers();
  closeStrip.mockClear();
  state.setViewModeValue('expanded');
  state.setCur(state.S.DONE);
  state.CFG.autoDismiss = true;
  state.CFG.alwaysShow = false;
  state.CFG.dismissDelay = 5;
  document.getElementById('cmdInput').textContent = '';
  document.getElementById('actionConfirmCard').style.display = 'none';
  leave();
  fade.clearFadeTimer();
});
afterEach(() => { fade.clearFadeTimer(); vi.useRealTimers(); });

describe('strip auto-dismiss', () => {
  it('an answer landing starts the countdown: the bar drains over the delay, then the strip minimizes', () => {
    fade.startFadeTimer(5000);
    expect(bar.classList.contains('running')).toBe(true);
    expect(bar.classList.contains('held')).toBe(false);
    expect(bar.style.transform).toBe('scaleX(0)');
    expect(bar.style.transition).toMatch(/transform 5000ms linear/);
    vi.advanceTimersByTime(4999);
    expect(closeStrip).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(closeStrip).toHaveBeenCalledTimes(1);
    expect(bar.classList.contains('running')).toBe(false);
  });

  it('hovering holds it for as long as the pointer stays, and the bar refills', () => {
    fade.startFadeTimer(5000);
    vi.advanceTimersByTime(3000);
    enter();
    expect(bar.classList.contains('held')).toBe(true);
    expect(bar.style.transform).toBe('scaleX(1)');
    vi.advanceTimersByTime(60000);
    expect(closeStrip).not.toHaveBeenCalled();
  });

  it('leaving restarts the FULL countdown, not the remainder', async () => {
    fade.startFadeTimer(5000);
    vi.advanceTimersByTime(4000);
    enter();
    vi.advanceTimersByTime(20000);
    leave();
    await flush();
    expect(bar.classList.contains('held')).toBe(false);
    expect(bar.classList.contains('running')).toBe(true);
    vi.advanceTimersByTime(4900);
    expect(closeStrip).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(closeStrip).toHaveBeenCalledTimes(1);
  });

  it('a pointer already on the strip when the answer lands holds it until it leaves', async () => {
    enter();
    fade.startFadeTimer(5000);
    expect(bar.classList.contains('held')).toBe(true);
    vi.advanceTimersByTime(30000);
    expect(closeStrip).not.toHaveBeenCalled();
    leave();
    await flush();
    vi.advanceTimersByTime(5000);
    expect(closeStrip).toHaveBeenCalledTimes(1);
  });

  it('typing stops it', () => {
    fade.startFadeTimer(5000);
    strip.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    expect(bar.classList.contains('running')).toBe(false);
    vi.advanceTimersByTime(10000);
    expect(closeStrip).not.toHaveBeenCalled();
  });

  it('never starts with a draft in the composer, a confirm card waiting, always-show, auto-dismiss off, or the strip collapsed', () => {
    const cases = [
      () => { document.getElementById('cmdInput').textContent = 'half a follow-up'; },
      () => { document.getElementById('actionConfirmCard').style.display = 'block'; },
      () => { state.CFG.alwaysShow = true; },
      () => { state.CFG.autoDismiss = false; },
      () => { state.setViewModeValue('collapsed'); },
    ];
    for (const setup of cases) {
      setup();
      fade.startFadeTimer(5000);
      expect(bar.classList.contains('running')).toBe(false);
      vi.advanceTimersByTime(10000);
      expect(closeStrip).not.toHaveBeenCalled();
      document.getElementById('cmdInput').textContent = '';
      document.getElementById('actionConfirmCard').style.display = 'none';
      state.CFG.alwaysShow = false;
      state.CFG.autoDismiss = true;
      state.setViewModeValue('expanded');
    }
  });
});

describe('the cursor comes from main, not from DOM mouse events', () => {
  it('once main reports, a stale DOM mouseenter cannot hold the countdown', () => {
    leave();
    fade.startFadeTimer(5000);
    strip.dispatchEvent(new MouseEvent('mouseenter'));
    vi.advanceTimersByTime(5000);
    expect(closeStrip).toHaveBeenCalledTimes(1);
  });

  it('main hit-tests the real cursor against the open strip and pushes on change only', () => {
    const W = read('lib/windowManager.js');
    expect(W).toMatch(/if \(state\.pillViewMode === 'expanded'\) \{ _stripHoverTick\(win\); return; \}/);
    const fn = W.slice(W.indexOf('function _stripHoverTick('), W.indexOf('function _pillHoverTick('));
    expect(fn).toMatch(/screen\.getCursorScreenPoint\(\)/);
    expect(fn).toMatch(/if \(state\.stripHoverSent === over\) return;/);
    expect(fn).toMatch(/win\.webContents\.send\('strip-hover', over\)/);
    expect(read('preload-strip.js')).toMatch(/onStripHover: \(cb\) => ipcRenderer\.on\("strip-hover"/);
  });

  it('every refusal is logged with its reason', () => {
    const F = read('src/strip/fade.js');
    for (const r of ['always-show is on', 'auto-dismiss is off', 'a panel is open', 'the composer has a draft', 'a confirm card is waiting']) {
      expect(F).toContain(r);
    }
  });

});

describe('wiring', () => {
  it('setState(S.DONE) starts the countdown when auto-dismiss is on', () => {
    const sm = read('src/strip/state-machine.js');
    const done = sm.slice(sm.indexOf('} else if (s === S.DONE) {'), sm.indexOf('} else if (s === S.ERROR) {'));
    expect(done).toMatch(/if \(CFG\.autoDismiss\) startFadeTimer\(getFadeMs\(\)\);/);
  });

  it('the countdown is an edge trace on the surface: white, shrinking to the centre, only on the settled panel', () => {
    const css = read('css/strip/02-layout.css');
    expect(css).not.toMatch(/timer-drain/);
    const base = css.slice(css.indexOf('.fade-timer {'), css.indexOf('}', css.indexOf('.fade-timer {')));
    expect(base).toMatch(/top:0; left:24px; right:24px; height:1\.5px;/);
    expect(base).toMatch(/transform-origin:center center;/);
    expect(base).toMatch(/rgba\(255,255,255,0\.95\)/);
    expect(css).toMatch(/body\.qm-expanded:not\(\.qm-morphing\) \.surface\.is-panel > \.fade-timer\.running \{ opacity:1; \}/);
    expect(css).toMatch(/body\.qm-expanded:not\(\.qm-morphing\) \.surface\.is-panel > \.fade-timer\.held\s+\{ opacity:0\.45; \}/);
    const html = read('mini-strip.html');
    const edge = html.indexOf('id="barEdge"');
    const timer = html.indexOf('id="fadeTimer"');
    const stripLayer = html.indexOf('<div class="strip layer" id="strip">');
    expect(edge).toBeGreaterThan(-1);
    expect(timer).toBeGreaterThan(edge);
    expect(timer).toBeLessThan(stripLayer);   // a surface child, not inside the strip layer
  });
});

/**
 * THE ACTUAL REASON IT NEVER MINIMIZED. STRIP_DEFAULTS (and the strip's own
 * DEFAULT_SETTINGS) said alwaysShow: true, every read and save merges over
 * them, and always-show switches auto-dismiss off. Every other default says
 * false. Defaults fixed, and the stored value reset once.
 */
describe('"always show" defaults to off everywhere', () => {
  it('STRIP_DEFAULTS and the strip CFG default agree with main.js and the Settings tab', () => {
    expect(read('lib/windowManager.js')).toMatch(/autoCopy:\s+false,[\s\S]{0,600}alwaysShow:\s+false,\s*opacity:/);
    expect(read('src/strip/state.js')).toMatch(/alwaysShow:\s+false,/);
    expect(read('main.js')).toMatch(/stripAlwaysShow:\s+false,/);
    expect(read('src/overlay/settings.js')).toMatch(/alwaysShow: false/);
  });

  it('the accidental stored value is reset once, and the reset wins the next sync', () => {
    const S = read('ipc/settings.js');
    const m = S.slice(S.indexOf("if (!store.get('_stripAlwaysShowReset1'))"), S.indexOf("console.log('[settings] strip \"always show\" reset"));
    expect(m).toMatch(/store\.set\('stripSettings', \{ \.\.\.ss, alwaysShow: false \}\)/);
    expect(m).toMatch(/store\.set\('stripAlwaysShow', false\)/);
    expect(m).toMatch(/store\.set\('_stripAlwaysShowReset1', true\)/);
    expect(m).toMatch(/store\.set\('_settingsModifiedAt', Date\.now\(\)\)/);
  });
});
