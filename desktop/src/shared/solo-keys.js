/* ══ SOLO KEYS ══
   One key on its own as a hotkey: a RIGHT-side modifier (lib/soloKey.js has
   why, and how it fires). The pages' recorders name the keys with this table;
   lib/soloKey.js holds the same one for the main process and the setup
   window, and src/overlay/__tests__/solo-key.test.js keeps the two equal. */

export const SOLO_KEYS = [
  { side: 'AltRight',     mac: 'RightOption',  win: 'RightAlt',   macLabel: 'Right Option',  winLabel: 'Right Alt' },
  { side: 'MetaRight',    mac: 'RightCommand', win: 'RightWin',   macLabel: 'Right Command', winLabel: 'Right Win' },
  { side: 'ControlRight', mac: 'RightControl', win: 'RightCtrl',  macLabel: 'Right Control', winLabel: 'Right Ctrl' },
  { side: 'ShiftRight',   mac: 'RightShift',   win: 'RightShift', macLabel: 'Right Shift',   winLabel: 'Right Shift' },
];

const LEFT_SIDES = new Set(['AltLeft', 'MetaLeft', 'ControlLeft', 'ShiftLeft']);

/** The name to store for a right-side modifier's KeyboardEvent.code, or null. */
export function soloTokenForCode(code, isMac) {
  const k = SOLO_KEYS.find((x) => x.side === code);
  return k ? (isMac ? k.mac : k.win) : null;
}

/** Is this KeyboardEvent.code a LEFT-side modifier (not a solo key)? */
export function isLeftModifierCode(code) {
  return LEFT_SIDES.has(code);
}

/** "Right Option" for a stored solo name (either platform's spelling), or null. */
export function soloLabelForToken(token, isMac) {
  const k = SOLO_KEYS.find((x) => x.mac === token || x.win === token);
  return k ? (isMac ? k.macLabel : k.winLabel) : null;
}

/** The sentence a left modifier alone gets: which keys work on their own. */
export function soloKeysSentence(isMac) {
  return isMac
    ? 'One key on its own works when it is a right-side one: Right Option, Right Command, Right Control or Right Shift. The left ones are part of everyday shortcuts.'
    : 'One key on its own works when it is a right-side one: Right Alt, Right Ctrl or Right Shift. The left ones are part of everyday shortcuts.';
}
