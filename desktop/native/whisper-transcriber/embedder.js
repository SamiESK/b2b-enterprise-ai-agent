'use strict';


let _model = null;
let _processor = null;
let _ready = false;
let _initErr = null;

function dbg(msg) { try { process.stderr.write(`[embedder] ${msg}\n`); } catch {} }

async function initEmbedder({ cacheDir, modelName = 'Xenova/wavlm-base-plus-sv', dtype = 'q8' } = {}) {
  if (_ready) return true;
  if (_initErr) return false;
  const t0 = Date.now();
  try {
    const tf = require('@huggingface/transformers');
    if (cacheDir) tf.env.cacheDir = cacheDir;
    tf.env.allowLocalModels = false;
    const { AutoProcessor, AutoModel } = tf;
    _processor = await AutoProcessor.from_pretrained(modelName);
    try {
      _model = await AutoModel.from_pretrained(modelName, { dtype });
    } catch (eQuant) {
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
