'use strict';


const { ipcMain } = require('electron');
const state = require('../lib/appState');
const { checkSupport, captureSystemAudio, detectMeetingApp, warmupSystemSource, MEETING_CAPTURE_ENABLED } = require('../lib/meetingCapture');
const { MeetingRecorder } = require('../lib/meetingStream');
const { getMicMeetingApp, detectActiveMeeting } = require('../lib/micUsage');
const { createObservationLog } = require('../lib/speakerObservations');
const { createDiscovery } = require('../lib/speakerDiscovery');
const { createVoiceProfiles } = require('../lib/voiceProfiles');
const { isReservedName } = require('../lib/speakerObservations');
let _voiceProfiles = null;
function voiceProfiles() { return _voiceProfiles; }
const _sessionVoiceprints = new Map();
let _lastVoiceprints = null;

function _sendMeetingLevel(ch, v, seq) {
  const d = seq ? { ch, v, seq, ms: 40 } : { ch, v };
  try { state.sendToWindow(state.miniStripWindow, 'meeting:level', d); } catch { }
}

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
  if (wc && !wc.isDestroyed()) { try { wc.send('meeting:restart-system-audio', { why: 'digital-silence' }); } catch { } }
}

async function _stopRecorder() {
  const r = _recorder;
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
let _diag = null;
let _lastObsArtifact = null;
let _lastUiDump = null;
let _resources = null;
let _proc = null;
let _lastReplayClock = null;
let _speakerPoller = null;
let _stopping = false;
let _micOnlyTold = false;
let _captureOwner = null;
let _appWatcherInt = null;
let _summarizeFn = null;
let _resummarizeFn = null;
let _getMeetingsFn = null;

function _pendingDir() {
  const path = require('path');
  const dir = path.join(require('electron').app.getPath('userData'), 'pending-meetings');
  try { require('fs').mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

function _savePendingMeeting(result) {
  try {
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

let _summarizing = 0;
let _starting = 0;
async function _summarizeWithRetry(result) {
  const t0 = Date.now(), proc = _proc;
  try { return await _summarizeCounted(result); } finally { if (proc) proc.summaryMs = Date.now() - t0; }
}
async function _summarizeCounted(result) {
  _summarizing++;
  try { return await _summarizeWithRetryInner(result); } finally { _summarizing--; }
}
async function _summarizeWithRetryInner(result) {
  if (result && !result.liveNotes && _liveNotes) result.liveNotes = _liveNotes;
  let lastErr;
  for (const delay of [0, 5000, 20000]) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    try {
      const out = await _summarizeFn(result);
      if (out && out.id && !((out.summary || '').trim())) {
        console.warn(`[meeting] transcript saved (${out.id}) but notes generation FAILED server-side — will auto-regenerate on the retry sweep`);
      }
      return out;
    }
    catch (e) { lastErr = e; console.warn(`[meeting] summarize attempt failed: ${e.message}`); }
  }
  throw lastErr;
}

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
  } catch { }

  try {
    if (_resummarizeFn && _getMeetingsFn) {
      const list = (await _getMeetingsFn())?.meetings || [];
      const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
      const broken = list.filter((m) =>
        !((m.summary || '').trim()) && new Date(m.started_at || m.created_at || 0).getTime() > cutoff
      ).slice(0, 5);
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
  } catch { }
  _pendingRetryBusy = false;
}

let _liveNotesFn = null;
let _liveChatFn = null;
let _liveNotes = null;
let _liveBuffer = [];
let _liveTranscriptAll = [];
let _liveTimer = null;
let _liveInFlight = false;
const _LIVE_INTERVAL_MS = Math.max(10000, parseInt(process.env.MEETING_LIVE_NOTES_INTERVAL_MS || '', 10) || 90000);
const _LIVE_BUFFER_MAX = 16000;
const _LIVE_TRANSCRIPT_MAX = 400;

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
  if (!_liveNotesFn) return;
  _liveTimer = setInterval(() => { _tickLiveNotes().catch(() => {}); }, _LIVE_INTERVAL_MS);
}

async function _tickLiveNotes() {
  if (_liveInFlight || !_liveNotesFn || !_liveBuffer.length) return;
  const delta = _liveBuffer.join('\n');
  _liveBuffer = [];
  _liveInFlight = true;
  _broadcastMeeting('meeting:live-notes', { refining: true });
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
async function _handleLiveChat(question) {
  const q = String(question || '').trim().slice(0, 2000);
  if (!q) return { answer: '' };
  if (!_liveChatFn) return { answer: 'Live chat is unavailable right now.' };
  const notes = _liveNotes ? `LIVE NOTES SO FAR:\n${JSON.stringify(_liveNotes)}\n\n` : '';
  const meetingTranscript = (notes + _liveTranscriptAll.join('\n')).slice(-16000) || undefined;
  const emit = (payload) => _broadcastMeeting('meeting:live-chat-event', payload);
  try {
    let answer = '';
    const stream = _liveChatFn({
      command: q,
      meetingTranscript,
      skipSave: true,
    });
    for await (const event of stream) {
      if (!event) continue;
      if (event.type === 'chunk') { answer += (event.content || ''); emit({ type: 'chunk', text: event.content || '' }); }
      else if (event.type === 'file_ready') emit({ type: 'file', file: event.file });
      else if (event.type === 'images') emit({ type: 'images', images: event.images });
      else if (event.type === 'done') { }
    }
    emit({ type: 'done' });
    return { answer: answer.trim() || "I don't have enough to answer that yet." };
  } catch (e) {
    console.warn('[meeting] live-chat failed:', e.message);
    emit({ type: 'done' });
    return { answer: 'Something went wrong answering that.' };
  }
}

let _detectPollInt = null;
let _notifiedApp = null;
let _dismissedUntil = {};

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
      if (!store.get('authUser')) return;
      if (state.meetingRecording || _recorder?.isRecording) {
        _notifiedApp = detectActiveMeeting(state) || _notifiedApp;
        return;
      }
      const app = detectActiveMeeting(state);
      _reportDetectHealth(app);
      if (!app) { _notifiedApp = null; return; }
      if (app === _notifiedApp) return;
      if (_dismissedUntil[app] && Date.now() < _dismissedUntil[app]) return;
      _notifiedApp = app;
      try {
        const shown = require('./pill').notify({
          tier: 'actionable',
          title: `Meeting detected in ${app} — record it?`,
          em: app,
          key: `meeting-detect:${app}`,
          expiresIn: 30000,
          actions: [
            { id: 'record', label: 'Record', primary: true },
            { id: 'dismiss', label: 'Ignore' },
          ],
        }, (action) => {
          if (action === 'record') {
            try { state.sendToWindow(state.mainWindow, 'meeting:toast-record'); } catch {}
          } else if (action === 'dismiss') {
            suppressApp(app);
          }
        });
        if (!shown) _notifiedApp = null;
        console.log(`[meeting] detected "${app}" — pill prompt ${shown ? 'pushed ' + shown : 'NOT SHOWN (no pill window)'}`);
      } catch (e) {
        _notifiedApp = null;
        console.warn('[meeting] pill notify failed:', e.message);
      }
    } catch { }
  }, 3000);
}

