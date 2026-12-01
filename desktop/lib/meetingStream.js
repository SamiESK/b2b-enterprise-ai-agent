'use strict';

/**
 * meetingStream.js — Long-running Deepgram WebSocket for meeting transcription.
 *
 * SEPARATE from DeepgramStreamer (dictation). Meeting streams have fundamentally
 * different requirements:
 *   - 60+ minute continuous streams (vs ~10 second dictation)
 *   - Aggressive reconnection with audio buffering (vs fail-to-batch)
 *   - Diarization enabled (vs disabled)
 *   - Dual streams: one for system audio, one for mic
 *   - No endpointing (continuous flow)
 *
 * Each MeetingStream instance manages one Deepgram WebSocket for one audio source.
 * The caller creates two instances (system audio + mic) and combines results.
 */

const WebSocket = require('ws');
// Same auth flow as dictation: no permanent key ships in the app — a short-lived
// key is minted by the server (resolveKey → key provider registered in main.js).
// In local dev, DEEPGRAM_API_KEY in the env is used directly.
const { resolveKey, hasAuth } = require('./deepgramStream');
// Real names for the diarized labels from what the meeting app showed while we
// recorded (ADR 0012) — the same stop-time naming the local engine uses.
const { nameFromObservations, observationIntervals } = require('./speakerNaming');
const { boundSpeakers, rosterFromParticipants } = require('./speakerBounds');
const { voicedFromSegments, describe: describeDiscovery } = require('./speakerDiscovery');
const { auditTranscript } = require('./transcriptAudit');
const DISCOVERY_TICK_MS = 20000;

const KEEPALIVE_MS     = 8000;
const CONNECT_TIMEOUT  = 5000;
const RECONNECT_DELAY  = 1000;
const MAX_RECONNECTS   = 100;  // generous limit for long meetings (Deepgram drops connections periodically)
const BUFFER_MAX_BYTES = 5 * 1024 * 1024; // 5MB audio buffer during reconnect

// WebM Cluster element id (1F43B675). The initialization segment is everything
// BEFORE the first Cluster (EBML header + Segment/Info/Tracks). We extract just
// that — no audio — so replaying it on reconnect doesn't re-inject old speech.
const WEBM_CLUSTER_ID = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
function extractWebmHeader(chunk) {
  const idx = chunk.indexOf(WEBM_CLUSTER_ID);
  return idx > 0 ? chunk.subarray(0, idx) : chunk;
}

const DIARIZATION_ENABLED = process.env.MEETING_DIARIZATION !== 'false';

// Default keyterm biasing for meetings. Meeting streams previously sent NO
// vocabulary hints, so Deepgram garbled the product's own names into permanent
// memory ("Groq"→"Grock", "Voyage"→"Voyance", "QuickMind"→"Quickline"). Nova-3
// `keyterm` takes plain terms. Extend per-user via MeetingRecorder.start({keyterms })
// (the caller adds the user's custom dictionary); override this seed with
// MEETING_KEYTERMS=comma,separated,list.
const DEFAULT_MEETING_KEYTERMS = process.env.MEETING_KEYTERMS
  ? process.env.MEETING_KEYTERMS.split(',').map(s => s.trim()).filter(Boolean)
  : ['QuickMind', 'Groq', 'Voyage', 'Deepgram', 'Anthropic', 'Claude', 'OpenRouter',
     'pgvector', 'Postgres', 'Supabase', 'Redis', 'Electron', 'Gemini',
     'Llama', 'embeddings', 'diarization', 'Vite'];

class MeetingStream {
  /**
   * @param {string} label — 'system' or 'mic' (for logging)
   */
  constructor(label = 'unknown') {
    this.label = label;
    this.ws = null;
    this._segments = [];        // collected { speaker, text, start, end } segments
    this._ready = false;
    this._closed = false;
    this._keepAliveInt = null;
    this._reconnectCount = 0;
    this._audioBuffer = [];     // buffered chunks during reconnect
    this._bufferedBytes = 0;
    this._startTime = null;
    this._totalAudioMs = 0;
    this._onSegment = null;     // optional callback for real-time segments
    // Reconnect-continuity state. WebM is a stateful container: only the FIRST
    // chunk carries the init segment (EBML header + Tracks); later chunks are raw
    // Clusters that a fresh Deepgram connection can't decode without it. We cache
    // the header and replay it on every reconnect so the stream keeps transcribing
    // past the 50-min proactive refresh (and any mid-meeting drop).
    this._initSegment = null;   // cached WebM header bytes (no audio)
    this._openCount = 0;        // # of connections opened (1 = original)
    this._connBaseSec = 0;      // meeting-timeline offset for the current connection
    this._connFirstDgStart = null; // first Deepgram start seen on this connection
  }

