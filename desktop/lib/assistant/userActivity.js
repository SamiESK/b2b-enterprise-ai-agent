'use strict';

/**
 * assistant/userActivity.js — is the user using the Mac right now? (ADR 0025)
 *
 * 2026-10-12: the user scrolled the document while Buddy worked, and the run
 * stopped: "You moved the mouse, so QuickMind stopped." Using the computer is
 * not a request to stop (Esc and Stop are). A run now pauses while the user
 * moves the mouse, scrolls, clicks or types, and carries on once they have
 * been still for a moment.
 *
 * The key listener (uiohook) reports every input event, QuickMind's own
 * included: a click Buddy makes is a mouse event like any other. So Buddy's
 * hands run their input through `own()`, and what the listener reports
 * meanwhile, and for a short tail after, is not counted as the user's.
 *
 * Pure: no electron, no uiohook. ipc/assistant.js feeds it.
 */

/** How long the user must be still before a paused run carries on. */
const QUIET_MS = 1500;

function createUserActivity({ now = Date.now, ownTailMs = 400 } = {}) {
  let last = 0;       // the user's last input
  let ownDepth = 0;   // QuickMind input in flight
  let ownUntil = 0;   // ...and the tail its events arrive in

  return {
    /** The listener saw an input event (mouse move, scroll, click, key). */
    input() {
      const t = now();
      if (ownDepth > 0 || t < ownUntil) return;
      last = t;
    },
    /** Run `fn` as QuickMind's own input: what the listener reports meanwhile is not the user's. */
    async own(fn) {
      ownDepth++;
      try { return await fn(); } finally {
        ownDepth--;
        ownUntil = Math.max(ownUntil, now() + ownTailMs);
      }
    },
    /** Milliseconds since the user last touched the mouse or keyboard; Infinity when never seen. */
    quietFor() {
      return last ? now() - last : Infinity;
    },
    /**
     * Is the user using the Mac: input after `since` (a time), and not yet
     * `quietMs` of stillness? Input before `since` (the click that said yes
     * to the run, say) is not a reason to pause.
     */
    busySince(since, quietMs = QUIET_MS) {
      return last > since && now() - last < quietMs;
    },
  };
}

module.exports = { createUserActivity, QUIET_MS };
