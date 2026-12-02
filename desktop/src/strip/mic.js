import { CFG, cleanDisfluencies, applyVoiceEdits, capitalizeFirst } from './state.js';
import { micBtn, cmdInput, sendBtn } from './elements.js';
import { clearFadeTimer } from './fade.js';
import { runCommand } from './run-command.js';
import { acquireMic } from '../shared/mic.js';

let cmdRec = null, cmdRecording = false, cmdCancelled = false, cmdAutoSubmit = false;
let cmdVadInt = null, cmdSpoken = false, cmdConsecAbove = 0;
let cmdStarting = false, cmdStopPending = false, cmdTranscribing = false;
let cmdVadCtx = null;

function _updateSendBtn() {
  if (!sendBtn) return;
  const hasText = !!cmdInput.textContent.trim();
  sendBtn.classList.toggle('has-text', hasText);
}

const _snd = (mode, dir) => { try { window.QMSound && window.QMSound.play(mode, dir); } catch {} };

const _listeningPill = document.getElementById('listeningPill');
const _commandRow    = document.querySelector('.command-row');

const _listenLabel = document.querySelector('#listeningPill .listen-label');
const _listenTime  = document.getElementById('listenTime');

let _listenTimer = null;
function _startListenClock() {
  const t0 = Date.now();
  const paint = () => {
    if (!_listenTime) return;
    const s = Math.floor((Date.now() - t0) / 1000);
    _listenTime.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  clearInterval(_listenTimer);
  paint();
  _listenTimer = setInterval(paint, 1000);
}
function _stopListenClock() {
  clearInterval(_listenTimer);
  _listenTimer = null;
}

export function _showListeningPill() {
  if (_commandRow)    _commandRow.style.display    = 'none';
  if (_listeningPill) {
    _listeningPill.style.display = 'flex';
    _listeningPill.classList.remove('processing');
    if (_listenLabel) _listenLabel.textContent = 'Listening\u2026';
    _startListenClock();
    _bindBars();
    _armProcessingWatchdog();
  }
}
/* THE SPINNER HAD NO OWNER.
   `strip-show-processing` is an explicit push from main; there was no matching
   explicit hide. The capsule came down only as a SIDE EFFECT of the
   `strip-user-message` bubble, which main queues conditionally and windowManager
   delivers on expand — three subsystems, in order, for a spinner to stop. Any
   gap (empty transcript, a stream that errored before its terminal reveal, a
   window still loading) left "Processing…" up forever with no way out but
   restarting the app.
   Every one of those gaps is closed below, but this watchdog is the part that
   makes the class of bug non-fatal: whatever anyone forgets to wire up later,
   the capsule cannot outlive a request. It is a backstop, not the mechanism —
   if it ever fires, something upstream is broken and says so in the console. */
const PROCESSING_MAX_MS = 90_000;
let _processingWatchdog = null;
function _armProcessingWatchdog() {
  clearTimeout(_processingWatchdog);
  _processingWatchdog = setTimeout(() => {
    if (!_listeningPill || _listeningPill.style.display === 'none') return;
    console.warn('[mic] processing capsule outlived its request — clearing. Something upstream never signalled the end of the stream.');
    _hideListeningPill();
  }, PROCESSING_MAX_MS);
}

export function _showProcessingPill() {
  if (_listeningPill) {
    _listeningPill.classList.add('processing');
    _stopListenClock();
    if (_listenLabel) _listenLabel.textContent = 'Processing\u2026';
    _unbindBars();
    _armProcessingWatchdog();
  }
}
export function _hideListeningPill() {
  clearTimeout(_processingWatchdog);
  _processingWatchdog = null;
  if (_commandRow)    _commandRow.style.display    = '';
  if (_listeningPill) {
    _listeningPill.style.display = 'none';
    _stopListenClock();
    _unbindBars();
    _listeningPill.classList.remove('processing', 'dictation', 'done');
  }
}


/* ── Dictation relay: the ONE surface that says the mic is live ─────────────
   With the strip expanded, a dictation records in the (hidden) pill layer of
   this same document and used to show NOTHING here — mic live, no indicator,
   and the result pastes into another app. Same capsule as command relay, in a
   dictation variant: the label says WHERE the text will land ("Dictating →
   Safari"), the confirm button drops command's blue for the neutral
   dictation identity, and the paste gets a visible confirmation beat —
   without it, finishing a dictation looks like nothing happened (the text
   landed in another window). The pill calls these hooks directly
   (floating-btn's _dictStripRelay — one document, no IPC); only the paste
   confirmation arrives from main ('strip-dict-done', after the real paste).
   ✓/× need no new wiring: their existing non-cmdRecording fallbacks already
   route to the pill recording (pillStop/pillCancel). */
const APP_NAME_MAX = 16;
function _shortApp(app) {
  const name = String(app || '').trim().replace(/\s+/g, ' ');
  if (!name) return '';
  return name.length > APP_NAME_MAX ? name.slice(0, APP_NAME_MAX - 1).trimEnd() + '\u2026' : name;
}

let _dictRelayShowing = false;
let _dictDoneTimer = null;
window._qmStripDict = {
  listening(app) {
    _dictRelayShowing = true;
    if (_dictDoneTimer) { clearTimeout(_dictDoneTimer); _dictDoneTimer = null; }
    _showListeningPill();
    if (_listeningPill) { _listeningPill.classList.add('dictation'); _listeningPill.classList.remove('done'); }
    if (_listenLabel) _listenLabel.textContent = app ? `Dictating \u2192 ${_shortApp(app)}` : 'Dictating…';
  },
  processing() {
    if (!_dictRelayShowing) return;
    _showProcessingPill();
    if (_listenLabel) _listenLabel.textContent = 'Transcribing…';
  },
  retarget(app) {
    if (!_dictRelayShowing || !_listeningPill) return;
    if (_listeningPill.classList.contains('processing') || _listeningPill.classList.contains('done')) return;
    if (_listenLabel && app) _listenLabel.textContent = `Dictating \u2192 ${_shortApp(app)}`;
  },
  pasted(app) {
    if (!_dictRelayShowing) return;
    if (_listeningPill) {
      _listeningPill.classList.remove('processing');
      _listeningPill.classList.add('done');
    }
    if (_listenLabel) _listenLabel.textContent = app ? `Pasted \u2192 ${_shortApp(app)}` : 'Pasted';
    if (_dictDoneTimer) clearTimeout(_dictDoneTimer);
    _dictDoneTimer = setTimeout(() => {
      _dictDoneTimer = null;
      _dictRelayShowing = false;
      _hideListeningPill();
    }, 1500);
  },
  hide() {
    _dictRelayShowing = false;
    if (_dictDoneTimer) { clearTimeout(_dictDoneTimer); _dictDoneTimer = null; }
    _hideListeningPill();
  },
};
try {
  window.stripAPI.onDictDone((d) => {
    if (!_dictRelayShowing) return;
    if (d && d.pasted) window._qmStripDict.pasted(d.app || '');
    else window._qmStripDict.hide();
  });
} catch {}

let _overlayMicActive = false;
let _meetingRecording = false;
try {
  window.stripAPI.onOverlayMicActive(() => { _overlayMicActive = true;  micBtn.disabled = true;  micBtn.style.opacity = '0.35'; micBtn.style.pointerEvents = 'none'; });
  window.stripAPI.onOverlayMicIdle(()   => { _overlayMicActive = false; micBtn.disabled = false; micBtn.style.opacity = '';     micBtn.style.pointerEvents = '';     });
} catch {}

try {
  window.stripAPI.onMeetingRecordingChanged((data) => {
    _meetingRecording = data.recording;
    micBtn.disabled       = data.recording;
    micBtn.style.opacity  = data.recording ? '0.35' : '';
    micBtn.style.pointerEvents = data.recording ? 'none' : '';
  });
} catch {}

function toggleCmdMic(autoSubmit) {
  if (cmdStarting) { cmdStopPending = true; return; }
  if (cmdRecording) { stopCmdMic(); return; }
  if (cmdTranscribing) return;
  cmdAutoSubmit = autoSubmit;
  startCmdMic();
}

micBtn.addEventListener('click', () => {
  if (_overlayMicActive || _meetingRecording) return;
  toggleCmdMic(false);
});

try {
  window.stripAPI.onCmdMicStart(() => {
    if (_overlayMicActive || _meetingRecording) return;
    toggleCmdMic(true);
  });
} catch {}

try { window.stripAPI.onCmdListening(() => { _showListeningPill(); }); } catch {}
try { window.stripAPI.onHideListening(() => { _hideListeningPill(); }); } catch {}
try { window.stripAPI.onShowProcessing(() => { _showProcessingPill(); }); } catch {}
try { window.stripAPI.onCmdMicStop(() => { stopCmdMic(); }); } catch {}
try { window.stripAPI.onCmdMicCancel(() => { cancelCmdMic(); }); } catch {}

document.getElementById('listenCancelBtn')?.addEventListener('click', () => {
  if (cmdRecording) stopCmdMic();
  else { try { window.stripAPI.pillStop(); } catch {} _showProcessingPill(); }
});
document.getElementById('listenStopBtn')?.addEventListener('click', () => {
  if (cmdRecording) cancelCmdMic();
  else { try { window.stripAPI.pillCancel(); } catch {} _hideListeningPill(); }
});

async function startCmdMic() {
  if (cmdRecording || cmdStarting) return;
  cmdStarting = true;
  cmdStopPending = false;
  clearFadeTimer();
  try {
    const stream = await acquireMic({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      channelCount: 1,
      sampleRate: { ideal: 16000 },
    });
    cmdStarting = false;
    if (cmdStopPending) {
      cmdStopPending = false;
      stream.getTracks().forEach(t => t.stop());
      return;
    }
    const track = stream.getAudioTracks()[0];
    if (track) console.log('[mic] audio constraints applied:', JSON.stringify(track.getSettings()));
    const mt = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
      : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
    const rec = new MediaRecorder(stream, { mimeType: mt, audioBitsPerSecond: 128000 });
    const chunks = [];
    cmdRec = rec; cmdSpoken = false; cmdConsecAbove = 0;
    rec.ondataavailable = e => { if (e.data?.size > 0) chunks.push(e.data); };
    rec.onstop = async () => {
      clearCmdVAD();
      stream.getTracks().forEach(t => t.stop());
      micBtn.classList.remove('active'); cmdRecording = false;
      try { window.stripAPI.stripMicStopped(); } catch {}
      try { window.stripAPI.resumeMedia(); } catch {}
      const wasCancelled = cmdCancelled;
      cmdCancelled = false;
      if (wasCancelled || !chunks.length || !cmdSpoken) { _hideListeningPill(); return; }
      const autoSubmit = cmdAutoSubmit;
      cmdAutoSubmit = false;
      cmdTranscribing = true;
      _showProcessingPill();
      try {
        const blob = new Blob(chunks, { type: mt });
        const ab = await blob.arrayBuffer();
        const contextApps = typeof window._qm_getContextApps === 'function' ? window._qm_getContextApps() : [];
        const appNames = contextApps.map(a => a.displayName || a.name).join(', ');
        const data = await window.stripAPI.transcribeAudio(ab, mt, {
          whisperPrompt: appNames,
        });
        const text = capitalizeFirst(cleanDisfluencies(applyVoiceEdits(data?.transcript?.trim() || '')));
        _hideListeningPill();
        if (text) {
          if (autoSubmit) {
            runCommand(text);
          } else {
            cmdInput.textContent = text;
            cmdInput.focus();
            _updateSendBtn();
          }
        }
      } catch {
        _hideListeningPill();
      } finally {
        cmdTranscribing = false;
      }
    };
    rec.start(250); cmdRecording = true; micBtn.classList.add('active');
    try { window.stripAPI.stripMicStarted(); } catch {}
    _showListeningPill();
    _snd('command', 'start');
    await new Promise(r => setTimeout(r, 250));
    if (cmdRec !== rec || rec.state === 'inactive' || rec._stopAsked) return;
    setupCmdVAD(stream);
  } catch (err) {
    cmdStarting = false;
    cmdStopPending = false;
    const missing = err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError' || err?.name === 'OverconstrainedError';
    if (!missing) { try { window.stripAPI.micPermissionDenied(); } catch {} }
  }
}

function stopCmdMic() {
  const rec = cmdRec;
  if (!cmdRecording || !rec || rec._stopAsked) return;
  rec._stopAsked = Date.now();
  _snd('command', 'done');
  _showProcessingPill();
  setTimeout(() => { if (rec.state !== 'inactive') rec.stop(); }, 300);
}

function cancelCmdMic() {
  if (cmdStarting) { cmdStopPending = true; return; }
  const rec = cmdRec;
  if (!cmdRecording || !rec) return;
  cmdCancelled = true;
  cmdAutoSubmit = false;
  if (!rec._stopAsked) _snd('command', 'done');
  rec._stopAsked = rec._stopAsked || Date.now();
  if (rec.state !== 'inactive') rec.stop();
}

const _bars = document.querySelectorAll('.listen-bars span');

function _bindBars() {
  try {
    const W = window.QMWave;
    if (W) W.bind(_bars, W.STRIP);
  } catch {}
}

function _unbindBars() {
  try {
    const W = window.QMWave;
    if (W) W.unbind(_bars);
  } catch {}
}

let cmdVadAnalyser = null;
function setupCmdVAD(stream) {
  try {
    cmdVadCtx = new (window.AudioContext || window.webkitAudioContext)();
    const ctx = cmdVadCtx;
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048; src.connect(analyser);
    cmdVadAnalyser = analyser;
    const freqData = new Uint8Array(analyser.frequencyBinCount);
    const binHz = ctx.sampleRate / analyser.fftSize;
    const speechLo = Math.floor(300 / binHz);
    const speechHi = Math.floor(3000 / binHz);
    const SPEECH_MIN_ENERGY = 400;
    const SPEECH_RATIO_THR  = 0.28;
    const MIN_FRAMES = 3;
    cmdVadInt = setInterval(() => {
      analyser.getByteFrequencyData(freqData);
      let speechE = 0, totalE = 0;
      for (let i = 0; i < freqData.length; i++) {
        totalE += freqData[i];
        if (i >= speechLo && i <= speechHi) speechE += freqData[i];
      }
      const level = Math.min(totalE / (freqData.length * 50), 1);
      try { window.stripAPI.stripAudioLevel(level); } catch {}
      const ratio = totalE > 0 ? speechE / totalE : 0;
      if (speechE > SPEECH_MIN_ENERGY && ratio > SPEECH_RATIO_THR) {
        cmdConsecAbove++;
        if (!cmdSpoken && cmdConsecAbove >= MIN_FRAMES) cmdSpoken = true;
      } else {
        cmdConsecAbove = 0;
      }
    }, 80);
    try { window.QMWave && window.QMWave.drive(analyser); } catch {}
  } catch {}
}

function clearCmdVAD() {
  if (cmdVadInt) { clearInterval(cmdVadInt); cmdVadInt = null; }
  try { window.QMWave && window.QMWave.release(cmdVadAnalyser); } catch {}
  cmdVadAnalyser = null;
  if (cmdVadCtx) { try { cmdVadCtx.close(); } catch {} cmdVadCtx = null; }
}
