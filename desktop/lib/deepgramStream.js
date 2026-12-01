'use strict';

/**
 * deepgramStream.js — Real-time streaming STT via Deepgram WebSocket.
 *
 * Connection pooling: a warm WebSocket is always pre-opened and waiting.
 * When a recording starts, it uses the warm connection instantly (~0ms).
 * While the recording finalizes, the next connection is pre-opened in the
 * background so it's ready before the user starts their next dictation.
 *
 * Kill switch: DEEPGRAM_POOLED_CONNECTION=false reverts to fresh-per-recording.
 */

const WebSocket = require('ws');

const POOLING_ENABLED = process.env.DEEPGRAM_POOLED_CONNECTION !== 'false';
const KEEPALIVE_MS    = 8000;   // Deepgram drops idle connections after ~10s
const CONNECT_TIMEOUT = 3000;
const MAX_IDLE_MS     = 55000;  // re-open if warm connection has been idle >55s (server may drop at 60s)
const FINAL_WAIT_MS   = 3000;   // the most a take waits for its last words after CloseStream (finish())

// ── Auth key resolution ────────────────────────────────────────────────────────
// In production the desktop has no permanent Deepgram key — it fetches a
// short-lived key from the server via this provider. In local dev a full
// DEEPGRAM_API_KEY in the environment is used directly (no server round-trip).

let _keyProvider = null;

/** Register an async function that resolves to a (possibly ephemeral) Deepgram key. */
function setKeyProvider(fn) {
  _keyProvider = typeof fn === 'function' ? fn : null;
}

/** True when a key can be obtained (dev env key or a registered provider). */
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

