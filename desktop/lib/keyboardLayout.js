'use strict';

/**
 * keyboardLayout.js — does this Windows computer type with AltGr?
 *
 * The default Dictation key on Windows is Right Alt held on its own
 * (lib/shortcuts.js). On a layout with AltGr (German, French, UK, Polish,
 * Spanish, US-International, …) that key IS AltGr: it types @, € and {, and
 * Windows sends a Left Ctrl with every press of it, so the solo-key watcher
 * (lib/soloKey.js) sees Ctrl and Right Alt together, a shortcut, and never
 * fires. Those computers get Right Ctrl for Dictation instead.
 *
 * A layout uses AltGr when some character on it is typed with Ctrl+Alt:
 * VkKeyScanExW answers a character's key and the shift state it needs (low
 * byte the key, high byte 1 Shift, 2 Ctrl, 4 Alt). Every layout installed is
 * asked (GetKeyboardLayoutList), not only the one in use, since people switch.
 *
 * Read once, at the first ask; anything that fails answers "no AltGr", which
 * keeps Right Alt (what a US keyboard wants). Never throws.
 */

// Characters an AltGr layout puts behind AltGr: symbols (German @ € { } [ ] \ |
// ~, French # { [ | ` \ ^ @ ], UK € ¦), and the accented letters of the
// international layouts (US-International é á í ó ú ñ ß, Polish ą ę ł, …).
const PROBE = '@€{}[]\\|~#$£µ²³§¦¬¤éáíóúñßçąęłőű';

/** Does any of these answers need Ctrl+Alt? `scan(ch)` is VkKeyScanExW's SHORT. Pure. */
function scanSaysAltGr(scan, chars = PROBE) {
  for (const ch of chars) {
    let r;
    try { r = scan(ch); } catch { continue; }
    if (typeof r !== 'number' || r === -1 || (r & 0xffff) === 0xffff) continue;
    const shift = (r >> 8) & 0xff;
    if ((shift & 6) === 6) return true;
  }
  return false;
}

let _cached = null;

/** The layouts installed on this Windows account, as numbers (HKLs). */
function _layouts(koffi, user32) {
  const list = user32.func('__stdcall', 'GetKeyboardLayoutList', 'int', ['int', 'void *']);
  const n = list(0, null);
  if (!(n > 0)) return [];
  const size = koffi.sizeof('void *');
  const buf = Buffer.alloc(size * n);
  const got = list(n, buf);
  const out = [];
  for (let i = 0; i < got; i++) {
    out.push(size === 8 ? Number(buf.readBigInt64LE(i * 8)) : buf.readInt32LE(i * 4));
  }
  return out;
}

/** Windows only: does any installed keyboard layout type with AltGr? */
function usesAltGr({ platform = process.platform } = {}) {
  if (platform !== 'win32') return false;
  if (_cached !== null) return _cached;
  _cached = false;
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    const scanEx = user32.func('__stdcall', 'VkKeyScanExW', 'short', ['uint16', 'intptr']);
    let hkls = [];
    try { hkls = _layouts(koffi, user32); } catch { hkls = []; }
    if (!hkls.length) {
      const current = user32.func('__stdcall', 'GetKeyboardLayout', 'intptr', ['uint32']);
      hkls = [current(0)];
    }
    for (const hkl of hkls) {
      if (scanSaysAltGr((ch) => scanEx(ch.charCodeAt(0), hkl))) { _cached = true; break; }
    }
    console.log(`[keyboard] ${hkls.length} layout(s), AltGr ${_cached ? 'on one of them: Right Alt types characters there' : 'on none'}`);
  } catch (e) {
    console.warn(`[keyboard] could not read the layouts (${e && e.message}); taking Right Alt as a plain Alt`);
  }
  return _cached;
}

module.exports = { usesAltGr, scanSaysAltGr, PROBE };
