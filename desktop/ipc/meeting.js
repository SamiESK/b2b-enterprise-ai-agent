'use strict';

/**
 * meeting.js — IPC handlers for meeting capture.
 *
 * Manages the MeetingRecorder lifecycle, legal disclosure state,
 * and coordinates audio capture from the renderer.
 */

const { ipcMain } = require('electron');
const state = require('../lib/appState');
const { checkSupport, captureSystemAudio, detectMeetingApp, warmupSystemSource, MEETING_CAPTURE_ENABLED } = require('../lib/meetingCapture');
const { MeetingRecorder } = require('../lib/meetingStream');
const { getMicMeetingApp, detectActiveMeeting } = require('../lib/micUsage');
// Speaker observations (ADR 0012): the log the recorder votes over, and the
// poller that fills it from the meeting app's own window while we record.
const { createObservationLog } = require('../lib/speakerObservations');
const { createDiscovery } = require('../lib/speakerDiscovery');
const { createVoiceProfiles } = require('../lib/voiceProfiles');
const { isReservedName } = require('../lib/speakerObservations');
// The people this machine has heard, by voice (ADR 0016). One store for the
// app: the recorder reads and teaches it; Settings lists and deletes from it;
// "Wipe all data" empties it. Created in register(), when userData is known.
let _voiceProfiles = null;
function voiceProfiles() { return _voiceProfiles; }
// Voiceprints by final speaker for the meetings recorded THIS session, keyed by
// the server's meeting id once known — in memory only, so a correction made in
// the meeting view can teach the profiles (ipc 'meeting:fix-speaker').
const _sessionVoiceprints = new Map();
let _lastVoiceprints = null;

/** How loud each side of the meeting is (lib/meetingLevels.js, ~12/s per
 *  side) → the pill's waveform. Only the pill's window listens, so only it
 *  gets them; a recording never waits on this. */
function _sendMeetingLevel(ch, v, seq) {
  // `seq`: an envelope batch's levels every 40 ms, for the pill to replay.
  const d = seq ? { ch, v, seq, ms: 40 } : { ch, v };
  try { state.sendToWindow(state.miniStripWindow, 'meeting:level', d); } catch { /* the pill is optional */ }
}

/**
 * THE CALL'S AUDIO WENT TO ZEROS AND STAYED THERE. A 47-minute meeting's far
 * end stopped at 13 minutes: the system-audio chunks kept arriving, every one
 * digital silence, while the mic (hearing the other person through the
 * speakers) kept going, so the rest of the meeting became "Me". The renderer
 * re-acquires a track that ENDS (src/shared/pcmCapture.js); this is the
 * backstop for one that goes silent without ending. Nothing but zeros from the
 * system for 30 s while the mic is live → ask the capturing window to
 * re-acquire system audio. Backs off (30 s, 2 min, 5 min) so a meeting where
 * only the user is talking costs a restart now and then, never a stream of them.
 */
const DEAD_SYSTEM_MS = 30000;
const DEAD_SYSTEM_BACKOFF_MS = [30000, 120000, 300000];
let _sysZeroSince = 0, _micLiveAt = 0, _sysRestartAt = 0, _sysRestarts = 0;
function _isDigitalSilence(chunk) {
  try {
    const u8 = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let i = 0; i < u8.length; i++) if (u8[i] !== 0) return false;
    return u8.length > 0;
  } catch { return false; }
}
function _resetDeadSystemWatch() { _sysZeroSince = 0; _micLiveAt = 0; _sysRestartAt = 0; _sysRestarts = 0; }
function _watchDeadSystemAudio(kind, chunk, now = Date.now()) {
  const silent = _isDigitalSilence(chunk);
  if (kind === 'mic') { if (!silent) _micLiveAt = now; return; }
  if (!silent) { _sysZeroSince = 0; return; }
  if (!_sysZeroSince) _sysZeroSince = now;
  const backoff = DEAD_SYSTEM_BACKOFF_MS[Math.min(_sysRestarts, DEAD_SYSTEM_BACKOFF_MS.length - 1)];
  if (now - _sysZeroSince < DEAD_SYSTEM_MS || now - _micLiveAt > DEAD_SYSTEM_MS || now - _sysRestartAt < backoff) return;
  _sysRestartAt = now; _sysRestarts++;
  console.warn(`[meeting] system audio has been digital silence for ${Math.round((now - _sysZeroSince) / 1000)}s while the mic is live — asking the renderer to re-acquire it (#${_sysRestarts})`);
  const wc = _captureOwner;
  if (wc && !wc.isDestroyed()) { try { wc.send('meeting:restart-system-audio', { why: 'digital-silence' }); } catch { /* window going away */ } }
}

/** Stop the recorder and keep what only the recorder object holds. */
async function _stopRecorder() {
  const r = _recorder;
  // ── THE MEETING STOPS OWNING THE MIC HERE, NOT WHEN THE FLUSH FINISHES ──
  // Both recorders clear their own `_recording` synchronously at the top of
  // stop(); everything after that is finalizing — draining Deepgram, diarizing,
  // auditing — and it can take seconds. `state.meetingRecording` used to stay
  // true for all of it, and lib/shortcuts.js refuses every dictation and
  // command hotkey while that flag is set. So each stop path announced
  // "Processing…" on every surface and then told anyone who pressed the hotkey
  // "Meeting is using the mic", for as long as the engine took.
  //
  // Every stop path goes through here — manual, app-closed, screen-locked,
  // logout — so releasing it here covers all of them at once. The later
  // `state.meetingRecording = false` assignments in those paths are now
  // no-ops, and are left where they are: they cost nothing and they keep each
  // path readable on its own.
  state.meetingRecording = false;
  const t0 = Date.now();
  const result = await r.stop();
  if (_proc) _proc.recorderMs = Date.now() - t0;
  _lastVoiceprints = (r && r.lastVoiceprints && Object.keys(r.lastVoiceprints).length) ? r.lastVoiceprints : null;
  try { _lastReplayClock = r && typeof r.replayClock === 'function' ? r.replayClock() : null; } catch { _lastReplayClock = null; }
  return result;
}
const { createSpeakerPoller } = require('../lib/speakerPoller');
const { eyesLine, lookForMeeting } = require('../lib/meetingEyes');
const { createMeetingDiagnostics, pruneDiagnostics, exportBundle, labelHistogram, permissionSnapshot, OBS_FILE, SEGMENTS_FILE, UI_DUMP_FILE, RESOURCES_FILE, CLOCK_FILE } = require('../lib/meetingDiagnostics');
const { createResourceMonitor } = require('../lib/resourceMonitor');
const { describeProcessing } = require('../lib/processingReceipt');

let _recorder = null;
// Per-meeting diagnostic bundle (lib/meetingDiagnostics.js): opened at Record,
// finalized after every stop path. A bad transcript is otherwise unexplainable
// once quickmind.log rolls over.
let _diag = null;
let _lastObsArtifact = null;   // the poller's NDJSON for the meeting just stopped
let _lastUiDump = null;        // the poller's snapshot of a meeting window that named nobody
// What a meeting cost, for its bundle: the machine's memory and the helpers'
// (resourceMonitor.js) from Record to the saved notes, and the processing
// clock — when End was pressed and how long each step after it took. Every
// stop path passes through _trackProcessing, _stopSpeakerPoller,
// _stopRecorder, _summarizeWithRetry and _finishDiagnostics, so those five
// keep it, and no stop path can be missed.
let _resources = null;
let _proc = null;              // { startedAtMs, pollerMs, recorderMs, summaryMs } from End to finish
let _lastReplayClock = null;   // the recorder's clock anchors, for clock.json
let _speakerPoller = null;   // the current recording's speaker poller, if a driver exists for its app
let _stopping = false;   // guards against double Stop clicks while the engine finalizes
// This meeting has no far-end channel — Screen & System Audio Recording is not
// granted, or the capture failed anyway. Set at Record (the pre-flight) or by
// the engine mid-meeting (_onDegraded); every surface is told ONCE per meeting.
let _micOnlyTold = false;
// The webContents that called `meeting:start` — the one window actually holding
// the mic. See `_sendCaptureMode`.
let _captureOwner = null;
let _appWatcherInt = null;
let _summarizeFn = null; // set in register() — used by watcher for auto-stop summarization
let _resummarizeFn = null; // set in register() — heals meetings saved with an empty summary
let _getMeetingsFn = null; // set in register() — lists meetings for the healing sweep

// ── Meeting durability ────────────────────────────────────────────────────────
// The transcript is captured on-device but only PERSISTED by the server's
// /summarize call. A single transient failure there (a 502 while the API was
// mid-deploy) used to throw away the entire meeting. Now: summarize is retried with
// backoff, and if it still fails the full result is saved to disk and retried
// automatically until it lands — a recorded meeting must never be lost.
function _pendingDir() {
  const path = require('path');
  const dir = path.join(require('electron').app.getPath('userData'), 'pending-meetings');
  try { require('fs').mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

function _savePendingMeeting(result) {
  try {
    // The live notes are the meeting's detailed record — persist them with the
    // pending payload so recovery keeps them too.
    if (result && !result.liveNotes && _liveNotes) result.liveNotes = _liveNotes;
    const path = require('path');
    const file = path.join(_pendingDir(), `meeting-${Date.now()}.json`);
    require('fs').writeFileSync(file, JSON.stringify(result));
    console.log(`[meeting] summarize failed — transcript saved for auto-retry: ${file}`);
    try { require('../lib/analytics').track('meeting_pending_saved', { segments: result.segments?.length || 0, duration_s: result.durationSeconds || 0 }); } catch {}
    return file;
  } catch (e) {
    console.error('[meeting] CRITICAL: could not save pending meeting:', e.message);
    return null;
  }
}

/** Summarize with in-line retries (5s, 20s) — rides out a deploy-window 502. */
// How many meeting write-ups are in flight, retry pauses included. Until one
// lands or is saved for the sweep, the transcript lives only in memory, so an
// update restart must wait for it (meetingBusy) — however long it takes.
let _summarizing = 0;
let _starting = 0;
async function _summarizeWithRetry(result) {
  // The notes' share of the processing time (_finishDiagnostics).
  const t0 = Date.now(), proc = _proc;
  try { return await _summarizeCounted(result); } finally { if (proc) proc.summaryMs = Date.now() - t0; }
}
async function _summarizeCounted(result) {
  _summarizing++;
  try { return await _summarizeWithRetryInner(result); } finally { _summarizing--; }
}
async function _summarizeWithRetryInner(result) {
  // Ship the final live-notes state with the save — the server persists it as
  // the meeting's detailed notes (the summary alone was a postcard of an hour
  // of work; the live notes ARE the record and were being thrown away).
  if (result && !result.liveNotes && _liveNotes) result.liveNotes = _liveNotes;
  let lastErr;
  for (const delay of [0, 5000, 20000]) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    try {
      const out = await _summarizeFn(result);
      // Server saved the transcript but its notes LLM failed (model outage,
      // provider credits): the meeting row exists with an EMPTY summary. The
      // pending sweep heals it via /resummarize — say so instead of silently
      // presenting a note-less meeting as success.
      if (out && out.id && !((out.summary || '').trim())) {
        console.warn(`[meeting] transcript saved (${out.id}) but notes generation FAILED server-side — will auto-regenerate on the retry sweep`);
      }
      return out;
    }
    catch (e) { lastErr = e; console.warn(`[meeting] summarize attempt failed: ${e.message}`); }
  }
  throw lastErr;
}

/** Retry any disk-saved meetings (app start + every 5 min). Delete on success. */
let _pendingRetryBusy = false;
async function _retryPendingMeetings() {
  if (_pendingRetryBusy || !_summarizeFn) return;
  _pendingRetryBusy = true;
  try {
    const fs = require('fs'), path = require('path');
    const dir = _pendingDir();
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => path.join(dir, f));
    for (const file of files) {
      try {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        const summary = await _summarizeFn(data);
        fs.unlinkSync(file);
        console.log(`[meeting] recovered pending meeting → saved${summary?.id ? ` (${summary.id})` : ''}`);
        _broadcastMeeting('meeting:finished', { success: true, ...data, summary, recovered: true });
        try { require('../lib/analytics').track('meeting_pending_recovered', { segments: data.segments?.length || 0 }); } catch {}
      } catch (e) {
        console.warn(`[meeting] pending meeting retry failed (will try again later): ${e.message}`);
      }
    }
  } catch { /* dir unreadable — nothing to do */ }

  // Heal meetings that SAVED but with an empty summary (the server keeps the
  // transcript when its notes LLM fails — billing/model outage at stop time).
  // Ask it to regenerate notes from the stored transcript; idempotent, so a
  // meeting that already has notes costs nothing.
  try {
    if (_resummarizeFn && _getMeetingsFn) {
      const list = (await _getMeetingsFn())?.meetings || [];
      const cutoff = Date.now() - 7 * 24 * 3600 * 1000; // only recent meetings
      const broken = list.filter((m) =>
        !((m.summary || '').trim()) && new Date(m.started_at || m.created_at || 0).getTime() > cutoff
      ).slice(0, 5); // cap per sweep — the 5-min interval catches the rest
      for (const m of broken) {
        try {
          const fixed = await _resummarizeFn(m.id);
          if ((fixed?.summary || '').trim()) {
            console.log(`[meeting] regenerated notes for meeting ${m.id}`);
            try { require('../lib/analytics').track('meeting_notes_regenerated'); } catch {}
          }
        } catch (e) {
          console.warn(`[meeting] notes regen failed for ${m.id} (will try again later): ${e.message}`);
        }
      }
    }
  } catch { /* meetings list unavailable — try next sweep */ }
  _pendingRetryBusy = false;
}

