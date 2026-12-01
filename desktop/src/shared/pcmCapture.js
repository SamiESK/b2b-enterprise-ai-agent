/* ══ RAW PCM CAPTURE (captureMode === 'pcm') ══════════════════════════════════
 *
 * The on-device whisper helper wants raw 16 kHz mono s16le PCM on stdin. A
 * MediaRecorder gives webm/opus. Feed one to the other and the helper reads
 * compressed bytes as samples: full-scale noise, `peak=1.000 rms=0.58`, silero
 * answers `speech=false`, and the meeting ends with 0 segments and no error
 * anywhere. That was the field report this module exists to prevent.
 *
 * SHARED BECAUSE IT WAS NOT. The overlay implemented this and the strip did
 * not — `src/strip/app-context.js` called meetingStart() and then built webm
 * recorders unconditionally — so on-device transcription worked from one
 * surface and silently produced nothing from the other. That gap was known and
 * pinned by a test rather than fixed. One copy now, used by both.
 *
 * No imports and no globals: the caller passes its own bridge, because the
 * strip and the overlay reach main through different preloads
 * (window.stripAPI vs window.electronAPI).
 */

/** Downsample Float32 @ inRate → Int16 @ 16 kHz, mono. */
export function f32ToPcm16k(float32, inRate) {
  const outRate = 16000;
  const ratio = inRate / outRate;
  const outLen = Math.max(0, Math.floor(float32.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    let s = float32[Math.floor(i * ratio)] || 0;
    s = s < -1 ? -1 : s > 1 ? 1 : s;
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/**
 * A PCM capture session.
 *
 * `isRecording` is a FUNCTION, not a flag: the audio callback fires every few
 * ms and must see the caller's live recording state, not whatever it happened
 * to be when start() was called.
 */
export function createPcmCapture({ sendMic, sendSystem, isRecording, log }) {
  let ctxs = [];
  let streams = [];
  let sys = null;          // { stream, ctx } — the system-audio half, restartable on its own
  let lastStart = null;    // start()'s arguments, for restartSystem()
  let restarts = 0;
  const warn = (m) => { try { log && log(m); } catch { /* logging must never cost the capture */ } };

  function tap(stream, send) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    ctxs.push(ctx);
    streams.push(stream);
    const source = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    // Keep the graph pulling, but silent — without a path to the destination
    // the ScriptProcessor is never driven and no audio arrives at all.
    const mute = ctx.createGain(); mute.gain.value = 0;
    source.connect(proc);
    proc.connect(mute);
    mute.connect(ctx.destination);
    proc.onaudioprocess = (e) => {
      if (!isRecording()) return;
      const pcm = f32ToPcm16k(e.inputBuffer.getChannelData(0), ctx.sampleRate);
      if (pcm.length) { try { send(pcm.buffer); } catch { /* main went away mid-chunk */ } }
    };
    return ctx;
  }

  /**
   * THE CALL'S AUDIO CAN DIE MID-MEETING. On macOS the system audio is a
   * getDisplayMedia loopback, and the OS can end that track (a screen-share
   * starting, a capture session interrupted). The graph then keeps pulling
   * and sends zeros: in the field, 13 minutes in, every far-end window read
   * `peak=0.000`, the other person reached the transcript only through the
   * mic's speaker bleed, and all of it was labelled "Me". So when the track
   * ends, it is re-acquired; main can also ask (restartSystem) when it sees
   * nothing but zeros while the mic is live.
   */
  async function _openSystem({ systemSourceId, platform }) {
    let stream = null;
    if (systemSourceId) {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: systemSourceId } },
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: systemSourceId, maxWidth: 1, maxHeight: 1, maxFrameRate: 1 } },
      });
      stream.getVideoTracks().forEach((t) => t.stop());
    } else if (platform === 'darwin') {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { width: 1, height: 1, frameRate: 1 }, audio: true });
      stream.getVideoTracks().forEach((t) => t.stop());
      if (!stream.getAudioTracks().length) return;
    }
    if (!stream) return;
    const ctx = tap(stream, sendSystem);
    sys = { stream, ctx };
    stream.getAudioTracks().forEach((t) => t.addEventListener('ended', () => {
      if (!sys || sys.stream !== stream || !isRecording()) return;
      warn('System audio track ended mid-meeting — re-acquiring it');
      _restartSystem('track-ended');
    }));
  }

  function _closeSystem() {
    if (!sys) return;
    const { stream, ctx } = sys;
    sys = null;
    try { stream.getTracks().forEach((t) => t.stop()); } catch { /* already gone */ }
    try { ctx.close(); } catch { /* already closed */ }
    streams = streams.filter((s) => s !== stream);
    ctxs = ctxs.filter((c) => c !== ctx);
  }

  async function _restartSystem(why) {
    if (!lastStart || !isRecording()) return false;
    if (restarts >= 10) { warn('System audio: not re-acquiring again (10 attempts this meeting)'); return false; }
    restarts++;
    _closeSystem();
    try { await _openSystem(lastStart); warn(`System audio re-acquired (${why}, attempt ${restarts})`); return true; }
    catch (e) { warn('System audio re-acquire failed: ' + (e && e.message)); return false; }
  }

  return {
    /** Mic → "Me" channel, system audio → "others". Either may fail alone. */
    async start({ acquireMic, systemSourceId, platform }) {
      ctxs = []; streams = []; sys = null; restarts = 0;
      lastStart = { systemSourceId, platform };
      try {
        const micStream = await acquireMic({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }, { meeting: true });
        tap(micStream, sendMic);
      } catch (e) { warn('Mic (pcm) failed: ' + (e && e.message)); }

      try { await _openSystem({ systemSourceId, platform }); }
      catch (e) { warn('System (pcm) failed: ' + (e && e.message)); }
    },

    /** Re-acquire only the system-audio half (main saw nothing but zeros). */
    restartSystem(why = 'requested') { return _restartSystem(why); },

    /** Is a PCM graph currently running? The engine can change mid-recording,
     *  and the handler that reacts to it must not start a second capture. */
    active() { return ctxs.length > 0 || streams.length > 0; },

    /** No-op unless a capture is active. Safe to re-call. */
    stop() {
      if (!ctxs.length && !streams.length) return;
      try { streams.forEach((s) => s.getTracks().forEach((t) => t.stop())); } catch { /* already gone */ }
      streams = [];
      ctxs.forEach((ctx) => { try { ctx.close(); } catch { /* already closed */ } });
      ctxs = [];
      sys = null; lastStart = null;
    },
  };
}
