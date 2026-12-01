
/**
 * voiceGesture.js — how a voice hotkey was pressed: held, double-tapped, or
 * tapped once.
 *
 * 2026-10-30: "you can double tap the hotkey to make it hands free and it shows
 * the x, waveform and checkmark. but if you hold it, its push to talk." One key,
 * both ways, and no mode to pick in Settings (Wispr Flow's model; it replaced
 * the Hands-free / Push to talk setting).
 *
 *   hold        down … up after more than TAP_MAX_MS → push to talk: the take
 *               that began when the key went down ends when it comes up
 *               (onHoldEnd)
 *   double-tap  down, up within TAP_MAX_MS, down again within DOUBLE_GAP_MS of
 *               that release → hands-free: the SAME take goes on (onLock), and
 *               the next press finishes it (onStop)
 *   one tap     down, up within TAP_MAX_MS, and nothing within DOUBLE_GAP_MS →
 *               nothing: the take is thrown away without a word (onTapAlone)
 *
 * THE TAKE STARTS AT THE FIRST DOWN, whatever the press turns out to be. A hold
 * is recorded from the key going down (ADR 0035), and a double-tap keeps that
 * same take, so neither loses its first words to the wait for a verdict. The
 * price is a lone tap: a mic opened and closed in under 0.7 s.
 *
 * Releases this side cannot see (a Mac without Accessibility, where a key
 * combination arrives through globalShortcut alone): a take locks hands-free
 * the moment it starts, so the key is press to start, press to stop, as the
 * old Hands-free mode was. Never a take that nothing can end.
 *
 * Take ids: every take this machine starts has one (newTakeId, shared by both
 * voice hotkeys). The pill echoes it when the take ends, and ended(id) resets
 * only the take it names, so a late "idle" from the last take cannot end the
 * next one.
 *
 * Pure: clock and timers injected. lib/shortcuts.js holds one per voice hotkey
 * and feeds it every shape of hotkey (key combination, modifier chord, solo
 * key, mouse button) as press / release. Dual life, like lib/soloKey.js: a
 * module in the main process, and a classic script in the setup window
 * (window.QMVoiceGesture), whose practice screens read the keys the same way.
 */

(function () {
'use strict';

const TAP_MAX_MS = 300;
const DOUBLE_GAP_MS = 350;
// A press this soon after the lock is the double-tap bouncing, not "stop".
const LOCK_SETTLE_MS = 150;
// A press while the key is believed down is its auto-repeat. Repeats come every
// few tens of ms once they start (after at most ~1 s), so a press after this
// long without any is a fresh one, and the release before it was missed.
const STALE_MS = 1500;

let _seq = 0;

function createVoiceGesture({
  onStart = () => false,
  onLock = () => {},
  onHoldEnd = () => {},
  onTapAlone = () => {},
  onStop = () => {},
  onAbandon = () => {},
  othersTake = () => false,
  canSeeRelease = () => true,
  newTakeId = () => ++_seq,
  tapMaxMs = TAP_MAX_MS,
  doubleGapMs = DOUBLE_GAP_MS,
  lockSettleMs = LOCK_SETTLE_MS,
  staleMs = STALE_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  let phase = 'idle';   // idle | held | tapped | locked
  let down = false;     // the key is down, as far as the reported releases say
  let lastPressAt = -Infinity;
  let downAt = 0;
  let lockAt = 0;
  let swallow = false;  // this press's release means nothing
  let takeId = 0;
  let timer = null;

  const stopTimer = () => { if (timer) { clearTimer(timer); timer = null; } };
  const toIdle = () => { stopTimer(); phase = 'idle'; takeId = 0; };

  function lock(t, auto) {
    stopTimer();
    phase = 'locked';
    lockAt = t;
    onLock({ takeId, auto: !!auto });
  }

  function start(t, sees) {
    const id = newTakeId();
    let ok = false;
    try { ok = onStart({ downAt: t, takeId: id }) !== false; } catch { ok = false; }
    if (!ok) { swallow = true; return; }
    takeId = id;
    downAt = t;
    if (sees) phase = 'held';
    else lock(t, true);
  }

  return {
    /** The key went down (`t`: when; a solo key reports its key-down late). */
    press(t = now()) {
      const sees = canSeeRelease();
      const at = now();
      if (sees && down) {
        const fresh = at - lastPressAt > staleMs;
        lastPressAt = at;
        if (!fresh) return;                       // the key's own auto-repeat
        // The release before this press never came.
        if (phase === 'held') {
          const id = takeId;
          toIdle();
          swallow = true;
          onHoldEnd({ takeId: id, missed: true });
          return;
        }
      }
      lastPressAt = at;
      if (sees) down = true;
      swallow = false;
      switch (phase) {
        case 'idle':
          if (othersTake()) { swallow = true; onStop({ takeId: 0, reason: 'other' }); return; }
          start(t, sees);
          return;
        case 'tapped':
          lock(t, false);
          swallow = true;
          return;
        case 'locked': {
          swallow = true;
          if (t - lockAt < lockSettleMs) return;
          const id = takeId;
          toIdle();
          onStop({ takeId: id, reason: 'press' });
          return;
        }
        default:
          return;
      }
    },

    /** The key came up. */
    release(t = now()) {
      if (!down) return;
      down = false;
      if (swallow) { swallow = false; return; }
      if (phase !== 'held') return;
      if (t - downAt > tapMaxMs) {
        const id = takeId;
        toIdle();
        onHoldEnd({ takeId: id, missed: false });
        return;
      }
      phase = 'tapped';
      const id = takeId;
      timer = setTimer(() => {
        timer = null;
        if (phase !== 'tapped' || takeId !== id) return;
        toIdle();
        onTapAlone({ takeId: id });
      }, doubleGapMs);
    },

    /** The take ended some other way (✓, ×, Esc, silence, an error), or never
     *  began (the pill refused it). Only the take `id` names; no id, any. The
     *  key's own state is left alone: its release is still on its way. */
    ended(id) {
      if (id && id !== takeId) return false;
      if (phase === 'idle') return false;
      toIdle();
      swallow = false;
      return true;
    },

    /**
     * The key turned out to be part of a shortcut: a dictation on Right
     * Option, and ⌥Z pressed with the right Option key, which held it alone
     * long enough to start. A take younger than `maxAgeMs` is dropped without
     * a word (onAbandon) and its release means nothing; an older one is
     * someone talking, and stays. Says whether it dropped one.
     */
    abandon({ maxAgeMs = Infinity } = {}) {
      if (phase === 'idle' || now() - downAt > maxAgeMs) return false;
      const id = takeId;
      toIdle();
      swallow = down;   // the key still down: its release is nothing
      onAbandon({ takeId: id });
      return true;
    },

    /** Forget everything, the key's state too (re-registration). */
    reset() { toIdle(); down = false; swallow = false; lastPressAt = -Infinity; },

    get phase() { return phase; },
    get takeId() { return takeId; },
    get down() { return down; },
  };
}

const API = { TAP_MAX_MS, DOUBLE_GAP_MS, LOCK_SETTLE_MS, STALE_MS, createVoiceGesture };
if (typeof window !== 'undefined') window.QMVoiceGesture = API;
if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();