// ── Live meeting notes (built WHILE recording) ────────────────────────────────
// Each finalized segment is broadcast to the live meeting page and buffered; on a
// cadence we send the buffered delta + the running notes to the server, which
// returns the grown notes. Best-effort: any failure just skips a tick — the final
// summary at stop is unaffected.
let _liveNotesFn = null;   // set in register() — apiClient.liveNotes
let _liveChatFn = null;    // set in register() — apiClient.chatViaAPI (live meeting chat)
let _liveNotes = null;     // running structured notes for the current meeting
let _liveBuffer = [];      // transcript lines accumulated since the last tick
let _liveTranscriptAll = []; // FULL transcript so far (for the live chat sidebar)
let _liveTimer = null;     // cadence interval handle
let _liveInFlight = false; // one live-notes request at a time
// Cadence for the live-notes refresh. 90s (was 30s) cuts the number of LLM ticks
// per meeting to a third. Each tick re-emits the full notes (so the model can
// consolidate/rewrite older bullets), which is the expensive part — fewer ticks is
// the main cost lever now that the notes model is flash-lite. 90s is still
// responsive enough for a live panel. Override via env if needed.
const _LIVE_INTERVAL_MS = Math.max(10000, parseInt(process.env.MEETING_LIVE_NOTES_INTERVAL_MS || '', 10) || 90000);
const _LIVE_BUFFER_MAX = 16000; // cap buffered chars so a stalled tick can't grow unbounded
const _LIVE_TRANSCRIPT_MAX = 400; // cap retained lines for chat context

// The wall instant the last transcript line arrived, either side — the silence
// witness for the meeting-end watch below.
let _lastSegmentAt = 0;

function _onLiveSegment(seg) {
  if (!seg || !seg.text) return;
  _lastSegmentAt = Date.now();
  _broadcastMeeting('meeting:live-segment', { segment: seg });
  const line = `${seg.speaker || 'Speaker'}: ${seg.text}`;
  _liveBuffer.push(line);
  while (_liveBuffer.length > 1 && _liveBuffer.join('\n').length > _LIVE_BUFFER_MAX) _liveBuffer.shift();
  _liveTranscriptAll.push(line);
  if (_liveTranscriptAll.length > _LIVE_TRANSCRIPT_MAX) _liveTranscriptAll.shift();
}

// Live diarization result for the far-end lines already on screen: `labels`
// ({ startKey: "Speaker N" }) relabels a line, `splits` ({ startKey: [pieces] })
// replaces a line that spans a speaker change with one piece per speaker. The
// recording view then shows real speakers as the meeting runs, not "others".
// `removes` ([startKey]) takes back "Me" lines the echo gate found were the
// far end heard through the speakers (localMeetingStream `_onEchoLock`).
// Purely a display refresh — the stored segments stay "others" until the
// authoritative pass at stop, so nothing here feeds the notes buffer.
function _onLiveRelabel(payload) {
  if (!payload || (!payload.labels && !payload.splits && !payload.removes)) return;
  _broadcastMeeting('meeting:live-relabel', payload);
}

function _startLiveNotes() {
  _liveNotes = null;
  _liveBuffer = [];
  _liveTranscriptAll = [];
  _liveInFlight = false;
  if (_liveTimer) clearInterval(_liveTimer);
  _liveTimer = null;
  if (!_liveNotesFn) return; // no server fn → live transcript only, no AI notes
  _liveTimer = setInterval(() => { _tickLiveNotes().catch(() => {}); }, _LIVE_INTERVAL_MS);
}

async function _tickLiveNotes() {
  if (_liveInFlight || !_liveNotesFn || !_liveBuffer.length) return;
  const delta = _liveBuffer.join('\n');
  _liveBuffer = [];
  _liveInFlight = true;
  _broadcastMeeting('meeting:live-notes', { refining: true }); // show the "Refining" pill
  try {
    const res = await _liveNotesFn({ notes: _liveNotes, transcriptDelta: delta });
    if (res && res.notes) {
      _liveNotes = res.notes;
      _broadcastMeeting('meeting:live-notes', { notes: _liveNotes, refining: false });
    } else {
      _broadcastMeeting('meeting:live-notes', { refining: false });
    }
  } catch (e) {
    console.warn('[meeting] live-notes tick failed (skipping):', e.message);
    _broadcastMeeting('meeting:live-notes', { refining: false });
  } finally {
    _liveInFlight = false;
  }
}

function _stopLiveNotes() {
  if (_liveTimer) { clearInterval(_liveTimer); _liveTimer = null; }
  _liveBuffer = [];
  _liveInFlight = false;
}

// Live meeting AI chat — routes through the FULL AI command pipeline
// (streamAICommand → /api/ai/command) so it behaves like the strip / overlay AI:
// semantic memory recall, integrations, meeting records. The in-progress meeting
// transcript is passed via `meetingTranscript` (RAG'd server-side). We omit
// screenContext/screenCapture on purpose — no screen context, as requested.
async function _handleLiveChat(question) {
  const q = String(question || '').trim().slice(0, 2000);
  if (!q) return { answer: '' };
  if (!_liveChatFn) return { answer: 'Live chat is unavailable right now.' };
  // Prepend the current running notes to the transcript so the model has both the
  // raw source and the synthesized state.
  const notes = _liveNotes ? `LIVE NOTES SO FAR:\n${JSON.stringify(_liveNotes)}\n\n` : '';
  const meetingTranscript = (notes + _liveTranscriptAll.join('\n')).slice(-16000) || undefined;
  // Stream to the live sidebar as we go: text chunks, generated files, image
  // grids — the same action events the overlay chat renders. Reminders/notes/web
  // search all happen inside the pipeline and surface as text or these events.
  const emit = (payload) => _broadcastMeeting('meeting:live-chat-event', payload);
  try {
    let answer = '';
    const stream = _liveChatFn({
      command: q,
      meetingTranscript,
      skipSave: true,   // don't persist these to the user's conversation history
    });
    for await (const event of stream) {
      if (!event) continue;
      if (event.type === 'chunk') { answer += (event.content || ''); emit({ type: 'chunk', text: event.content || '' }); }
      else if (event.type === 'file_ready') emit({ type: 'file', file: event.file });
      else if (event.type === 'images') emit({ type: 'images', images: event.images });
      else if (event.type === 'done') { /* keep draining post-done events (files/images arrive after) */ }
    }
    emit({ type: 'done' });
    return { answer: answer.trim() || "I don't have enough to answer that yet." };
  } catch (e) {
    console.warn('[meeting] live-chat failed:', e.message);
    emit({ type: 'done' });
    return { answer: 'Something went wrong answering that.' };
  }
}

// ── Proactive meeting detection (notify the user to record) ───────────────────
let _detectPollInt = null;
let _notifiedApp = null;          // meeting app we've already prompted about this session
let _dismissedUntil = {};         // per-app: after an explicit dismiss, suppress THAT app until this time

// ── Audio-flow watchdog (diagnose "meeting pauses when I send a chat") ────────
//
// ONLY MEANINGFUL WHEN THE RENDERER IS THE ONE FEEDING AUDIO. `_lastChunkAt` is
// stamped by the `meeting:mic-chunk` / `meeting:system-chunk` handlers and
// nothing else, so under captureMode 'none' — the mac-native engine, which
// self-captures and gets no chunks BY DESIGN — this fired on every healthy
// meeting, three seconds in, every time:
//
//   [meeting] ⚠ NO audio chunks for 3.0s — recording stalled
//
// A watchdog that cries on the correct case is worse than none: it cost real
// time chasing a stall that wasn't there, and it drowned out the actual fault
// (a mac-native helper that spawned and never spoke — see
// localMeetingStream._armSilenceWatch, which is the watchdog that path needs).
let _lastChunkAt = 0;
let _chunkWatchdog = null;
function _startChunkWatchdog(captureMode) {
  if (_chunkWatchdog) return;
  if (captureMode === 'none') {
    console.log('[meeting] chunk watchdog off — this engine captures its own audio');
    return;
  }
  _lastChunkAt = Date.now();
  let _warned = false;
  _chunkWatchdog = setInterval(() => {
    if (!_recorder?.isRecording) return;
    const gap = Date.now() - _lastChunkAt;
    if (gap > 2500 && !_warned) { _warned = true; console.warn(`[meeting] ⚠ NO audio chunks for ${(gap / 1000).toFixed(1)}s — recording stalled`); }
    else if (gap <= 2500 && _warned) { _warned = false; console.log('[meeting] audio chunks resumed'); }
  }, 1000);
}
function _stopChunkWatchdog() {
  if (_chunkWatchdog) { clearInterval(_chunkWatchdog); _chunkWatchdog = null; }
}

/**
 * Background poll (every ~6s): when a meeting newly appears and we're not already
 * recording, prompt the user (once per meeting) with a "Record Meeting" popup.
 * Reuses detectMeetingApp (Zoom / Teams / Meet / Slack). Gated on login only —
 * detection is always on; the old `meetingAutoDetect` toggle is gone and a
 * stale `false` left in the store from before is deliberately ignored.
 */
/**
 * SAY WHICH SIGNAL IS ALIVE — once, and only when there is something to say.
 *
 * "I got into a meeting and nothing happened" has four different causes and the
 * log distinguished none of them: the mic detector returned nothing, the title
 * detector returned nothing, both were blind because macOS never granted the
 * permission they need, or there genuinely was no call. The poller ran silently
 * every 3s through all four.
 *
 * Both macOS paths depend on things the app cannot verify up front — the
 * CoreAudio per-process API (macOS 14+) and Automation/System Events for window
 * titles — so this prints what each one can actually see the first time a poll
 * finds nothing, and again whenever the picture changes.
 */
let _lastDetectHealth = '';
function _reportDetectHealth(app) {
  let mic = null, micErr = '';
  try {
    if (process.platform === 'darwin') {
      const { getActiveMicApps, isInputInUse } = require('../lib/macMic');
      const list = getActiveMicApps();
      mic = list === null ? `unavailable (falling back to device-level: input ${isInputInUse() ? 'IN USE' : 'idle'})`
                          : `${list.length} process(es): ${list.join(', ') || 'none capturing'}`;
    } else if (process.platform === 'win32') {
      const { getActiveMicApps, micSource } = require('../lib/winMic');
      mic = ((getActiveMicApps() || []).join(', ') || 'none capturing') + ` (${micSource()})`;
    }
  } catch (e) { micErr = e.message; }
  // Window titles are the fallback detector, and on macOS an EMPTY title is the
  // signature of missing Automation permission rather than of a title-less app.
  const titles = ((state.recentApps || []).slice(0, 4)
    .map((a) => (a.displayName || a.name || '(no title)')).join(' | ')) || '(no apps tracked)';
  const sig = `${app || '-'}|${mic}|${micErr}|${titles}`;
  if (sig === _lastDetectHealth) return;
  _lastDetectHealth = sig;
  console.log(`[meeting] detect: match=${app || 'none'} · mic=${micErr ? 'ERROR ' + micErr : mic} · titles=${titles}`);
}

