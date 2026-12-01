import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

// ── THE DOT THAT WOULD NOT OPEN ON WINDOWS ───────────────────────────────────
//
// "when I hover over it, it doesn't expand it … There's like a certain point
// or area at the quick dot where it does." Windows only; macOS is fine.
//
// The collapsed dot sits in a click-through window and opened on its page's
// mouseenter, which Electron 43 cannot deliver reliably through a click-through
// window on Windows (desktop/scripts/quickdot-hover-probe.js, run on a Windows
// runner by .github/workflows/quickdot-hover-probe.yml, is the loop that showed
// it). Main now answers the hover from the real cursor, as it does for the pill.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const squash = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');
const req = createRequire(import.meta.url);
const { dotCentre, overDot, createDotHover, watchDotHover, DOT_HOVER_POLL_MS } = req(path.join(DESKTOP, 'lib', 'quickDotHover.js'));

const B = { x: 300, y: 120, width: 300, height: 242 };

describe('where the dot is (magic-dot.html)', () => {
  it('top-left: 6px in, a 20px box → centre 16,16', () => {
    expect(dotCentre(B, { flip: false, flipx: false })).toEqual({ x: 316, y: 136 });
    expect(dotCentre(B, null)).toEqual({ x: 316, y: 136 });
  });
  it('top-right (flipx): 6px in from the right', () => {
    expect(dotCentre(B, { flipx: true })).toEqual({ x: 584, y: 136 });
  });
  it('bottom-left (flip): 8px in from the left and the bottom', () => {
    expect(dotCentre(B, { flip: true })).toEqual({ x: 318, y: 344 });
  });
  it('bottom-right (flip + flipx)', () => {
    expect(dotCentre(B, { flip: true, flipx: true })).toEqual({ x: 582, y: 344 });
  });
  it('the hover covers the dot and stops just past it', () => {
    const c = dotCentre(B, null);
    expect(overDot(c, B, null)).toBe(true);
    expect(overDot({ x: c.x - 10, y: c.y - 10 }, B, null), 'the dot box corner').toBe(true);
    expect(overDot({ x: c.x + 13, y: c.y }, B, null), 'past the grown dot').toBe(false);
    expect(overDot({ x: B.x + 150, y: B.y + 150 }, B, null), 'the empty window').toBe(false);
  });
});

describe('the hover as transitions', () => {
  const c = dotCentre(B, null);
  const away = { x: B.x - 40, y: c.y };

  it('enter on arriving, leave on going, nothing in between', () => {
    const h = createDotHover();
    h.start(away);
    expect(h.tick({ x: away.x + 5, y: away.y }, B, null)).toBe(null);
    expect(h.tick(c, B, null)).toBe('enter');
    expect(h.tick({ x: c.x + 1, y: c.y }, B, null), 'moving on the dot is still on it').toBe(null);
    expect(h.tick(away, B, null)).toBe('leave');
    expect(h.tick(away, B, null)).toBe(null);
  });

  it('a dot that appears under a still cursor waits for it to move', () => {
    const h = createDotHover();
    h.start(c);
    expect(h.tick(c, B, null)).toBe(null);
    expect(h.tick(c, B, null)).toBe(null);
    expect(h.tick({ x: c.x + 1, y: c.y }, B, null), 'the first move over it is a hover').toBe('enter');
  });

  it('follows the corner the dot is in', () => {
    const h = createDotHover();
    h.start(away);
    const br = dotCentre(B, { flip: true, flipx: true });
    expect(h.tick(c, B, { flip: true, flipx: true }), 'top-left is empty when the dot is bottom-right').toBe(null);
    expect(h.tick(br, B, { flip: true, flipx: true })).toBe('enter');
  });
});

