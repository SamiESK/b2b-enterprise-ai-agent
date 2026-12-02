'use strict';


const WebSocket = require('ws');

const POOLING_ENABLED = process.env.DEEPGRAM_POOLED_CONNECTION !== 'false';
const KEEPALIVE_MS    = 8000;
const CONNECT_TIMEOUT = 3000;
const MAX_IDLE_MS     = 55000;
const FINAL_WAIT_MS   = 3000;


let _keyProvider = null;

function setKeyProvider(fn) {
  _keyProvider = typeof fn === 'function' ? fn : null;
}

function hasAuth() {
  return !!(process.env.DEEPGRAM_API_KEY || _keyProvider);
}

async function _resolveKey() {
  if (process.env.DEEPGRAM_API_KEY) return process.env.DEEPGRAM_API_KEY;
  if (_keyProvider) {
    try { return await _keyProvider(); }
    catch (err) { console.error('[deepgram] key provider failed:', err.message); return null; }
  }
  return null;
}


function _buildUrl(opts = {}) {
  const model = opts.model || process.env.DEEPGRAM_MODEL || 'nova-3';
  const params = new URLSearchParams({
    model,
    language: opts.language || process.env.DEEPGRAM_LANGUAGE || 'en',
    smart_format: 'true',
    punctuate: 'true',
    filler_words: 'false',
    numerals: 'true',
    endpointing: 'false',
    interim_results: 'false',
  });
  if (opts.keywords && opts.keywords.length > 0) {
    const isKeyterm = model.startsWith('nova-3');
    opts.keywords.slice(0, 50).forEach(kw => {
      const term = isKeyterm ? String(kw).replace(/:\d+(\.\d+)?$/, '') : kw;
      params.append(isKeyterm ? 'keyterm' : 'keywords', term);
    });
  }
  return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
}

async function _openWebSocket(url) {
  const apiKey = await _resolveKey();
  if (!apiKey) return null;

  return new Promise(resolve => {
    const timeout = setTimeout(() => {
      console.log('[deepgram-pool] Connection timeout');
      resolve(null);
    }, CONNECT_TIMEOUT);

    try {
      const ws = new WebSocket(url, {
        headers: { Authorization: `Token ${apiKey}` },
      });
      ws.on('open', () => { clearTimeout(timeout); resolve(ws); });
      ws.on('error', (err) => {
        clearTimeout(timeout);
        console.error('[deepgram-pool] WebSocket error:', err.message);
        resolve(null);
      });
    } catch (err) {
      clearTimeout(timeout);
      console.error('[deepgram-pool] Failed to create WebSocket:', err.message);
      resolve(null);
    }
  });
}


class DeepgramStreamer {
  constructor(ws) {
    this.ws = ws;
    this._finalSegments = [];
    this._confidence = 1;
    this._ready = !!ws;
    this._closed = false;
    this._resolveClose = null;
    this._closePromise = null;
    this._errored = false;
    this._keepAliveInt = null;
    if (ws) {
      this._attachListeners();
      this._keepAliveInt = setInterval(() => {
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'KeepAlive' }));
        }
      }, KEEPALIVE_MS);
    }
  }

  _attachListeners() {
    this.ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'Results') {
          const alt = msg.channel?.alternatives?.[0];
          if (msg.is_final) {
            if (alt && alt.transcript) {
              this._finalSegments.push(alt.transcript.trim());
              if (typeof alt.confidence === 'number') {
                this._confidence = Math.min(this._confidence, alt.confidence);
              }
            }
          }
        }
      } catch {}
    });

    this.ws.on('close', () => {
      this._ready = false;
      this._closed = true;
      this._cleanup();
      if (this._resolveClose) this._resolveClose();
    });

    this.ws.on('error', (err) => {
      this._errored = true;
      console.error('[deepgram-stream] WebSocket error during recording:', err.message);
      this._cleanup();
      if (this._resolveClose) this._resolveClose();
    });
  }

  sendAudio(chunk) {
    if (!this._ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(chunk);
  }

  get hasErrored() { return this._errored; }

  async finish() {
    if (!this.ws || this._closed || this._errored) {
      if (this._errored) console.warn('[deepgram-stream] Finishing with error — caller should use batch fallback');
      return this._buildResult();
    }

    try {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'CloseStream' }));
      }
    } catch {}

    if (!this._closed) {
      const t0 = Date.now();
      this._closePromise = new Promise(resolve => {
        this._resolveClose = resolve;
        setTimeout(resolve, FINAL_WAIT_MS);
      });
      await this._closePromise;
      const ms = Date.now() - t0;
      if (this._closed) console.log(`[deepgram-stream] last words in ${ms}ms after CloseStream`);
      else console.warn(`[deepgram-stream] no close ${ms}ms after CloseStream — the last words may be missing`);
    }

    return this._buildResult();
  }

  abort() {
    this._cleanup();
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
  }

  _buildResult() {
    const text = this._finalSegments.join(' ').trim();
    if (!text) return null;
    return { text, confidence: this._confidence };
  }

  _cleanup() {
    if (this._keepAliveInt) {
      clearInterval(this._keepAliveInt);
      this._keepAliveInt = null;
    }
  }
}