function _startMeetingDetectPoller(store) {
  if (_detectPollInt) return;
  _detectPollInt = setInterval(() => {
    try {
      if (!store.get('authUser')) return;            // only when signed in
      if (state.meetingRecording || _recorder?.isRecording) {
        _notifiedApp = detectActiveMeeting(state) || _notifiedApp; // suppress while recording
        return;
      }
      // THE MIC IS THE GATE (lib/micUsage.js detectActiveMeeting): a meeting
      // app capturing the mic, or a call-titled window while a browser holds
      // the mic. A title alone — a Meet tab in the lobby, a Zoom window left
      // open — used to prompt "record it?" on every poll; it no longer counts.
      const app = detectActiveMeeting(state);
      _reportDetectHealth(app);
      if (!app) { _notifiedApp = null; return; }     // meeting ended → allow re-prompt next time
      if (app === _notifiedApp) return;              // already prompted for this meeting
      if (_dismissedUntil[app] && Date.now() < _dismissedUntil[app]) return; // this app recently dismissed
      _notifiedApp = app;
      // THE PILL IS THE NOTIFIER. This used to open a standalone always-on-top
      // BrowserWindow (ipc/meetingToast.js), and its stated reason for existing
      // was z-order: "a DOM toast inside the overlay can't escape that window's
      // z-order and gets occluded". That reason was about the main overlay — it
      // does not apply to the PILL, which is itself an always-on-top overlay at
      // 'screen-saver' level and is re-asserted every ~3s by windowManager's
      // _forceWinOverlayVisible precisely so borderless-fullscreen apps (Zoom,
      // Teams) cannot bury it. The toast got exactly the same treatment.
      //
      // What moving it here BUYS: the queue (two prompts 200ms apart no longer
      // lose the first), the hover hold, dedupe by key, and real native glass on
      // both platforms — the separate window could never have the backdrop,
      // since backdrop.attach has one call site and it is the strip.
      //
      // expiresIn is deliberate: the actionable tier waits FOREVER by default,
      // which was fine for a window of its own and is not fine for a shared
      // surface — an ignored prompt would wedge every later notification behind
      // it in the queue. On expiry the app is NOT suppressed, so the next
      // meeting still prompts; only an explicit "Not now" starts the cooldown.
      try {
        const shown = require('./pill').notify({
          tier: 'actionable',
          // ONE sentence with the app bolded, not a title over a subtitle. A
          // stacked "AppName detected / Record this meeting?" is a notification
          // card; "Meeting detected in Zoom — record it?" is the pill asking.
          title: `Meeting detected in ${app} — record it?`,
          em: app,
          // One prompt per app: a re-detect replaces the card in place instead
          // of stacking identical prompts.
          key: `meeting-detect:${app}`,
          expiresIn: 30000,
          actions: [
            { id: 'record', label: 'Record', primary: true },
            { id: 'dismiss', label: 'Ignore' },
          ],
        }, (action) => {
          if (action === 'record') {
            // Same destination the toast's onRecord had — the overlay renderer
            // owns starting a capture.
            try { state.sendToWindow(state.mainWindow, 'meeting:toast-record'); } catch {}
          } else if (action === 'dismiss') {
            // EXPLICIT dismiss only. This is the distinction the old toast drew
            // with its `cooldown` payload, and it matters: suppressing on a
            // timeout would silently stop prompting for two minutes because the
            // user was mid-sentence.
            suppressApp(app);
          }
        });
        // Nowhere to show it (no pill window yet). Un-latch so the 3s poller
        // tries again rather than treating this meeting as already prompted.
        if (!shown) _notifiedApp = null;
        // Same ambiguity as the dictionary toast: "I got into a meeting and saw
        // nothing" cannot distinguish a detector that never fired from a toast
        // that never rendered. This line is the difference.
        console.log(`[meeting] detected "${app}" — pill prompt ${shown ? 'pushed ' + shown : 'NOT SHOWN (no pill window)'}`);
      } catch (e) {
        _notifiedApp = null;
        console.warn('[meeting] pill notify failed:', e.message);
      }
    } catch { /* transient */ }
  }, 3000);
}

function _stopMeetingDetectPoller() {
  if (_detectPollInt) { clearInterval(_detectPollInt); _detectPollInt = null; }
}

/**
 * Broadcast a meeting lifecycle event to every surface that shows the meeting
 * pill/header (overlay main window, mini strip, floating pill). This is what
 * makes "processing…" and "View Note" appear EVERYWHERE — not just on the
 * surface where Stop was clicked.
 */
// When the last meeting stopped and its notes started being written; 0 when
// none is being written. With how long it ran and the estimated wait, read by
// meeting:live-state. The estimate learns from this machine's past write-ups
// (lib/processingEstimate.js), kept in the store under PROCESSING_SAMPLES_KEY.
const { estimateProcessingMs, addProcessingSample } = require('../lib/processingEstimate');
const PROCESSING_SAMPLES_KEY = 'meetingProcessingSamples';
let _processingSince = 0, _processingMeetingMs = 0, _processingEstimateMs = 0;
let _store = null;

// Stamps a processing broadcast with when the write-up began and how long it
// should take, and learns from a finished one. A `recovered` finish is an
// older meeting retried from disk, not the one being written up: it changes
// nothing here.
function _trackProcessing(channel, payload) {
  if (!payload || payload.recovered) return;
  if (channel === 'meeting:recording-changed' && payload.recording) {
    _processingSince = 0;
  } else if (channel === 'meeting:recording-changed' && payload.processing) {
    const started = _recorder?.startedAt ? _recorder.startedAt.getTime() : 0;
    _processingSince = Date.now();
    // The processing clock and the denser resource samples start at End.
    _proc = { startedAtMs: _processingSince, pollerMs: null, recorderMs: null, summaryMs: null };
    if (_resources) _resources.setPhase('processing');
    _processingMeetingMs = started ? _processingSince - started : 0;
    let samples = [];
    try { samples = _store?.get(PROCESSING_SAMPLES_KEY, []) || []; } catch {}
    _processingEstimateMs = estimateProcessingMs(_processingMeetingMs, samples);
    payload.processingSince = _processingSince;
    payload.estimateMs = _processingEstimateMs;
  } else if (channel === 'meeting:finished') {
    // Only a write-up that produced notes is a fair sample: a failed one
    // stopped early, an empty one never called the server.
    if (_processingSince && payload.summary && _store) {
      try {
        const next = addProcessingSample(_store.get(PROCESSING_SAMPLES_KEY, []), _processingMeetingMs, Date.now() - _processingSince);
        _store.set(PROCESSING_SAMPLES_KEY, next);
      } catch {}
    }
    _processingSince = 0;
  }
}

function _broadcastMeeting(channel, payload) {
  try { _trackProcessing(channel, payload); } catch (e) { console.log('[meeting] processing estimate failed:', e && e.message); }
  // The menu bar: its timer while recording, and Past notes once one lands.
  try { require('../lib/trayController').onMeeting(channel, payload); } catch { /* no tray yet */ }
  const alive = (w) => !!(w && !w.isDestroyed());
  console.log(`[meeting] BROADCAST ${channel} → overlay:${alive(state.mainWindow)} pill/strip:${alive(state.miniStripWindow)}`, JSON.stringify({ recording: payload?.recording, processing: payload?.processing, hasSummary: !!payload?.summary }));
  state.sendToWindow(state.mainWindow, channel, payload);
  // Pill and strip are the same window/webContents now — sending this
  // channel to it once is enough. It used to be two separate windows both
  // listening on the SAME channel name (floatAPI and stripAPI both expose
  // onMeetingRecordingChanged/onMeetingFinished on identical channels), so a
  // second send here would now fire each of THEIR listeners twice per event.
  state.sendToWindow(state.miniStripWindow, channel, payload);

  // ── THE PILL SPEAKS FOR THE MEETING ─────────────────────────────────────
  // Hooked HERE rather than at the six places a meeting can finish, because
  // this send is the one thing all six already have in common: the app-watcher
  // noticing the call ended, the free-plan cap, three returns inside
  // `meeting:stop`, and the pending-meeting recovery sweep. A seventh finish
  // path added tomorrow gets the notification for free; six copies of the call
  // would have been six chances to forget one.
  try {
    if (channel === 'meeting:finished') _notifyFinished(payload);
    else if (channel === 'meeting:recording-changed' && payload && payload.processing) _notifyProcessing();
  } catch (e) {
    console.log('[meeting] notify failed:', e && e.message);
  }
}

/**
 * Tell every surface this meeting is mic-only — once per meeting.
 *
 * `coached` says whether the Settings pane + drag-to-grant bar are ALREADY up
 * (the pre-flight opened them, or a previous meeting this boot did). The
 * renderers use it to decide between a quiet banner on the live page and a
 * dialog with an "Open System Settings" action: with the bar on screen, a
 * dialog on top of it would be a third thing asking for the same click.
 */
function _tellMicOnly(cause, coached) {
  if (_micOnlyTold) return;
  _micOnlyTold = true;
  let permission = 'unknown';
  try { permission = require('../lib/permissionGuard').status('screen'); } catch {}
  console.warn(`[meeting] MIC-ONLY (${cause}) — Screen & System Audio Recording=${permission}; the far end will not be in this transcript`);
  // Every surface gets the fact (the live page shows a banner). Only the window
  // that pressed Record gets `owner: true` — that is the one allowed to put up
  // a dialog, so a meeting started from the strip never raises one on the
  // overlay too.
  const payload = { reason: 'no-system-audio', cause, permission, coached: !!coached };
  for (const w of [state.mainWindow, state.miniStripWindow]) {
    if (!w || w.isDestroyed()) continue;
    const owner = !!(_captureOwner && !_captureOwner.isDestroyed() && w.webContents === _captureOwner);
    state.sendToWindow(w, 'meeting:degraded', { ...payload, owner });
  }
}

/**
 * The mic has sent only silence while the far end talked (lib/micSilence.js):
 * the user's own side is missing. A 13-minute call once saved with only the
 * other person in it and nothing said so until the notes came out. Tell every
 * surface once; the window that pressed Record (`owner`) asks the user to check
 * the input device while the call is still on.
 */
let _noMicTold = false;
function _tellNoMic() {
  if (_noMicTold) return;
  _noMicTold = true;
  for (const w of [state.mainWindow, state.miniStripWindow]) {
    if (!w || w.isDestroyed()) continue;
    const owner = !!(_captureOwner && !_captureOwner.isDestroyed() && w.webContents === _captureOwner);
    state.sendToWindow(w, 'meeting:degraded', { reason: 'no-mic-audio', owner });
  }
}

/**
 * The engine lost (or never had) the far-end channel. Today only the native
 * SpeechAnalyzer helper reports this (`degraded: no-system-audio` when its
 * ScreenCaptureKit stream fails to start). The status query said granted — or
 * the pre-flight would have coached before start — and the capture failed
 * anyway: a TCC row bound to a previous build is the usual reason. So open the
 * pane with the drag bar (once per boot), then tell the surfaces.
 */
function _onDegraded(reason) {
  if (reason === 'no-mic-audio') return _tellNoMic();
  if (reason !== 'no-system-audio') return;
  let coached = false;
  try { coached = require('../lib/permissionGuard').coach('screen'); } catch {}
  _tellMicOnly('capture-failed', coached);
}

/**
 * Ask macOS for Speech Recognition consent — IN THE BACKGROUND, NEVER AWAITED.
 *
 * THE BUG THIS EXISTS TO PREVENT. `requestSpeechAuth()` spawns the Swift helper
 * with `--request-auth`, which calls SFSpeechRecognizer.requestAuthorization and
 * waits on the user — so it is allowed up to 120 SECONDS to answer. That was
 * survivable while the consent was requested once per machine. It stopped being
 * survivable the moment the gate became "ask again until it is actually
 * granted": every Record press then blocked `meeting:start` for two minutes,
 * and the field report was three presses producing three `start requested`
 * lines and no verdict at all.
 *
 * In a dev build it can never resolve any other way. The consent prompt needs
 * NSSpeechRecognitionUsageDescription in the HOST app's Info.plist, and
 * `npm start` runs under stock Electron.app — `extendInfo` in package.json only
 * reaches a packaged build. So the dialog never appears, nobody answers it, and
 * the helper sits there for the full timeout.
 *
 * Not awaiting costs nothing, because the answer is not needed to start a
 * recording. It selects an ENGINE: with consent the Apple on-device path, and
 * without it the bundled whisper path, which is where the recording goes anyway
 * (see the `eng === 'mac-native'` downgrade). The next meeting picks up whatever
 * this call eventually learned.
 */
