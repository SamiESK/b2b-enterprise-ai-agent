'use strict';

// embedder.js — on-device speaker x-vector embeddings for diarization.
//
// Wraps transformers.js (@huggingface/transformers) running the WavLM speaker-
// verification model (Xenova/wavlm-base-plus-sv). Given a slice of 16 kHz mono
// Float32 PCM for ONE speech segment, returns a 512-dim voice fingerprint. Those
// fingerprints are clustered post-hoc (desktop/lib/diarize.js) to tell the
// far-end participants apart.
//
// Why transformers.js: it bundles the model's audio feature extractor, so we
// don't hand-roll (and mis-tune) fbank/mel — the #1 source of silent "embeddings
// look fine but cluster into garbage" bugs. It runs on onnxruntime under the hood,
// which the system-Node sidecar (this process) can load with no electron-rebuild,
// exactly like smart-whisper. The model is downloaded once and cached alongside
// the whisper models. Everything here is best-effort: any failure disables
// diarization and leaves plain transcription untouched.

let _model = null;
let _processor = null;
let _ready = false;
let _initErr = null;

function dbg(msg) { try { process.stderr.write(`[embedder] ${msg}\n`); } catch {} }

/**
 * Load the embedding model. Idempotent. Returns true once ready, false on failure.
 * @param {object} opts
 * @param {string} [opts.cacheDir] where transformers.js caches the model files
 * @param {string} [opts.modelName] HF repo id (default Xenova/wavlm-base-plus-sv)
 * @param {string} [opts.dtype] quantization (default 'q8' — ~4× smaller download)
 */
async function initEmbedder({ cacheDir, modelName = 'Xenova/wavlm-base-plus-sv', dtype = 'q8' } = {}) {
  if (_ready) return true;
  if (_initErr) return false;
  const t0 = Date.now();
  try {
    const tf = require('@huggingface/transformers');
    if (cacheDir) tf.env.cacheDir = cacheDir;
    tf.env.allowLocalModels = false;   // always resolve from the (cached) hub copy
    const { AutoProcessor, AutoModel } = tf;
    _processor = await AutoProcessor.from_pretrained(modelName);
    try {
      _model = await AutoModel.from_pretrained(modelName, { dtype });
    } catch (eQuant) {
      // Some repos don't ship the quantized variant — fall back to full precision.
      dbg(`quantized (${dtype}) load failed (${eQuant && eQuant.message}); retrying full precision`);
      _model = await AutoModel.from_pretrained(modelName);
    }
    _ready = true;
    dbg(`ready in ${Date.now() - t0}ms (model=${modelName})`);
    return true;
  } catch (e) {
    _initErr = e;
    dbg(`init failed (diarization disabled): ${e && e.message}`);
    return false;
  }
}

/**
 * Embed one segment of 16 kHz mono Float32 audio → number[] (512-dim), or null.
 * @param {Float32Array} float32
 */
async function embed(float32) {
  if (!_ready || !float32 || !float32.length) return null;
  try {
    const inputs = await _processor(float32);
    const out = await _model(inputs);
    const data = out && out.embeddings && out.embeddings.data;
    return data ? Array.from(data) : null;
  } catch (e) {
    dbg(`embed failed: ${e && e.message}`);
    return null;
  }
}

module.exports = {
  initEmbedder,
  embed,
  get ready() { return _ready; },
  get initError() { return _initErr; },
};