  /**
   * Open a streaming connection to Deepgram for meeting transcription.
   * @param {object} opts
   * @param {Function} opts.onSegment — called with each finalized segment { speaker, text, start, end }
   * @returns {Promise<boolean>}
   */
  async open(opts = {}) {
    if (!hasAuth()) {
      console.error(`[meeting-${this.label}] No Deepgram auth available (no key provider and no DEEPGRAM_API_KEY)`);
      return false;
    }

    this._onSegment = opts.onSegment || null;
    this._keyterms = Array.isArray(opts.keyterms) ? opts.keyterms : [];
    this._startTime = Date.now();
    this._segments = [];
    this._totalAudioMs = 0;

    return this._connect();
  }

  _buildUrl() {
    const model = process.env.DEEPGRAM_MODEL || 'nova-3';
    const params = new URLSearchParams({
      model,
      language: process.env.DEEPGRAM_LANGUAGE || 'en',
      smart_format: 'true',
      punctuate: 'true',
      filler_words: 'false',
      numerals: 'true',
      utterances: 'true',
      interim_results: 'true',
      endpointing: '300', // finalize utterances after 300ms of silence
    });
    if (DIARIZATION_ENABLED) {
      params.set('diarize', 'true');
    }
    // Vocabulary biasing — the user's custom dictionary (passed in) plus the
    // product/tech seed. Deduped, plain Nova-3 keyterms, capped at 90.
    const terms = [...new Set([...(this._keyterms || []), ...DEFAULT_MEETING_KEYTERMS])]
      .map(t => String(t).trim())
      .filter(Boolean)
      .slice(0, 90);
    for (const t of terms) params.append('keyterm', t);
    return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
  }