let _speechAuthInFlight = false;
function _primeSpeechAuth(store) {
  if (process.platform !== 'darwin') return;
  if (store.get('meetingSpeechAuthorized', false)) return;
  // One at a time. Without this, three impatient presses spawn three helpers
  // that each hold a process for two minutes.
  if (_speechAuthInFlight) return;
  _speechAuthInFlight = true;
  Promise.resolve()
    .then(() => require('../lib/localMeetingStream').requestSpeechAuth())
    .then((granted) => {
      store.set('meetingSpeechAuthorized', !!granted);
      store.set('meetingAudioPrimed', true);   // legacy key, kept so old builds read consistently
      if (granted) {
        console.log('[meeting] Speech Recognition authorized — the Apple on-device engine is available from the next meeting');
      } else {
        console.warn('[meeting] Speech Recognition NOT authorized — the Apple on-device engine cannot run. '
          + 'System Settings → Privacy & Security → Speech Recognition. Meetings use the bundled whisper engine instead.');
      }
    })
    .catch((e) => console.warn('[meeting] Speech consent request failed:', e && e.message))
    .finally(() => { _speechAuthInFlight = false; });
}

/**
 * `meeting:start` said no.
 *
 * SEVEN WAYS TO REFUSE A RECORD PRESS, and until now only one of them said
 * anything. "I hit Record Meeting and nothing happens" reached me three times
 * with a main-process log that ran straight past the press without a word —
 * because a refusal is a plain `return`, and the first line the handler prints
 * (`transcription mode:`) is most of the way down.
 *
 * The macOS mic guard is the worst of them: permissionGuard's explainer dialog
 * fires ONCE PER BOOT, so the second press after a refusal shows the user
 * nothing and tells the log nothing either.
 *
 * @param {string} why     for the log — the mechanical cause
 * @param {string} [reason] for the user — what the renderer puts in its alert
 */
function _startRefused(why, reason) {
  console.warn(`[meeting] start REFUSED — ${why}`);
  return { success: false, reason: reason || why };
}

/**
 * The engine changed mid-recording, so the renderer has to feed audio
 * differently. One transition does this today: mac-native → whisper, which
 * takes captureMode from 'none' to 'pcm'.
 *
 * POINT-TO-POINT, not `_broadcastMeeting`. Capture is held by whichever window
 * called `meeting:start`, and telling the other one to start capturing would
 * put two renderers on the same microphone.
 */
function _sendCaptureMode(captureMode) {
  const wc = _captureOwner;
  if (!wc || wc.isDestroyed()) {
    // A recording outlives its window only if that window was closed, and a
    // meeting with nobody left holding the mic cannot be rescued from here.
    // SAY SO: the alternative is a silent recording nobody can explain later.
    console.error(`[meeting] engine wants capture=${captureMode} but the window that started this meeting is gone — it will record silence`);
    return;
  }
  console.log(`[meeting] engine changed mid-recording — asking the renderer for capture=${captureMode}`);
  // The renderer is about to start feeding chunks, so the flow watchdog now has
  // something real to watch. It was deliberately off while mac-native ran.
  if (captureMode !== 'none') _startChunkWatchdog(captureMode);
  try { wc.send('meeting:capture-mode', { captureMode }); }
  catch (e) { console.error('[meeting] capture-mode send failed:', e.message); }
}

/**
 * Stop was pressed and the server is writing the notes up.
 *
 * AMBIENT — a tint and a sweep on the resting bar, no growth, no queue slot,
 * no sound. Two reasons it is not a card. It has nothing to say that the user
 * does not already know (they just pressed Stop, and the record button is
 * showing "Processing…"), and summarizing retries at 0 s, 5 s and 20 s, so a
 * card that stayed up for the duration would hold the queue for half a minute
 * and every notification behind it would wait on a server round trip.
 *
 * A tint that HELD until the outcome was the other candidate. It is not built,
 * on purpose: nothing guarantees an outcome arrives — the app can be quit
 * mid-summarize — and a held tint with no terminating event is a pill stuck
 * amber until restart. The pulse acknowledges; the card reports.
 */
function _notifyProcessing() {
  require('./pill').notify({
    // NOT ambient. Ambient draws no card, so with the strip open this arrived as
    // a floating pill over the panel while the RESULT arrived as the shade — two
    // notifications, two visual languages, one meeting. It is the same
    // notification at two moments, so it is one card that changes.
    //
    // A WAITING tier, because only those honour `expiresIn` (holdMsFor) — every
    // other tier takes its own fixed hold and would time this out mid-write.
    // It carries no actions: `waits` here means "hold the surface until the
    // outcome replaces you", not "the user must answer something".
    tier: 'actionable',
    tone: 'info',
    // The SAME key describeFinish now stamps, which is what makes the outcome an
    // upsert of this card rather than a second one: pillNotify's push() swaps the
    // item in place and re-reads the hold from the new tier.
    key: 'meeting-finish',
    // A ceiling, not a duration. Normally the finish notification replaces this
    // within seconds; if that never arrives — a crash mid-write — the card must
    // not sit on the strip forever.
    expiresIn: 60000,
    title: 'Writing up your meeting notes',
  });
}

/** A meeting ended. `lib/meetingNotify.js` decides which of the four things to
 *  say; this hands the View button somewhere to go. */
function _notifyFinished(payload) {
  const { describeFinish } = require('../lib/meetingNotify');
  const item = describeFinish(payload, _liveNotes && _liveNotes.title);
  if (!item) return;

  // `meetingId` is this module's, not the notification schema's — normalize
  // would drop it silently, so take it off before it travels.
  const meetingId = item.meetingId || null;
  delete item.meetingId;

  require('./pill').notify(item, (action) => {
    if (action !== 'view' || !meetingId) return;
    // The same two lines `ipcMain.on('pill:open-meeting')` runs — reached
    // directly because this handler is already IN main, and going out to the
    // renderer only to be sent back would add two hops and a window that has
    // to be alive to complete a trip main can make itself.
    //
    // activateMainWindow, never a raw show/focus: on macOS the strip lives on
    // all Spaces and the main window does not, so a raw focus bounces the user
    // back to the strip's home Space.
    try {
      const { activateMainWindow } = require('../lib/windowManager');
      if (activateMainWindow()) {
        state.mainWindow.webContents.send('open-meeting', meetingId);
        console.log(`[meeting] View pressed — opening meeting ${meetingId}`);
      }
    } catch (e) {
      console.error('[meeting] could not open the meeting note:', e && e.message);
    }
  });
}

/**
 * Poll every 3 seconds to check if the meeting app is still running.
 * When it disappears (user left the meeting), auto-stop recording and
 * notify the strip renderer to process results.
 */
function _startMeetingAppWatcher(appContext) {
  _stopMeetingAppWatcher();
  if (!appContext) return; // can't watch if we don't know the app

  const appPattern = appContext.toLowerCase();
  let missCount = 0;

  _appWatcherInt = setInterval(async () => {
    if (!_recorder?.isRecording) {
      _stopMeetingAppWatcher();
      return;
    }

    // Check if the meeting window is still ACTUALLY OPEN (not just in focus history).
    // recentApps is a focus history list — stale entries persist after windows close.
    // Use winEnum to get the LIVE list of visible windows.
    let stillRunning = false;
    try {
      // ── THE MIC KEEPS THE RECORDING ALIVE ────────────────────────────────
      // A Zoom Phone call has no "Zoom Meeting" window, so the title checks
      // below saw nothing and stopped the recording six seconds in. If the
      // meeting app is still capturing the microphone, the call is still
      // going, whatever its window is called — the same signal that started
      // the recording. The title checks remain as the second witness for
      // browser-hosted calls, whose mic is held by the browser, not the app.
      if (getMicMeetingApp(state) === appContext) stillRunning = true;
      else if (process.platform === 'win32') {
        const { getVisibleWindows } = require('../lib/winEnum');
        const { isInCallTitle } = require('../lib/meetingCapture');
        const liveWindows = getVisibleWindows();
        // ── THE SAME TEST THAT STARTED THE MEETING ────────────────────────────
        // This used to be a second, hand-written pattern list, and it disagreed
        // with the detector in two ways that both ended the same:
        //
        //   · Meet was matched with /meet\.google\.com/ AGAINST A WINDOW TITLE.
        //     Titles never carry the host — Meet's own title during a call is
        //     `Meet - abc-defg-hij` — so this was false on every tick, and every
        //     Windows Meet recording auto-stopped ~6 seconds in, mid-sentence,
        //     and summarised itself. meetingCapture.js had already been fixed
        //     for exactly this and its twin here had not.
        //   · Slack was compared against 'slack', but detectMeetingApp returns
        //     'Slack Huddle', so no branch matched and huddles died the same way.
        //
        // Keyed on `appContext` — the canonical name — rather than a lowercased
        // one, so a rename cannot silently reintroduce the Slack half.
        stillRunning = liveWindows.some(w => isInCallTitle(appContext, w.title));
      } else if (process.platform === 'darwin') {
        // Google Meet is browser-based — no dedicated process to find; don't auto-stop.
        if (appPattern === 'google meet') {
          stillRunning = true;
        } else {
          // Use pgrep to check if the meeting app process is still alive.
          let pgrepName = null;
          if (appPattern === 'zoom') pgrepName = 'zoom.us';
          else if (appPattern === 'microsoft teams') pgrepName = 'teams';
          else if (appPattern === 'slack' || appPattern === 'slack huddle') pgrepName = 'Slack';

          if (pgrepName) {
            const { execFile: _execFile } = require('child_process');
            await new Promise(resolve => {
              _execFile('pgrep', ['-fi', pgrepName], (err) => {
                stillRunning = !err; // pgrep exits 1 if no match
                resolve();
              });
            });
          }
        }
      }
    } catch {}

    if (!stillRunning) {
      missCount++;
      // Require 2 consecutive misses (6 seconds) to avoid false positives
      // from momentary focus changes
      if (missCount >= 2) {
        console.log(`[meeting] Meeting app "${appContext}" no longer detected — auto-stopping`);
        _stopMeetingAppWatcher();
        _stopMeetingEndWatch();
        _stopChunkWatchdog();
        _clearMaxTimer();
        _stopLiveNotes();

        // Auto-stop the recorder
        if (_recorder?.isRecording) {
          // Meeting app closed → tell EVERY surface we're now processing, BEFORE
          // the flush (seconds to minutes). The pill's dictation and command
          // buttons check their own copy of "a meeting is recording", which only
          // this broadcast clears; sent after the flush, they refused the whole
          // time. Same order as the manual Stop.
          state.meetingRecording = false;
          _broadcastMeeting('meeting:recording-changed', { recording: false, processing: true });
          await _stopSpeakerPoller();
          let result;
          try { result = await _stopRecorder(); } finally { _recorder = null; state.meetingRecording = false; }

          // Summarize via server, then notify every surface.
          let summaryResult = null;
          if (result.segments?.length > 0 && _summarizeFn) {
            try {
              summaryResult = await _summarizeWithRetry(result);
              console.log(`[meeting] Summary generated: "${(summaryResult.summary || '').slice(0, 80)}"`);
            } catch (e) {
              console.error('[meeting] Summarization failed:', e.message);
              _savePendingMeeting(result);
            }
          }

          _finishDiagnostics(result, summaryResult, { autoStopped: 'app-closed' });
          // Keep the legacy auto-stopped channel (strip listens to it) AND the
          // shared finished channel so the pill + overlay also flip to "View Note".
          _broadcastMeeting('meeting:auto-stopped', {
            success: true,
            ...result,
            summary: summaryResult,
          });
          _broadcastMeeting('meeting:finished', {
            success: true,
            ...result,
            summary: summaryResult,
          });
        }
      }
    } else {
      missCount = 0;
    }
  }, 3000);
}

function _stopMeetingAppWatcher() {
  if (_appWatcherInt) {
    clearInterval(_appWatcherInt);
    _appWatcherInt = null;
  }
}

// ── Free-plan per-meeting duration cap ────────────────────────────────────────
// Free meetings hard-stop at 10 min (server-driven via the subscription's
// meetingMaxMinutes); Pro/Max are uncapped. The note is still saved — we run the
// same stop → summarize → broadcast sequence the app-watcher uses on auto-stop.
let _maxDurationTimer = null;
let _capWarnTimer = null;
let _getSubscription = null; // set in register()
function _clearMaxTimer() {
  if (_maxDurationTimer) { clearTimeout(_maxDurationTimer); _maxDurationTimer = null; }
  if (_capWarnTimer)     { clearTimeout(_capWarnTimer);     _capWarnTimer = null; }
}

// QuickMind's own processes (main, renderers, GPU) in one sample for the
// resource monitor: Electron's working set is in kilobytes.
function _appMetrics() {
  const ms = require('electron').app.getAppMetrics() || [];
  let kb = 0, cpu = 0;
  for (const m of ms) { kb += (m && m.memory && m.memory.workingSetSize) || 0; cpu += (m && m.cpu && m.cpu.percentCPUUsage) || 0; }
  return { mb: Math.round(kb / 1024), cpuPct: Math.round(cpu), processes: ms.length };
}

