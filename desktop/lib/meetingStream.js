'use strict';


const WebSocket = require('ws');
const { resolveKey, hasAuth } = require('./deepgramStream');
const { nameFromObservations, observationIntervals } = require('./speakerNaming');
const { boundSpeakers, rosterFromParticipants } = require('./speakerBounds');
const { voicedFromSegments, describe: describeDiscovery } = require('./speakerDiscovery');
const { auditTranscript } = require('./transcriptAudit');
const DISCOVERY_TICK_MS = 20000;

const KEEPALIVE_MS     = 8000;
const CONNECT_TIMEOUT  = 5000;
const RECONNECT_DELAY  = 1000;
const MAX_RECONNECTS   = 100;
const BUFFER_MAX_BYTES = 5 * 1024 * 1024;

const WEBM_CLUSTER_ID = Buffer.from([0x1f, 0x43, 0xb6, 0x75]);
function extractWebmHeader(chunk) {
  const idx = chunk.indexOf(WEBM_CLUSTER_ID);
  return idx > 0 ? chunk.subarray(0, idx) : chunk;
}

const DIARIZATION_ENABLED = process.env.MEETING_DIARIZATION !== 'false';

const DEFAULT_MEETING_KEYTERMS = process.env.MEETING_KEYTERMS
  ? process.env.MEETING_KEYTERMS.split(',').map(s => s.trim()).filter(Boolean)
  : ['QuickMind', 'Groq', 'Voyage', 'Deepgram', 'Anthropic', 'Claude', 'OpenRouter',
     'pgvector', 'Postgres', 'Supabase', 'Redis', 'Electron', 'Gemini',
     'Llama', 'embeddings', 'diarization', 'Vite'];