class DeepgramPool {
  constructor() {
    this._warmWs = null;
    this._warmPromise = null;
    this._warmOpenedAt = 0;
    this._warmKeepAlive = null;
    this._lastOpts = {};
    this._state = 'idle';
    this._failCount = 0;
  }

  prewarm(opts = {}) {
    if (!POOLING_ENABLED) return;
    if (!hasAuth()) return;
    this._lastOpts = opts;
    this._preopen(opts);
    console.log('[deepgram-pool] Pre-warming connection');
  }

  async start(opts = {}) {
    this._lastOpts = opts;
    const url = _buildUrl(opts);

    let ws = null;

    if (POOLING_ENABLED) {
      ws = await this._takeWarm();

      if (ws && ws.readyState !== WebSocket.OPEN) {
        console.log('[deepgram-pool] Warm connection was dead, opening fresh');
        try { ws.close(); } catch {}
        ws = null;
      }
    }

    if (!ws) {
      console.log(`[deepgram-pool] ${POOLING_ENABLED ? 'Pool empty — opening fresh' : 'Opening fresh (pooling disabled)'}`);
      ws = await _openWebSocket(url);
    }

    if (!ws) {
      this._failCount++;
      if (this._failCount >= 3) this._state = 'failed';
      console.log('[deepgram-pool] Connection failed — batch fallback');
      return null;
    }

    this._failCount = 0;
    this._state = 'recording';

    const streamer = new DeepgramStreamer(ws);
    console.log('[deepgram-pool] Recording started (warm connection)');
    return streamer;
  }

  onRecordingDone() {
    this._state = 'idle';
    if (POOLING_ENABLED) {
      this._preopen(this._lastOpts);
    }
  }

  destroy() {
    this._killWarm();
    this._state = 'idle';
  }


  async _takeWarm() {
    if (this._warmPromise && !this._warmWs) {
      console.log('[deepgram-pool] Waiting for in-flight warm-up...');
      await this._warmPromise;
    }

    const ws = this._warmWs;
    const age = Date.now() - this._warmOpenedAt;

    this._warmWs = null;
    this._warmPromise = null;
    this._stopWarmKeepAlive();

    if (!ws) return null;

    if (age > MAX_IDLE_MS) {
      console.log(`[deepgram-pool] Warm connection too old (${(age / 1000).toFixed(1)}s) — discarding`);
      try { ws.close(); } catch {}
      return null;
    }

    ws.removeAllListeners('close');
    ws.removeAllListeners('error');
    ws.removeAllListeners('message');

    console.log(`[deepgram-pool] Using warm connection (age ${(age / 1000).toFixed(1)}s)`);
    return ws;
  }

  _preopen(opts) {
    if (this._warmPromise || this._warmWs) return;

    const url = _buildUrl(opts);
    this._warmPromise = _openWebSocket(url).then(ws => {
      if (ws) {
        this._warmWs = ws;
        this._warmOpenedAt = Date.now();
        this._startWarmKeepAlive(ws);
        console.log('[deepgram-pool] Warm connection ready');

        ws.on('close', () => {
          if (this._warmWs === ws) {
            console.log('[deepgram-pool] Warm connection dropped by server');
            this._warmWs = null;
            this._stopWarmKeepAlive();
            setTimeout(() => this._preopen(this._lastOpts), 1000);
          }
        });
        ws.on('error', () => {
          if (this._warmWs === ws) {
            this._warmWs = null;
            this._stopWarmKeepAlive();
          }
        });
        ws.on('message', () => {});
      } else {
        this._warmWs = null;
        console.log('[deepgram-pool] Pre-open failed — will open fresh on next start()');
      }
      this._warmPromise = null;
      return ws;
    });
  }

  _startWarmKeepAlive(ws) {
    this._stopWarmKeepAlive();
    this._warmKeepAlive = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'KeepAlive' }));
      } else {
        this._stopWarmKeepAlive();
      }
    }, KEEPALIVE_MS);
  }

  _stopWarmKeepAlive() {
    if (this._warmKeepAlive) {
      clearInterval(this._warmKeepAlive);
      this._warmKeepAlive = null;
    }
  }

  _killWarm() {
    this._stopWarmKeepAlive();
    if (this._warmWs) {
      try { this._warmWs.close(); } catch {}
      this._warmWs = null;
    }
    this._warmPromise = null;
  }
}

const pool = new DeepgramPool();

module.exports = { DeepgramStreamer, DeepgramPool, pool, setKeyProvider, hasAuth, resolveKey: _resolveKey };