// The signed-in user's display name, so the speaker drivers can tell the
// user's own tile from everyone else's (Meet labels it with the name, not
// "You"). An email standing in for a missing name is not a display name.
function _accountNames() {
  try {
    const name = String((_store && _store.get('authUser') && _store.get('authUser').name) || '').trim();
    return name && !name.includes('@') ? [name] : [];
  } catch { return []; }
}

// ── ALL EYES ON THE CALL, FOR THE WHOLE RECORDING ──────────────────────────
// The poller used to start only when the meeting app was known at Record, and
// a call recognised a few seconds later (a Meet tab whose title had not
// settled, a Safari window titled after its profile, a huddle joined after
// Record) was never watched: a perfect summary with no names. Now, with no app
// at Record, QuickMind keeps looking every 3 s (meetingEyes.lookForMeeting)
// for the rest of the recording, with the same detector the "record it?"
// prompt uses, and starts the poller the moment the call is found. The meeting
// page is told what QuickMind can see the whole time (lib/meetingEyes.js).
let _eyesLook = null;      // the search for the meeting app, while nothing is watched
let _eyes = null;          // the last line the page was sent: { text, tone, action, state, why }
let _eyesLogged = '';      // state:why last written to the log (not every speaker change)

function _sendEyes(eyes) {
  let line;
  try { line = eyesLine(eyes); } catch { return; }
  _eyes = { ...line, state: eyes.state, why: eyes.why || null };
  const key = `${eyes.state}:${eyes.why || ''}:${eyes.where || ''}`;
  if (key !== _eyesLogged) { _eyesLogged = key; console.log(`[meeting] eyes: ${line.text}`); }
  // The live meeting page is in the main window; nothing else shows it.
  try { state.sendToWindow(state.mainWindow, 'meeting:eyes', _eyes); } catch { /* the page is optional */ }
}

function _stopEyesLook() { if (_eyesLook) { _eyesLook.stop(); _eyesLook = null; } }

/** A poller for `app`, started; false when there is no driver for it here. */
function _startSpeakerPollerFor(app, ctx) {
  try {
    _speakerPoller = createSpeakerPoller({ app, startedAtMs: ctx.startedAtMs, userDataDir: require('electron').app.getPath('userData'), log: ctx.obsLog, discovery: ctx.discovery, selfNames: _accountNames(), onEyes: _sendEyes });
    if (!_speakerPoller.start()) { _speakerPoller = null; return false; }
    return true;
  } catch (e) {
    _speakerPoller = null;
    console.warn('[meeting] speaker observations unavailable:', e.message);
    return false;
  }
}

function _startSpeakerEyes(appContext, ctx) {
  _stopEyesLook();
  _eyes = null; _eyesLogged = '';
  if (appContext) {
    // Said at once: the first reading of a browser page can take a few seconds.
    if (_startSpeakerPollerFor(appContext, ctx)) _sendEyes({ state: 'looking', why: 'no-call', app: appContext });
    else _sendEyes({ state: 'unsupported', app: appContext });
    return;
  }
  _sendEyes({ state: 'searching' });
  _eyesLook = lookForMeeting({
    detect: () => detectActiveMeeting(state) || detectMeetingApp(state),
    stillLooking: () => !!(_recorder && _recorder.isRecording && !_speakerPoller),
    onFound: (app) => {
      _eyesLook = null;
      console.log(`[meeting] meeting app found ${Math.round((Date.now() - ctx.startedAtMs) / 1000)}s into the recording: ${app}`);
      if (!_recordingApp) _recordingApp = app;
      // The saved meeting says what it was, as if it had been known at Record.
      if (_recorder && !_recorder.appContext) _recorder.appContext = app;
      if (_diag) _diag.note({ appFoundLate: app });
      if (!_startSpeakerPollerFor(app, ctx)) _sendEyes({ state: 'unsupported', app });
    },
  });
}

// Stop the speaker poller BEFORE the recorder stops — every `_recorder.stop()`
// site calls this first — so its last sample is in the log the recorder votes
// over, and its driver (helper process, AX session) is closed with the meeting.
// Never throws: observations are a bonus, the recording is the product.
async function _stopSpeakerPoller() {
  _stopEyesLook();
  _eyes = null;
  const poller = _speakerPoller;
  _speakerPoller = null;
  if (!poller) return;
  const t0 = Date.now();
  try {
    const s = await poller.stop();
    if (_proc) _proc.pollerMs = Date.now() - t0;
    if (s) console.log(`[meeting] speaker observations: ${s.samples} sample(s), ${s.participants.length} participant(s)${s.artifactPath ? ` → ${s.artifactPath}` : ''}`);
    if (s && s.artifactPath) _lastObsArtifact = s.artifactPath;
    if (s && s.uiDump) _lastUiDump = s.uiDump;
  } catch (e) {
    console.warn('[meeting] speaker poller stop failed:', e.message);
  }
}

// Close the meeting's diagnostic bundle: the recorder's stats, the saved
// transcript's per-label histogram, the server's meeting id (so "Report this
// meeting" can find it), and the poller's observations. Every stop path calls
// this; it never throws and never delays the user-facing result.
function _finishDiagnostics(result, summaryResult, extra) {
  if (summaryResult && summaryResult.id && _lastVoiceprints) { _sessionVoiceprints.set(String(summaryResult.id), _lastVoiceprints); _lastVoiceprints = null; }
  // The samples and the clock end with the meeting, bundle or not.
  let res = null;
  try { res = _resources ? _resources.stop() : null; } catch { res = null; }
  _resources = null;
  const proc = _proc;
  _proc = null;
  const replayClock = _lastReplayClock;
  _lastReplayClock = null;
  const d = _diag;
  _diag = null;
  if (!d) return;
  try {
    const segs = Array.isArray(result?.segments) ? result.segments : [];
    if (_lastObsArtifact) { d.attach(OBS_FILE, _lastObsArtifact); _lastObsArtifact = null; }
    if (_lastUiDump) { d.writeJson(UI_DUMP_FILE, _lastUiDump); _lastUiDump = null; }
    // What it cost, and the clocks a replay needs (scripts/eval-speakers.js).
    if (res && res.samples.length) d.writeJson(RESOURCES_FILE, res.samples);
    if (replayClock) d.writeJson(CLOCK_FILE, replayClock);
    const processing = proc ? {
      totalMs: Date.now() - proc.startedAtMs, pollerMs: proc.pollerMs, recorderMs: proc.recorderMs, summaryMs: proc.summaryMs,
      steps: result?.stats?.timeline || null,
    } : null;
    // Before finalize: it stops the console tap, and this line belongs in diag.log.
    const receipt = describeProcessing({ processing, runs: result?.stats?.diarizationRuns, resources: res && res.summary });
    if (receipt) console.log(`[meeting] ${receipt}`);
    if (processing || res) d.note({ processing, resources: res ? res.summary : null });
    // The final transcript (speaker, start, end, text, confidence) beside the
    // audio it was decided from: what the evaluation corpus is built from.
    if (segs.length) d.writeJson(SEGMENTS_FILE, segs.map((s) => ({ speaker: s.speaker, start: s.start, end: s.end, text: s.text, confidence: s.confidence, flags: s.flags })));
    d.finalize({
      ...(extra || {}),
      endedAt: result?.endedAt || new Date().toISOString(),
      durationSeconds: result?.durationSeconds ?? null,
      segments: segs.length,
      labels: labelHistogram(segs),
      stats: result?.stats || null,
      meetingId: summaryResult?.id || null,
      summarized: !!(summaryResult && (summaryResult.summary || '').trim()),
    });
    if (d.dir) console.log(`[meeting] diagnostics saved → ${d.dir}`);
  } catch (e) {
    console.warn('[meeting] diagnostics finalize failed:', e.message);
  }
}

// ── WHEN THE MEETING IS OVER BUT NOBODY PRESSED STOP ────────────────────────
// The app watcher above stops when the meeting WINDOW goes away. Two more
// endings it cannot see:
//   · everyone left — the app's participant list, which the screen poller reads,
//     had other people in it and now shows only the user, for END_ROSTER_S;
//   · the call went silent — no transcript line from either side for
//     END_SILENCE_S, after the meeting has run at least END_SILENCE_MIN_S
//     (a real meeting has quiet stretches; fifteen minutes is not one).
// And the machine itself: sleep, shutdown or a locked screen all stop and
// save the recording rather than leave it half-dead behind a UI that still
// says "recording".
const END_ROSTER_S = 120;
const END_SILENCE_S = 15 * 60;
const END_SILENCE_MIN_S = 20 * 60;
let _endWatchInt = null;
let _rosterHadOthers = false;
let _rosterAloneSince = 0;

function _startMeetingEndWatch() {
  _stopMeetingEndWatch();
  _rosterHadOthers = false; _rosterAloneSince = 0; _lastSegmentAt = Date.now();
  _endWatchInt = setInterval(() => {
    try {
      if (!_recorder?.isRecording) { _stopMeetingEndWatch(); return; }
      const now = Date.now();
      // Everyone left: the roster the poller sees.
      const log = _speakerPoller && _speakerPoller.log;
      if (log && log.size > 0) {
        const samples = log.samples();
        const last = samples[samples.length - 1];
        const others = last ? last.participants.filter((p) => p && p.self !== true).length : 0;
        if (others > 0) { _rosterHadOthers = true; _rosterAloneSince = 0; }
        else if (_rosterHadOthers && last && (now - (last.wallMs || 0)) < 10000) {
          if (!_rosterAloneSince) _rosterAloneSince = now;
          else if ((now - _rosterAloneSince) / 1000 >= END_ROSTER_S) { _autoStopAndFinish(`everyone else left the meeting (${END_ROSTER_S}s alone)`); return; }
        }
      }
      // Silence: no line from either side for a long time, well into the meeting.
      const started = _recorder.startedAt ? _recorder.startedAt.getTime() : now;
      if ((now - started) / 1000 >= END_SILENCE_MIN_S && (now - _lastSegmentAt) / 1000 >= END_SILENCE_S) {
        _autoStopAndFinish(`no speech for ${Math.round(END_SILENCE_S / 60)} minutes`);
      }
    } catch (e) { console.warn('[meeting] end watch:', e.message); }
  }, 5000);
  if (_endWatchInt.unref) _endWatchInt.unref();
}
function _stopMeetingEndWatch() { if (_endWatchInt) { clearInterval(_endWatchInt); _endWatchInt = null; } }

function _installPowerWatch() {
  let pm;
  try { ({ powerMonitor: pm } = require('electron')); } catch { return; }
  if (!pm || typeof pm.on !== 'function') return;
  const stopFor = (reason) => () => { if (_recorder?.isRecording) { console.log(`[meeting] ${reason} — stopping the recording`); _autoStopAndFinish(reason).catch((e) => console.warn('[meeting] auto-stop failed:', e.message)); } };
  pm.on('suspend', stopFor('the computer is going to sleep'));
  pm.on('shutdown', stopFor('the computer is shutting down'));
  pm.on('lock-screen', stopFor('the screen was locked'));
}

// The call app of the meeting being recorded ("Zoom", "Google Meet"), for the
// menu bar's "Recording · …" line. Set when a recording starts.
let _recordingApp = null;

/** Is a meeting being recorded, since when, and in what app (the menu bar). */
function recordingInfo() {
  const on = !!(state.meetingRecording && _recorder && _recorder.isRecording);
  return {
    recording: on,
    startedAt: on && _recorder.startedAt ? _recorder.startedAt.getTime() : null,
    app: on ? _recordingApp : null,
  };
}

/**
 * Stop the meeting being recorded from outside its window (the menu bar's
 * "Stop meeting notes"). The same finish as the automatic stops below: the
 * notes are written and every surface hears "finished".
 */
function stopMeeting(reason = 'stopped from the menu bar') {
  return _autoStopAndFinish(reason);
}