class MeetingStream {
  constructor(label = 'unknown') {
    this.label = label;
    this.ws = null;
    this._segments = [];
    this._ready = false;
    this._closed = false;
    this._keepAliveInt = null;
    this._reconnectCount = 0;
    this._audioBuffer = [];
    this._bufferedBytes = 0;
    this._startTime = null;
    this._totalAudioMs = 0;
    this._onSegment = null;
    this._initSegment = null;
    this._openCount = 0;
    this._connBaseSec = 0;
    this._connFirstDgStart = null;
  }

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
      endpointing: '300',
    });
    if (DIARIZATION_ENABLED) {
      params.set('diarize', 'true');
    }
    const terms = [...new Set([...(this._keyterms || []), ...DEFAULT_MEETING_KEYTERMS])]
      .map(t => String(t).trim())
      .filter(Boolean)
      .slice(0, 90);
    for (const t of terms) params.append('keyterm', t);
    return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
  }

  async _connect() {
    const url = this._buildUrl();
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

          this._connBaseSec = (Date.now() - (this._startTime || Date.now())) / 1000;
          this._connFirstDgStart = null;

          if (this._openCount > 1 && this._initSegment) {
            try { this.ws.send(this._initSegment); } catch {}
            console.log(`[meeting-${this.label}] Replayed WebM header (${this._initSegment.length}B) on reconnect`);
          }

          if (this._audioBuffer.length > 0) {
            console.log(`[meeting-${this.label}] Flushing ${this._audioBuffer.length} buffered chunks (${(this._bufferedBytes / 1024).toFixed(0)}KB)`);
            for (const chunk of this._audioBuffer) {
              this.ws.send(chunk);
            }
            this._audioBuffer = [];
            this._bufferedBytes = 0;
          }

          this._stopKeepAlive();
          this._keepAliveInt = setInterval(() => {
            if (this.ws?.readyState === WebSocket.OPEN) {
              this.ws.send(JSON.stringify({ type: 'KeepAlive' }));
            }
          }, KEEPALIVE_MS);

          if (this._refreshTimer) clearTimeout(this._refreshTimer);
          this._refreshTimer = setTimeout(() => {
            if (this._closed || !this._ready) return;
            console.log(`[meeting-${this.label}] Proactive refresh (50 min) — reconnecting`);
            this._ready = false;
            try { this.ws.close(); } catch {}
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
                const words = alt.words || [];
                const speaker = words.length > 0 && words[0].speaker !== undefined
                  ? words[0].speaker
                  : null;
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

  sendAudio(chunk) {
    if (this._closed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

    if (this._initSegment === null && buf.length) {
      this._initSegment = extractWebmHeader(buf);
    }

    if (this._ready && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(buf);
    } else {
      if (this._bufferedBytes < BUFFER_MAX_BYTES) {
        this._audioBuffer.push(buf);
        this._bufferedBytes += buf.length;
      }
    }
  }

  async stop() {
    this._closed = true;
    this._stopKeepAlive();

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'Finalize' }));
      } catch {}

      await new Promise(resolve => setTimeout(resolve, 500));

      try {
        this.ws.send(JSON.stringify({ type: 'CloseStream' }));
      } catch {}

      const ws = this.ws;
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
function _textOverlap(a, b) {
  const A = _tokens(a), B = _tokens(b);
  if (!A.length || !B.length) return 0;
  const setB = new Set(B);
  let inter = 0;
  for (const w of new Set(A)) if (setB.has(w)) inter++;
  return inter / Math.min(new Set(A).size, setB.size);
}

function _dedupeSegments(segments) {
  if (!Array.isArray(segments) || segments.length < 2) return segments || [];
  const NEAR_SEC = 4;
  const OVERLAP_MIN = 0.65;
  const sorted = segments.slice().sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const kept = [];
  for (const seg of sorted) {
    if (!_normText(seg.text)) continue;
    let dupIdx = -1;
    for (let i = kept.length - 1; i >= 0; i--) {
      const k = kept[i];
      if (seg.start - k.end > NEAR_SEC) break;
      const overlaps = Math.min(seg.end, k.end) - Math.max(seg.start, k.start) > 0;
      const near = overlaps || Math.abs(seg.start - k.start) <= NEAR_SEC;
      if (near && _textOverlap(seg.text, k.text) >= OVERLAP_MIN) { dupIdx = i; break; }
    }
    if (dupIdx >= 0) {
      const k = kept[dupIdx];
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

class MeetingRecorder {
  constructor() {
    this.systemStream = null;
    this.micStream = null;
    this.startedAt = null;
    this.endedAt = null;
    this.appContext = null;
    this._recording = false;
    this.singleStream = false;
    this._micActivity = [];
    this._observations = null;
  }

  get isRecording() { return this._recording; }

  async start(opts = {}) {
    if (this._recording) return false;

    this.appContext = opts.appContext || null;
    this.startedAt = new Date();
    this.endedAt = null;
    this.singleStream = !!opts.singleStream;
    this._micActivity = [];
    this._observations = opts.speakerObservations || null;
    this._discovery = opts.speakerDiscovery || null;
    if (this._discoveryTimer) { clearInterval(this._discoveryTimer); this._discoveryTimer = null; }

    const keyterms = Array.isArray(opts.keyterms) ? opts.keyterms : [];

    const onSegment = typeof opts.onSegment === 'function' ? opts.onSegment : null;
    const _live = (speaker) => onSegment ? ((s) => { try { onSegment({ ...s, speaker: s.speaker || speaker }); } catch {} }) : undefined;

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

  _startDiscoveryTimer() {
    if (!this._discovery) return;
    this._discoveryTimer = setInterval(() => { try { this._discoveryTick(); } catch (e) { console.warn('[meetingRecorder] discovery tick failed:', e.message); } }, DISCOVERY_TICK_MS);
    if (this._discoveryTimer.unref) this._discoveryTimer.unref();
  }

  sendSystemAudio(chunk) {
    if (this.systemStream) this.systemStream.sendAudio(chunk);
  }

  sendMicAudio(chunk) {
    if (this.micStream) this.micStream.sendAudio(chunk);
  }

  setMicActivity(intervals) {
    this._micActivity = Array.isArray(intervals) ? intervals : [];
  }

  _audit(segments) {
    const t0 = this.startedAt ? this.startedAt.getTime() : null;
    const intervals = (this._observations && t0 != null) ? observationIntervals(this._observations, (wallMs) => (wallMs - t0) / 1000) : [];
    const audit = auditTranscript(segments, { intervals });
    if (audit.receipt) console.log(`[meetingRecorder] ${audit.receipt}`);
    return audit;
  }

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

    if (this.singleStream) {
      const res = this.systemStream ? await this.systemStream.stop() : { segments: [], durationMs: 0 };
      const meSpeaker = _pickMeSpeaker(res.segments, this._micActivity);
      const relabeled = res.segments
        .map(s => ({ ...s, speaker: (meSpeaker != null && s.speaker === meSpeaker) ? 'Me' : s.speaker }));
      const bounded = _boundCloudSpeakers(_dedupeSegments(relabeled), this._observations);
      if (bounded.receipt) console.log(`[meetingRecorder] ${bounded.receipt}`);
      const allSegments = bounded.segments;
      const durationMs = res.durationMs;
      const deepgramMinutes = +(durationMs / 1000 / 60).toFixed(2);
      console.log(`[meetingRecorder] Stopped — single mixed stream, ${allSegments.length} segments, ${(durationMs / 1000 / 60).toFixed(1)} min, Me="${meSpeaker ?? 'n/a'}"`);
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

    const micSegments = micResult.segments.map(s => ({ ...s, speaker: 'Me' }));

    const bounded = _boundCloudSpeakers(_dedupeSegments([...sysResult.segments, ...micSegments]), this._observations);
    if (bounded.receipt) console.log(`[meetingRecorder] ${bounded.receipt}`);
    const allSegments = bounded.segments;

    const durationMs = Math.max(sysResult.durationMs, micResult.durationMs);
    const durationSeconds = Math.round(durationMs / 1000);

    const sysMinutes = sysResult.durationMs / 1000 / 60;
    const micMinutes = micResult.durationMs / 1000 / 60;
    const deepgramMinutes = +(sysMinutes + micMinutes).toFixed(2);

    console.log(`[meetingRecorder] Stopped — ${allSegments.length} total segments, ${(durationMs / 1000 / 60).toFixed(1)} min, cost: ~$${(deepgramMinutes * 0.0043).toFixed(3)}`);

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

  _nameSpeakersFromObservations(segments) {
    if (!this._observations) return { segments, names: {}, evidence: {}, receipt: null };
    const t0 = this.startedAt ? this.startedAt.getTime() : NaN;
    const anchored = Number.isFinite(t0);
    const intervals = observationIntervals(this._observations, (wallMs) => (anchored ? (wallMs - t0) / 1000 : null));
    return nameFromObservations(segments, this._observations, { intervals, anchor: anchored ? 'wall-startedAt' : 'none(tMs)' });
  }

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
