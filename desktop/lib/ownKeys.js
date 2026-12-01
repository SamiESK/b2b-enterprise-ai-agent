'use strict';

/**
 * lib/ownKeys.js — QuickMind's own key presses, told apart from the user's.
 *
 * QuickMind Assistant presses keys itself (ADR 0025), and one of them means
 * something to QuickMind too: Esc is the user's stop. 2026-10-12: the Esc
 * that closes Google Docs' Find stopped the very run that pressed it. The key
 * listener (uiohook) sees every press, QuickMind's own included, a moment
 * after it is made, and the Escape claim was back by then.
 *
 * So a press QuickMind is about to make is announced first (`expect`), and the
 * listener takes the next one it sees as QuickMind's (`take`): it is used up,
 * and nothing else happens. An announcement the listener never sees (it is
 * not running) lapses after `ttlMs`, so the user's Esc is never eaten for long.
 *
 * Pure: no electron, no uiohook. lib/shortcuts.js wires it (pressOwnEscape).
 */

function createOwnKeys({ ttlMs = 1500, now = Date.now } = {}) {
  let pending = 0;
  let until = 0;
  let waiters = [];

  function _lapse() {
    pending = 0;
    const w = waiters;
    waiters = [];
    for (const resolve of w) resolve(false);
  }

  return {
    /** QuickMind is about to press the key. Resolves true when the listener sees it, false when it lapses or is cancelled. */
    expect() {
      if (pending && now() > until) _lapse();
      pending++;
      until = now() + ttlMs;
      return new Promise((resolve) => waiters.push(resolve));
    },
    /** The press was never made (the keystroke failed): forget its announcement. */
    cancel() {
      if (pending > 0) pending--;
      const resolve = waiters.pop();
      if (resolve) resolve(false);
    },
    /** The listener saw a press. True when it was QuickMind's own; it is used up. */
    take() {
      if (pending <= 0) return false;
      if (now() > until) { _lapse(); return false; }
      pending--;
      const resolve = waiters.shift();
      if (resolve) resolve(true);
      return true;
    },
    get pending() { return pending; },
  };
}

/**
 * One of QuickMind's own presses of a key it may be holding (Esc): let go of
 * the key so the app in front gets it, announce it, press, and hold the key
 * again only once the listener has seen the press go by (or `waitMs`), plus
 * `settleMs` for the app to take it. A globalShortcut held again too early
 * swallows the press before the app has it.
 *
 *   own        createOwnKeys()
 *   held()     whether QuickMind holds the key now
 *   unhold()   let go of it
 *   hold()     hold it again (when something still wants it)
 *   wait(ms)   a timer
 */
async function pressOwnKey(press, { own, held, unhold, hold, wait, waitMs = 400, settleMs = 150 }) {
  const was = !!held();
  if (was) unhold();
  const seen = own.expect();
  let pressed = false;
  try {
    const out = await press();
    pressed = true;
    await Promise.race([seen, wait(waitMs)]);
    await wait(settleMs);
    return out;
  } finally {
    if (!pressed) own.cancel();
    if (was) hold();
  }
}

module.exports = { createOwnKeys, pressOwnKey };