async function _autoStopAndFinish(reason) {
  if (!_recorder?.isRecording) return;
  console.log(`[meeting] Auto-stopping: ${reason}`);
  _stopMeetingAppWatcher();
  _stopMeetingEndWatch();
  _stopChunkWatchdog();
  _clearMaxTimer();
  _stopLiveNotes();
  // Processing is announced BEFORE the flush, as on the manual Stop: until this
  // broadcast the pill's own dictation/command buttons still think a meeting
  // is recording and refuse (the hotkeys follow state.meetingRecording).
  state.meetingRecording = false;
  _broadcastMeeting('meeting:recording-changed', { recording: false, processing: true });
  await _stopSpeakerPoller();
  let result;
  try { result = await _stopRecorder(); } finally { _recorder = null; state.meetingRecording = false; }
  let summaryResult = null;
  if (result.segments?.length > 0 && _summarizeFn) {
    try { summaryResult = await _summarizeWithRetry(result); }
    catch (e) { console.error('[meeting] Summarization failed:', e.message); _savePendingMeeting(result); }
  }
  _finishDiagnostics(result, summaryResult, { autoStopped: reason });
  // Tell the strip (legacy channel) AND every surface (finished) it ended.
  _broadcastMeeting('meeting:auto-stopped', { success: true, ...result, summary: summaryResult, capped: true, capReason: reason });
  _broadcastMeeting('meeting:finished',     { success: true, ...result, summary: summaryResult });
}

