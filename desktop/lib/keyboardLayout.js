'use strict';


const PROBE = '@€{}[]\\|~#$£µ²³§¦¬¤éáíóúñßçąęłőű';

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
