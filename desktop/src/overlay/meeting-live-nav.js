/* ══ MEETINGS ITEM, LIVE ══
 *
 * While a meeting is recording, the sidebar's Meetings item says so: a red
 * border, a pulsing dot and the running time ("12:34"), on every view of the
 * main window. Picked from the "meeting in progress" mockups over a banner or
 * a Home card: one quiet, always-visible mark is enough.
 *
 * The red goes off the moment the meeting stops (processing is not recording,
 * and dictation is free again then). In its place, until the notes are ready,
 * the item shows a small violet spinner and the time left ("~2 min"): the
 * meeting is over, but QuickMind is still writing it up. Main sends the
 * estimate with the processing broadcast (lib/processingEstimate.js, learned
 * from this machine's past meetings); past it, the item says "Finishing". That ends on meeting:finished, whichever
 * way the meeting finished (notes, saved for a retry, or nothing captured), or
 * on a new recording. A window opened mid-meeting or mid-write-up asks main for
 * the current state (meeting:live-state), so it is never out of step.
 *
 * If the finish never arrives (the recorder threw while flushing), the spinner
 * gives up after PROCESSING_MAX_MS rather than spinning forever.
 *
 * Styles: css/overlay/03-sidebar.css (.nav-btn--live, .nav-btn--processing,
 * .nav-live, .nav-processing).
 */

/** Longer than the slowest real write-up: three summarize tries with backoff. */
export const PROCESSING_MAX_MS = 15 * 60 * 1000;

/** "~3 min", "<1 min", or "Finishing" once the estimate has passed. Pure: tested directly. */
export function etaText(leftMs) {
  const ms = Number(leftMs);
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'Finishing';
  if (ms < 60000) return '<1 min';
  return `~${Math.ceil(ms / 60000)} min`;
}

/** What a screen reader hears while the notes are written. */
export function processingLabel(leftMs) {
  const ms = Number(leftMs);
  const base = 'Meetings, writing up your notes';
  if (!Number.isFinite(ms)) return base;
  if (ms <= 0) return `${base}, almost done`;
  if (ms < 60000) return `${base}, less than a minute left`;
  const m = Math.ceil(ms / 60000);
  return `${base}, about ${m} minute${m === 1 ? '' : 's'} left`;
}

/** "12:34", or "1:02:05" past an hour. Pure: tested directly. */
export function liveElapsed(ms) {
  const t = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** What a screen reader hears: "Meetings, recording, 12 minutes". */
export function liveLabel(ms) {
  const min = Math.floor(Math.max(0, Number(ms) || 0) / 60000);
  return `Meetings, recording, ${min} minute${min === 1 ? '' : 's'}`;
}

let _btn = null, _live = null, _time = null, _timer = null, _startedAt = 0;
let _proc = null, _procText = null, _procTimer = null, _procTick = null, _procEnd = NaN;

function _tick() {
  const ms = Date.now() - _startedAt;
  if (_time) _time.textContent = liveElapsed(ms);
  if (_btn) _btn.setAttribute('aria-label', liveLabel(ms));
}

function _procRender() {
  const left = _procEnd - Date.now();
  if (_procText) _procText.textContent = etaText(left);
  if (_btn) _btn.setAttribute('aria-label', processingLabel(left));
}

function _setProcessing(on, since, estimateMs) {
  if (!_btn) return;
  clearTimeout(_procTimer); _procTimer = null;
  clearInterval(_procTick); _procTick = null;
  _btn.classList.toggle('nav-btn--processing', !!on);
  if (_proc) _proc.hidden = !on;
  if (on) {
    const start = Number(since) || Date.now();
    const left = PROCESSING_MAX_MS - Math.max(0, Date.now() - start);
    if (left <= 0) return _setProcessing(false);
    _procEnd = Number(estimateMs) > 0 ? start + Number(estimateMs) : NaN;
    _procRender();
    _procTick = setInterval(_procRender, 1000);
    _procTimer = setTimeout(() => _setProcessing(false), left);
  } else {
    _procEnd = NaN;
    if (!_btn.classList.contains('nav-btn--live')) _btn.removeAttribute('aria-label');
  }
}

function _set(recording, startedAt) {
  if (!_btn) return;
  clearInterval(_timer); _timer = null;
  if (recording) _setProcessing(false);
  _btn.classList.toggle('nav-btn--live', !!recording);
  if (_live) _live.hidden = !recording;
  if (recording) {
    _startedAt = Number(startedAt) || _startedAt || Date.now();
    _tick();
    _timer = setInterval(_tick, 1000);
  } else {
    _startedAt = 0;
    _btn.removeAttribute('aria-label');
  }
}

/** Wire the Meetings item. `doc`/`api` are the page's own unless a test passes them. */
export function initMeetingLiveNav(doc = document, api = (typeof window !== 'undefined' ? window.electronAPI : null)) {
  _btn = doc.querySelector('.nav-btn[data-view="meetingsView"]');
  if (!_btn || !api) return;
  _live = doc.createElement('span');
  _live.className = 'nav-live';
  _live.hidden = true;
  _live.innerHTML = '<span class="nav-live-dot"></span><span class="nav-live-time"></span>';
  _time = _live.querySelector('.nav-live-time');
  _btn.appendChild(_live);
  _proc = doc.createElement('span');
  _proc.className = 'nav-processing';
  _proc.hidden = true;
  _proc.innerHTML = '<span class="nav-processing-ring"></span><span class="nav-processing-text"></span>';
  _procText = _proc.querySelector('.nav-processing-text');
  _btn.appendChild(_proc);
  try {
    api.onMeetingRecordingChanged?.((d) => {
      if (!d) return;
      if (d.recording) _set(true, d.startedAt);
      else if (!d.starting) {
        _set(false);                       // stopped, processing or failed: not recording
        // stopped → writing up (with main's estimate); failed → nothing
        _setProcessing(!!d.processing, d.processingSince, d.estimateMs);
      }
    });
  } catch {}
  try {
    // `recovered` is an older meeting retried from disk, not this write-up.
    api.onMeetingFinished?.((d) => { if (!d || !d.recovered) _setProcessing(false); });
  } catch {}
  try {
    api.meetingLiveState?.().then((st) => {
      if (!st) return;
      if (st.recording) _set(true, st.startedAt);
      else if (st.processing) _setProcessing(true, st.processingSince, st.estimateMs);
    }).catch(() => {});
  } catch {}
}

if (typeof document !== 'undefined') {
  const init = () => initMeetingLiveNav();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
}
