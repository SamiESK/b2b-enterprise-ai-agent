import { describe, it, expect, beforeEach, vi } from 'vitest';

// ── Clicking away from the bell's popup closes it ───────────────────────────
//
// The popup is a native window (ipc/popoverWindow.js). Its global mouse hook
// closes it for clicks OUTSIDE QuickMind, but deliberately ignores clicks on
// the main window and leaves those to the overlay — and the overlay never
// decided, so the popup stayed open until the bell was clicked again. Now any
// press in the overlay that is not on the bell closes it (and Escape), the
// same rule as the Notes Transforms menu.

let calls;

async function load() {
  vi.resetModules();
  document.body.innerHTML = '<button id="notifBtn">bell</button><div id="elsewhere"><span id="inner">x</span></div>';
  calls = [];
  const noop = () => {};
  window.electronAPI = new Proxy({}, {
    get: (_t, k) => {
      if (k === 'notifWindowRender') return (p) => calls.push(['render', p]);
      if (k === 'notifWindowClose') return () => calls.push(['close']);
      if (k === 'getReminders') return async () => [];
      if (typeof k === 'string' && k.startsWith('on')) return noop;
      return async () => null;
    },
  });
  await import('../notifications.js');
}

const press = (el) => el.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));

describe('the notification popup closes when you click away', () => {
  beforeEach(load);

  it('a press anywhere else in the window closes it', () => {
    document.getElementById('notifBtn').click();                 // open
    expect(calls.at(-1)[0]).toBe('render');
    press(document.getElementById('inner'));
    expect(calls.at(-1)).toEqual(['close']);
    expect(document.getElementById('notifBtn').classList.contains('is-open')).toBe(false);
  });

  it('…even if the clicked control stops the event from bubbling', () => {
    document.getElementById('notifBtn').click();
    document.getElementById('inner').addEventListener('pointerdown', (e) => e.stopPropagation());
    press(document.getElementById('inner'));
    expect(calls.at(-1)).toEqual(['close']);
  });

  it('a press on the bell itself is left to the bell (it toggles)', () => {
    const bell = document.getElementById('notifBtn');
    bell.click();                                                // open
    const n = calls.length;
    press(bell);
    expect(calls.length).toBe(n);                                // not closed by the press…
    bell.click();                                                // …the bell's own click closes it
    expect(calls.at(-1)).toEqual(['close']);
  });

  it('Escape closes it', () => {
    document.getElementById('notifBtn').click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(calls.at(-1)).toEqual(['close']);
  });

  it('closed already: a press does nothing', () => {
    press(document.getElementById('inner'));
    expect(calls.filter(c => c[0] === 'close')).toHaveLength(0);
  });
});
