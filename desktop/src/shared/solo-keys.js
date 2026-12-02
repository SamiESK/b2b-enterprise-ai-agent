
export const SOLO_KEYS = [
  { side: 'AltRight',     mac: 'RightOption',  win: 'RightAlt',   macLabel: 'Right Option',  winLabel: 'Right Alt' },
  { side: 'MetaRight',    mac: 'RightCommand', win: 'RightWin',   macLabel: 'Right Command', winLabel: 'Right Win' },
  { side: 'ControlRight', mac: 'RightControl', win: 'RightCtrl',  macLabel: 'Right Control', winLabel: 'Right Ctrl' },
  { side: 'ShiftRight',   mac: 'RightShift',   win: 'RightShift', macLabel: 'Right Shift',   winLabel: 'Right Shift' },
];

const LEFT_SIDES = new Set(['AltLeft', 'MetaLeft', 'ControlLeft', 'ShiftLeft']);

export function soloTokenForCode(code, isMac) {
  const k = SOLO_KEYS.find((x) => x.side === code);
  return k ? (isMac ? k.mac : k.win) : null;
}

export function isLeftModifierCode(code) {
  return LEFT_SIDES.has(code);
}

export function soloLabelForToken(token, isMac) {
  const k = SOLO_KEYS.find((x) => x.mac === token || x.win === token);
  return k ? (isMac ? k.macLabel : k.winLabel) : null;
}

export function soloKeysSentence(isMac) {
  return isMac
    ? 'One key on its own works when it is a right-side one: Right Option, Right Command, Right Control or Right Shift. The left ones are part of everyday shortcuts.'
    : 'One key on its own works when it is a right-side one: Right Alt, Right Ctrl or Right Shift. The left ones are part of everyday shortcuts.';
}
