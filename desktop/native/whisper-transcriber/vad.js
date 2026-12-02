'use strict';


const FRAME = 512;
const SAMPLE_RATE = 16000;

let ort = null;
let session = null;
let _kind = null;
let _ready = false;

function dbg(msg) { try { process.stderr.write(`[vad] ${msg}\n`); } catch {} }

let _initErr = null;

async function initVad(modelPath) {
  if (_ready) return true;
  try {
    const fs = require('fs');
    if (!modelPath || !fs.existsSync(modelPath)) {
      _initErr = new Error(`model file missing at ${modelPath} (download failed?)`);
      dbg(_initErr.message); return false;
    }
    try { ort = require('onnxruntime-node'); }
    catch (e) { _initErr = new Error(`onnxruntime-node not installed — run npm install in the helper folder (${e.message})`); dbg(_initErr.message); return false; }
    session = await ort.InferenceSession.create(modelPath, { executionProviders: ['cpu'] });
    const inputs = session.inputNames || [];
    _kind = inputs.includes('state') ? 'v5' : (inputs.includes('h') ? 'v4' : null);
    if (!_kind) { _initErr = new Error(`unrecognized model inputs [${inputs.join(',')}]`); dbg(_initErr.message); return false; }
    _ready = true;
    dbg(`ready (${_kind})`);
    return true;
  } catch (e) {
    _initErr = e;
    dbg(`init failed (falling back to energy VAD): ${e && e.message}`);
    return false;
  }
}

async function speechFrames(f32, threshold = 0.5) {
  if (!_ready) return null;
  if (!f32 || f32.length < FRAME) return new Uint8Array(0);
  const sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), []);
  let state = _kind === 'v5'
    ? { state: new ort.Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]) }
    : {
        h: new ort.Tensor('float32', new Float32Array(2 * 1 * 64), [2, 1, 64]),
        c: new ort.Tensor('float32', new Float32Array(2 * 1 * 64), [2, 1, 64]),
      };
  const flags = new Uint8Array(Math.floor(f32.length / FRAME));
  for (let i = 0, k = 0; i + FRAME <= f32.length; i += FRAME, k++) {
    const input = new ort.Tensor('float32', f32.subarray(i, i + FRAME), [1, FRAME]);
    const out = await session.run({ input, sr, ...state });
    const p = out.output && out.output.data ? Number(out.output.data[0]) : 0;
    if (p >= threshold) flags[k] = 1;
    if (_kind === 'v5') { if (out.stateN) state = { state: out.stateN }; }
    else { if (out.hn && out.cn) state = { h: out.hn, c: out.cn }; }
  }
  return flags;
}

async function speechMs(f32, threshold = 0.5) {
  const flags = await speechFrames(f32, threshold);
  if (!flags) return null;
  let n = 0; for (let i = 0; i < flags.length; i++) n += flags[i];
  return Math.round(n * (FRAME / SAMPLE_RATE) * 1000);
}

module.exports = { initVad, speechFrames, speechMs, FRAME, get ready() { return _ready; }, get initError() { return _initErr; } };
