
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

export function createPcmCapture({ sendMic, sendSystem, isRecording, log }) {
  let ctxs = [];
  let streams = [];
  let sys = null;
  let lastStart = null;
  let restarts = 0;
  const warn = (m) => { try { log && log(m); } catch { } };

  function tap(stream, send) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    ctxs.push(ctx);
    streams.push(stream);
    const source = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const mute = ctx.createGain(); mute.gain.value = 0;
    source.connect(proc);
    proc.connect(mute);
    mute.connect(ctx.destination);
    proc.onaudioprocess = (e) => {
      if (!isRecording()) return;
      const pcm = f32ToPcm16k(e.inputBuffer.getChannelData(0), ctx.sampleRate);
      if (pcm.length) { try { send(pcm.buffer); } catch { } }
    };
    return ctx;
  }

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
    try { stream.getTracks().forEach((t) => t.stop()); } catch { }
    try { ctx.close(); } catch { }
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

    restartSystem(why = 'requested') { return _restartSystem(why); },

    active() { return ctxs.length > 0 || streams.length > 0; },

    stop() {
      if (!ctxs.length && !streams.length) return;
      try { streams.forEach((s) => s.getTracks().forEach((t) => t.stop())); } catch { }
      streams = [];
      ctxs.forEach((ctx) => { try { ctx.close(); } catch { } });
      ctxs = [];
      sys = null; lastStart = null;
    },
  };
}
