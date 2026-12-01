'use strict';

/**
 * assistant/keys.js — "cmd+shift+h" → the macOS virtual key code and modifier
 * flags a CGEvent needs (the INPUT_JXA script in scripts.js posts them).
 * Pure; the only keys are the ones listed, so a combination the model invents
 * is refused rather than guessed at.
 */

// kVK_* (HIToolbox/Events.h), ANSI layout.
const CODES = Object.freeze({
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15,
  y: 16, t: 17, 1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, '=': 24, 9: 25, 7: 26, '-': 27, 8: 28, 0: 29,
  ']': 30, o: 31, u: 32, '[': 33, i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43,
  '/': 44, n: 45, m: 46, '.': 47, '`': 50,
  return: 36, enter: 36, tab: 48, space: 49, delete: 51, backspace: 51, escape: 53, esc: 53,
  forwarddelete: 117, home: 115, end: 119, pageup: 116, pagedown: 121,
  left: 123, right: 124, down: 125, up: 126,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
});

// kCGEventFlagMask*
const FLAGS = Object.freeze({
  shift: 0x20000, ctrl: 0x40000, control: 0x40000, alt: 0x80000, option: 0x80000, opt: 0x80000,
  cmd: 0x100000, command: 0x100000,
});

/** `{ code, flags }` for a combination, or null when it is not one this knows. */
function parseKeys(combo) {
  const parts = String(combo || '').toLowerCase().replace(/\s+/g, '').split('+').filter(Boolean);
  if (!parts.length || parts.length > 5) return null;
  const key = parts.pop();
  let flags = 0;
  for (const m of parts) {
    if (!Object.prototype.hasOwnProperty.call(FLAGS, m)) return null;
    flags |= FLAGS[m];
  }
  if (!Object.prototype.hasOwnProperty.call(CODES, key)) return null;
  return { code: CODES[key], flags };
}

module.exports = { parseKeys, CODES, FLAGS };