function register(deps) {
  const { store, summarizeMeeting, resummarizeMeeting, getMeetings, getSubscription, liveNotes, liveChat } = deps;
  _store = store || null;
  _summarizeFn = summarizeMeeting || null;
  _resummarizeFn = resummarizeMeeting || null;
  _getMeetingsFn = getMeetings || null;
  _liveNotesFn = liveNotes || null;
  _liveChatFn = liveChat || null;

  // Recover any meetings whose summarize failed (e.g. a 502 during a server
  // deploy): retry shortly after startup, then every 5 minutes until they land.
  setTimeout(() => { _retryPendingMeetings().catch(() => {}); }, 20000);
  setInterval(() => { _retryPendingMeetings().catch(() => {}); }, 5 * 60 * 1000);

  // Live meeting chat (right column of the live page) → answer about the meeting so far.
  ipcMain.handle('meeting:live-chat', async (_e, question) => {
    // Adoption telemetry: is the live-meeting chat sidebar actually used?
    try { require('../lib/analytics').track('live_chat_asked'); } catch {}
    return _handleLiveChat(question);
  });
  _getSubscription = getSubscription || null;
  let _sysChunkCount = 0;
  let _micChunkCount = 0;

  // Proactive "a meeting is happening — record it?" detection.
  _startMeetingDetectPoller(store);
  // Renderer tells us the prompt was dismissed → brief cooldown so we don't nag.
  // Explicit dismiss suppresses ONLY that app for a couple minutes (other apps
  // still prompt). Recording it does NOT call this, so a new app prompts right after.
  ipcMain.on('meeting:detect-dismissed', (_, app) => { if (app) _dismissedUntil[app] = Date.now() + 2 * 60 * 1000; });

  // Screen source is resolved lazily on first recording click.
  // Do NOT pre-cache at startup — desktopCapturer.getSources() on Windows
  // blocks the Chromium GPU compositor (even with a 1×1 thumbnail), causing
  // a full system-wide rendering freeze for several seconds at launch.

  // Check if meeting capture is supported on this platform
  ipcMain.handle('meeting:check-support', () => {
    return checkSupport();
  });

  // Check if the user has already accepted the legal disclosure
  ipcMain.handle('meeting:disclosure-accepted', () => {
    return !!store.get('meetingDisclosureAccepted', false);
  });

  // Accept the legal disclosure
  ipcMain.handle('meeting:accept-disclosure', () => {
    store.set('meetingDisclosureAccepted', true);
    return true;
  });

  // Check if "always show disclosure" is enabled
  ipcMain.handle('meeting:always-show-disclosure', () => {
    return !!store.get('meetingAlwaysShowDisclosure', false);
  });

  // Detect which meeting app is active
  ipcMain.handle('meeting:detect-app', () => {
    return detectMeetingApp(state);
  });

  // Get system audio source ID (Windows only)
  ipcMain.handle('meeting:get-system-source', () => {
    return captureSystemAudio(); // synchronous — returns { sourceId: 'screen:0:0' } or null
  });

  // Start recording
  // Counted while it runs (meetingBusy): the subscription check and the mic
  // prompt are awaited before _recorder exists, and an update restart must
  // not land in that gap.
  ipcMain.handle('meeting:start', async (_event) => {
    _starting++;
    try { return await _meetingStart(_event); } finally { _starting--; }
  });
  async function _meetingStart(_event) {
    // WHO IS FEEDING THE AUDIO. Both the overlay and the strip can start a
    // meeting, and only the one that did opens the mic — so a mid-recording
    // capture-mode change has to reach THAT window, not both. Broadcasting it
    // would have a second renderer open the mic behind the first and contend
    // for the device.
    _captureOwner = _event && _event.sender ? _event.sender : null;
    _resetDeadSystemWatch();
    console.log('[meeting] start requested');
    if (_recorder?.isRecording) {
      return _startRefused('a recording is already running');
    }

    // JIT permission gates (macOS), at the moment the user pressed Record:
    // mic is required (a meeting without the user's own audio is nonsense);
    // screen/system-audio is warn-only — the meeting still works mic-only, but
    // the user learns exactly why the other side is missing. Explainers fire
    // once per boot (permissionGuard).
    _micOnlyTold = false;
    _noMicTold = false;
    let _micOnly = false, _micOnlyCoached = false;
    {
      const { guard, status, coach } = require('../lib/permissionGuard');
      if (!guard('microphone')) {
        // permissionGuard's explainer fires ONCE PER BOOT, so the second Record
        // press after a refusal shows nothing at all — this line is then the
        // only evidence anywhere that the press was answered.
        return _startRefused('macOS microphone permission is not granted', 'Microphone permission needed');
      }
      // The far-end channel. Never block Record over it — but Screen & System
      // Audio Recording has no prompt API, so a dialog saying "go to System
      // Settings" leaves the user to find the list and the "+" on their own.
      // `coach('screen')` opens the pane with the drag-QuickMind-into-the-list
      // bar over it instead (lib/permissionCoach.js), and the meeting starts
      // mic-only underneath; once the grant lands and the app restarts, the
      // next meeting hears both sides. Once per boot — the pane steals focus
      // from the call.
      if (status('screen') !== 'granted') {
        _micOnly = true;
        _micOnlyCoached = coach('screen');
      }
    }
    // Speech Recognition consent (Apple on-device engine) — first Record on
    // this machine only. If the user denies it, the recorder falls back to the
    // bundled whisper engine.
    //
    // ASK AGAIN UNTIL IT IS ACTUALLY GRANTED. This used to set
    // `meetingAudioPrimed` BEFORE awaiting and then throw the answer away, so a
    // first Record that was denied — or that the user never answered, or that
    // never prompted at all — burned the one chance forever. Every later
    // meeting silently skipped the consent and handed the Swift helper to a
    // permission it does not have; the helper then either exits 2 or, in the
    // never-answered case, hangs with no output at all.
    //
    // Re-asking is cheap: once macOS has a recorded decision it answers from
    // TCC without showing anything, so this only re-prompts in the case where a
    // prompt is genuinely still owed.
    // NOT AWAITED. See _primeSpeechAuth — awaiting this hung Record for two
    // minutes a press.
    _primeSpeechAuth(store);

    const support = checkSupport();
    if (!support.supported) {
      return _startRefused(`capture unsupported here — ${support.reason}`, support.reason);
    }

    // Free-plan meeting gate — max N meetings/day, each capped at M minutes (both
    // from the server plan). Checked BEFORE we start capturing. Pro/Max are
    // uncapped. Best-effort: any lookup failure fails OPEN so a metering hiccup
    // never blocks a meeting.
    let _capMs = 0;
    try {
      if (_getSubscription) {
        const sub = await _getSubscription();
        if (sub && sub.plan === 'free') {
          const mt = sub.meters && sub.meters.meetings;
          if (mt && mt.limit != null && (mt.used || 0) >= mt.limit) {
            console.warn(`[meeting] start REFUSED — free-plan daily meeting limit reached (${mt.used || 0}/${mt.limit})`);
            return { success: false, code: 'plan_limit_meeting',
              reason: `Free plan is limited to ${mt.limit} meeting per day (10 min max). Upgrade to Pro for unlimited meetings.` };
          }
          if (sub.meetingMaxMinutes) _capMs = sub.meetingMaxMinutes * 60 * 1000;
        }
      }
    } catch (e) { console.warn('[meeting] plan gate skipped (allowing):', e.message); }

    // On macOS, explicitly request mic + screen-recording permissions.
    // getUserMedia in the renderer doesn't reliably trigger the system dialog;
    // askForMediaAccess from the main process always does.
    if (process.platform === 'darwin') {
      const { systemPreferences } = require('electron');
      // THE OTHER AWAIT THAT CAN SIT FOREVER. If the status is not-determined
      // this shows the OS prompt and resolves only when the user answers it —
      // and the "starting" broadcast is further down, so until then every
      // surface still reads idle. At least say what is being waited on.
      console.log('[meeting] awaiting the macOS microphone prompt (already granted → returns immediately)');
      const micGranted = await systemPreferences.askForMediaAccess('microphone');
      if (!micGranted) {
        return _startRefused(
          'askForMediaAccess(microphone) returned false',
          'Microphone permission denied.\n\nGo to System Settings → Privacy & Security → Microphone and enable QuickMind.'
        );
      }
    }

    // Meetings transcribe on-device. Local streams nothing to the cloud (audio
    // never leaves the device) and costs $0 in STT. Same interface + result
    // shape as the Deepgram recorder, so everything below is unchanged.
    // captureMode tells the renderer HOW to feed audio:
    //   'webm' → MediaRecorder chunks (Cloud/Deepgram — fallback only)
    //   'pcm'  → raw 16k mono s16le PCM (Local + whisper: Windows / older mac)
    //   'none' → don't capture (Local + mac-native: the Swift helper self-captures)
    // Open this meeting's diagnostic bundle before the engine is chosen, so
    // the choice and everything after it is on record. Console lines are
    // tapped from here until the stop path finalizes.
    _lastObsArtifact = null;
    _lastUiDump = null;
    // A bundle left open by an earlier refused start would keep its console tap
    // layered under this one; close it first.
    if (_diag) _finishDiagnostics(null, null, { abandoned: true });
    try {
      _diag = createMeetingDiagnostics({ userDataDir: require('electron').app.getPath('userData') });
      _diag.startCapture();
      _diag.note({
        appVersion: require('electron').app.getVersion(),
        buildCommit: process.env.BUILD_COMMIT || null,
        platform: process.platform, osRelease: require('os').release(),
        micOnly: _micOnly,
      });
      permissionSnapshot().then((perm) => { if (_diag) _diag.note({ permissions: perm }); }).catch(() => {});
    } catch (e) { _diag = null; console.warn('[meeting] diagnostics unavailable:', e.message); }

    // There is no engine toggle any more: the "Use Deepgram (Cloud)" setting was
    // removed and a stored `meetingSttMode` is ignored. Cloud survives only as
    // the automatic per-session fallback below, for a machine whose bundled
    // on-device engine is missing.
    const _sttMode = 'local';
    let captureMode = 'webm';
    let _localEngine = null;   // the engine actually chosen, incl. the auth downgrade below
    let _sttFallback = null;   // set when Local was requested but can't run here
    if (_sttMode === 'local') {
      const { LocalMeetingStream, localEngine, localSetupStatus, prepareLocal } = require('../lib/localMeetingStream');
      // Not set up on THIS machine yet (setting can sync from the cloud to a
      // fresh install)? Fail fast with a clear message and run the download in
      // the background — never let Record sit silently installing for minutes.
      const _setup = localSetupStatus();
      if (!_setup.ready && _setup.installable === false) {
        // The on-device engine isn't bundled on this machine yet → Local can't run
        // here right now. Don't dead-end Record: transparently record via Cloud
        // (Deepgram) for THIS session only and flag it so the UI shows a one-time
        // notice (audio leaves the device / uses paid cloud minutes). Do NOT persist
        // the switch — the preference stays Local, so the moment a build that bundles
        // the on-device engine is installed, meetings return to on-device
        // automatically. No permanent Deepgram lock-in.
        console.warn('[meeting] on-device engine not available here — using Cloud (Deepgram) for this session only; preference stays Local');
        _sttFallback = 'cloud';
        _recorder = new MeetingRecorder();
      } else if (!_setup.ready) {
        console.warn('[meeting] local mode selected but not set up — kicking background prepare');
        prepareLocal((p) => { try { state.sendToWindow(state.mainWindow, 'meeting:local-setup-progress', p); } catch {} })
          .then(r => {
            console.log(`[meeting] background local prepare: ${r.ok ? 'ready' : r.error}`);
            // prepareLocal reports {stage:'done'} itself on success; surface
            // failures too so the progress dialog can say what went wrong.
            if (!r.ok) { try { state.sendToWindow(state.mainWindow, 'meeting:local-setup-progress', { stage: 'error', error: r.error }); } catch {} }
          })
          .catch((e) => { try { state.sendToWindow(state.mainWindow, 'meeting:local-setup-progress', { stage: 'error', error: e.message }); } catch {} });
        console.warn('[meeting] start REFUSED — the on-device speech model is still downloading');
        _finishDiagnostics(null, null, { refused: 'local_setup_in_progress' });
        return {
          success: false,
          // The renderer shows a LIVE progress dialog for this code (fed by
          // meeting:local-setup-progress) instead of a static "try again later".
          code: 'local_setup_in_progress',
          reason: 'On-device transcription is downloading its speech model (one-time setup). Try again in a couple of minutes, or switch to Cloud in Settings.',
        };
      } else {
        _recorder = new LocalMeetingStream();
        let eng = localEngine();
        // DON'T HAND THE APPLE ENGINE A PERMISSION IT DOESN'T HAVE. The Swift
        // helper's first act is to request Speech authorization; denied, it
        // exits 2, and never-answered it hangs with no output whatsoever. Both
        // are recovered (localMeetingStream falls back to whisper, and its
        // silence watch catches the second), but recovery costs the first
        // seconds of the meeting. When the answer is already known, skip it.
        if (eng === 'mac-native' && process.platform === 'darwin'
            && !store.get('meetingSpeechAuthorized', false)) {
          console.warn('[meeting] Speech Recognition not authorized — using the bundled whisper engine instead of Apple on-device');
          eng = 'whisper';
        }
        _localEngine = eng;
        captureMode = (eng === 'mac-native') ? 'none' : 'pcm';
        console.log(`[meeting] transcription mode: LOCAL (engine=${eng}, capture=${captureMode})`);
      }
    } else {
      _recorder = new MeetingRecorder();
      console.log('[meeting] transcription mode: CLOUD (Deepgram)');
    }
    _sysChunkCount = 0;
    _micChunkCount = 0;
    // Same answer the "record it?" prompt gave (mic + title, or mic + a call
    // tab URL) — a Meet call in Safari with a profile has no telling title, so
    // the title-only detector left it unnamed, and with no app there is no
    // speaker poller and so no names.
    const appContext = detectActiveMeeting(state) || detectMeetingApp(state);
    console.log(`[meeting] Detected meeting app: ${appContext || 'unknown'}`);
    _recordingApp = appContext || null;

    // Tell EVERY surface we're starting → all show "Recording Meeting" together,
    // in sync, while we connect to transcription.
    _broadcastMeeting('meeting:recording-changed', { starting: true });

    // Bias transcription toward the user's custom vocabulary (same dictionary
    // that dictation uses) so their own terms/names aren't garbled into memory.
    // The product/tech seed is merged in inside meetingStream.
    const keyterms = (store.get('dictionary', []) || [])
      .map(d => (d && (d.word || d)))
      .filter(w => typeof w === 'string' && w.trim());
    // Single-stream mode: renderer mixes system+mic into ONE Deepgram stream
    // (halves STT cost), and the diarized speaker matching the user's mic
    // activity is relabeled "Me". Default OFF (proven dual-stream) until
    // validated on a live meeting — set MEETING_SINGLE_STREAM=true to enable.
    const singleStream = process.env.MEETING_SINGLE_STREAM === 'true';
    // Remote feature flags (instant, from the prefetched cache; defaults rule
    // when PostHog is unreachable or the flag doesn't exist):
    //   live-meeting-notes  — the live AI notes cadence (kill switch; default ON)
    //   meeting-diarization — far-end speaker splitting. Default ON: the ORT
    //                         conflict that forced it off is fixed (the helper
    //                         pins one onnxruntime-node), and without it every
    //                         remote participant shares the single label
    //                         "others" while the summary prompt asks the model
    //                         to attribute decisions per speaker. Still a kill
    //                         switch; QM_DIARIZE env overrides either way.
    let _liveNotesEnabled = true, _diarizeFlag = true;
    try {
      const { getFlag } = require('../lib/analytics');
      _liveNotesEnabled = !!getFlag('live-meeting-notes', true);
      _diarizeFlag = !!getFlag('meeting-diarization', true);
    } catch {}
    // Speaker observations (ADR 0012): the recorder gets the log now, so it
    // can name speakers live and at stop; the poller that fills it starts once
    // the recording is up, and only for a detected meeting app.
    const obsLog = createObservationLog();
    // Speaking-indicator discovery (lib/speakerDiscovery.js): the poller feeds
    // it tiles, the recorder judges them against the audio, the poller applies
    // the verdict. Shared between the two like the observation log.
    const discovery = createDiscovery();
    if (_diag) _diag.note({ app: appContext || null, mode: _sttMode, engine: _localEngine || (_sttFallback ? 'deepgram' : null), sttFallback: _sttFallback, captureMode, diarize: _diarizeFlag, liveNotes: _liveNotesEnabled, singleStream });
    // Keep the far-end audio in the bundle instead of deleting it at stop.
    // Always: a wrong speaker count cannot be diagnosed without the audio it
    // was decided from, and every fix so far came from replaying one. Local
    // only, ~2 MB a minute, pruned after 7 days. Not a setting, by decision.
    const retainFarEndAudio = _diag ? (pcmPath) => _diag && _diag.retainAudio(pcmPath) : null;
    const ok = await _recorder.start({ appContext, keyterms, singleStream, onSegment: _onLiveSegment, onRelabel: _onLiveRelabel, onLevel: _sendMeetingLevel, diarize: _diarizeFlag, onCaptureMode: _sendCaptureMode, onDegraded: _onDegraded, engine: _localEngine, speakerObservations: obsLog, speakerDiscovery: discovery, voiceProfiles: _voiceProfiles, retainFarEndAudio });

    if (!ok) {
      _recorder = null;
      _finishDiagnostics(null, null, { startFailed: true });
      // Clear the "Recording Meeting" state everywhere.
      _broadcastMeeting('meeting:recording-changed', { recording: false });
      return _startRefused('the recorder failed to start', 'Failed to connect to transcription service');
    }

    // What the meeting costs the machine, from now until its notes are saved
    // (resourceMonitor.js → resources.json in the bundle). Never in the way.
    try {
      if (_resources) _resources.stop();
      _resources = createResourceMonitor({ app: _appMetrics, getChildren: () => (_recorder && typeof _recorder.childPids === 'function' ? _recorder.childPids() : []) });
      _resources.start('recording');
    } catch (e) { _resources = null; console.warn('[meeting] resource samples unavailable:', e.message); }

    // Read the meeting app's window (participants, who is shown speaking) about
    // once a second, for the whole recording — and when the app is not known
    // yet, keep looking for it (_startSpeakerEyes). Fails open at every step —
    // no driver for this app or OS, no helper, no permission — and can never
    // affect the recording itself.
    _startSpeakerEyes(appContext, { startedAtMs: _recorder.startedAt.getTime(), obsLog, discovery });

    // Disable dictation hotkeys during meeting capture to avoid mic contention
    state.meetingRecording = true;
    // Connected → every surface switches from "Recording Meeting" to the timer.
    _broadcastMeeting('meeting:recording-changed', { recording: true, startedAt: _recorder.startedAt ? _recorder.startedAt.getTime() : Date.now() });
    // …and, when the pre-flight found no far-end grant, says so on the live
    // page: a transcript with one side is otherwise indistinguishable from a
    // quiet meeting until the summary reads as "wildly wrong".
    if (_micOnly) _tellMicOnly('screen-not-granted', _micOnlyCoached);
    // Begin building live notes (transcript + AI notes) for the live meeting page.
    if (_liveNotesEnabled) _startLiveNotes();
    else console.log('[meeting] live-meeting-notes flag OFF — live transcript only, no AI notes ticks');
    try { require('../lib/analytics').track('meeting_started', { engine: (_sttMode === 'local' && !_sttFallback) ? require('../lib/localMeetingStream').localEngine() : 'deepgram', capture: captureMode, fallback: _sttFallback || undefined }); } catch {}

    _startChunkWatchdog(captureMode);
    // Auto-stop when the meeting app closes — poll every 3 seconds
    _startMeetingAppWatcher(appContext);
    // …and when everyone left or the call went silent (see _startMeetingEndWatch).
    _startMeetingEndWatch();
    // Free-plan hard cap: auto-stop at the plan's per-meeting minute limit.
    _clearMaxTimer();
    if (_capMs > 0) {
      const capMinutes = Math.round(_capMs / 60000);
      // Warn free-plan users ~1 minute before the cap auto-stops the meeting.
      if (_capMs > 65000) {
        _capWarnTimer = setTimeout(() => {
          _broadcastMeeting('meeting:cap-warning', { secondsLeft: 60, capMinutes });
        }, _capMs - 60000);
      }
      _maxDurationTimer = setTimeout(() => {
        _autoStopAndFinish(`Free ${capMinutes}-minute meeting cap reached`).catch(() => {});
      }, _capMs);
    }

    // Tell the renderer which capture mode to use (dual recorders vs mixed) and
    // whether to send webm / raw PCM / nothing (see captureMode above).
    // sttFallback: 'cloud' → Local was requested but unavailable here; the
    // renderer shows a one-time notice that recording went to Cloud instead.
    // The other end of every `start REFUSED` above: one line that says the press
    // got all the way through, so an empty log after a Record can only mean the
    // click never reached main at all.
    console.log(`[meeting] start OK — capture=${captureMode}${singleStream ? ' single-stream' : ''}${_sttFallback ? ' fallback=' + _sttFallback : ''}`);
    return { success: true, appContext, singleStream, captureMode, sttFallback: _sttFallback };
  }

  // Renderer-side diagnostic log forwarding (so we can see renderer errors in the terminal)
  ipcMain.on('meeting:renderer-log', (_, { level, msg }) => {
    if (level === 'error') console.error(`[meeting-renderer] ${msg}`);
    else if (level === 'warn') console.warn(`[meeting-renderer] ${msg}`);
    else console.log(`[meeting-renderer] ${msg}`);
  });

  // Send system audio chunk
  ipcMain.on('meeting:system-chunk', (_, chunk) => {
    if (_recorder?.isRecording) {
      _lastChunkAt = Date.now();
      _watchDeadSystemAudio('system', chunk);
      _recorder.sendSystemAudio(Buffer.from(chunk));
      _sysChunkCount++;
      if (_sysChunkCount === 1 || _sysChunkCount % 50 === 0) {
        console.log(`[meeting] system-chunk #${_sysChunkCount} (${chunk.byteLength ?? chunk.length}B)`);
      }
    }
  });

  // Send mic audio chunk
  ipcMain.on('meeting:mic-chunk', (_, chunk) => {
    if (_recorder?.isRecording) {
      _lastChunkAt = Date.now();
      _watchDeadSystemAudio('mic', chunk);
      _recorder.sendMicAudio(Buffer.from(chunk));
      _micChunkCount++;
      if (_micChunkCount === 1 || _micChunkCount % 50 === 0) {
        console.log(`[meeting] mic-chunk #${_micChunkCount} (${chunk.byteLength ?? chunk.length}B)`);
      }
    }
  });

  // Mic voice-activity windows (single-stream mode) — used to relabel the
  // diarized "Me" speaker after the meeting ends.
  ipcMain.on('meeting:mic-activity', (_, intervals) => {
    if (_recorder) _recorder.setMicActivity(intervals);
  });

  // Stop recording and return results
  ipcMain.handle('meeting:stop', async () => {
    console.log(`[meeting] meeting:stop invoked — recorder.isRecording=${!!_recorder?.isRecording}, stopping=${_stopping}`);
    // Already finalizing from a prior click — ignore so the UI doesn't flip to a
    // "start a meeting" state mid-stop.
    if (_stopping) return { success: false, reason: 'Already stopping' };
    if (!_recorder?.isRecording) {
      console.warn('[meeting] meeting:stop early-return: not recording');
      return { success: false, reason: 'Not recording' };
    }
    _stopping = true;

    // Leave the "recording" state on EVERY surface the instant Stop is pressed —
    // BEFORE we wait on the engine to finalize (which can take a few seconds). This
    // is what makes the button feel responsive instead of "nothing happened".
    _broadcastMeeting('meeting:recording-changed', { recording: false, processing: true });
    // Released with the announcement, not after it. _stopRecorder() releases it
    // too, but there is an awaited speaker-poller stop between here and there,
    // and the hotkey must not be refused for that either: the surfaces already
    // say this meeting is over.
    state.meetingRecording = false;
    _stopMeetingAppWatcher();
    _stopMeetingEndWatch();
    _stopChunkWatchdog();
    _clearMaxTimer();
    _stopLiveNotes();

    await _stopSpeakerPoller();
    let result;
    try {
      result = await _stopRecorder();
    } finally {
      _recorder = null;
      state.meetingRecording = false;
      _stopping = false;
    }

    console.log(`[meeting] Stop complete — ${result.segments?.length ?? 0} segments, ${result.durationSeconds}s`);

    // Summarize via server (with retries; on total failure the transcript is
    // saved to disk and auto-retried — a recorded meeting is never lost).
    let summaryResult = null;
    if (result.segments?.length > 0 && _summarizeFn) {
      try {
        summaryResult = await _summarizeWithRetry(result);
        console.log(`[meeting] Summary generated: "${(summaryResult?.summary || '').slice(0, 80)}"`);
      } catch (e) {
        console.error('[meeting] Summarization failed:', e.message);
        _savePendingMeeting(result);
        _finishDiagnostics(result, null, { pendingSave: true });
        // Track the stop even on failure — otherwise failed meetings vanish from
        // the funnel too, hiding exactly the sessions we most need to see.
        try { require('../lib/analytics').track('meeting_stopped', { duration_s: result.durationSeconds || 0, segments: result.segments?.length || 0, summarized: false, pending_save: true, named_speakers: Object.keys(result?.stats?.speakerNames || {}).length }); } catch {}
        _broadcastMeeting('meeting:finished', { success: true, ...result, summary: null, pendingSave: true });
        return { success: true, ...result, summary: null, summaryError: e.message, pendingSave: true };
      }
    } else if (!result.segments?.length) {
      console.warn('[meeting] No segments captured — check DEEPGRAM_API_KEY and mic permissions');
      _finishDiagnostics(result, null, { noSegments: true });
      _broadcastMeeting('meeting:finished', { success: true, ...result, summary: null });
      return { success: true, ...result, summary: null, summaryError: 'no_segments' };
    }

    _finishDiagnostics(result, summaryResult);
    // Done → all surfaces show the result + "View Note".
    _broadcastMeeting('meeting:finished', { success: true, ...result, summary: summaryResult });
    try { require('../lib/analytics').track('meeting_stopped', { duration_s: result.durationSeconds || 0, segments: result.segments?.length || 0, summarized: !!summaryResult, named_speakers: Object.keys(result?.stats?.speakerNames || {}).length }); } catch {}
    return { success: true, ...result, summary: summaryResult };
  });

  // Get live recording stats for UI
  ipcMain.handle('meeting:stats', () => {
    if (!_recorder) return null;
    return _recorder.getStats();
  });

  // Check if currently recording (for disabling dictation hotkeys)
  ipcMain.handle('meeting:is-recording', () => {
    return !!_recorder?.isRecording;
  });

  // For a window that opens mid-meeting (the main window's live Meetings item,
  // src/overlay/meeting-live-nav.js): is one recording, and since when; or are
  // its notes still being written, and since when.
  ipcMain.handle('meeting:live-state', () => ({
    recording: !!_recorder?.isRecording,
    startedAt: _recorder?.isRecording && _recorder.startedAt ? _recorder.startedAt.getTime() : null,
    processing: !_recorder?.isRecording && _processingSince > 0,
    processingSince: _processingSince || null,
    estimateMs: _processingSince ? _processingEstimateMs : null,
    // What QuickMind can see of the call right now (the live page's line).
    eyes: _recorder?.isRecording ? _eyes : null,
  }));

  // No 'meeting:local-setup-status' / 'meeting:prepare-local' handlers any
  // more: their only caller was the removed "Use Deepgram (Cloud)" toggle. The
  // one-time on-device setup still runs — in the background from meetingStart
  // above when the bundled engine is missing, with progress on
  // 'meeting:local-setup-progress' for the meetings view.

  // Get single meeting with full transcript from server
  try { _voiceProfiles = createVoiceProfiles({ userDataDir: require('electron').app.getPath('userData') }); }
  catch (e) { _voiceProfiles = null; console.warn('[meeting] voice profiles unavailable:', e.message); }
  _installPowerWatch();

  // Settings → Data & Privacy → Voice profiles: list (names and counts, never
  // vectors), delete one, delete all.
  ipcMain.handle('voice-profiles:list', () => {
    try { return { ok: true, people: _voiceProfiles ? _voiceProfiles.list() : [], persistent: !!(_voiceProfiles && _voiceProfiles.persistent) }; }
    catch (e) { return { ok: false, people: [], reason: e.message }; }
  });
  ipcMain.handle('voice-profiles:remove', (_, name) => {
    try { const ok = !!(_voiceProfiles && _voiceProfiles.remove(name)); if (ok) _voiceProfiles.save(); return { ok }; }
    catch (e) { return { ok: false, reason: e.message }; }
  });
  ipcMain.handle('voice-profiles:remove-all', () => {
    try { if (_voiceProfiles) _voiceProfiles.removeAll(); return { ok: true }; }
    catch (e) { return { ok: false, reason: e.message }; }
  });

  // Retention sweep for the diagnostic bundles (30 days; audio 7). Off the
  // startup path — nothing here is urgent.
  setTimeout(() => {
    try {
      const r = pruneDiagnostics(require('electron').app.getPath('userData'));
      if (r.bundles || r.audio) console.log(`[meeting] diagnostics pruned: ${r.bundles} bundle(s), ${r.audio} audio file(s)`);
    } catch {}
  }, 30000);

  // "Report this meeting": zip the meeting's bundle and show it in the file
  // manager, so the user can send it. Nothing is uploaded.
  ipcMain.handle('meeting:export-diagnostics', async (_, { id, startedAt } = {}) => {
    try {
      const r = await exportBundle(require('electron').app.getPath('userData'), { meetingId: id, startedAt });
      if (!r) return { ok: false, reason: 'No diagnostics for this meeting. They exist for meetings recorded on this machine in the last 30 days, with this version of QuickMind.' };
      const shown = r.zipPath || r.dir;
      try { require('electron').shell.showItemInFolder(shown); } catch {}
      return { ok: true, path: shown, zipped: !!r.zipPath, hasAudio: r.hasAudio, bytes: r.bytes };
    } catch (e) {
      return { ok: false, reason: e.message };
    }
  });

  // One-click correction from the meeting view: who said this line (or every
  // line by that speaker). The server applies it (bounded, validated); then, if
  // this session recorded the meeting, the voice under the old label teaches
  // the new name's profile — a correction is the best evidence there is.
  ipcMain.handle('meeting:fix-speaker', async (_, { id, index, from, speaker, all } = {}) => {
    try {
      const { fixMeetingSegments } = require(require('path').join(
        require('electron').app.isPackaged ? __dirname : require('path').join(__dirname, '..'),
        '..', 'server', 'apiClient'
      ));
      const r = await fixMeetingSegments(id, [{ index, speaker, all: all === true }]);
      let learned = false;
      try {
        // Only a WHOLE-speaker correction teaches: the voiceprint under the old
        // label is the average of every line of that voice, and a single line
        // moved out of it is precisely one that average does not represent.
        const prints = all === true ? _sessionVoiceprints.get(String(id)) : null;
        const print = prints && from ? prints[from] : null;
        if (_voiceProfiles && print) {
          learned = _voiceProfiles.learn(speaker, print.centroid, print.seconds, { source: 'user' });
          // A name the screen gave this voice once and the user now overrules
          // was a mistake; if that is all the profile knows, move it.
          if (from && !isReservedName(from)) {
            const old = _voiceProfiles.list().find((p) => p.name.toLowerCase() === String(from).toLowerCase());
            if (old && old.n <= 1) _voiceProfiles.rename(from, speaker);
          }
          _voiceProfiles.save();
          if (learned) { prints[speaker] = print; delete prints[from]; }
        }
      } catch (e) { console.warn('[meeting] fix-speaker: profiles not taught:', e.message); }
      console.log(`[meeting] speaker fixed on ${id}: line ${index}${all ? ' and all lines' : ''} "${from}" → "${speaker}"${learned ? ' (profile taught)' : ''}`);
      return { ok: true, ...r, learned };
    } catch (e) {
      console.error('[meeting] fix-speaker failed:', e.message);
      return { ok: false, reason: e.message };
    }
  });

  ipcMain.handle('meeting:get-by-id', async (_, id) => {
    try {
      const { getMeeting } = require(require('path').join(
        require('electron').app.isPackaged ? __dirname : require('path').join(__dirname, '..'),
        '..', 'server', 'apiClient'
      ));
      return await getMeeting(id);
    } catch (e) {
      console.error('[meeting] Get by id failed:', e.message);
      return null;
    }
  });

  // Get meeting list from server
  ipcMain.handle('meeting:get-list', async () => {
    try {
      const { getMeetings } = require(require('path').join(
        require('electron').app.isPackaged ? __dirname : require('path').join(__dirname, '..'),
        '..', 'server', 'apiClient'
      ));
      return await getMeetings();
    } catch (e) {
      console.error('[meeting] Get list failed:', e.message);
      return { meetings: [] };
    }
  });

  // How many meetings the account has — the sidebar's count, before the
  // Meetings page (which reads it with the list) is ever opened. null: unknown.
  ipcMain.handle('meeting:get-count', async () => {
    try {
      const { getMeetingCount } = require(require('path').join(
        require('electron').app.isPackaged ? __dirname : require('path').join(__dirname, '..'),
        '..', 'server', 'apiClient'
      ));
      return await getMeetingCount();
    } catch (e) {
      console.warn('[meeting] Get count failed:', e.message);
      return null;
    }
  });

  // Delete a meeting
  ipcMain.handle('meeting:delete', async (_, id) => {
    try {
      const { deleteMeeting } = require(require('path').join(
        require('electron').app.isPackaged ? __dirname : require('path').join(__dirname, '..'),
        '..', 'server', 'apiClient'
      ));
      return await deleteMeeting(id);
    } catch (e) {
      console.error('[meeting] IPC delete FAILED:', e.message);
      return { ok: false, error: e.message };
    }
  });

  // Keep memories for a meeting
  ipcMain.handle('meeting:keep-memories', async (_, meetingId) => {
    console.log(`[meeting] IPC keep-memories called — meetingId=${meetingId}`);
    try {
      const { keepMeetingMemories } = require(require('path').join(
        require('electron').app.isPackaged ? __dirname : require('path').join(__dirname, '..'),
        '..', 'server', 'apiClient'
      ));
      const result = await keepMeetingMemories(meetingId);
      console.log(`[meeting] IPC keep-memories result:`, JSON.stringify(result));
      return result;
    } catch (e) {
      console.error('[meeting] IPC keep-memories FAILED:', e.message);
      return { ok: false, error: e.message };
    }
  });
}