describe('watching a dot window', () => {
  afterEach(() => { vi.useRealTimers(); });

  const fakeWin = (bounds = B) => ({ destroyed: false, isDestroyed() { return this.destroyed; }, getBounds: () => bounds });

  it('pushes enter/leave once each, on the pill clock', () => {
    vi.useFakeTimers();
    expect(DOT_HOVER_POLL_MS).toBeLessThanOrEqual(25);
    const win = fakeWin();
    let cursor = { x: 0, y: 0 };
    const sent = [];
    watchDotHover({ getWindow: () => win, getCorner: () => null, getCursor: () => cursor, send: (w, over) => sent.push(over) });
    vi.advanceTimersByTime(100);
    cursor = dotCentre(B, null);
    vi.advanceTimersByTime(DOT_HOVER_POLL_MS);
    expect(sent).toEqual([true]);
    vi.advanceTimersByTime(200);
    expect(sent, 'no repeats while it stays').toEqual([true]);
    cursor = { x: 0, y: 0 };
    vi.advanceTimersByTime(DOT_HOVER_POLL_MS);
    expect(sent).toEqual([true, false]);
  });

  it('holds while paused (picker open, a prompt running, hidden for a scroll)', () => {
    vi.useFakeTimers();
    const win = fakeWin();
    let cursor = { x: 0, y: 0 }, paused = true;
    const sent = [];
    watchDotHover({ getWindow: () => win, getCorner: () => null, getCursor: () => cursor, paused: () => paused, send: (w, over) => sent.push(over) });
    cursor = dotCentre(B, null);
    vi.advanceTimersByTime(200);
    expect(sent).toEqual([]);
    paused = false;
    vi.advanceTimersByTime(DOT_HOVER_POLL_MS);
    expect(sent).toEqual([true]);
  });

  it('stops by itself once its window is gone or replaced', () => {
    vi.useFakeTimers();
    const win = fakeWin();
    let current = win;
    const getBounds = vi.spyOn(win, 'getBounds');
    watchDotHover({ getWindow: () => current, getCorner: () => null, getCursor: () => ({ x: 0, y: 0 }), send: () => {} });
    vi.advanceTimersByTime(100);
    const calls = getBounds.mock.calls.length;
    current = null;
    vi.advanceTimersByTime(500);
    expect(getBounds.mock.calls.length).toBe(calls);
    expect(vi.getTimerCount(), 'its interval is cleared').toBe(0);
  });
});

// ── The page (magic-dot.js), run for real against a stand-in for main ───────
//
// On the Windows runner the page's own mouseenter opened the dot only along its
// bottom edge, and a mouseleave arrived the moment the window turned clickable
// ("ELE" / "EL" in the probe's log). So on Windows the page takes the hover
// from main (magic-dot:hover) and leaves its own events alone; macOS keeps them.

const PAGE_HTML = read('magic-dot.html');
const PAGE_BODY = PAGE_HTML.slice(PAGE_HTML.indexOf('<body>') + 6, PAGE_HTML.indexOf('</body>'))
  .replace(/<script[\s\S]*?<\/script>/g, '');
const PAGE_JS = read('magic-dot.js');

function loadPage(platform) {
  document.body.innerHTML = PAGE_BODY;
  document.body.className = '';
  Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });
  const calls = [];
  const on = {};
  window.magicDotAPI = new Proxy({}, {
    get(_, name) {
      if (typeof name !== 'string') return undefined;
      if (name.startsWith('on')) return (cb) => { on[name] = cb; };
      if (name === 'getQuickDotPrompts') return () => Promise.resolve({ editable: true, prompts: [{ id: 'polish', name: 'Polish', kind: 'replace' }] });
      if (name === 'isCursorInside' || name === 'defocusForRender') return () => Promise.resolve(true);
      return (...args) => { calls.push([name, ...args]); };
    },
  });
  // A function of its own, so each load has its own state.
  new Function(PAGE_JS)();
  const dot = document.getElementById('dot');
  return {
    on,
    enter: () => dot.dispatchEvent(new MouseEvent('mouseenter')),
    leave: () => dot.dispatchEvent(new MouseEvent('mouseleave')),
    opened: () => document.getElementById('picker').classList.contains('open'),
    interactive: () => calls.filter((c) => c[0] === 'setInteractive').map((c) => c[1]),
  };
}