  async _connect() {
    const url = this._buildUrl();
    // Resolve a key per connection attempt: ephemeral keys live ~5 minutes, so
    // the 50-min proactive refresh and any mid-meeting reconnect MUST mint a
    // fresh one — reusing the key from open() would fail with 401.
    let apiKey = null;
    try { apiKey = await resolveKey(); } catch {}
    if (!apiKey) {
      console.error(`[meeting-${this.label}] Failed to obtain Deepgram key`);
      return false;
    }

    return new Promise(resolve => {
      const timeout = setTimeout(() => {
        console.error(`[meeting-${this.label}] Connection timeout`);
        resolve(false);
      }, CONNECT_TIMEOUT);

      try {
        this.ws = new WebSocket(url, {
          headers: { Authorization: `Token ${apiKey}` },
        });

        this.ws.on('open', () => {
          clearTimeout(timeout);
          this._ready = true;
          this._reconnectCount = 0;
          this._openCount++;
          console.log(`[meeting-${this.label}] Connected (#${this._openCount})`);

          // Anchor this connection on the meeting timeline. Real-time streaming
          // means wall-clock elapsed ≈ audio position; Deepgram's per-connection
          // start times get mapped back onto this base (see message handler).
          this._connBaseSec = (Date.now() - (this._startTime || Date.now())) / 1000;
          this._connFirstDgStart = null;

          // On a RECONNECT, replay the cached WebM header so Deepgram can decode
          // the Clusters that follow. Without this, a fresh connection receives
          // headerless WebM and silently transcribes nothing (the 50-min bug).
          if (this._openCount > 1 && this._initSegment) {
            try { this.ws.send(this._initSegment); } catch {}
            console.log(`[meeting-${this.label}] Replayed WebM header (${this._initSegment.length}B) on reconnect`);
          }

          // Flush any buffered audio from a reconnect
          if (this._audioBuffer.length > 0) {
            console.log(`[meeting-${this.label}] Flushing ${this._audioBuffer.length} buffered chunks (${(this._bufferedBytes / 1024).toFixed(0)}KB)`);
            for (const chunk of this._audioBuffer) {
              this.ws.send(chunk);
            }
            this._audioBuffer = [];
            this._bufferedBytes = 0;
          }

          // Keepalive
          this._stopKeepAlive();
          this._keepAliveInt = setInterval(() => {
            if (this.ws?.readyState === WebSocket.OPEN) {
              this.ws.send(JSON.stringify({ type: 'KeepAlive' }));
            }
          }, KEEPALIVE_MS);

          // Proactive refresh — reconnect every 50 min to avoid Deepgram's ~1h limit
          if (this._refreshTimer) clearTimeout(this._refreshTimer);
          this._refreshTimer = setTimeout(() => {
            if (this._closed || !this._ready) return;
            console.log(`[meeting-${this.label}] Proactive refresh (50 min) — reconnecting`);
            this._ready = false;
            try { this.ws.close(); } catch {}
            // on('close') handler will trigger _attemptReconnect
          }, 50 * 60 * 1000);

          resolve(true);
        });

        this.ws.on('message', (data) => {
          try {
            const msg = JSON.parse(data.toString());
            if (msg.type === 'Results') {
              console.log(`[meeting-${this.label}] Results msg — is_final=${msg.is_final}, transcript="${(msg.channel?.alternatives?.[0]?.transcript || '').slice(0, 60)}"`);
            }
            if (msg.type === 'Results' && msg.is_final) {
              const alt = msg.channel?.alternatives?.[0];
              if (alt && alt.transcript) {
                // Extract word-level speaker info if diarization is enabled
                const words = alt.words || [];
                const speaker = words.length > 0 && words[0].speaker !== undefined
                  ? words[0].speaker
                  : null;
                // Deepgram's start times are relative to THIS connection (they
                // reset to ~0 on reconnect). Map them onto the continuous meeting
                // timeline: subtract the connection's first start, add its base.
                // Robust whether Deepgram resets its clock on reconnect or not.
                const dgStart = msg.start || 0;
                if (this._connFirstDgStart === null) this._connFirstDgStart = dgStart;
                const base = this._connBaseSec - this._connFirstDgStart;
                const start = base + dgStart;
                const segment = {
                  speaker: speaker !== null ? `Speaker ${speaker}` : this.label,
                  text: alt.transcript,
                  start,
                  end: start + (msg.duration || 0),
                  confidence: alt.confidence || 0,
                };
                this._segments.push(segment);
                if (this._onSegment) this._onSegment(segment);
              }
            }
          } catch {}
        });

        this.ws.on('close', () => {
          this._ready = false;
          this._stopKeepAlive();

          // If not intentionally closed, attempt reconnection
          if (!this._closed) {
            console.warn(`[meeting-${this.label}] Connection dropped — reconnecting...`);
            this._attemptReconnect();
          }
        });

        this.ws.on('error', (err) => {
          clearTimeout(timeout);
          console.error(`[meeting-${this.label}] WebSocket error:`, err.message);
          if (!this._ready) resolve(false);
        });
      } catch (err) {
        clearTimeout(timeout);
        console.error(`[meeting-${this.label}] Failed to create WebSocket:`, err.message);
        resolve(false);
      }
    });
  }

  _attemptReconnect() {
    if (this._closed) return;
    if (this._reconnectCount >= MAX_RECONNECTS) {
      console.error(`[meeting-${this.label}] Max reconnects reached (${MAX_RECONNECTS}) — giving up`);
      return;
    }
    this._reconnectCount++;
    const delay = RECONNECT_DELAY * Math.min(this._reconnectCount, 5);
    console.log(`[meeting-${this.label}] Reconnect attempt ${this._reconnectCount} in ${delay}ms`);
    setTimeout(() => {
      if (this._closed) return;
      this._connect().then(ok => {
        if (!ok && !this._closed) this._attemptReconnect();
      });
    }, delay);
  }

