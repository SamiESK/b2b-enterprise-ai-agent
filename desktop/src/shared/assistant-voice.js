
export function createAssistantVoice({ speakApi, transcribeApi } = {}) {
  let voice = null;
  let listening = null;

  function stopSpeaking() {
    if (voice) { try { voice.pause(); } catch { } voice = null; }
    try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch { }
  }

  function systemVoice(text) {
    return new Promise((resolve) => {
      try {
        if (!window.speechSynthesis) { resolve(); return; }
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.rate = 1.03;
        u.onend = () => resolve();
        u.onerror = () => resolve();
        window.speechSynthesis.speak(u);
        setTimeout(resolve, 9000);
      } catch { resolve(); }
    });
  }

  async function speak(text) {
    stopSpeaking();
    let r = null;
    try { r = typeof speakApi === 'function' ? await speakApi(text) : null; } catch { r = null; }
    if (!r || !r.audioBase64) return systemVoice(text);
    return new Promise((resolve) => {
      let url = '';
      const end = () => { if (url) { try { URL.revokeObjectURL(url); } catch { } url = ''; } resolve(); };
      try {
        const bytes = Uint8Array.from(atob(r.audioBase64), (c) => c.charCodeAt(0));
        url = URL.createObjectURL(new Blob([bytes], { type: r.mime || 'audio/wav' }));
        const a = new Audio(url);
        voice = a;
        a.onended = end;
        a.onerror = end;
        a.onpause = end;
        a.play().catch(end);
        setTimeout(end, 15000);
      } catch { end(); }
    });
  }

  function stopListening() {
    if (listening && listening.rec.state !== 'inactive') { try { listening.rec.stop(); } catch { } }
    listening = null;
  }

  async function listenOnce(onLevel) {
    stopListening();
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { return null; }
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    const data = new Uint8Array(an.fftSize);
    const rec = new MediaRecorder(stream);
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    const startedAt = performance.now();
    let heard = false;
    let quietSince = 0;
    let raf = 0;
    const done = new Promise((resolve) => {
      rec.onstop = () => {
        cancelAnimationFrame(raf);
        try { stream.getTracks().forEach((t) => t.stop()); } catch { }
        try { ctx.close(); } catch { }
        resolve(heard && chunks.length ? new Blob(chunks, { type: rec.mimeType || 'audio/webm' }) : null);
      };
    });
    const tick = () => {
      an.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / data.length);
      try { if (onLevel) onLevel(rms); } catch { }
      const now = performance.now();
      if (rms > 0.045) { heard = true; quietSince = 0; } else if (heard && !quietSince) quietSince = now;
      const pausedLongEnough = heard && quietSince && now - quietSince > 1100;
      if (pausedLongEnough || now - startedAt > 9000) { if (rec.state !== 'inactive') rec.stop(); return; }
      raf = requestAnimationFrame(tick);
    };
    rec.start(200);
    raf = requestAnimationFrame(tick);
    listening = { rec, done };
    return done;
  }

  async function transcribe(blob, hints = []) {
    if (!blob || typeof transcribeApi !== 'function') return '';
    let r = null;
    try { r = await transcribeApi(await blob.arrayBuffer(), blob.type, hints); } catch { r = null; }
    return r && typeof r.text === 'string' ? r.text.trim() : '';
  }

  return {
    speak, stopSpeaking, listenOnce, stopListening, transcribe,
    get listening() { return !!listening; },
  };
}
