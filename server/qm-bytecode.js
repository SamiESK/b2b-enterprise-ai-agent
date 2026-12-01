'use strict';

// Runs a module that ships as V8 bytecode: the desktop's main process
// (desktop/scripts/bytecode-app.js) and a self-hosted server's image
// (server/scripts/protect-image.js, ADR 0047). One file, two copies, held
// equal by server/__tests__/protect-image.test.js.
// Each compiled foo.js in the package is a one-line stub that calls this with
// its own module; the code itself is foo.jsc beside it. Stays plain JavaScript:
// it is what reads the bytecode.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const v8 = require('v8');

let _ready = false;
let _dummy = null;

function _setup() {
  if (_ready) return;
  // The bytecode was made with every function compiled up front and must never
  // be thrown away: the file holds no source to compile a function from again.
  v8.setFlagsFromString('--no-lazy');
  v8.setFlagsFromString('--no-flush-bytecode');
  _dummy = new vm.Script('"ಠ_ಠ"', { produceCachedData: true }).createCachedData();
  _ready = true;
}

// Header: magic @0, V8 version hash @4, source length @8, flag hash @12,
// read-only snapshot checksum @16. A version or snapshot mismatch makes V8
// abort the whole process while reading the data (Electron 42+), so it is
// checked here first and refused with a message instead.
function _check(buf, file) {
  if (buf.length < 24 || buf[2] !== 0xde || buf[3] !== 0xc0) throw new Error(`${file}: not V8 bytecode`);
  for (const at of [4, 16]) {
    if (buf.readUInt32LE(at) !== _dummy.readUInt32LE(at)) {
      throw new Error(`${path.basename(file)} was compiled for another Electron (header @${at}); this build is broken, rebuild it`);
    }
  }
  _dummy.copy(buf, 12, 12, 16);   // flags differ between processes; V8 checks they match
}

module.exports = function runCompiled(mod, req) {
  _setup();
  const file = mod.filename.replace(/\.js$/, '.jsc');
  const buf = fs.readFileSync(file);
  _check(buf, file);
  const len = buf.readUInt32LE(8);
  const dummy = len > 1 ? '"' + '​'.repeat(len - 2) + '"' : '';
  const script = new vm.Script(dummy, { cachedData: buf, filename: mod.filename });
  if (script.cachedDataRejected) throw new Error(`${path.basename(file)}: V8 refused the bytecode; this build is broken, rebuild it`);
  const wrapper = script.runInThisContext({ filename: mod.filename, displayErrors: true });
  return wrapper.call(mod.exports, mod.exports, req, mod, mod.filename, path.dirname(mod.filename), process, global);
};