  /**
   * Send an audio chunk to Deepgram.
   * If disconnected, buffers the chunk for replay after reconnect.
   */
  sendAudio(chunk) {
    if (this._closed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

    // Cache the WebM header from the very first chunk MediaRecorder emits, so we
    // can replay it after a reconnect (Deepgram needs it to decode later Clusters).
    if (this._initSegment === null && buf.length) {
      this._initSegment = extractWebmHeader(buf);
    }

    if (this._ready && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(buf);
    } else {
      // Buffer during reconnect — don't lose audio
      if (this._bufferedBytes < BUFFER_MAX_BYTES) {
        this._audioBuffer.push(buf);
        this._bufferedBytes += buf.length;
      }
    }
  }

  /**
   * Stop the meeting stream and return all collected segments.
   * @returns {Promise<{ segments: Array, durationMs: number }>}
   */
  async stop() {
    this._closed = true;
    this._stopKeepAlive();

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        // Finalize flushes any buffered audio Deepgram hasn't emitted yet,
        // then CloseStream tears down the connection gracefully.
        this.ws.send(JSON.stringify({ type: 'Finalize' }));
      } catch {}

      // Short pause so Deepgram can emit any pending is_final results before close
      await new Promise(resolve => setTimeout(resolve, 500));

      try {
        this.ws.send(JSON.stringify({ type: 'CloseStream' }));
      } catch {}

      // Wait for Deepgram to flush final results and close.
      // 6s covers long recordings where the full-audio flush takes time.
      const ws = this.ws; // capture ref — may become null during wait
      await new Promise(resolve => {
        const onClose = () => resolve();
        ws.on('close', onClose);
        setTimeout(() => {
          try { ws.removeListener('close', onClose); } catch {}
          resolve();
        }, 6000);
      });
    }

    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }

    const durationMs = Date.now() - (this._startTime || Date.now());
    console.log(`[meeting-${this.label}] Stopped — ${this._segments.length} segments, ${(durationMs / 1000 / 60).toFixed(1)} minutes`);

    return {
      segments: this._segments,
      durationMs,
    };
  }

  /**
   * Get current recording stats.
   */
  getStats() {
    return {
      label: this.label,
      ready: this._ready,
      segmentCount: this._segments.length,
      reconnects: this._reconnectCount,
      bufferedChunks: this._audioBuffer.length,
      durationMs: this._startTime ? Date.now() - this._startTime : 0,
    };
  }

  _stopKeepAlive() {
    if (this._keepAliveInt) {
      clearInterval(this._keepAliveInt);
      this._keepAliveInt = null;
    }
    if (this._refreshTimer) {
      clearTimeout(this._refreshTimer);
      this._refreshTimer = null;
    }
  }
}

/**
 * Bound the far-end speaker count on Deepgram's "Speaker N" labels — the same
 * evidence floor and roster cap the on-device engine applies to its regions
 * (lib/speakerBounds.js). Deepgram's streaming diarization has no voiceprints
 * to hand us, so a merged label joins the voice talking around it. Segments
 * that are not anonymous ("Me", "others", a name) pass through untouched.
 * Returns { segments, receipt }.
 */
function _boundCloudSpeakers(segments, observations) {
  const anon = [];
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i];
    const m = s && typeof s.speaker === 'string' && /^Speaker (\d+)$/.exec(s.speaker);
    if (m && Number.isFinite(s.start) && Number.isFinite(s.end)) anon.push({ i, start: s.start, end: s.end, speaker: Number(m[1]) });
  }
  if (anon.length < 2) return { segments, receipt: null };
  const roster = observations && typeof observations.participants === 'function' ? rosterFromParticipants(observations.participants()) : null;
  const out = boundSpeakers(anon, { maxSpeakers: roster });
  if (!out.merges.length) return { segments, receipt: out.receipt };
  const relabeled = segments.slice();
  out.regions.forEach((r, k) => { relabeled[anon[k].i] = { ...segments[anon[k].i], speaker: `Speaker ${r.speaker}` }; });
  return { segments: relabeled, receipt: out.receipt };
}

