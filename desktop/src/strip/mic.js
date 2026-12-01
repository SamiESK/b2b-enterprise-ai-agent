/* ══ MIC BUTTON ══ */
import { CFG, cleanDisfluencies, applyVoiceEdits, capitalizeFirst } from './state.js';
import { micBtn, cmdInput, sendBtn } from './elements.js';
import { clearFadeTimer } from './fade.js';
import { runCommand } from './run-command.js';
import { acquireMic } from '../shared/mic.js';

let cmdRec = null, cmdRecording = false, cmdCancelled = false, cmdAutoSubmit = false;
let cmdVadInt = null, cmdSpoken = false, cmdConsecAbove = 0;
// A MASHED BUTTON. Between a click and a live recorder the mic takes a moment
// to open; between the stop and the text, the recording is transcribed. A click
// in either gap used to start a SECOND recording: two at once (the first never
// stopped, so the mic stayed on), or a new one whose capsule the old
// transcription then took down mid-recording. Now a click while the mic opens
// is a stop (the recording is dropped the moment it opens), and a click while
// the last one is still being read waits for it. The transcription is timed out
// in main (ipc/pill.js), so the wait cannot strand the button.
let cmdStarting = false, cmdStopPending = false, cmdTranscribing = false;
// VAD AudioContext — kept closable so it's torn down on stop. A never-closed
// AudioContext with a MediaStreamSource keeps the OS mic device (and the macOS
// mic indicator) open for the whole process even after the tracks are stopped.
let cmdVadCtx = null;

function _updateSendBtn() {
  if (!sendBtn) return;
  const hasText = !!cmdInput.textContent.trim();
  sendBtn.classList.toggle('has-text', hasText);
}

// THE APP'S VOICE — lib/uiSound.js, loaded as a classic script by
// mini-strip.html before this bundle, so it is on `window` by the time any of
// this runs. The strip's mic button is COMMAND mode (it feeds `cmdRec`), so it
// speaks C4→C5 while the pill's dictation speaks A3→E4 — the two are no longer
// the same sound, which is what `Activate.m4a` made them.
const _snd = (mode, dir) => { try { window.QMSound && window.QMSound.play(mode, dir); } catch {} };

const _listeningPill = document.getElementById('listeningPill');
const _commandRow    = document.querySelector('.command-row');

const _listenLabel = document.querySelector('#listeningPill .listen-label');
const _listenTime  = document.getElementById('listenTime');

// Elapsed-time readout for the listening pill. The bars are analyser-driven,
// so they answer "can it hear me?" — but in a quiet room they sit still and
// the pill starts to look frozen. A ticking clock is the one signal that keeps
// moving regardless, and it is what tells you a recording you forgot about is
// still running.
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
    _armProcessingWatchdog();   // a recording that never reports back strands too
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
const PROCESSING_MAX_MS = 90_000;   // longer than any real command round-trip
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
    // Hand the bars back so the CSS `.processing` animation can take them.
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
    // 'dictation'/'done' too — a command-path hide must not leave the
    // dictation variant's chrome behind for the next command recording.
    _listeningPill.classList.remove('processing', 'dictation', 'done');
  }
}

/* The live caption is GONE — by request. Interim transcripts used to
   replace the "Listening…" label with the words as they were spoken while a
   command relay recording streamed. The whole chain is removed, not just the
   paint: deepgramStream no longer asks Deepgram for interims at all, so this
   costs nothing to keep gone. The listening pill's label is a STATUS again —
   "Listening…", then "Processing…" — on every path. */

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
/* SHORT. The label's job is WHERE the text lands, and the capsule it lives in
   also holds a live dot, four analyser bars and a running clock — there is room
   for a destination, not a sentence.
   "Dictating into X…" was the long way round, and X is `displayName`, which for
   a browser carries the TAB TITLE: "Dictating into Google Chrome — Software
   Engineer, Codex — User Activation @ OpenAI…" is a real value this produced.
   The arrow says "into" in one character, and the name is capped here as well as
   ellipsised in CSS — the cap keeps the string honest for anything that reads it,
   the CSS is what guarantees it can never overflow whatever the cap is set to. */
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
    // textContent, never markup — the app name is outside text.
    if (_listenLabel) _listenLabel.textContent = app ? `Dictating \u2192 ${_shortApp(app)}` : 'Dictating…';
  },
  processing() {
    if (!_dictRelayShowing) return;
    _showProcessingPill();
    if (_listenLabel) _listenLabel.textContent = 'Transcribing…';
  },
  // The dictation TARGET follows the user's focus, live: start dictating into
  // Safari, switch to Notepad mid-sentence, and the label updates — because
  // the paste lands in whichever app is focused when the transcript arrives,
  // so a frozen "Dictating → Safari" would be a lie the moment you
  // switch. Driven by floating-btn's onAppContext feed (the same one that
  // updates the pill's app icon). Listening-state only: once transcription
  // starts the target question is settled.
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
// Main confirms (or abandons) the paste after the dictation transcript lands.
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

// One press, one meaning, whatever the mic is doing (see cmdStarting above).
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

