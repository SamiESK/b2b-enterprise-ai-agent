import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── THE STRIP OPENS AT THE END, AND SCROLLS WHERE IT IS PUT ──────────────────
//
// 2026-11-04, from the user:
//
//   · "when I open the mini strip again to go back to the conversation, it
//     snaps me all the way up to the beginning of the conversation … it should
//     be at the end of the conversation." The minimize button and the hotkey
//     closed the strip with a reset ('strip-reset' emptied the thread at the
//     settle), and 'strip-animate-in' rebuilt it from storage with nothing
//     scrolling it: the first question, a whole conversation up. (The same day:
//     in production nothing was rebuilt at all, since a strip chat never sets
//     the server's active conversation. A close keeps the thread now:
//     strip-keeps-chat.test.js.)
//   · "When I move [the scroll bar] up and down and let go, it won't stop where
//     I let go … it snaps me into a section", and the wheel was "fidgety". The
//     thread cancelled every wheel event and chased a target of its own that
//     only the wheel moved; anything else that scrolled left it stale, and the
//     next tick flew back to it.
//
// The behaviour is measured on the real page by scripts/strip-scroll-probe.js
// (Playwright; red on the old code: exchange 1 of 7 on reopen, a tick after a
// scroll-bar move dragged 182 px, 372 px moved for 240 sent). Its layout cannot
// run here, so this holds the wiring the probe depends on.

const STRIP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../strip');
const read = (f) => readFileSync(path.join(STRIP, f), 'utf8');
const ELEMENTS = read('elements.js');
const RENDERER = read('conv-renderer.js');
const IPC = read('ipc-handlers.js');
const CSS = readFileSync(path.resolve(STRIP, '../../css/strip/05-result.css'), 'utf8');

describe('the thread scrolls natively', () => {
  it('has no wheel handler that cancels the wheel or keeps a target of its own', () => {
    expect(ELEMENTS).not.toMatch(/addEventListener\(\s*'wheel'/);
    expect(ELEMENTS).not.toMatch(/targetScroll|smoothScroll|isScrolling/);
  });

  it('a programmatic scroll is a plain write of the one position', () => {
    expect(ELEMENTS).toMatch(/export function setConvScrollTop\(value\) \{\s*convThread\.scrollTop = Math\.max\(0, value\);\s*\}/);
  });

  it('a scroll that reaches the end stays in the thread', () => {
    const rule = CSS.slice(CSS.indexOf('.conv-thread {'), CSS.indexOf('}', CSS.indexOf('.conv-thread {')));
    expect(rule).toMatch(/overscroll-behavior: contain;/);
  });

  it('the renderer still sees the person scroll (follow pauses on a wheel, passively)', () => {
    expect(RENDERER).toMatch(/convThread\.addEventListener\('wheel', \(\) => \{[\s\S]{0,400}?_userInteracting = true;[\s\S]{0,600}?\}, \{ passive: true \}\);/);
  });
});

describe('reopening lands at the end of the conversation', () => {
  it('every reopen asks for the end, after the thread is rebuilt from storage', () => {
    const start = IPC.indexOf('window.stripAPI.onAnimateIn(');
    const end = IPC.indexOf('window.stripAPI.onAnimateOut(');
    expect(start).toBeGreaterThan(0);
    const handler = IPC.slice(start, end);
    expect(handler).toMatch(/_appendCompletedExchange\(/);   // the rebuild
    const rebuild = handler.indexOf('_appendCompletedExchange(');
    const ask = handler.indexOf('showConversationEnd()');
    expect(ask).toBeGreaterThan(rebuild);
    expect(IPC).toMatch(/isStreaming, showConversationEnd,/);
  });

  it('the end is the last line of real content, never the empty spacer below it', () => {
    const fn = RENDERER.slice(RENDERER.indexOf('export function showConversationEnd()'), RENDERER.indexOf('// Scroll to the last exchange at viewport top'));
    expect(fn).toMatch(/_scrollTo\(_contentMaxScrollTop\(\)\);/);
    expect(fn).toMatch(/_trimSpacer\(\);/);
  });

  it('leaves a streaming answer to its own pin and follow', () => {
    const fn = RENDERER.slice(RENDERER.indexOf('export function showConversationEnd()'), RENDERER.indexOf('// Scroll to the last exchange at viewport top'));
    expect(fn).toMatch(/if \(_pinnedTop >= 0 \|\| _isGenerating\(\)\) return;/);
  });

  it('is applied again while the window settles, unless the person has scrolled since', () => {
    const fn = RENDERER.slice(RENDERER.indexOf('export function showConversationEnd()'), RENDERER.indexOf('// Scroll to the last exchange at viewport top'));
    expect(fn).toMatch(/if \(_userScrollAt > asked\) return;/);
    expect(fn).toMatch(/for \(const ms of \[120, 360, 720\]\) _endTimers\.push\(setTimeout\(apply, ms\)\);/);
    expect(RENDERER).toMatch(/for \(const ev of \['wheel', 'touchstart', 'mousedown', 'keydown'\]\) \{\s*convThread\.addEventListener\(ev, \(\) => \{ _userScrollAt = performance\.now\(\); \}, \{ passive: true, capture: true \}\);/);
  });
});