/**
 * Pick the "Me" speaker in single-stream mode.
 *
 * The mixed stream diarizes everyone into `Speaker N`. The renderer measured
 * when the user's own mic was active (voice-activity windows). The diarized
 * speaker whose segments overlap those windows the most IS the user. Speaker-
 * level aggregation (not per-segment) makes it robust to small clock offsets
 * between the mic VAD clock and Deepgram's segment timestamps.
 *
 * @returns {string|null} the diarized speaker label to relabel as "Me", or null.
 */
function _pickMeSpeaker(segments, micActivity) {
  if (!Array.isArray(segments) || !segments.length) return null;
  if (!Array.isArray(micActivity) || !micActivity.length) return null;
  const overlapBySpeaker = new Map();
  for (const seg of segments) {
    if (seg.speaker == null) continue;
    let ov = 0;
    for (const iv of micActivity) {
      const s = Math.max(seg.start, iv.start);
      const e = Math.min(seg.end, iv.end);
      if (e > s) ov += (e - s);
    }
    if (ov > 0) overlapBySpeaker.set(seg.speaker, (overlapBySpeaker.get(seg.speaker) || 0) + ov);
  }
  let best = null, bestOv = 0;
  for (const [spk, ov] of overlapBySpeaker) {
    if (ov > bestOv) { bestOv = ov; best = spk; }
  }
  return best;
}

const _normText = (t) => String(t || '').toLowerCase().replace(/[^\w\s]/g, ' ').replace(/\s+/g, ' ').trim();
const _tokens = (t) => _normText(t).split(' ').filter(Boolean);
/** Containment overlap: how much of the SHORTER segment's words appear in the longer. */
function _textOverlap(a, b) {
  const A = _tokens(a), B = _tokens(b);
  if (!A.length || !B.length) return 0;
  const setB = new Set(B);
  let inter = 0;
  for (const w of new Set(A)) if (setB.has(w)) inter++;
  return inter / Math.min(new Set(A).size, setB.size);
}

/**
 * Collapse duplicate / superseded segments so the transcript reads cleanly.
 *
 * Two things make the raw transcript noisy:
 *   1. Cross-stream echo — the mic picks up the far-end audio the system stream
 *      already captured, so the SAME sentence is transcribed twice, often under
 *      two different speaker labels with slightly different wording.
 *   2. Fragment → fuller version — a short early result and a later, more complete
 *      result for the same speech, overlapping in time.
 * In both cases the segments overlap in time and one text is largely contained in
 * the other. We keep the longer / more-confident one and drop the duplicate,
 * widening the kept segment's time span so ordering stays sane.
 *
 * Conservative on purpose: only merges when times are close AND word overlap is
 * high, so two people genuinely saying similar things stay separate.
 */
function _dedupeSegments(segments) {
  if (!Array.isArray(segments) || segments.length < 2) return segments || [];
  const NEAR_SEC = 4;        // treat as same moment if within this many seconds
  const OVERLAP_MIN = 0.65;  // ≥65% of the shorter segment's words appear in the other
  const sorted = segments.slice().sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const kept = [];
  for (const seg of sorted) {
    if (!_normText(seg.text)) continue;
    let dupIdx = -1;
    for (let i = kept.length - 1; i >= 0; i--) {
      const k = kept[i];
      if (seg.start - k.end > NEAR_SEC) break; // everything earlier ended even sooner
      const overlaps = Math.min(seg.end, k.end) - Math.max(seg.start, k.start) > 0;
      const near = overlaps || Math.abs(seg.start - k.start) <= NEAR_SEC;
      if (near && _textOverlap(seg.text, k.text) >= OVERLAP_MIN) { dupIdx = i; break; }
    }
    if (dupIdx >= 0) {
      const k = kept[dupIdx];
      // Keep the more complete (longer) text; tie-break on confidence.
      const segWins = seg.text.length > k.text.length ||
        (seg.text.length === k.text.length && (seg.confidence || 0) > (k.confidence || 0));
      const winner = { ...(segWins ? seg : k) };
      winner.start = Math.min(seg.start, k.start);
      winner.end = Math.max(seg.end, k.end);
      kept[dupIdx] = winner;
    } else {
      kept.push({ ...seg });
    }
  }
  return kept.sort((a, b) => (a.start - b.start) || (a.end - b.end));
}

