/* ══ VOICE ══ */
import { S, setCur, cleanDisfluencies, applyVoiceEdits, capitalizeFirst } from './state.js';
import { transcriptInput } from './elements.js';
import { closeStrip } from './fade.js';
import { acquireMic } from '../shared/mic.js';

let mediaRec = null, audioChunks = [], vadInt = null;
let lastSpeak = null, spoken = false, noSpeakTO = null;
let actx = null, analysr = null, lvlRAF = null, lvlData = null;
// VAD AudioContext — MUST be closable so it's torn down on stop. A never-closed
// AudioContext with a MediaStreamSource keeps the OS microphone device open (and
// the macOS mic indicator lit) for the whole process, even after the tracks stop.
let vCtx = null;

// Partial transcription state — active only in hands-free mode
let partialIntv = null;
let partialGeneration = 0; // incremented to invalidate in-flight partial requests

function startPartialTranscription(getMime) {
  stopPartialTranscription(); // clear any previous interval
  partialIntv = setInterval(async () => {
    if (!audioChunks.length || !spoken) return;
    const gen = ++partialGeneration;
    try {
      const blob = new Blob([...audioChunks], { type: getMime() });
      const ab = await blob.arrayBuffer();
      const data = await window.stripAPI.transcribeAudio(ab, getMime(), { clean: false });
      // Discard if a newer partial or the final transcript has already arrived
      if (gen !== partialGeneration) return;
      const partial = data?.transcript?.trim() || '';
      if (partial) {
        transcriptInput.value = partial;
        transcriptInput.style.opacity = '0.5';
      }
    } catch { /* ignore partial errors silently */ }
  }, 2000);
}

function stopPartialTranscription() {
  if (partialIntv) { clearInterval(partialIntv); partialIntv = null; }
  partialGeneration++; // invalidate any in-flight partial
  transcriptInput.style.opacity = '';
}

export async function startListening() {
  try {
    const stream = await acquireMic({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: { ideal: 16000 },
    });
    const track = stream.getAudioTracks()[0];
    if (track) console.log('[voice] audio constraints applied:', JSON.stringify(track.getSettings()));
    const mt = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
      : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
    mediaRec = new MediaRecorder(stream, { mimeType: mt, audioBitsPerSecond: 128000 });
    const mime = mediaRec.mimeType || 'audio/mp4';
    audioChunks = []; spoken = false; lastSpeak = null;

    mediaRec.ondataavailable = e => { if (e.data?.size > 0) audioChunks.push(e.data); };
    mediaRec.onstop = async () => {
      stopPartialTranscription();
      stream.getTracks().forEach(t => t.stop());
      stopLevel(); clearVAD();
      if (!audioChunks.length || !spoken) { closeStrip(); return; }
      if (typeof window._qm_setState === 'function') window._qm_setState(S.THINKING);
      transcriptInput.style.opacity = ''; // clear partial opacity before final result
      try {
        const blob = new Blob(audioChunks, { type: mime });
        const ab = await blob.arrayBuffer();
        const contextApps = typeof window._qm_getContextApps === 'function' ? window._qm_getContextApps() : [];
        const appNames = contextApps.map(a => a.displayName || a.name).join(', ');
        const { CFG } = await import('./state.js');
        const data = await window.stripAPI.transcribeAudio(ab, mime, {
          clean: true, whisperPrompt: appNames,
        });
        if (data?.transcript?.trim()) {
          transcriptInput.value = capitalizeFirst(cleanDisfluencies(applyVoiceEdits(data.transcript.trim())));
          if (typeof window._qm_setState === 'function') window._qm_setState(S.TRANSCRIBED);
        } else { showError('Nothing heard'); }
      } catch (err) { showError(err?.message || 'Transcription failed'); }
    };

    mediaRec.start(250);
    // Pre-roll: buffer 250 ms before returning so the first syllable is never clipped.
    await new Promise(r => setTimeout(r, 250));
    startLevel(stream);
    setupVAD(stream);
    const voiceMode = window._qm_voiceMode || 'hands-free';
    const noSpeakMs = voiceMode === 'hands-free' ? 30000 : 6000;
    noSpeakTO = setTimeout(() => { if (!spoken) stopListening(); }, noSpeakMs);

    // Start partial transcription in hands-free mode (sessions are long enough to benefit)
    if (voiceMode === 'hands-free') {
      startPartialTranscription(() => mime);
    }
  } catch (err) {
    const missing = err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError' || err?.name === 'OverconstrainedError';
    showError(missing ? 'No microphone found' : 'Mic access denied');
    // Permission explainer only for actual denials — a missing device isn't one.
    if (!missing) { try { window.stripAPI.micPermissionDenied(); } catch {} }
  }
}

