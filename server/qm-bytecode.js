'use strict';


const fs = require('fs');
const path = require('path');
const vm = require('vm');
const v8 = require('v8');

let _ready = false;
let _dummy = null;

function _setup() {
  if (_ready) return;
  v8.setFlagsFromString('--no-lazy');
  v8.setFlagsFromString('--no-flush-bytecode');
  _dummy = new vm.Script('"ಠ_ಠ"', { produceCachedData: true }).createCachedData();
  _ready = true;
}

function _check(buf, file) {
  if (buf.length < 24 || buf[2] !== 0xde || buf[3] !== 0xc0) throw new Error(`${file}: not V8 bytecode`);
  for (const at of [4, 16]) {
    if (buf.readUInt32LE(at) !== _dummy.readUInt32LE(at)) {
      throw new Error(`${path.basename(file)} was compiled for another Electron (header @${at}); this build is broken, rebuild it`);
    }
  }
  _dummy.copy(buf, 12, 12, 16);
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