/**
 * MeetingRecorder — orchestrates meeting transcription.
 *
 * Dual mode: two MeetingStream instances (system audio + mic) combined into a
 * labeled transcript. Single mode (singleStream): one renderer-mixed stream,
 * with the user's diarized speaker relabeled "Me" from mic voice-activity.
 */
class MeetingRecorder {
  constructor() {
    this.systemStream = null;
    this.micStream = null;
    this.startedAt = null;
    this.endedAt = null;
    this.appContext = null;
    this._recording = false;
    // Single-stream mode: the renderer mixes system+mic into ONE Deepgram stream
    // (half the STT billing). Mic voice-activity windows (from the renderer's
    // local VAD) let us relabel the diarized speaker that is the user as "Me".
    this.singleStream = false;
    this._micActivity = [];
    // Speaker observations (speakerObservations.js) collected by the caller's
    // poller into the log handed in at start(); null when no poller ran.
    this._observations = null;
  }

  get isRecording() { return this._recording; }

  /**
   * Start recording a meeting.
   * @param {object} opts
   * @param {string} opts.appContext — detected meeting app name
   * @returns {Promise<boolean>}
   */
  async start(opts = {}) {
    if (this._recording) return false;

    this.appContext = opts.appContext || null;
    this.startedAt = new Date();
    this.endedAt = null;
    this.singleStream = !!opts.singleStream;
    this._micActivity = [];
    this._observations = opts.speakerObservations || null;
    // Speaking-indicator discovery (speakerDiscovery.js), judged against this
    // recorder's segments — which are wall-anchored (Deepgram streams in real
    // time), so the clock is simply seconds since start.
    this._discovery = opts.speakerDiscovery || null;
    if (this._discoveryTimer) { clearInterval(this._discoveryTimer); this._discoveryTimer = null; }   // armed by _startDiscoveryTimer once a stream is up

    // Per-user vocabulary (custom dictionary) passed by the caller; merged with
    // the product/tech seed inside each stream's _buildUrl().
    const keyterms = Array.isArray(opts.keyterms) ? opts.keyterms : [];

    // Real-time segment callback for the live meeting page. Stamp each live
    // segment with the side it came from (the renderer relabels the FINAL
    // transcript at stop; this label is just for the live view).
    const onSegment = typeof opts.onSegment === 'function' ? opts.onSegment : null;
    const _live = (speaker) => onSegment ? ((s) => { try { onSegment({ ...s, speaker: s.speaker || speaker }); } catch {} }) : undefined;

    // ── Single-stream mode ── one Deepgram connection fed the renderer-mixed
    // system+mic audio (on the system channel). Halves billed STT seconds.
    if (this.singleStream) {
      this.systemStream = new MeetingStream('mixed');
      this.micStream = null;
      const ok = await this.systemStream.open({ keyterms, onSegment: _live('others') });
      if (!ok) {
        console.error('[meetingRecorder] Mixed stream failed to connect');
        return false;
      }
      this._recording = true;
      this._startDiscoveryTimer();
      console.log(`[meetingRecorder] Recording started — single mixed stream (app: ${this.appContext || 'unknown'})`);
      return true;
    }

    this.systemStream = new MeetingStream('system');
    this.micStream = new MeetingStream('mic');

    // Open both streams in parallel
    const [sysOk, micOk] = await Promise.all([
      this.systemStream.open({ keyterms, onSegment: _live('others') }),
      this.micStream.open({ keyterms, onSegment: _live('Me') }),
    ]);

    if (!sysOk && !micOk) {
      console.error('[meetingRecorder] Both streams failed to connect');
      return false;
    }

    if (!sysOk) console.warn('[meetingRecorder] System audio stream failed — mic only');
    if (!micOk) console.warn('[meetingRecorder] Mic stream failed — system audio only');

    this._recording = true;
    this._startDiscoveryTimer();
    console.log(`[meetingRecorder] Recording started (app: ${this.appContext || 'unknown'})`);
    return true;
  }

  /** Only for a recording that actually started — a failed start leaks no timer. */
  _startDiscoveryTimer() {
    if (!this._discovery) return;
    this._discoveryTimer = setInterval(() => { try { this._discoveryTick(); } catch (e) { console.warn('[meetingRecorder] discovery tick failed:', e.message); } }, DISCOVERY_TICK_MS);
    if (this._discoveryTimer.unref) this._discoveryTimer.unref();
  }

