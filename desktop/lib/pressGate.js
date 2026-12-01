'use strict';

/**
 * pressGate.js — how often the voice hotkeys (Command and Dictation) are
 * listened to.
 *
 * 2026-10-28: "I can spam the dictation and command mode button non stop and
 * it's pretty buggy." A keyboard hotkey reached its callback on every press,
 * with no limit, so mashing flipped start, stop, start faster than a recording
 * can open its mic or a stop can flush its last 300ms, and each flip
 * re-captured the screen and the selection on the way. (Only the uiohook path
 * had a debounce, per hotkey; the globalShortcut path, which most hotkeys use,
 * had none.)
 *
 * One gate for both hotkeys, since a press of either starts or stops the same
 * pill:
 *   · a START needs START_GAP_MS since the last press that was acted on —
 *     a recording, its sounds and its screen capture are worth a beat;
 *   · a STOP needs only STOP_GAP_MS, which absorbs a double-fired press but
 *     never makes "never mind, stop" wait.
 *
 * Pure: the clock is injected. lib/shortcuts.js holds the one instance.
 */

const START_GAP_MS = 400;
const STOP_GAP_MS = 150;

function createPressGate({ startGapMs = START_GAP_MS, stopGapMs = STOP_GAP_MS, now = Date.now } = {}) {
  let last = -Infinity;
  return {
    /** May a press that would `kind` ('start' | 'stop') act now? Counts it if so. */
    allow(kind) {
      const t = now();
      const gap = kind === 'stop' ? stopGapMs : startGapMs;
      if (t - last < gap) return false;
      last = t;
      return true;
    },
    reset() { last = -Infinity; },
  };
}

module.exports = { START_GAP_MS, STOP_GAP_MS, createPressGate };