function _stopMeetingDetectPoller() {
  if (_detectPollInt) { clearInterval(_detectPollInt); _detectPollInt = null; }
}

const { estimateProcessingMs, addProcessingSample } = require('../lib/processingEstimate');
const PROCESSING_SAMPLES_KEY = 'meetingProcessingSamples';
let _processingSince = 0, _processingMeetingMs = 0, _processingEstimateMs = 0;
let _store = null;

function _trackProcessing(channel, payload) {
  if (!payload || payload.recovered) return;
  if (channel === 'meeting:recording-changed' && payload.recording) {
    _processingSince = 0;
  } else if (channel === 'meeting:recording-changed' && payload.processing) {
    const started = _recorder?.startedAt ? _recorder.startedAt.getTime() : 0;
    _processingSince = Date.now();
    _proc = { startedAtMs: _processingSince, pollerMs: null, recorderMs: null, summaryMs: null };
    if (_resources) _resources.setPhase('processing');
    _processingMeetingMs = started ? _processingSince - started : 0;
    let samples = [];
    try { samples = _store?.get(PROCESSING_SAMPLES_KEY, []) || []; } catch {}
    _processingEstimateMs = estimateProcessingMs(_processingMeetingMs, samples);
    payload.processingSince = _processingSince;
    payload.estimateMs = _processingEstimateMs;
  } else if (channel === 'meeting:finished') {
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
  try { require('../lib/trayController').onMeeting(channel, payload); } catch { }
  const alive = (w) => !!(w && !w.isDestroyed());
  console.log(`[meeting] BROADCAST ${channel} → overlay:${alive(state.mainWindow)} pill/strip:${alive(state.miniStripWindow)}`, JSON.stringify({ recording: payload?.recording, processing: payload?.processing, hasSummary: !!payload?.summary }));
  state.sendToWindow(state.mainWindow, channel, payload);
  state.sendToWindow(state.miniStripWindow, channel, payload);

  try {
    if (channel === 'meeting:finished') _notifyFinished(payload);
    else if (channel === 'meeting:recording-changed' && payload && payload.processing) _notifyProcessing();
  } catch (e) {
    console.log('[meeting] notify failed:', e && e.message);
  }
}

function _tellMicOnly(cause, coached) {
  if (_micOnlyTold) return;
  _micOnlyTold = true;
  let permission = 'unknown';
  try { permission = require('../lib/permissionGuard').status('screen'); } catch {}
  console.warn(`[meeting] MIC-ONLY (${cause}) — Screen & System Audio Recording=${permission}; the far end will not be in this transcript`);
  const payload = { reason: 'no-system-audio', cause, permission, coached: !!coached };
  for (const w of [state.mainWindow, state.miniStripWindow]) {
    if (!w || w.isDestroyed()) continue;
    const owner = !!(_captureOwner && !_captureOwner.isDestroyed() && w.webContents === _captureOwner);
    state.sendToWindow(w, 'meeting:degraded', { ...payload, owner });
  }
}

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

function _onDegraded(reason) {
  if (reason === 'no-mic-audio') return _tellNoMic();
  if (reason !== 'no-system-audio') return;
  let coached = false;
  try { coached = require('../lib/permissionGuard').coach('screen'); } catch {}
  _tellMicOnly('capture-failed', coached);
}

let _speechAuthInFlight = false;
function _primeSpeechAuth(store) {
  if (process.platform !== 'darwin') return;
  if (store.get('meetingSpeechAuthorized', false)) return;
  if (_speechAuthInFlight) return;
  _speechAuthInFlight = true;
  Promise.resolve()
    .then(() => require('../lib/localMeetingStream').requestSpeechAuth())
    .then((granted) => {
      store.set('meetingSpeechAuthorized', !!granted);
      store.set('meetingAudioPrimed', true);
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

function _startRefused(why, reason) {
  console.warn(`[meeting] start REFUSED — ${why}`);
  return { success: false, reason: reason || why };
}

function _sendCaptureMode(captureMode) {
  const wc = _captureOwner;
  if (!wc || wc.isDestroyed()) {
    console.error(`[meeting] engine wants capture=${captureMode} but the window that started this meeting is gone — it will record silence`);
    return;
  }
  console.log(`[meeting] engine changed mid-recording — asking the renderer for capture=${captureMode}`);
  if (captureMode !== 'none') _startChunkWatchdog(captureMode);
  try { wc.send('meeting:capture-mode', { captureMode }); }
  catch (e) { console.error('[meeting] capture-mode send failed:', e.message); }
}

function _notifyProcessing() {
  require('./pill').notify({
    tier: 'actionable',
    tone: 'info',
    key: 'meeting-finish',
    expiresIn: 60000,
    title: 'Writing up your meeting notes',
  });
}

function _notifyFinished(payload) {
  const { describeFinish } = require('../lib/meetingNotify');
  const item = describeFinish(payload, _liveNotes && _liveNotes.title);
  if (!item) return;

  const meetingId = item.meetingId || null;
  delete item.meetingId;

  require('./pill').notify(item, (action) => {
    if (action !== 'view' || !meetingId) return;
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

function _startMeetingAppWatcher(appContext) {
  _stopMeetingAppWatcher();
  if (!appContext) return;

  const appPattern = appContext.toLowerCase();
  let missCount = 0;

  _appWatcherInt = setInterval(async () => {
    if (!_recorder?.isRecording) {
      _stopMeetingAppWatcher();
      return;
    }

    let stillRunning = false;
    try {
      if (getMicMeetingApp(state) === appContext) stillRunning = true;
      else if (process.platform === 'win32') {
        const { getVisibleWindows } = require('../lib/winEnum');
        const { isInCallTitle } = require('../lib/meetingCapture');
        const liveWindows = getVisibleWindows();
        stillRunning = liveWindows.some(w => isInCallTitle(appContext, w.title));
      } else if (process.platform === 'darwin') {
        if (appPattern === 'google meet') {
          stillRunning = true;
        } else {
          let pgrepName = null;
          if (appPattern === 'zoom') pgrepName = 'zoom.us';
          else if (appPattern === 'microsoft teams') pgrepName = 'teams';
          else if (appPattern === 'slack' || appPattern === 'slack huddle') pgrepName = 'Slack';

          if (pgrepName) {
            const { execFile: _execFile } = require('child_process');
            await new Promise(resolve => {
              _execFile('pgrep', ['-fi', pgrepName], (err) => {
                stillRunning = !err;
                resolve();
              });
            });
          }
        }
      }
    } catch {}

    if (!stillRunning) {
      missCount++;
      if (missCount >= 2) {
        console.log(`[meeting] Meeting app "${appContext}" no longer detected — auto-stopping`);
        _stopMeetingAppWatcher();
        _stopMeetingEndWatch();
        _stopChunkWatchdog();
        _clearMaxTimer();
        _stopLiveNotes();

        if (_recorder?.isRecording) {
          state.meetingRecording = false;
          _broadcastMeeting('meeting:recording-changed', { recording: false, processing: true });
          await _stopSpeakerPoller();
          let result;
          try { result = await _stopRecorder(); } finally { _recorder = null; state.meetingRecording = false; }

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

let _maxDurationTimer = null;
let _capWarnTimer = null;
let _getSubscription = null;
function _clearMaxTimer() {
  if (_maxDurationTimer) { clearTimeout(_maxDurationTimer); _maxDurationTimer = null; }
  if (_capWarnTimer)     { clearTimeout(_capWarnTimer);     _capWarnTimer = null; }
}

function _appMetrics() {
  const ms = require('electron').app.getAppMetrics() || [];
  let kb = 0, cpu = 0;
  for (const m of ms) { kb += (m && m.memory && m.memory.workingSetSize) || 0; cpu += (m && m.cpu && m.cpu.percentCPUUsage) || 0; }
  return { mb: Math.round(kb / 1024), cpuPct: Math.round(cpu), processes: ms.length };
}

function _accountNames() {
  try {
    const name = String((_store && _store.get('authUser') && _store.get('authUser').name) || '').trim();
    return name && !name.includes('@') ? [name] : [];
  } catch { return []; }
}

let _eyesLook = null;
let _eyes = null;
let _eyesLogged = '';

function _sendEyes(eyes) {
  let line;
  try { line = eyesLine(eyes); } catch { return; }
  _eyes = { ...line, state: eyes.state, why: eyes.why || null };
  const key = `${eyes.state}:${eyes.why || ''}:${eyes.where || ''}`;
  if (key !== _eyesLogged) { _eyesLogged = key; console.log(`[meeting] eyes: ${line.text}`); }
  try { state.sendToWindow(state.mainWindow, 'meeting:eyes', _eyes); } catch { }
}

function _stopEyesLook() { if (_eyesLook) { _eyesLook.stop(); _eyesLook = null; } }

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
      if (_recorder && !_recorder.appContext) _recorder.appContext = app;
      if (_diag) _diag.note({ appFoundLate: app });
      if (!_startSpeakerPollerFor(app, ctx)) _sendEyes({ state: 'unsupported', app });
    },
  });
}

// Stop the speaker poller BEFORE the recorder stops — every `_recorder.stop()`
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
function _finishDiagnostics(result, summaryResult, extra) {
  if (summaryResult && summaryResult.id && _lastVoiceprints) { _sessionVoiceprints.set(String(summaryResult.id), _lastVoiceprints); _lastVoiceprints = null; }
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
    if (res && res.samples.length) d.writeJson(RESOURCES_FILE, res.samples);
    if (replayClock) d.writeJson(CLOCK_FILE, replayClock);
    const processing = proc ? {
      totalMs: Date.now() - proc.startedAtMs, pollerMs: proc.pollerMs, recorderMs: proc.recorderMs, summaryMs: proc.summaryMs,
      steps: result?.stats?.timeline || null,
    } : null;
    const receipt = describeProcessing({ processing, runs: result?.stats?.diarizationRuns, resources: res && res.summary });
    if (receipt) console.log(`[meeting] ${receipt}`);
    if (processing || res) d.note({ processing, resources: res ? res.summary : null });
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

let _recordingApp = null;

function recordingInfo() {
  const on = !!(state.meetingRecording && _recorder && _recorder.isRecording);
  return {
    recording: on,
    startedAt: on && _recorder.startedAt ? _recorder.startedAt.getTime() : null,
    app: on ? _recordingApp : null,
  };
}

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

  setTimeout(() => { _retryPendingMeetings().catch(() => {}); }, 20000);
  setInterval(() => { _retryPendingMeetings().catch(() => {}); }, 5 * 60 * 1000);

  ipcMain.handle('meeting:live-chat', async (_e, question) => {
    try { require('../lib/analytics').track('live_chat_asked'); } catch {}
    return _handleLiveChat(question);
  });
  _getSubscription = getSubscription || null;
  let _sysChunkCount = 0;
  let _micChunkCount = 0;

  _startMeetingDetectPoller(store);
  ipcMain.on('meeting:detect-dismissed', (_, app) => { if (app) _dismissedUntil[app] = Date.now() + 2 * 60 * 1000; });


  ipcMain.handle('meeting:check-support', () => {
    return checkSupport();
  });

  ipcMain.handle('meeting:disclosure-accepted', () => {
    return !!store.get('meetingDisclosureAccepted', false);
  });

  ipcMain.handle('meeting:accept-disclosure', () => {
    store.set('meetingDisclosureAccepted', true);
    return true;
  });

  ipcMain.handle('meeting:always-show-disclosure', () => {
    return !!store.get('meetingAlwaysShowDisclosure', false);
  });

  ipcMain.handle('meeting:detect-app', () => {
    return detectMeetingApp(state);
  });

  ipcMain.handle('meeting:get-system-source', () => {
    return captureSystemAudio();
  });

  ipcMain.handle('meeting:start', async (_event) => {
    _starting++;
    try { return await _meetingStart(_event); } finally { _starting--; }
  });
  async function _meetingStart(_event) {
    _captureOwner = _event && _event.sender ? _event.sender : null;
    _resetDeadSystemWatch();
    console.log('[meeting] start requested');
    if (_recorder?.isRecording) {
      return _startRefused('a recording is already running');
    }

    _micOnlyTold = false;
    _noMicTold = false;
    let _micOnly = false, _micOnlyCoached = false;
    {
      const { guard, status, coach } = require('../lib/permissionGuard');
      if (!guard('microphone')) {
        return _startRefused('macOS microphone permission is not granted', 'Microphone permission needed');
      }
      if (status('screen') !== 'granted') {
        _micOnly = true;
        _micOnlyCoached = coach('screen');
      }
    }
    _primeSpeechAuth(store);

    const support = checkSupport();
    if (!support.supported) {
      return _startRefused(`capture unsupported here — ${support.reason}`, support.reason);
    }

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

    if (process.platform === 'darwin') {
      const { systemPreferences } = require('electron');
      console.log('[meeting] awaiting the macOS microphone prompt (already granted → returns immediately)');
      const micGranted = await systemPreferences.askForMediaAccess('microphone');
      if (!micGranted) {
        return _startRefused(
          'askForMediaAccess(microphone) returned false',
          'Microphone permission denied.\n\nGo to System Settings → Privacy & Security → Microphone and enable QuickMind.'
        );
      }
    }

    _lastObsArtifact = null;
    _lastUiDump = null;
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

    const _sttMode = 'local';
    let captureMode = 'webm';
    let _localEngine = null;
    let _sttFallback = null;
    if (_sttMode === 'local') {
      const { LocalMeetingStream, localEngine, localSetupStatus, prepareLocal } = require('../lib/localMeetingStream');
      const _setup = localSetupStatus();
      if (!_setup.ready && _setup.installable === false) {
        console.warn('[meeting] on-device engine not available here — using Cloud (Deepgram) for this session only; preference stays Local');
        _sttFallback = 'cloud';
        _recorder = new MeetingRecorder();
      } else if (!_setup.ready) {
        console.warn('[meeting] local mode selected but not set up — kicking background prepare');
        prepareLocal((p) => { try { state.sendToWindow(state.mainWindow, 'meeting:local-setup-progress', p); } catch {} })
          .then(r => {
            console.log(`[meeting] background local prepare: ${r.ok ? 'ready' : r.error}`);
            if (!r.ok) { try { state.sendToWindow(state.mainWindow, 'meeting:local-setup-progress', { stage: 'error', error: r.error }); } catch {} }
          })
          .catch((e) => { try { state.sendToWindow(state.mainWindow, 'meeting:local-setup-progress', { stage: 'error', error: e.message }); } catch {} });
        console.warn('[meeting] start REFUSED — the on-device speech model is still downloading');
        _finishDiagnostics(null, null, { refused: 'local_setup_in_progress' });
        return {
          success: false,
          code: 'local_setup_in_progress',
          reason: 'On-device transcription is downloading its speech model (one-time setup). Try again in a couple of minutes, or switch to Cloud in Settings.',
        };
      } else {
        _recorder = new LocalMeetingStream();
        let eng = localEngine();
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
    const appContext = detectActiveMeeting(state) || detectMeetingApp(state);
    console.log(`[meeting] Detected meeting app: ${appContext || 'unknown'}`);
    _recordingApp = appContext || null;

    _broadcastMeeting('meeting:recording-changed', { starting: true });

    const keyterms = (store.get('dictionary', []) || [])
      .map(d => (d && (d.word || d)))
      .filter(w => typeof w === 'string' && w.trim());
    const singleStream = process.env.MEETING_SINGLE_STREAM === 'true';
    let _liveNotesEnabled = true, _diarizeFlag = true;
    try {
      const { getFlag } = require('../lib/analytics');
      _liveNotesEnabled = !!getFlag('live-meeting-notes', true);
      _diarizeFlag = !!getFlag('meeting-diarization', true);
    } catch {}
    const obsLog = createObservationLog();
    const discovery = createDiscovery();
    if (_diag) _diag.note({ app: appContext || null, mode: _sttMode, engine: _localEngine || (_sttFallback ? 'deepgram' : null), sttFallback: _sttFallback, captureMode, diarize: _diarizeFlag, liveNotes: _liveNotesEnabled, singleStream });
    const retainFarEndAudio = _diag ? (pcmPath) => _diag && _diag.retainAudio(pcmPath) : null;
    const ok = await _recorder.start({ appContext, keyterms, singleStream, onSegment: _onLiveSegment, onRelabel: _onLiveRelabel, onLevel: _sendMeetingLevel, diarize: _diarizeFlag, onCaptureMode: _sendCaptureMode, onDegraded: _onDegraded, engine: _localEngine, speakerObservations: obsLog, speakerDiscovery: discovery, voiceProfiles: _voiceProfiles, retainFarEndAudio });

    if (!ok) {
      _recorder = null;
      _finishDiagnostics(null, null, { startFailed: true });
      _broadcastMeeting('meeting:recording-changed', { recording: false });
      return _startRefused('the recorder failed to start', 'Failed to connect to transcription service');
    }

    try {
      if (_resources) _resources.stop();
      _resources = createResourceMonitor({ app: _appMetrics, getChildren: () => (_recorder && typeof _recorder.childPids === 'function' ? _recorder.childPids() : []) });
      _resources.start('recording');
    } catch (e) { _resources = null; console.warn('[meeting] resource samples unavailable:', e.message); }

    _startSpeakerEyes(appContext, { startedAtMs: _recorder.startedAt.getTime(), obsLog, discovery });

    state.meetingRecording = true;
    _broadcastMeeting('meeting:recording-changed', { recording: true, startedAt: _recorder.startedAt ? _recorder.startedAt.getTime() : Date.now() });
    if (_micOnly) _tellMicOnly('screen-not-granted', _micOnlyCoached);
    if (_liveNotesEnabled) _startLiveNotes();
    else console.log('[meeting] live-meeting-notes flag OFF — live transcript only, no AI notes ticks');
    try { require('../lib/analytics').track('meeting_started', { engine: (_sttMode === 'local' && !_sttFallback) ? require('../lib/localMeetingStream').localEngine() : 'deepgram', capture: captureMode, fallback: _sttFallback || undefined }); } catch {}

    _startChunkWatchdog(captureMode);
    _startMeetingAppWatcher(appContext);
    _startMeetingEndWatch();
    _clearMaxTimer();
    if (_capMs > 0) {
      const capMinutes = Math.round(_capMs / 60000);
      if (_capMs > 65000) {
        _capWarnTimer = setTimeout(() => {
          _broadcastMeeting('meeting:cap-warning', { secondsLeft: 60, capMinutes });
        }, _capMs - 60000);
      }
      _maxDurationTimer = setTimeout(() => {
        _autoStopAndFinish(`Free ${capMinutes}-minute meeting cap reached`).catch(() => {});
      }, _capMs);
    }

    console.log(`[meeting] start OK — capture=${captureMode}${singleStream ? ' single-stream' : ''}${_sttFallback ? ' fallback=' + _sttFallback : ''}`);
    return { success: true, appContext, singleStream, captureMode, sttFallback: _sttFallback };
  }

  ipcMain.on('meeting:renderer-log', (_, { level, msg }) => {
    if (level === 'error') console.error(`[meeting-renderer] ${msg}`);
    else if (level === 'warn') console.warn(`[meeting-renderer] ${msg}`);
    else console.log(`[meeting-renderer] ${msg}`);
  });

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

  ipcMain.on('meeting:mic-activity', (_, intervals) => {
    if (_recorder) _recorder.setMicActivity(intervals);
  });

  ipcMain.handle('meeting:stop', async () => {
    console.log(`[meeting] meeting:stop invoked — recorder.isRecording=${!!_recorder?.isRecording}, stopping=${_stopping}`);
    if (_stopping) return { success: false, reason: 'Already stopping' };
    if (!_recorder?.isRecording) {
      console.warn('[meeting] meeting:stop early-return: not recording');
      return { success: false, reason: 'Not recording' };
    }
    _stopping = true;

    _broadcastMeeting('meeting:recording-changed', { recording: false, processing: true });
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

    let summaryResult = null;
    if (result.segments?.length > 0 && _summarizeFn) {
      try {
        summaryResult = await _summarizeWithRetry(result);
        console.log(`[meeting] Summary generated: "${(summaryResult?.summary || '').slice(0, 80)}"`);
      } catch (e) {
        console.error('[meeting] Summarization failed:', e.message);
        _savePendingMeeting(result);
        _finishDiagnostics(result, null, { pendingSave: true });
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
    _broadcastMeeting('meeting:finished', { success: true, ...result, summary: summaryResult });
    try { require('../lib/analytics').track('meeting_stopped', { duration_s: result.durationSeconds || 0, segments: result.segments?.length || 0, summarized: !!summaryResult, named_speakers: Object.keys(result?.stats?.speakerNames || {}).length }); } catch {}
    return { success: true, ...result, summary: summaryResult };
  });

  ipcMain.handle('meeting:stats', () => {
    if (!_recorder) return null;
    return _recorder.getStats();
  });

  ipcMain.handle('meeting:is-recording', () => {
    return !!_recorder?.isRecording;
  });

  ipcMain.handle('meeting:live-state', () => ({
    recording: !!_recorder?.isRecording,
    startedAt: _recorder?.isRecording && _recorder.startedAt ? _recorder.startedAt.getTime() : null,
    processing: !_recorder?.isRecording && _processingSince > 0,
    processingSince: _processingSince || null,
    estimateMs: _processingSince ? _processingEstimateMs : null,
    eyes: _recorder?.isRecording ? _eyes : null,
  }));


  try { _voiceProfiles = createVoiceProfiles({ userDataDir: require('electron').app.getPath('userData') }); }
  catch (e) { _voiceProfiles = null; console.warn('[meeting] voice profiles unavailable:', e.message); }
  _installPowerWatch();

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

  setTimeout(() => {
    try {
      const r = pruneDiagnostics(require('electron').app.getPath('userData'));
      if (r.bundles || r.audio) console.log(`[meeting] diagnostics pruned: ${r.bundles} bundle(s), ${r.audio} audio file(s)`);
    } catch {}
  }, 30000);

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

  ipcMain.handle('meeting:fix-speaker', async (_, { id, index, from, speaker, all } = {}) => {
    try {
      const { fixMeetingSegments } = require(require('path').join(
        require('electron').app.isPackaged ? __dirname : require('path').join(__dirname, '..'),
        '..', 'server', 'apiClient'
      ));
      const r = await fixMeetingSegments(id, [{ index, speaker, all: all === true }]);
      let learned = false;
      try {
        const prints = all === true ? _sessionVoiceprints.get(String(id)) : null;
        const print = prints && from ? prints[from] : null;
        if (_voiceProfiles && print) {
          learned = _voiceProfiles.learn(speaker, print.centroid, print.seconds, { source: 'user' });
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

function suppressApp(app) { if (app) _dismissedUntil[app] = Date.now() + 2 * 60 * 1000; }

function meetingBusy() {
  if (_recorder || _stopping || _starting > 0 || _summarizing > 0 || _pendingRetryBusy) return true;
  return _processingSince > 0 && Date.now() - _processingSince < 20 * 60 * 1000;
}

module.exports = { register, abortRecording, suppressApp, voiceProfiles, meetingBusy, recordingInfo, stopMeeting };