  /**
   * Send system audio chunk.
   */
  sendSystemAudio(chunk) {
    if (this.systemStream) this.systemStream.sendAudio(chunk);
  }

  /**
   * Send mic audio chunk. (No-op in single-stream mode — the renderer already
   * mixed the mic into the system channel.)
   */
  sendMicAudio(chunk) {
    if (this.micStream) this.micStream.sendAudio(chunk);
  }

  /**
   * Record the renderer's mic voice-activity windows (single-stream mode).
   * @param {Array<{start:number,end:number}>} intervals — seconds, relative to recording start.
   */
  setMicActivity(intervals) {
    this._micActivity = Array.isArray(intervals) ? intervals : [];
  }

  /**
   * Stop recording and return combined results.
   * @returns {Promise<object>}
   */
  /** The post-processing check (transcriptAudit.js), on the wall clock this
   *  recorder's segments already use. No voiceprints here: Deepgram gives none. */
  _audit(segments) {
    const t0 = this.startedAt ? this.startedAt.getTime() : null;
    const intervals = (this._observations && t0 != null) ? observationIntervals(this._observations, (wallMs) => (wallMs - t0) / 1000) : [];
    const audit = auditTranscript(segments, { intervals });
    if (audit.receipt) console.log(`[meetingRecorder] ${audit.receipt}`);
    return audit;
  }

  /** The same verdict the on-device recorder reaches: tiles vs voice. Both
   *  streams' segments are on the wall clock from `startedAt`. */
  _discoveryTick() {
    const d = this._discovery;
    if (!d || d.result || !this.startedAt) return;
    const t0 = this.startedAt.getTime();
    const segs = () => [
      ...((this.systemStream && this.systemStream._segments) || []).map((s) => ({ start: s.start, end: s.end, speaker: 'far' })),
      ...((this.micStream && this.micStream._segments) || []).map((s) => ({ start: s.start, end: s.end, speaker: 'Me' })),
    ];
    const res = d.evaluate({ voiced: voicedFromSegments(segs, (wallMs) => (wallMs - t0) / 1000) });
    if (!res) return;
    d.found(res);
    let relabelled = 0;
    if (this._observations && typeof this._observations.relabelSpeaking === 'function') {
      relabelled = this._observations.relabelSpeaking((s) => d.speakingAt(s.tMs, res.token));
    }
    console.log(`[meetingRecorder] ${describeDiscovery(d)}; ${relabelled} earlier tick(s) relabelled`);
  }

