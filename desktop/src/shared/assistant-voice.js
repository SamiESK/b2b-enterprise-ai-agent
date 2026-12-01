/* ══ QUICKMIND ASSISTANT: THE SPOKEN QUESTION AND THE SPOKEN ANSWER ══
   (ADR 0025)

   The window that shows the Assistant's question (the strip, the main
   window's chat) also says it out loud and listens for the answer. The
   overlay over the screen used to do this beside its own card; it now only
   draws the hand.

   Speaking: QuickMind's own voice (Aura, through main and the server, metered
   there), and the system voice when that is unavailable. Either way the
   promise settles once the question has been said, so the mic opens after it
   and never hears it.

   Listening: one answer, starting at the first sound and ending after a
   pause, 9 s at most. The transcript comes back through main, which meters it
   like any transcription. */

/**
 * @param {object} o
 * @param {(text:string)=>Promise<{audioBase64?:string,mime?:string}>} o.speakApi
 * @param {(audio:ArrayBuffer,mime:string,hints:string[])=>Promise<{text?:string}>} o.transcribeApi
 */
export function createAssistantVoice({ speakApi, transcribeApi } = {}) {
  let voice = null;       // the <audio> speaking now
  let listening = null;   // { rec, done }

  function stopSpeaking() {
    if (voice) { try { voice.pause(); } catch { /* already stopped */ } voice = null; }
    try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch { /* no system voice */ }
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
        setTimeout(resolve, 9000);   // never hang on a voice that does not report its end
      } catch { resolve(); }
    });
  }

  /** Say `text`; settles when it has been said (or could not be). */
  async function speak(text) {
    stopSpeaking();
    let r = null;
    try { r = typeof speakApi === 'function' ? await speakApi(text) : null; } catch { r = null; }
    if (!r || !r.audioBase64) return systemVoice(text);
    return new Promise((resolve) => {
      let url = '';
      const end = () => { if (url) { try { URL.revokeObjectURL(url); } catch { /* gone */ } url = ''; } resolve(); };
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
    if (listening && listening.rec.state !== 'inactive') { try { listening.rec.stop(); } catch { /* stopped */ } }
    listening = null;
  }

  /**
   * One spoken answer as an audio Blob, or null when nothing was heard or the
   * mic could not open. `onLevel(rms)` follows the voice while it listens.
   */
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
        try { stream.getTracks().forEach((t) => t.stop()); } catch { /* released */ }
        try { ctx.close(); } catch { /* closed */ }
        resolve(heard && chunks.length ? new Blob(chunks, { type: rec.mimeType || 'audio/webm' }) : null);
      };
    });
    const tick = () => {
      an.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) { const v = (data[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / data.length);
      try { if (onLevel) onLevel(rms); } catch { /* a level meter never stops the mic */ }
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

  /** The words in a recorded answer ('' when none), biased toward `hints`. */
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