describe('the page on Windows: the hover is main\'s', () => {
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('main saying the cursor is on the dot opens it after the dwell', () => {
    vi.useFakeTimers();
    const p = loadPage('Win32');
    expect(typeof p.on.onHover, 'the page listens for main').toBe('function');
    p.on.onHover(true);
    expect(p.interactive()).toEqual([true]);
    vi.advanceTimersByTime(149);
    expect(p.opened()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(p.opened()).toBe(true);
  });

  it('the mouseleave that comes as the window turns clickable does not cancel it', () => {
    vi.useFakeTimers();
    const p = loadPage('Win32');
    p.enter();                   // what forwarding delivers, where it delivers at all
    p.on.onHover(true);
    p.leave();                   // Windows, the moment the window is clickable
    vi.advanceTimersByTime(150);
    expect(p.opened()).toBe(true);
    expect(p.interactive(), 'never put back to click-through on the way').toEqual([true]);
  });

  it('the page\'s own events alone do nothing there', () => {
    vi.useFakeTimers();
    const p = loadPage('Win32');
    p.enter();
    vi.advanceTimersByTime(500);
    expect(p.opened()).toBe(false);
    expect(p.interactive()).toEqual([]);
  });

  it('main saying the cursor left before the dwell keeps it closed and click-through', () => {
    vi.useFakeTimers();
    const p = loadPage('Win32');
    p.on.onHover(true);
    vi.advanceTimersByTime(100);
    p.on.onHover(false);
    vi.advanceTimersByTime(500);
    expect(p.opened()).toBe(false);
    expect(p.interactive()).toEqual([true, false]);
  });
});

describe('the page on macOS keeps its own events', () => {
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it('mouseenter opens it after the dwell; mouseleave before it cancels', () => {
    vi.useFakeTimers();
    let p = loadPage('MacIntel');
    p.enter();
    vi.advanceTimersByTime(150);
    expect(p.opened()).toBe(true);
    p = loadPage('MacIntel');
    p.enter();
    vi.advanceTimersByTime(100);
    p.leave();
    vi.advanceTimersByTime(500);
    expect(p.opened()).toBe(false);
    expect(p.interactive()).toEqual([true, false]);
  });
});

// ── The rest is wiring: held by source shape ────────────────────────────────

describe('the header\'s drag area is off while the picker is closed', () => {
  it('magic-dot.html: no drag area over the collapsed dot', () => {
    // The header is a window-drag area (it moves the open picker). Closed, it
    // is invisible, but its area spanned the window's top ~24px where the dot
    // sits, and Windows took the mouse there for a title bar's: the probe's
    // grid opened only along the dot's bottom edge.
    expect(squash(PAGE_HTML)).toContain('.picker:not(.open).picker-header{-webkit-app-region:no-drag;}');
  });
});

describe('main watches the collapsed dot on Windows (ipc/magicDot.js)', () => {
  const S = squash(read('ipc/magicDot.js'));

  it('every new dot is watched, on Windows only', () => {
    expect(S).toContain("win.loadFile(path.join(__dirname,'..','magic-dot.html'));if(process.platform==='win32')_watchDotHover(win);");
  });

  it('the watch answers from the real cursor, the dot\'s corner, and pushes magic-dot:hover', () => {
    expect(S).toContain('getCursor:()=>screen.getCursorScreenPoint(),');
    expect(S).toContain('getCorner:()=>_dotCorner,');
    expect(S).toContain("send:(w,over)=>{try{w.webContents.send('magic-dot:hover',over);}catch{}},");
  });

  it('holds while the picker is open, a prompt runs, or the dot is hidden or going', () => {
    expect(S).toContain('paused:()=>_dotExpanded||_dotRunning||!!_scrollRetrackTimer||!!_fadeOutTimer||win.getOpacity()===0,');
  });

  it('a scroll that moves the dot restarts it; a dismiss stops it', () => {
    expect(S).toContain('if(_dotHoverWatch)_dotHoverWatch.restart();');
    expect(S).toContain('if(_dotHoverWatch){_dotHoverWatch.stop();_dotHoverWatch=null;}');
  });

  it('the click-away test finds the dot where the hover does', () => {
    expect(S).toContain('constc=dotCentre(bounds,_dotCorner);');
    expect(S).not.toContain('bounds.width-16');
  });

  it('the preload carries it to the page', () => {
    expect(squash(read('preload-magic-dot.js'))).toContain('onHover:(cb)=>ipcRenderer.on("magic-dot:hover",(_,over)=>cb(!!over)),');
  });
});