export function stopListening() {
  clearVAD();
  // Flush delay: the final word — said right as the hotkey is hit — needs ~300ms
  // to travel mic → MediaRecorder buffer before we stop, or it gets clipped (the
  // command mic does the same). A cut last word also breaks trailing corrections
  // like "…scratch that".
  if (mediaRec && mediaRec.state !== 'inactive') {
    try { mediaRec.requestData(); } catch {}
    setTimeout(() => { if (mediaRec && mediaRec.state !== 'inactive') mediaRec.stop(); }, 300);
  }
}

function setupVAD(stream) {
  try {
    vCtx = new (window.AudioContext || window.webkitAudioContext)();
    const src = vCtx.createMediaStreamSource(stream);
    const van = vCtx.createAnalyser();
    van.fftSize = 2048; src.connect(van);
    const freqData = new Uint8Array(van.frequencyBinCount);
    const binHz = vCtx.sampleRate / van.fftSize;
    const speechLo = Math.floor(300 / binHz);
    const speechHi = Math.floor(3000 / binHz);
    const SPEECH_MIN_ENERGY = 400;
    const SPEECH_RATIO_THR  = 0.28;
    vadInt = setInterval(() => {
      van.getByteFrequencyData(freqData);
      let speechE = 0, totalE = 0;
      for (let i = 0; i < freqData.length; i++) {
        totalE += freqData[i];
        if (i >= speechLo && i <= speechHi) speechE += freqData[i];
      }
      const ratio = totalE > 0 ? speechE / totalE : 0;
      const isSpeech = speechE > SPEECH_MIN_ENERGY && ratio > SPEECH_RATIO_THR;
      if (isSpeech) {
        if (!spoken) {
          spoken = true;
          if (noSpeakTO) { clearTimeout(noSpeakTO); noSpeakTO = null; }
        }
        lastSpeak = Date.now();
      } else if (spoken && lastSpeak && (Date.now() - lastSpeak > (window._vadSilMs || 1800))) {
        // ── SILENCE NEVER ENDS A DICTATION ────────────────────────────────
        // Both shipped voice modes end on an EXPLICIT signal: hands-free on a
        // second hotkey press, push-to-talk on the key being released. Neither
        // wants a timer deciding for them — pausing to think while holding the
        // key is not the end of a sentence, and being cut off mid-thought is
        // unrecoverable, since the half-transcript is already pasted.
        //
        // This branch used to fire for push-to-talk here while the pill's copy
        // (floating-btn.js) excluded BOTH modes, so the same pause cut you off
        // in one surface and not the other. The pill was right.
        //
        // Kept rather than deleted because the no-speech watchdog above still
        // needs this else-branch, and a future third mode may want it.
        const voiceMode = window._qm_voiceMode || 'hands-free';
        if (voiceMode !== 'hands-free' && voiceMode !== 'hold' && voiceMode !== 'push-to-talk') {
          stopListening();
        }
      }
    }, 80);
  } catch {}
}

function clearVAD() {
  if (vadInt) { clearInterval(vadInt); vadInt = null; }
  if (noSpeakTO) { clearTimeout(noSpeakTO); noSpeakTO = null; }
  // Close the VAD context so the OS releases the mic device (not just the tracks).
  if (vCtx) { try { vCtx.close(); } catch {} vCtx = null; }
}

function startLevel(stream) {
  try {
    actx = new (window.AudioContext || window.webkitAudioContext)();
    const src = actx.createMediaStreamSource(stream);
    analysr = actx.createAnalyser();
    analysr.fftSize = 512; analysr.smoothingTimeConstant = 0.78;
    src.connect(analysr);
    lvlData = new Uint8Array(analysr.fftSize);
    animLevel();
  } catch {}
}
function animLevel() {
  if (!analysr) return;
  analysr.getByteTimeDomainData(lvlData);
  let s = 0;
  for (let i = 0; i < lvlData.length; i++) { const v=(lvlData[i]-128)/128; s+=v*v; }
  const rms = Math.min(Math.sqrt(s/lvlData.length)*7, 1);
  document.querySelectorAll('.vw-bar').forEach((b, i) => {
    const f = lvlData[Math.floor((i/9)*lvlData.length/2)] / 255;
    b.style.height = (3 + f * rms * 18) + 'px';
  });
  lvlRAF = requestAnimationFrame(animLevel);
}
function stopLevel() {
  if (lvlRAF) { cancelAnimationFrame(lvlRAF); lvlRAF = null; }
  if (actx) { try { actx.close(); } catch {} actx = null; analysr = null; }
}

function showError(msg) {
  if (typeof window._qm_setState === 'function') {
    const stateLabel = document.getElementById('stateLabel');
    window._qm_setState(S.ERROR);
    if (stateLabel) stateLabel.textContent = msg;
  }
}