  async stop() {
    if (!this._recording) return null;
    this._recording = false;
    this.endedAt = new Date();
    if (this._discoveryTimer) { clearInterval(this._discoveryTimer); this._discoveryTimer = null; }
    try { this._discoveryTick(); } catch (e) { console.warn('[meetingRecorder] discovery at stop failed:', e.message); }

    // ── Single-stream mode ── one mixed stream; relabel the user's diarized
    // speaker as "Me" using the renderer's mic voice-activity windows.
    if (this.singleStream) {
      const res = this.systemStream ? await this.systemStream.stop() : { segments: [], durationMs: 0 };
      const meSpeaker = _pickMeSpeaker(res.segments, this._micActivity);
      const relabeled = res.segments
        .map(s => ({ ...s, speaker: (meSpeaker != null && s.speaker === meSpeaker) ? 'Me' : s.speaker }));
      const bounded = _boundCloudSpeakers(_dedupeSegments(relabeled), this._observations);
      if (bounded.receipt) console.log(`[meetingRecorder] ${bounded.receipt}`);
      const allSegments = bounded.segments;
      const durationMs = res.durationMs;
      const deepgramMinutes = +(durationMs / 1000 / 60).toFixed(2); // ONE stream — no 2× billing
      console.log(`[meetingRecorder] Stopped — single mixed stream, ${allSegments.length} segments, ${(durationMs / 1000 / 60).toFixed(1)} min, Me="${meSpeaker ?? 'n/a'}"`);
      // Real names from the meeting app's screen, after "Me" is settled and the
      // echo duplicates are gone, so the vote sees the final anonymous labels.
      const named = this._nameSpeakersFromObservations(allSegments);
      if (named.receipt) console.log(`[meetingRecorder] ${named.receipt}`);
      const audit = this._audit(named.segments);
      return {
        segments: audit.segments,
        startedAt: this.startedAt.toISOString(),
        endedAt: this.endedAt.toISOString(),
        durationSeconds: Math.round(durationMs / 1000),
        appContext: this.appContext,
        deepgramMinutes,
        stats: { system: this.systemStream?.getStats(), mic: null, speakerNames: named.names, audit: audit.summary },
      };
    }

    const [sysResult, micResult] = await Promise.all([
      this.systemStream ? this.systemStream.stop() : { segments: [], durationMs: 0 },
      this.micStream ? this.micStream.stop() : { segments: [], durationMs: 0 },
    ]);

    // Mic segments are always "Me" (the user). System segments keep their diarized speaker labels.
    const micSegments = micResult.segments.map(s => ({ ...s, speaker: 'Me' }));

    // Combine, then drop duplicates/fragments. The mic often re-captures far-end
    // audio the system stream already got (acoustic echo), so the same sentence
    // is transcribed twice under different labels — dedup collapses those.
    const bounded = _boundCloudSpeakers(_dedupeSegments([...sysResult.segments, ...micSegments]), this._observations);
    if (bounded.receipt) console.log(`[meetingRecorder] ${bounded.receipt}`);
    const allSegments = bounded.segments;

    const durationMs = Math.max(sysResult.durationMs, micResult.durationMs);
    const durationSeconds = Math.round(durationMs / 1000);

    // Calculate Deepgram minutes for cost tracking (both streams)
    const sysMinutes = sysResult.durationMs / 1000 / 60;
    const micMinutes = micResult.durationMs / 1000 / 60;
    const deepgramMinutes = +(sysMinutes + micMinutes).toFixed(2);

    console.log(`[meetingRecorder] Stopped — ${allSegments.length} total segments, ${(durationMs / 1000 / 60).toFixed(1)} min, cost: ~$${(deepgramMinutes * 0.0043).toFixed(3)}`);

    // Real names from the meeting app's screen — same pass as single-stream.
    const named = this._nameSpeakersFromObservations(allSegments);
    if (named.receipt) console.log(`[meetingRecorder] ${named.receipt}`);
    const audit = this._audit(named.segments);

    return {
      segments: audit.segments,
      startedAt: this.startedAt.toISOString(),
      endedAt: this.endedAt.toISOString(),
      durationSeconds,
      appContext: this.appContext,
      deepgramMinutes,
      stats: {
        system: this.systemStream?.getStats(),
        mic: this.micStream?.getStats(),
        speakerNames: named.names,
        audit: audit.summary,
      },
    };
  }

  /** Stop-time naming (ADR 0012): { segments, names, evidence, receipt }, a
   *  no-op when no poller ran. The Deepgram timeline is wall-anchored — each
   *  stream's t=0 is its open(), a few ms after startedAt, and real-time
   *  streaming keeps audio position ≈ wall elapsed (see _connBaseSec) — so a
   *  sample's wall instant maps straight onto the segment clock. */
  _nameSpeakersFromObservations(segments) {
    if (!this._observations) return { segments, names: {}, evidence: {}, receipt: null };
    const t0 = this.startedAt ? this.startedAt.getTime() : NaN;
    const anchored = Number.isFinite(t0);
    const intervals = observationIntervals(this._observations, (wallMs) => (anchored ? (wallMs - t0) / 1000 : null));
    return nameFromObservations(segments, this._observations, { intervals, anchor: anchored ? 'wall-startedAt' : 'none(tMs)' });
  }

  /**
   * Get live recording stats for UI.
   */
  getStats() {
    return {
      recording: this._recording,
      durationMs: this.startedAt ? Date.now() - this.startedAt.getTime() : 0,
      appContext: this.appContext,
      system: this.systemStream?.getStats(),
      mic: this.micStream?.getStats(),
    };
  }
}

module.exports = { MeetingStream, MeetingRecorder };