// ── Shared helpers ────────────────────────────────────────────────────────────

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
    // OFF. Interims existed ONLY to feed the strip's live caption, and that
    // caption was removed by request. Nothing consumes them now, and asking
    // for them would put a 5-10Hz message stream on the socket for no reader.
    // The final transcript is unaffected either way: _finalSegments has always
    // collected is_final messages exclusively.
    interim_results: 'false',
  });
  if (opts.keywords && opts.keywords.length > 0) {
    // Nova-3's 'keyterm' takes PLAIN terms — the ':boost' suffix is Nova-2
    // 'keywords' syntax. Sending "Waseem:2" as a keyterm makes Deepgram listen
    // for the literal string "Waseem:2", silently breaking dictionary biasing.
    // (Mirrors stripKeywordBoost in server/transcribeVocabulary.js.)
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

// ── DeepgramStreamer (per-utterance) ──────────────────────────────────────────
// Wraps a single WebSocket for one recording session.
// Public API unchanged: sendAudio(), finish(), abort(), hasErrored.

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

    // THE LAST WORDS. After CloseStream, Deepgram transcribes what it still
    // holds, sends those results, then closes the socket: the close is the
    // sign they are all in. This gave up at 800 ms and returned what it had,
    // so a slow final stretch lost its words at the very end of a take. It
    // waits up to FINAL_WAIT_MS now (the close normally comes well before),
    // and says how long it took.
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

// ── DeepgramPool (singleton) ─────────────────────────────────────────────────
// Maintains a warm, pre-opened WebSocket ready for the next recording.
// After each recording finishes, immediately pre-opens the next connection
// so it's warm before the user starts again.

class DeepgramPool {
  constructor() {
    this._warmWs = null;          // pre-opened WebSocket waiting for use
    this._warmPromise = null;     // in-flight warm-up (Promise<WebSocket|null>)
    this._warmOpenedAt = 0;       // timestamp when warm connection was established
    this._warmKeepAlive = null;   // keepalive interval for the warm connection
    this._lastOpts = {};          // opts from last start() — used for pre-opening next
    this._state = 'idle';         // idle | recording | reconnecting | failed
    this._failCount = 0;
  }

  /**
   * Pre-warm a connection in the background.
   * Call on app launch so the first recording is instant.
   */
  prewarm(opts = {}) {
    if (!POOLING_ENABLED) return;
    if (!hasAuth()) return;
    this._lastOpts = opts;
    this._preopen(opts);
    console.log('[deepgram-pool] Pre-warming connection');
  }

  /**
   * Start a new recording. Returns a DeepgramStreamer using the warm connection,
   * or opens a fresh one if the pool is empty.
   * @returns {Promise<DeepgramStreamer|null>} null if connection failed
   */
  async start(opts = {}) {
    this._lastOpts = opts;
    const url = _buildUrl(opts);

    let ws = null;

    if (POOLING_ENABLED) {
      // Try to use the warm connection
      ws = await this._takeWarm();

      // Check if warm connection is still alive
      if (ws && ws.readyState !== WebSocket.OPEN) {
        console.log('[deepgram-pool] Warm connection was dead, opening fresh');
        try { ws.close(); } catch {}
        ws = null;
      }
    }

    // No warm connection available — open fresh (rapid-fire or first recording)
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

  /**
   * Called after a recording finishes. Pre-opens the next connection
   * so it's warm for the next recording.
   */
  onRecordingDone() {
    this._state = 'idle';
    if (POOLING_ENABLED) {
      this._preopen(this._lastOpts);
    }
  }

  /**
   * Shut down — close warm connection, clean up.
   */
  destroy() {
    this._killWarm();
    this._state = 'idle';
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  async _takeWarm() {
    // If a warm-up is in progress, wait for it (covers rapid-fire case where
    // pre-open hasn't finished yet)
    if (this._warmPromise && !this._warmWs) {
      console.log('[deepgram-pool] Waiting for in-flight warm-up...');
      await this._warmPromise;
    }

    const ws = this._warmWs;
    const age = Date.now() - this._warmOpenedAt;

    // Clear warm state — connection is now owned by the streamer
    this._warmWs = null;
    this._warmPromise = null;
    this._stopWarmKeepAlive();

    if (!ws) return null;

    // If the warm connection has been idle too long, Deepgram may have dropped it
    if (age > MAX_IDLE_MS) {
      console.log(`[deepgram-pool] Warm connection too old (${(age / 1000).toFixed(1)}s) — discarding`);
      try { ws.close(); } catch {}
      return null;
    }

    // Strip all pool-era listeners so the streamer's listeners are the only ones.
    // Prevents the pool's close/error/message handlers from interfering with the recording.
    ws.removeAllListeners('close');
    ws.removeAllListeners('error');
    ws.removeAllListeners('message');

    console.log(`[deepgram-pool] Using warm connection (age ${(age / 1000).toFixed(1)}s)`);
    return ws;
  }

  _preopen(opts) {
    // Don't pre-open if one is already warming or ready
    if (this._warmPromise || this._warmWs) return;

    const url = _buildUrl(opts);
    this._warmPromise = _openWebSocket(url).then(ws => {
      if (ws) {
        this._warmWs = ws;
        this._warmOpenedAt = Date.now();
        this._startWarmKeepAlive(ws);
        console.log('[deepgram-pool] Warm connection ready');

        // If WebSocket drops while idle, clear it so next start() opens fresh
        ws.on('close', () => {
          if (this._warmWs === ws) {
            console.log('[deepgram-pool] Warm connection dropped by server');
            this._warmWs = null;
            this._stopWarmKeepAlive();
            // Auto-reopen after a brief delay
            setTimeout(() => this._preopen(this._lastOpts), 1000);
          }
        });
        ws.on('error', () => {
          if (this._warmWs === ws) {
            this._warmWs = null;
            this._stopWarmKeepAlive();
          }
        });
        // Suppress unhandled message events on the warm connection
        // (Deepgram shouldn't send anything before audio, but just in case)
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

// Singleton
const pool = new DeepgramPool();

module.exports = { DeepgramStreamer, DeepgramPool, pool, setKeyProvider, hasAuth, resolveKey: _resolveKey };
