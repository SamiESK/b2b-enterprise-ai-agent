(function () {
'use strict';

const HOLD_MS = 150;
const TAP_MAX_MS = 600;

const SOLO_KEYS = [
  { mod: 'alt',   side: 'AltRight',     mac: 'RightOption',  win: 'RightAlt',   macLabel: 'Right Option',  winLabel: 'Right Alt',
    aliases: ['rightoption', 'rightalt', 'altright', 'optionright'] },
  { mod: 'meta',  side: 'MetaRight',    mac: 'RightCommand', win: 'RightWin',   macLabel: 'Right Command', winLabel: 'Right Win',
    aliases: ['rightcommand', 'rightcmd', 'rightmeta', 'rightwin', 'rightsuper', 'metaright', 'commandright'] },
  { mod: 'ctrl',  side: 'ControlRight', mac: 'RightControl', win: 'RightCtrl',  macLabel: 'Right Control', winLabel: 'Right Ctrl',
    aliases: ['rightcontrol', 'rightctrl', 'ctrlright', 'controlright'] },
  { mod: 'shift', side: 'ShiftRight',   mac: 'RightShift',   win: 'RightShift', macLabel: 'Right Shift',   winLabel: 'Right Shift',
    aliases: ['rightshift', 'shiftright'] },
];

function soloKeyByName(name) {
  const n = String(name || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  return SOLO_KEYS.find((k) => k.aliases.includes(n)) || null;
}

function soloKeyByCode(code) {
  return SOLO_KEYS.find((k) => k.side === code) || null;
}

function soloKeyToken(key, platform) {
  return key ? (platform === 'darwin' ? key.mac : key.win) : null;
}

function soloKeyLabel(key, platform) {
  return key ? (platform === 'darwin' ? key.macLabel : key.winLabel) : '';
}

function createSoloKey({ keycode, mode, onFire = () => {}, onPress = () => {}, onRelease = () => {}, onSpoil = () => {},
  quickTapMs = 300, againWithinMs = 0,
  setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now }) {
  let down = false;
  let downAt = 0;
  let spoiled = false;
  let fired = false;
  let timer = null;
  let ignoreUntil = 0;
  let ownKeys = null;
  let ownUntil = 0;
  let quickUpAt = -Infinity;

  const stopTimer = () => { if (timer) { clearTimer(timer); timer = null; } };
  const reset = () => { stopTimer(); down = false; spoiled = false; fired = false; };
  const spoil = () => {
    if (!down) return;
    const first = !spoiled;
    spoiled = true; stopTimer();
    if (first && fired && mode() === 'press') onSpoil({ downAt });
  };

  return {
    keycode,
    keydown(code, { othersHeld = false } = {}) {
      if (code === keycode) {
        if (down) return false;
        down = true; downAt = now(); fired = false; spoiled = !!othersHeld;
        const m = mode();
        if (!spoiled && m === 'press' && downAt - quickUpAt <= againWithinMs) {
          fired = true;
          onPress({ downAt });
        } else if (!spoiled && (m === 'hold' || m === 'press')) {
          timer = setTimer(() => {
            timer = null;
            if (!down || spoiled) return;
            fired = true;
            if (m === 'press') onPress({ downAt }); else onFire({ downAt });
          }, HOLD_MS);
        }
        return true;
      }
      if (!code || now() < ignoreUntil) return false;
      if (ownKeys && ownKeys.has(code) && now() < ownUntil) return false;
      spoil();
      return false;
    },
    keyup(code) {
      if (code !== keycode || !down) return;
      const held = now() - downAt;
      const wasSpoiled = spoiled;
      const wasFired = fired;
      const at = downAt;
      reset();
      const m = mode();
      if (m === 'press') {
        if (!wasFired && wasSpoiled) return;
        if (!wasFired) onPress({ downAt: at });
        if (held <= quickTapMs) quickUpAt = now();
        onRelease({ upAt: now() });
        return;
      }
      if (!wasSpoiled && !wasFired && held <= TAP_MAX_MS && m === 'tap') onFire({ downAt: now() - held });
    },
    mousedown() { spoil(); },
    ignoreForeignFor(ms) { ignoreUntil = now() + ms; },
    ignoreKeysFor(codes, ms) { ownKeys = new Set(codes || []); ownUntil = now() + ms; },
    reset,
    get down() { return down; },
  };
}

const API = {
  HOLD_MS, TAP_MAX_MS, SOLO_KEYS,
  soloKeyByName, soloKeyByCode, soloKeyToken, soloKeyLabel, createSoloKey,
};
if (typeof window !== 'undefined') window.QMSoloKey = API;
if (typeof module !== 'undefined' && module.exports) module.exports = API;
})();