// Hotkey pressed while strip is already visible — record and auto-submit
try {
  window.stripAPI.onCmdMicStart(() => {
    if (_overlayMicActive || _meetingRecording) return;
    toggleCmdMic(true);
  });
} catch {}

// Strip-relay mode: pill records hidden, strip manages the listening/processing UI
try { window.stripAPI.onCmdListening(() => { _showListeningPill(); }); } catch {}
try { window.stripAPI.onHideListening(() => { _hideListeningPill(); }); } catch {}
try { window.stripAPI.onShowProcessing(() => { _showProcessingPill(); }); } catch {}
// Pill stop/cancel buttons controlling the strip mic in relay mode
try { window.stripAPI.onCmdMicStop(() => { stopCmdMic(); }); } catch {}
try { window.stripAPI.onCmdMicCancel(() => { cancelCmdMic(); }); } catch {}

// Left (blue ✓): confirm — stop recording and process/transcribe
document.getElementById('listenCancelBtn')?.addEventListener('click', () => {
  if (cmdRecording) stopCmdMic();
  else { try { window.stripAPI.pillStop(); } catch {} _showProcessingPill(); }
});
// Right (grey X): cancel — discard recording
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
      // Pressed again while the mic was opening: taken back before a word
      // could be said. No recorder, no capsule, no sound.
      cmdStopPending = false;
      stream.getTracks().forEach(t => t.stop());
      return;
    }
    const track = stream.getAudioTracks()[0];
    if (track) console.log('[mic] audio constraints applied:', JSON.stringify(track.getSettings()));
    const mt = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus'
      : MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm'
      : MediaRecorder.isTypeSupported('audio/mp4') ? 'audio/mp4' : '';
    // THIS recording's recorder, stream and chunks: everything below that runs
    // later reads these, never whichever recording the globals name by then.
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
    // Pre-roll: buffer 250 ms before proceeding so the first syllable is never clipped.
    await new Promise(r => setTimeout(r, 250));
    // Stopped during the pre-roll (a quick second press): a VAD set up now
    // would open its audio context on a finished recording, and nothing would
    // ever close it.
    if (cmdRec !== rec || rec.state === 'inactive' || rec._stopAsked) return;
    setupCmdVAD(stream);
  } catch (err) {
    cmdStarting = false;
    cmdStopPending = false;
    // Permission denied/revoked → tell main so the user gets the explainer
    // instead of a button that silently does nothing. A MISSING device
    // (NotFoundError — e.g. a Mac mini with nothing plugged in) is not a
    // permission problem, so the explainer stays quiet for it.
    const missing = err?.name === 'NotFoundError' || err?.name === 'DevicesNotFoundError' || err?.name === 'OverconstrainedError';
    if (!missing) { try { window.stripAPI.micPermissionDenied(); } catch {} }
  }
}

function stopCmdMic() {
  const rec = cmdRec;
  // One stop per recording: a second press while this one flushes would play
  // the sound again and arm a second timer.
  if (!cmdRecording || !rec || rec._stopAsked) return;
  rec._stopAsked = Date.now();
  _snd('command', 'done');
  // Show processing feedback immediately so the user knows recording stopped
  _showProcessingPill();
  // Delay the actual stop by 300 ms so the OS/browser audio pipeline
  // flushes the last syllables into the MediaRecorder buffer first. THIS
  // recorder: the timer used to stop whichever one `cmdRec` named when it
  // fired, which after a mashed button was the next recording.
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

/* ── THE LISTENING CAPSULE'S WAVEFORM ──────────────────────────────────────
   Bound to `lib/waveform.js`, the app's one live-audio look — the same loop,
   envelope, wobble and gain the pill's eleven bars use.

   IT USED TO BE ITS OWN THING: four FREQUENCY BANDS scaled independently, so
   the row read as a tiny spectrum analyser while the pill's read as one shape
   breathing. Same microphone, two characters. And the dictation relay had no
   driver at all — it ran the CSS keyframes whether or not anyone was speaking,
   which is a waveform that lies.

   Binding here (rather than in the command path) covers BOTH: the capsule is
   shown by `_showListeningPill` on the command path and by the dictation relay
   alike, and the driver is whoever owns the mic — this file for a command, the
   pill layer of this same document for a dictation. */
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
    // The waveform reads the SAME analyser — one microphone, one loop. The
    // buffer it needs is time-domain and sized from `fftSize`, so it does not
    // care that this one is configured for the VAD's frequency work.
    try { window.QMWave && window.QMWave.drive(analyser); } catch {}
  } catch {}
}

function clearCmdVAD() {
  if (cmdVadInt) { clearInterval(cmdVadInt); cmdVadInt = null; }
  // `release` is a no-op unless we are still the driver — a stale teardown must
  // not silence a row the pill's dictation is already driving.
  try { window.QMWave && window.QMWave.release(cmdVadAnalyser); } catch {}
  cmdVadAnalyser = null;
  // Close the VAD context so the OS releases the mic device (not just the tracks).
  if (cmdVadCtx) { try { cmdVadCtx.close(); } catch {} cmdVadCtx = null; }
}
