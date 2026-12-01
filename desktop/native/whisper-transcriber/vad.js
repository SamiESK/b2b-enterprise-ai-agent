'use strict';

// vad.js — Silero neural voice-activity detection for the whisper sidecar.
//
// The energy VAD (RMS threshold) can't tell SPEECH from SOUND — typing, music,
// and hums sailed through to whisper, and hallucination on non-speech audio is
// exactly where the repetition loops and phantom words came from. Silero VAD is
// a ~2 MB ONNX model that classifies 32 ms frames as speech/not-speech with
// near-zero CPU cost — the standard fix, filtering at the source so whisper
// never sees the audio that makes it hallucinate.
//
// Runtime: onnxruntime-node, which is already present in this package's
// node_modules as a dependency of @huggingface/transformers (the diarization
// embedder). It's required lazily and EVERYTHING here is best-effort: any
// failure reports not-ready and the caller falls back to the energy VAD.
//
// Supports both Silero model generations (auto-detected from input names):
//   v5: inputs {input:[1,N], state:[2,1,128], sr:int64} → {output, stateN}
//   v4: inputs {input:[1,N], h:[2,1,64], c:[2,1,64], sr} → {output, hn, cn}

const FRAME = 512;              // Silero v5 processes exactly 512 samples @16k (32 ms)
const SAMPLE_RATE = 16000;

let ort = null;
let session = null;
let _kind = null;               // 'v5' | 'v4'
let _ready = false;

function dbg(msg) { try { process.stderr.write(`[vad] ${msg}\n`); } catch {} }

let _initErr = null;

/** Load the Silero model. Returns true when usable; false → caller falls back. */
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

/**
 * Per-frame speech flags (1 = speech) for a 16 kHz mono Float32 window, one per
 * 32 ms Silero frame. The caller sums a span of these to ask "is there speech
 * under THIS segment" — the evidence the hallucination gate runs on.
 * @param {Float32Array} f32
 * @param {number} threshold  per-frame speech probability floor (default 0.5)
 * @returns {Promise<Uint8Array|null>} flags, or null if the model isn't usable
 */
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

/**
 * Milliseconds of detected speech in a 16 kHz mono Float32 window.
 * @param {Float32Array} f32
 * @param {number} threshold  per-frame speech probability floor (default 0.5)
 * @returns {Promise<number|null>} speech ms, or null if the model isn't usable
 */
async function speechMs(f32, threshold = 0.5) {
  const flags = await speechFrames(f32, threshold);
  if (!flags) return null;
  let n = 0; for (let i = 0; i < flags.length; i++) n += flags[i];
  return Math.round(n * (FRAME / SAMPLE_RATE) * 1000);
}

module.exports = { initVad, speechFrames, speechMs, FRAME, get ready() { return _ready; }, get initError() { return _initErr; } };
