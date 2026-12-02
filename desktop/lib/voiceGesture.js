

(function () {
'use strict';

const TAP_MAX_MS = 300;
const DOUBLE_GAP_MS = 350;
const LOCK_SETTLE_MS = 150;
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
  let phase = 'idle';
  let down = false;
  let lastPressAt = -Infinity;
  let downAt = 0;
  let lockAt = 0;
  let swallow = false;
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
    press(t = now()) {
      const sees = canSeeRelease();
      const at = now();
      if (sees && down) {
        const fresh = at - lastPressAt > staleMs;
        lastPressAt = at;
        if (!fresh) return;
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

    ended(id) {
      if (id && id !== takeId) return false;
      if (phase === 'idle') return false;
      toIdle();
      swallow = false;
      return true;
    },

    abandon({ maxAgeMs = Infinity } = {}) {
      if (phase === 'idle' || now() - downAt > maxAgeMs) return false;
      const id = takeId;
      toIdle();
      swallow = down;
      onAbandon({ takeId: id });
      return true;
    },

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