/**
 * Force-stop any in-progress recording WITHOUT summarizing or saving. Used on
 * logout, where the user's session is being torn down and the recording is
 * discarded — this prevents the Deepgram streams from dangling after the
 * recorder's windows are destroyed.
 */
async function abortRecording() {
  _stopMeetingAppWatcher();
  _stopMeetingEndWatch();
  _stopChunkWatchdog();
  _clearMaxTimer();
  if (_recorder?.isRecording) {
    await _stopSpeakerPoller();
    try { await _stopRecorder(); } catch (e) { console.error('[meeting] abort stop failed:', e.message); }
  }
  _recorder = null;
  state.meetingRecording = false;
  _finishDiagnostics(null, null, { aborted: true });
}

// Suppress re-prompting for a specific app for a couple minutes (explicit dismiss).
function suppressApp(app) { if (app) _dismissedUntil[app] = Date.now() + 2 * 60 * 1000; }

// For ipc/updater.js's update restart: is a meeting starting, recording,
// stopping, having its notes written, or a saved one being retried? The
// write-up is counted by what is actually in flight (_summarizing, retry
// pauses included), never by a clock: a laptop that slept through it wakes
// mid-retry, and a clock would have called that meeting finished and let the
// restart drop it. The sweep (_pendingRetryBusy) is counted because a restart
// between the server saving a meeting and the file's deletion re-sends it.
// _processingSince keeps the gap between Stop and the write-up covered; a
// recorder that threw mid-flush never clears it, so that alone lapses after
// 20 minutes.
function meetingBusy() {
  if (_recorder || _stopping || _starting > 0 || _summarizing > 0 || _pendingRetryBusy) return true;
  return _processingSince > 0 && Date.now() - _processingSince < 20 * 60 * 1000;
}

module.exports = { register, abortRecording, suppressApp, voiceProfiles, meetingBusy, recordingInfo, stopMeeting };
