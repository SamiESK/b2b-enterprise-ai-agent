import { createPcmCapture } from '../shared/pcmCapture.js';
import { applyLiveRelabel } from '../shared/liveRelabel.js';
import { withFollow, jumpToNewest, wireTranscriptDock } from '../shared/transcriptDock.js';
/* ══ MEETINGS VIEW ══ */
import { qmAlert, qmConfirm, qmProgress } from './dialog.js';
import { $, showOk, showErr, collapseOut, toastName } from './utils.js';
import { setNavCount } from './nav-counts.js';
import { switchView } from './views.js';
import { openTicket } from './help.js';
import { renderReply } from '../shared/markdown.js';
import { acquireMic } from '../shared/mic.js';
import { etaText } from './meeting-live-nav.js';

// ── State ────────────────────────────────────────────────────────────────────
let _meetings      = [];
let _meetingsLoaded = false;   // the list's skeleton shows on the first load only
let _currentMeeting = null;
let _recording       = false;
let _remoteRecording = false; // strip started the recording
let _processing    = false;
let _handledFinishId = null;  // meeting id whose "finished" we've already applied (dedup)
let _lastFinishedMeeting = null; // built from the finished broadcast, for "View Note"
let _timerInt      = null;
let _timerStart    = null;
let _systemRec     = null;
let _micRec        = null;
// Single-stream (mixed) capture state — used when MEETING_SINGLE_STREAM is on.
let _mixCtx        = null;   // AudioContext for the mix graph
let _mixSources    = [];     // source MediaStreams (mic + system) to stop on teardown
let _micActivity   = [];     // { start, end } seconds — windows where the user's mic was hot
let _mixStartMs    = 0;      // recording start (for activity timestamps)
let _vadTimer      = null;   // mic voice-activity sampling loop
let _vadOpen       = null;   // currently-open activity window
// Local/whisper PCM capture state (captureMode === 'pcm').

// Speaker color palette — gradient pairs (set inline as background)
const AVATAR_COLORS = [
  'linear-gradient(135deg, #2563EB, #1d4ed8)',
  'linear-gradient(135deg, #7C3AED, #5b21b6)',
  'linear-gradient(135deg, #059669, #047857)',
  'linear-gradient(135deg, #DC2626, #991b1b)',
  'linear-gradient(135deg, #D97706, #92400e)',
  'linear-gradient(135deg, #0891B2, #0e7490)',
  'linear-gradient(135deg, #DB2777, #9d174d)',
  'linear-gradient(135deg, #65A30D, #4d7c0f)',
];

// ── Current user avatar helper ────────────────────────────────────────────────
let _cachedUser = null;
async function _getUserInfo() {
  if (_cachedUser) return _cachedUser;
  try {
    _cachedUser = await window.electronAPI.getAuthUser();
  } catch { _cachedUser = null; }
  return _cachedUser;
}

function _isCurrentUser(speakerName) {
  if (!speakerName || !_cachedUser) return false;
  const lower = speakerName.toLowerCase().trim();
  if (lower === 'me' || lower === 'you') return true;
  const userName = (_cachedUser.name || '').toLowerCase().trim();
  if (userName && (lower === userName || lower.includes(userName) || userName.includes(lower))) return true;
  return false;
}

function _avatarHtml(name, color, cssClass = 'mtg-avatar') {
  if (_isCurrentUser(name) && _cachedUser?.avatar_url) {
    return `<div class="${cssClass}" style="background-image:url(${_cachedUser.avatar_url});background-size:cover;background-position:center;" title="${_esc(name)}"></div>`;
  }
  return `<div class="${cssClass}" style="background:${color};" title="${_esc(name)}">${_initials(name)}</div>`;
}

// ── Helpers ──────────────────────────────────────────────────────────────────
function _esc(s) {
  return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

function _cleanSummary(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  // If stored as raw JSON, extract just the summary value
  if (s.startsWith('{') && s.includes('"summary"')) {
    try { const p = JSON.parse(s.endsWith('}') ? s : s + '"}'); if (p.summary) return p.summary.trim(); } catch {}
    const m = s.match(/"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (m) return m[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').trim();
    // Strip JSON artifacts
    return s.replace(/[{}"[\]]/g, '').replace(/summary\s*:/i, '').trim();
  }
  return s;
}

function _meetingTitle(m) {
  // The server names meetings (server/meetingTitle.js) — the same name Claude
  // sees through the connector. Below is only for a server older than that.
  if (m && typeof m.title === 'string' && m.title.trim()) return m.title.trim();
  const app = m.app_context || 'Meeting';
  const sumText = _cleanSummary(m.summary);
  if (!sumText) return app;
  const first = sumText.split(/[.!?]/)[0].trim();
  const words = first.split(/\s+/).slice(0, 8).join(' ');
  return words.length > 65 ? words.slice(0, 62) + '…' : words;
}

function _durStr(secs) {
  const m = Math.round((secs || 0) / 60);
  return m >= 1 ? `${m} min` : '< 1 min';
}

function _timeLabel(ts) {
  const d = new Date(ts);
  const now = new Date();
  const todayStr = now.toDateString();
  const yestStr  = new Date(Date.now() - 86400000).toDateString();
  if (d.toDateString() === todayStr) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === yestStr)  return 'Yesterday';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function _dateGroup(ts) {
  const d   = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return 'TODAY';
  if (d.toDateString() === new Date(Date.now() - 86400000).toDateString()) return 'YESTERDAY';
  return 'MORE';
}

function _getSpeakers(m) {
  const names = m.speaker_names || {};
  const segments = m.transcript_json || [];
  const labels = [...new Set(segments.map(s => s.speaker).filter(Boolean))];
  if (labels.length) {
    return labels.map(l => ({ label: l, name: names[l] || l }));
  }
  // List API doesn't include transcript_json — fall back to speaker_names keys
  return Object.entries(names).map(([label, name]) => ({ label, name: name || label }));
}

// A list row's meta line: length, attendee avatars, attendee count. Shared by
// the list and by a speaker rename, which redraws just that row.
function _listMetaHtml(m) {
  const dur      = _durStr(m.duration_seconds);
  const speakers = _getSpeakers(m);
  const attendeesText = speakers.length > 0 ? `${speakers.length} attendee${speakers.length !== 1 ? 's' : ''}` : '';
  return `
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              ${_esc(dur)}
              ${_renderAvatars(speakers)}
              ${attendeesText ? `<span>${_esc(attendeesText)}</span>` : ''}`;
}

function _refreshListRow(m) {
  if (!m || !m.id) return;
  const row = _meetings.find((x) => x && x.id === m.id) || m;
  let el = null;
  try { el = document.querySelector(`.mtg-item[data-id="${CSS.escape(String(m.id))}"] .mtg-item-meta`); } catch {}
  if (el) el.innerHTML = _listMetaHtml(row);
}

function _speakerColor(label) {
  let h = 0;
  for (let i = 0; i < label.length; i++) h = (h * 31 + label.charCodeAt(i)) & 0xffffff;
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
}

function _initials(name) {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

function _renderAvatars(speakers, maxShow = 4) {
  if (!speakers.length) return '';
  const shown = speakers.slice(0, maxShow);
  const extra = speakers.length - shown.length;
  let html = '<div class="mtg-avatars">';
  shown.forEach(s => {
    const col = _speakerColor(s.label);
    html += _avatarHtml(s.name, col, 'mtg-avatar');
  });
  if (extra > 0) html += `<div class="mtg-avatar mtg-avatar-more">+${extra}</div>`;
  html += '</div>';
  return html;
}

function _formatSegTime(secs) {
  if (!secs && secs !== 0) return '';
  const m = Math.floor(secs / 60), s = Math.floor(secs % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

// ── List skeleton ─────────────────────────────────────────────────────────────
function _skeletonList() {
  const widths = [68, 52, 74, 60, 55, 70];
  return widths.map(w => `
    <div class="mtg-item" style="pointer-events:none;gap:20px;">
      <div class="mtg-item-body">
        <div class="mtg-skel mtg-skel-title" style="width:${w}%;margin-bottom:8px;"></div>
        <div style="display:flex;align-items:center;gap:8px;">
          <div class="mtg-skel mtg-skel-sub" style="width:36px;"></div>
          <div class="mtg-skel mtg-skel-circle" style="width:20px;height:20px;flex-shrink:0;"></div>
          <div class="mtg-skel mtg-skel-sub" style="width:56px;"></div>
        </div>
      </div>
      <div class="mtg-skel mtg-skel-time"></div>
    </div>`).join('');
}

// ── List render ──────────────────────────────────────────────────────────────
export async function renderMeetings() {
  const listEl   = $('mtgList');
  const subtitle = $('mtgSubtitle');
  if (!listEl) return;

  // Pre-load user info for avatar matching
  await _getUserInfo();

  // The skeleton is for the FIRST load only: on a refresh (a delete, a
  // meeting saved, coming back to the page) it painted grey rows over the list
  // and then the list again, which jumped.
  if (!_meetingsLoaded) listEl.innerHTML = _skeletonList();

  let total = null;
  try {
    const data = await window.electronAPI.meetingGetList();
    _meetings = data?.meetings || [];
    // The list is the latest 50; the server counts them all. With no count
    // and no list (main answers a failed load with an empty one), it is unknown.
    total = typeof data?.total === 'number' ? data.total : (_meetings.length || null);
  } catch {
    _meetings = [];
  }
  _meetingsLoaded = true;

  if (subtitle) subtitle.textContent = `${total ?? _meetings.length} captured`;
  if (total !== null) setNavCount('navCountMeetings', total);

  if (!_meetings.length) {
    listEl.innerHTML = `<div class="qm-empty"><svg class="qm-empty__icon" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg><div class="qm-empty__title">No meetings captured</div><p class="qm-empty__sub">Hit Record Meeting to capture your next call — transcript, summary, and action items.</p></div>`;
    return;
  }

  // Group by date
  const groups = {};
  const groupOrder = ['TODAY', 'YESTERDAY', 'MORE'];
  for (const m of _meetings) {
    const g = _dateGroup(m.started_at);
    (groups[g] = groups[g] || []).push(m);
  }

  let html = '';
  for (const grp of groupOrder) {
    if (!groups[grp]) continue;
    html += `<div class="mtg-date-sep">${grp}</div>`;
    for (const m of groups[grp]) {
      const title    = _meetingTitle(m);
      const time     = _timeLabel(m.started_at);

      html += `
        <div class="mtg-item" data-id="${_esc(m.id)}">
          <div class="mtg-item-body">
            <div class="mtg-item-title">${_esc(title)}</div>
            <div class="mtg-item-meta">${_listMetaHtml(m)}</div>
          </div>
          <div class="mtg-item-right">
            <div class="mtg-item-time">${_esc(time)}</div>
            <button class="mtg-item-del" data-id="${_esc(m.id)}" title="Delete meeting">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
            </button>
          </div>
        </div>`;
    }
  }

  listEl.innerHTML = html;

  listEl.querySelectorAll('.mtg-item').forEach(el => {
    el.addEventListener('click', () => {
      const m = _meetings.find(x => String(x.id) === String(el.dataset.id));
      if (m) _openMeeting(m);
    });
  });

  listEl.querySelectorAll('.mtg-item-del').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.dataset.id;
      if (!await qmConfirm({
        title: 'Delete this meeting?',
        body: 'This removes the recording, transcript and note. This cannot be undone.',
        confirmText: 'Delete',
        danger: true,
      })) return;
      try {
        // The row closes up first, then the list follows the data.
        const m = _meetings.find(x => String(x.id) === String(id));
        const gone = window.electronAPI.meetingDelete(id);
        await collapseOut(btn.closest('.mtg-item'));
        await gone;
        showOk('Meeting deleted', m ? toastName(_meetingTitle(m)) : '');
        await renderMeetings();
      } catch (err) { console.error('[meetings] Delete failed:', err.message); await renderMeetings(); }
    });
  });
}

// ── Skeleton body ─────────────────────────────────────────────────────────────
function _skeletonBody() {
  function lines(widths) {
    return widths.map((w, i) =>
      `<div class="mtg-skel mtg-skel-line" style="width:${w}%;${i>0?'margin-top:6px':''}"></div>`
    ).join('');
  }
  function section(lineWidths, isCard) {
    const inner = isCard
      ? `<div class="mtg-skel mtg-skel-card"></div><div class="mtg-skel mtg-skel-card" style="margin-top:6px;"></div>`
      : lines(lineWidths);
    return `<div class="mtg-section"><div class="mtg-skel mtg-skel-lbl"></div>${inner}</div>`;
  }
  return section([92,85,70]) + section([80,75,88]) + section([], true);
}

// ── Detail view ──────────────────────────────────────────────────────────────
async function _openMeeting(m) {
  // Show detail panel immediately with skeleton
  _currentMeeting = m;
  $('meetingsListPanel').style.display = 'none';
  $('meetingDetailPanel').style.display = '';

  const needFetch = m.id && !m.transcript_json && window.electronAPI.meetingGetById;
  if (needFetch) {
    $('mtgDetailTitle').innerHTML      = '<div class="mtg-skel mtg-skel-h1"></div>';
    $('mtgDetailMeta').innerHTML       = '<div class="mtg-skel mtg-skel-meta"></div>';
    $('mtgDetailBody').innerHTML       = _skeletonBody();
    $('mtgChatBtn').style.visibility   = 'hidden';
    try {
      const full = await window.electronAPI.meetingGetById(m.id);
      if (full) m = full;
      _currentMeeting = m;
    } catch {}
    $('mtgChatBtn').style.visibility   = '';
  }

  // Title
  $('mtgDetailTitle').textContent = _meetingTitle(m);

  _renderDetailMeta(m);

  // Body
  $('mtgDetailBody').innerHTML = _buildDetailBody(m);
}

// The meta row: date, time, length, and the attendees (avatars + count).
// Its own function so a speaker rename redraws it too: the attendees were
// drawn once at open, and kept the old name until the meeting was reopened.
function _renderDetailMeta(m) {
  const date   = new Date(m.started_at);
  const dateStr = date.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
  const timeStr = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const dur    = _durStr(m.duration_seconds);
  const speakers = _getSpeakers(m);
  const avatars  = _renderAvatars(speakers, speakers.length); // show ALL in detail view
  const attendeesText = speakers.length > 0 ? `${speakers.length} attendee${speakers.length !== 1 ? 's' : ''}` : '';

  $('mtgDetailMeta').innerHTML = `
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
    <span>${_esc(dateStr)}</span>
    <span>·</span>
    <span>${_esc(timeStr)}</span>
    <span>·</span>
    <span>${_esc(dur)}</span>
    ${avatars}
    ${attendeesText ? `<span>${_esc(attendeesText)}</span>` : ''}
  `;
}

function _buildDetailBody(m) {
  const { summary, key_decisions, action_items, transcript_json, speaker_names, live_notes } = m;
  const names = speaker_names || {};
  let html = '';

  const cleanedSummary = _cleanSummary(summary);
  if (cleanedSummary) {
    html += `
      <div class="mtg-section" data-kind="summary">
        <div class="mtg-section-hdr"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>Summary</div>
        <div class="mtg-summary-text">${_esc(cleanedSummary)}</div>
      </div>`;
  }

  // Detailed notes — the final state of the live meeting notes, preserved.
  // Same topic-section structure the user watched build during the meeting:
  // the summary above is the skim layer, this is the record.
  if (live_notes?.sections?.length) {
    const sections = live_notes.sections
      .filter(s => s && s.heading && s.bullets?.length)
      .map(s => `
        <div class="mtg-notes-group">
          <div class="mtg-notes-heading">${_esc(s.heading)}</div>
          <ul class="mtg-bullet-list">${s.bullets.map(b => `<li><span>${_esc(b)}</span></li>`).join('')}</ul>
        </div>`).join('');
    if (sections) {
      html += `
        <div class="mtg-section" data-kind="notes">
          <div class="mtg-section-hdr"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>Notes</div>
          ${sections}
        </div>`;
    }
  }

  if (key_decisions?.length) {
    html += `
      <div class="mtg-section" data-kind="points">
        <div class="mtg-section-hdr"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>Key Points</div>
        <ul class="mtg-bullet-list">${key_decisions.map(d => `<li><span>${_esc(d)}</span></li>`).join('')}</ul>
      </div>`;
  }

  if (action_items?.length) {
    const items = action_items.map(a => {
      const task  = a.task || a;
      const owner = a.owner || '';
      return `
        <div class="mtg-action-item">
          ${owner ? `<span class="mtg-action-owner">${_esc(owner)}</span>` : ''}
          <span>${_esc(task)}</span>
        </div>`;
    }).join('');
    html += `
      <div class="mtg-section" data-kind="actions">
        <div class="mtg-section-hdr"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>Action Items</div>
        <div class="mtg-action-items">${items}</div>
      </div>`;
  }

  if (transcript_json?.length) {
    const segments = transcript_json.map((seg, idx) => {
      const label = seg.speaker || '';
      const name  = names[label] || label;
      const col   = _speakerColor(label || name);
      const time  = _formatSegTime(seg.start);
      // The post-processing check (transcriptAudit.js) gives every far-end
      // line a confidence and the flags that lowered it. Low ones get a quiet
      // marker; the speaker name is a button that opens the one-click fix.
      const low = Number.isFinite(seg.confidence) && seg.confidence < 0.5 && label !== 'Me';
      const why = Array.isArray(seg.flags) && seg.flags.length ? seg.flags.map(_flagText).join(' · ') : '';
      const fixable = label && label !== 'Me';
      return `
        <div class="mtg-segment${low ? ' is-low' : ''}" data-idx="${idx}" data-speaker="${_escAttr(label)}">
          ${_avatarHtml(name, col, 'mtg-seg-avatar')}
          <div class="mtg-seg-body">
            <div class="mtg-seg-name-row">
              ${fixable
                ? `<button type="button" class="mtg-seg-name mtg-seg-name--fix" title="${_escAttr(why || 'Change who said this')}">${_esc(name)}${low ? '<span class="mtg-seg-doubt" aria-label="uncertain">?</span>' : ''}</button>`
                : `<span class="mtg-seg-name">${_esc(name)}</span>`}
              ${time ? `<span class="mtg-seg-time">${time}</span>` : ''}
            </div>
            <div class="mtg-seg-text">${_esc(seg.text || '')}</div>
          </div>
        </div>`;
    }).join('');
    html += `
      <div class="mtg-section" data-kind="transcript">
        <div class="mtg-section-hdr"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>Transcript</div>
        <div class="mtg-transcript">${segments}</div>
      </div>`;
  }

  return html || '<div style="font-size:13px;color:rgba(255,255,255,0.3);padding:20px 0;">No notes available.</div>';
}

// Human words for an audit flag ("screen-reassigned:John→Martin" → "the screen showed Martin").
function _flagText(f) {
  const [kind, arg] = String(f).split(':');
  switch (kind) {
    case 'screen-reassigned': return `moved: the screen showed ${(arg || '').split('→')[1] || 'someone else'}`;
    case 'screen-disagrees': return `the screen showed ${arg || 'someone else'} for part of this`;
    case 'answers-own-question': return 'answers its own question';
    case 'voice-differs-from-profile': return 'does not sound like this person usually does';
    case 'short': return 'very short';
    default: return kind;
  }
}
const _escAttr = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// ── One-click speaker fix ────────────────────────────────────────────────────
// Click a speaker name in the transcript → a small menu with two jobs:
//   · RENAME the speaker: the name typed replaces "Speaker 1" on EVERY line
//     they spoke (and in the meeting's speaker list). That is what renaming
//     means; it used to change only the clicked line unless a checkbox was
//     ticked, so a rename left the rest of the transcript as "Speaker 1".
//     Typing a name another speaker already has merges the two.
//   · Only THIS line was someone else: pick one of the meeting's other
//     speakers (optionally for every line by this speaker).
// The server applies it (PATCH /segments); the profiles learn from it.
let _fixMenu = null;
function _closeFixMenu() { if (_fixMenu) { _fixMenu.remove(); _fixMenu = null; } }
document.addEventListener('click', (e) => { if (_fixMenu && !_fixMenu.contains(e.target) && !e.target.closest('.mtg-seg-name--fix')) _closeFixMenu(); });

const _isAnonLabel = (s) => /^Speaker \d+$/i.test(String(s || '').trim());

function _openFixMenu(btn, idx, from) {
  _closeFixMenu();
  const m = _currentMeeting;
  if (!m || !m.id) return;
  const names = m.speaker_names || {};
  const current = names[from] || from;
  const others = [...new Set((m.transcript_json || []).map((s) => s.speaker).filter((s) => s && s !== 'Me' && s !== from))]
    .map((l) => ({ label: l, name: names[l] || l }));
  const lines = (m.transcript_json || []).filter((s) => s && s.speaker === from).length;
  const menu = document.createElement('div');
  menu.className = 'mtg-fix-menu';
  menu.innerHTML = `
    <div class="mtg-fix-title">Rename ${_esc(current)}</div>
    <div class="mtg-fix-new"><input type="text" class="mtg-fix-input" placeholder="Their name" maxlength="80" value="${_isAnonLabel(current) ? '' : _escAttr(current)}"><button type="button" class="mtg-fix-add">Rename</button></div>
    <div class="mtg-fix-hint">Changes all ${lines} line${lines === 1 ? '' : 's'} by ${_esc(current)}</div>
    ${others.length ? `
    <div class="mtg-fix-title mtg-fix-title--sub">Only this line was said by</div>
    ${others.map((o) => `<button type="button" class="mtg-fix-opt" data-name="${_escAttr(o.name)}">${_esc(o.name)}</button>`).join('')}
    <label class="mtg-fix-all"><input type="checkbox" class="mtg-fix-all-cb"> …and every other line by “${_esc(current)}”</label>` : ''}`;
  btn.closest('.mtg-seg-name-row').appendChild(menu);
  _fixMenu = menu;
  const input = menu.querySelector('.mtg-fix-input');
  // Rename: every line by this speaker, always.
  const rename = async () => {
    const v = input.value.trim();
    if (!v) { input.focus(); return; }
    _closeFixMenu();
    if (v === current) return;
    await _applySpeakerFix(idx, from, v, true);
  };
  menu.querySelector('.mtg-fix-add').addEventListener('click', rename);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') rename(); if (e.key === 'Escape') _closeFixMenu(); });
  // Reassign: this line, or (checkbox) every line.
  menu.querySelectorAll('.mtg-fix-opt').forEach((b) => b.addEventListener('click', async () => {
    const all = !!menu.querySelector('.mtg-fix-all-cb')?.checked;
    _closeFixMenu();
    await _applySpeakerFix(idx, from, b.dataset.name, all);
  }));
  setTimeout(() => { input.focus(); input.select(); }, 0);
}

async function _applySpeakerFix(idx, from, speaker, all) {
  const m = _currentMeeting;
  if (!m || !m.id || !window.electronAPI.meetingFixSpeaker) return;
  const was = (m.speaker_names && m.speaker_names[from]) || from;   // before the reply replaces the names
  let r = null;
  try { r = await window.electronAPI.meetingFixSpeaker({ id: m.id, index: idx, from, speaker, all }); } catch (e) { r = { ok: false, reason: e.message }; }
  if (!r || !r.ok) { showErr('Could not change the speaker', r && r.reason ? String(r.reason).slice(0, 120) : ''); return; }
  // The server returns the corrected transcript and names: redraw from those.
  if (Array.isArray(r.transcript_json)) m.transcript_json = r.transcript_json;
  if (r.speaker_names && typeof r.speaker_names === 'object') m.speaker_names = r.speaker_names;
  // Everything that shows a speaker, now: the attendees in the header, the
  // transcript, and this meeting's row in the list behind it.
  _renderDetailMeta(m);
  $('mtgDetailBody').innerHTML = _buildDetailBody(m);
  const row = _meetings.find((x) => x && x.id === m.id);
  if (row && row !== m) row.speaker_names = m.speaker_names;
  _refreshListRow(m);
  showOk(all ? `Renamed ${was} to ${speaker} everywhere` : `Line is now ${speaker}`, r.learned ? 'QuickMind will recognise this voice next time.' : '');
}

$('mtgDetailBody')?.addEventListener('click', (e) => {
  const btn = e.target.closest('.mtg-seg-name--fix');
  if (!btn) return;
  const row = btn.closest('.mtg-segment');
  if (!row) return;
  e.stopPropagation();
  _openFixMenu(btn, Number(row.dataset.idx), row.dataset.speaker);
});

// ── Share meeting notes ──────────────────────────────────────────────────────
// Build a clean, plain-text version of the notes for copy/paste into email,
// Slack, or a doc — and a section list a PDF can be generated from. Transcript
// is included but last (people mostly want the summary/decisions/actions).
function _shareText(m) {
  if (!m) return '';
  const names = m.speaker_names || {};
  const lines = [];
  lines.push(_meetingTitle(m));
  const d = m.started_at ? new Date(m.started_at) : null;
  if (d) lines.push(`${d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })} · ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })} · ${_durStr(m.duration_seconds)}`);
  lines.push('');
  const summary = _cleanSummary(m.summary);
  if (summary) { lines.push('SUMMARY', summary, ''); }
  if (m.live_notes?.sections?.length) {
    lines.push('NOTES');
    for (const s of m.live_notes.sections) {
      if (!s?.heading || !s.bullets?.length) continue;
      lines.push(s.heading);
      for (const b of s.bullets) lines.push(`  • ${b}`);
      lines.push('');
    }
  }
  if (m.key_decisions?.length) {
    lines.push('KEY POINTS');
    for (const k of m.key_decisions) lines.push(`  • ${k}`);
    lines.push('');
  }
  if (m.action_items?.length) {
    lines.push('ACTION ITEMS');
    for (const a of m.action_items) {
      const task = a.task || a; const owner = a.owner ? `${a.owner}: ` : '';
      lines.push(`  • ${owner}${task}`);
    }
    lines.push('');
  }
  if (m.transcript_json?.length) {
    lines.push('TRANSCRIPT');
    for (const seg of m.transcript_json) {
      const name = names[seg.speaker] || seg.speaker || 'Speaker';
      const t = _formatSegTime(seg.start);
      lines.push(`${name}${t ? ` [${t}]` : ''}: ${seg.text || ''}`);
    }
  }
  lines.push('', '— Shared from QuickMind');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Section list for the PDF generator (title + heading/body blocks).
function _shareSections(m) {
  const sections = [];
  const summary = _cleanSummary(m.summary);
  if (summary) sections.push({ heading: 'Summary', body: summary });
  if (m.live_notes?.sections?.length) {
    for (const s of m.live_notes.sections) {
      if (!s?.heading || !s.bullets?.length) continue;
      sections.push({ heading: s.heading, body: s.bullets.map(b => `• ${b}`).join('\n') });
    }
  }
  if (m.key_decisions?.length) sections.push({ heading: 'Key Points', body: m.key_decisions.map(k => `• ${k}`).join('\n') });
  if (m.action_items?.length) sections.push({ heading: 'Action Items', body: m.action_items.map(a => `• ${a.owner ? a.owner + ': ' : ''}${a.task || a}`).join('\n') });
  if (m.transcript_json?.length) {
    const names = m.speaker_names || {};
    sections.push({ heading: 'Transcript', body: m.transcript_json.map(seg => {
      const name = names[seg.speaker] || seg.speaker || 'Speaker';
      const t = _formatSegTime(seg.start);
      return `${name}${t ? ` [${t}]` : ''}: ${seg.text || ''}`;
    }).join('\n') });
  }
  return sections;
}

$('mtgShareCopyBtn')?.addEventListener('click', () => {
  if (!_currentMeeting) return;
  const txt = _shareText(_currentMeeting);
  try { window.electronAPI.copyToClipboard(txt); }
  catch { navigator.clipboard.writeText(txt).catch(() => {}); }
  const lbl = $('mtgShareCopyLabel');
  if (lbl) { const prev = lbl.textContent; lbl.textContent = 'Copied ✓'; setTimeout(() => { lbl.textContent = prev; }, 1600); }
});

// "Report a problem": the help desk's ticket form, filled in with which
// meeting it is (title, time, id), so support can find it. It used to save a
// diagnostics bundle and open a file manager, which left the user holding a
// file with nowhere to send it. The bundle still exists on this computer for
// 7 days (meetingExportDiagnostics), for when support asks for it.
$('mtgReportBtn')?.addEventListener('click', () => {
  const m = _currentMeeting;
  if (!m) return;
  const d = m.started_at ? new Date(m.started_at) : null;
  const when = d ? `${d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}, ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : '';
  switchView('helpView');
  openTicket({
    cat: 'bug',
    subject: `Problem with a meeting: ${_meetingTitle(m)}`.slice(0, 120),
    description: `\n\n— Meeting: ${_meetingTitle(m)}${when ? ` (${when})` : ''}\n— Meeting ID: ${m.id}`,
  });
});

$('mtgSharePdfBtn')?.addEventListener('click', async () => {
  if (!_currentMeeting) return;
  const m = _currentMeeting;
  const safe = (_meetingTitle(m) || 'Meeting').replace(/[^\w -]+/g, '').trim().slice(0, 60) || 'Meeting';
  const d = m.started_at ? new Date(m.started_at) : new Date();
  const dateStr = d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  const spec = {
    type: 'pdf',
    filename: `${safe} — ${d.toISOString().slice(0, 10)}.pdf`,
    title: _meetingTitle(m),
    sections: [{ heading: '', body: `${dateStr} · ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })} · ${_durStr(m.duration_seconds)}` }, ..._shareSections(m)],
  };
  const btn = $('mtgSharePdfBtn');
  if (btn) btn.disabled = true;
  try {
    // Two-step, reusing the [FILE]-block pipeline: spec → base64, then save +
    // open from Downloads (silent:false so a save-dialog fallback can appear).
    const gen = await window.electronAPI.regenFile(spec);
    if (gen?.success) {
      await window.electronAPI.downloadFile(gen.filename, gen.base64, { silent: false });
    } else {
      console.error('[meetings] PDF generate failed:', gen?.error);
    }
  } catch (e) { console.error('[meetings] PDF export failed:', e?.message); }
  finally { if (btn) btn.disabled = false; }
});

// ── Back button ──────────────────────────────────────────────────────────────
$('mtgBackBtn')?.addEventListener('click', () => {
  _currentMeeting = null;
  $('meetingDetailPanel').style.display = 'none';
  $('meetingsListPanel').style.display  = '';
});

// ── Chat about meeting ───────────────────────────────────────────────────────
$('mtgChatBtn')?.addEventListener('click', () => {
  if (!_currentMeeting) return;
  switchView('historyView');
  document.querySelector('.chats-tab[data-chats-tab="chat"]')?.click();
  window._qm_startMeetingChat?.(_currentMeeting);
});

// ── Recording ────────────────────────────────────────────────────────────────
const _REC_SPINNER = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.5" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.2-8.56"/></svg>';

// While the notes are written, the pill says how long that should take ("~2
// min"), from the estimate main sends with the processing broadcast
// (lib/processingEstimate.js). Same text as the sidebar's Meetings item.
let _procEtaTick = null;
function _startProcessingEta(since, estimateMs) {
  clearInterval(_procEtaTick); _procEtaTick = null;
  const end = Number(estimateMs) > 0 ? (Number(since) || Date.now()) + Number(estimateMs) : NaN;
  const paint = () => _updateRecordBtns('processing', etaText(end - Date.now()));
  paint();
  if (Number.isFinite(end)) _procEtaTick = setInterval(paint, 1000);
}

// The pill is a fixed width, so the time left takes the place of "Processing…".
function _processingText(eta) {
  if (!eta) return 'Processing…';
  return eta === 'Finishing' ? 'Finishing…' : `${eta} left`;
}

// Renders the record pill per state (design: .record-pill idle/recording/processing/ready).
// During recording, `label` is the timer text (e.g. "00:07"); while processing
// it is the time left ("~2 min", or empty); other states ignore it.
function _updateRecordBtns(state, label) {
  if (state !== 'processing') { clearInterval(_procEtaTick); _procEtaTick = null; }
  for (const btn of [$('mtgRecordBtn'), $('mtgRecordBtn2'), $('mtgRecordBtn3')]) {
    if (!btn) continue;
    // The detail panel's button (mtgRecordBtn2) sits ON an open meeting note, so
    // "View Note" there points at the thing already on screen — redundant. Fall
    // it back to idle "Record Meeting" so the only action it offers is starting
    // a new recording. (Recording/processing states still show, so you can start
    // and watch one from the detail view.)
    let btnState = state;
    if (btn.id === 'mtgRecordBtn2' && state === 'ready') btnState = 'idle';
    if (btn.dataset.recState === btnState && btnState === 'recording') {
      // Timer tick — update text only, don't rebuild (keeps the dot animation smooth)
      const t = btn.querySelector('.timer');
      if (t) t.textContent = label;
      continue;
    }
    if (btn.dataset.recState === btnState && btnState === 'processing') {
      const l = btn.querySelector('.label');
      if (l) { l.textContent = _processingText(label); continue; }
    }
    btn.dataset.recState = btnState;
    btn.className = 'record-pill ' + btnState;
    btn.disabled = btnState === 'processing' || btnState === 'starting';
    if (btnState === 'starting') {
      btn.innerHTML = `<span class="rec-dot"></span><span class="label">Recording Meeting</span>`;
    } else if (btnState === 'recording') {
      // stop-btn is a span, not a nested <button> (invalid HTML inside a button)
      btn.innerHTML = `<span class="rec-dot"></span><span class="timer">${label || '00:00'}</span><span class="stop-btn" role="button" title="Stop recording"><span></span></span>`;
    } else if (btnState === 'processing') {
      btn.innerHTML = `${_REC_SPINNER}<span class="label">${_processingText(label)}</span>`;
    } else if (btnState === 'ready') {
      btn.innerHTML = `<span class="label">View Note</span>`;
    } else {
      btn.innerHTML = `<span class="dot"></span><span class="label">Record Meeting</span>`;
    }
  }
}

function _startTimer() {
  _timerStart = Date.now();
  _timerInt = setInterval(() => {
    const secs = Math.floor((Date.now() - _timerStart) / 1000);
    const m = String(Math.floor(secs / 60)).padStart(2, '0');
    const s = String(secs % 60).padStart(2, '0');
    _updateRecordBtns('recording', `${m}:${s}`);  // includes the live header pill (mtgRecordBtn3)
  }, 1000);
}

function _stopTimer() {
  if (_timerInt) { clearInterval(_timerInt); _timerInt = null; }
}

// ── One-time local-setup progress dialog ─────────────────────────────────────
// Record was hit while the speech model / components were still installing.
// Show live progress (the main process streams meeting:local-setup-progress
// while its background prepare runs) and offer one-click Record on completion.
let _setupDlg = null;
function _showLocalSetupProgress() {
  if (_setupDlg && !_setupDlg.closed) return; // already showing
  _setupDlg = qmProgress({
    title: 'Setting up on-device transcription',
    body: 'One-time download — meetings are free and private after this. You can hide this and keep working; the download continues in the background.',
  });
}
try {
  window.electronAPI.onLocalSetupProgress?.((p) => {
    if (!p || !_setupDlg || _setupDlg.closed) return;
    if (p.stage === 'deps') _setupDlg.update('Installing speech components…', null);
    if (p.stage === 'model') _setupDlg.update(
      `Downloading speech model${p.totalMb ? ` (${p.gotMb || 0}/${p.totalMb} MB)` : ''}…`, p.pct ?? 0);
    if (p.stage === 'done') _setupDlg.ready({
      title: 'On-device transcription is ready',
      body: 'Everything is downloaded — meetings now transcribe locally, free and private.',
      cta: 'Start recording',
      onCta: () => { try { _startRecording(); } catch {} },
    });
    if (p.stage === 'error') _setupDlg.fail(p.error);
  });
} catch {}

async function _startRecording() {
  // The second silent no-op on this path. Reachable even after the click
  // handler's checks, because `_confirmAndStart` awaits a dialog and the state
  // can change under it — so say which flag stopped it rather than returning
  // into nothing.
  if (_recording || _processing) {
    console.log(`[meetings] start ignored — already ${_recording ? 'recording' : 'processing'}`);
    return;
  }
  console.log('[meetings] starting a meeting recording');
  // We own this recording (hold the MediaRecorders). The "Recording Meeting" →
  // timer UI is driven by the starting/recording broadcasts so every surface
  // shows it in sync — we don't drive it locally here.
  _recording = true;

  await new Promise(r => setTimeout(r, 50));

  try {
    const support = await window.electronAPI.meetingCheckSupport();
    if (!support.supported) {
      await qmAlert({ title: 'Meeting capture isn\u2019t supported', body: support.reason });
      _recording = false; _stopTimer(); _updateRecordBtns('idle', 'Record Meeting');
      return;
    }
  } catch { _recording = false; _stopTimer(); _updateRecordBtns('idle', 'Record Meeting'); return; }

  // System audio source (Windows)
  let systemSourceId = null;
  try {
    const src = await window.electronAPI.meetingGetSystemSource();
    if (src) systemSourceId = src.sourceId;
  } catch {}

  // Start backend
  let singleStream = false;
  let captureMode = 'webm';
  try {
    const result = await window.electronAPI.meetingStart();
    if (!result.success) {
      _recording = false; _stopTimer(); _updateRecordBtns('idle', 'Record Meeting');
      // One-time on-device setup is running: show LIVE download progress
      // (fed by meeting:local-setup-progress) instead of "try again later",
      // and offer one-click Record the moment it's ready.
      if (result.code === 'local_setup_in_progress') { _showLocalSetupProgress(); return; }
      await qmAlert({ title: 'Couldn\u2019t start meeting capture', body: result.reason || 'Unknown error' });
      return;
    }
    singleStream = !!result.singleStream;
    captureMode = result.captureMode || 'webm';
    // On-device transcription wasn't available on this device, so recording fell
    // back to Cloud (Deepgram) and the setting was flipped to match. Tell the user
    // once — audio now leaves the device and uses paid cloud minutes.
    if (result.sttFallback === 'cloud') {
      try {
        if (!localStorage.getItem('qmSttCloudFallbackNotified')) {
          localStorage.setItem('qmSttCloudFallbackNotified', '1');
          showOk('Recording via Cloud (Deepgram)', 'On-device transcription isn’t available on this device — switched to Cloud in Settings.');
        }
      } catch {}
    }
  } catch (e) {
    await qmAlert({ title: 'Couldn\u2019t start meeting capture', body: e.message });
    _recording = false; _stopTimer(); _updateRecordBtns('idle', 'Record Meeting');
    return;
  }

  // \u2500\u2500 Local (on-device) capture modes \u2500\u2500
  // 'none': the native mac helper self-captures \u2014 the renderer does NOT open the
  //         mic/system (avoids contention). Recording UI is driven by broadcasts.
  if (captureMode === 'none') return;
  // 'pcm':  send raw 16 kHz mono s16le PCM (whisper helper on Windows / older mac).
  if (captureMode === 'pcm') { await _startPcmCapture(systemSourceId); return; }

  // Single-stream mode: mix system+mic into one recorder (halves STT billing).
  // The proven dual-recorder path below runs when the flag is off.
  if (singleStream) {
    await _startMixedCapture(systemSourceId);
    return;
  }

  // System audio
  if (systemSourceId) {
    try {
      const sysStream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: systemSourceId } },
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: systemSourceId, maxWidth: 1, maxHeight: 1, maxFrameRate: 1 } },
      });
      sysStream.getVideoTracks().forEach(t => t.stop());
      sysStream.getAudioTracks().forEach(tr => {
        tr.onmute   = () => { try { window.electronAPI.meetingRendererLog('warn', `SYSTEM track MUTED (ready=${tr.readyState})`); } catch {} };
        tr.onunmute = () => { try { window.electronAPI.meetingRendererLog('log',  'SYSTEM track UNMUTED'); } catch {} };
        tr.onended  = () => { try { window.electronAPI.meetingRendererLog('warn', 'SYSTEM track ENDED'); } catch {} };
      });
      _systemRec = new MediaRecorder(sysStream, {
        mimeType: MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm',
        audioBitsPerSecond: 64000,
      });
      _systemRec.ondataavailable = e => {
        if (e.data?.size > 0) e.data.arrayBuffer().then(ab => { try { window.electronAPI.meetingSendSystemChunk(ab); } catch {} });
      };
      _systemRec.start(200);
    } catch (e) { console.error('[meetings] System audio failed:', e.message); }
  }

  // Mic
  try {
    const micStream = await acquireMic({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }, { meeting: true });
    micStream.getAudioTracks().forEach(tr => {
      tr.onmute   = () => { try { window.electronAPI.meetingRendererLog('warn', `MIC track MUTED (ready=${tr.readyState})`); } catch {} };
      tr.onunmute = () => { try { window.electronAPI.meetingRendererLog('log',  'MIC track UNMUTED'); } catch {} };
      tr.onended  = () => { try { window.electronAPI.meetingRendererLog('warn', 'MIC track ENDED'); } catch {} };
    });
    _micRec = new MediaRecorder(micStream, {
      mimeType: MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm',
      audioBitsPerSecond: 64000,
    });
    _micRec.ondataavailable = e => {
      if (e.data?.size > 0) e.data.arrayBuffer().then(ab => { try { window.electronAPI.meetingSendMicChunk(ab); } catch {} });
    };
    _micRec.start(200);
  } catch (e) {
    console.error('[meetings] Mic failed:', e.message);
    qmAlert({ title: 'Mic capture failed', body: 'We lost access to the microphone mid-session. Check your input device and permissions. (' + e.message + ')', tone: 'red' });
  }

  // macOS system audio
  if (window.electronAPI.platform === 'darwin' && !_systemRec) {
    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({ video: { width: 1, height: 1, frameRate: 1 }, audio: true });
      if (_recording) {
        displayStream.getVideoTracks().forEach(t => t.stop());
        const audioTracks = displayStream.getAudioTracks();
        if (audioTracks.length > 0 && audioTracks[0].readyState === 'live') {
          _systemRec = new MediaRecorder(displayStream, {
            mimeType: MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm',
            audioBitsPerSecond: 64000,
          });
          _systemRec.ondataavailable = e => {
            if (e.data?.size > 0) e.data.arrayBuffer().then(ab => { try { window.electronAPI.meetingSendSystemChunk(ab); } catch {} });
          };
          _systemRec.start(200);
        }
      } else { displayStream.getTracks().forEach(t => t.stop()); }
    } catch {}
  }
}

function _abortLocalRecorders() {
  if (_systemRec && _systemRec.state !== 'inactive') { _systemRec.stop(); _systemRec.stream?.getTracks().forEach(t => t.stop()); _systemRec = null; }
  if (_micRec    && _micRec.state    !== 'inactive') { _micRec.stop();    _micRec.stream?.getTracks().forEach(t => t.stop());    _micRec    = null; }
  _flushMixCapture();
  _stopPcmCapture();
}

// ── Single-stream (mixed) capture ────────────────────────────────────────────
// Mix the system audio + mic into ONE MediaRecorder → one Deepgram stream
// (half the billed STT seconds). A local analyser on the mic-only node records
// the windows where the user was actually speaking, so the main process can
// relabel the matching diarized speaker as "Me" after the meeting.
async function _startMixedCapture(systemSourceId) {
  _micActivity = [];
  _vadOpen = null;
  _mixSources = [];
  _mixStartMs = Date.now();

  let ctx;
  try { ctx = new (window.AudioContext || window.webkitAudioContext)(); }
  catch (e) { console.error('[meetings] AudioContext failed:', e.message); return; }
  _mixCtx = ctx;
  const dest = ctx.createMediaStreamDestination();

  // Mic → mix, plus a local VAD for "Me" tagging.
  try {
    const micStream = await acquireMic({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }, { meeting: true });
    _mixSources.push(micStream);
    const micSrc = ctx.createMediaStreamSource(micStream);
    micSrc.connect(dest);

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    micSrc.connect(analyser);
    const buf = new Float32Array(analyser.fftSize);
    const THRESH = 0.02;   // RMS above which we call the user "speaking"
    const MIN_MS = 150;    // ignore blips shorter than this
    const tick = () => {
      if (!_recording) return;
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      const t = (Date.now() - _mixStartMs) / 1000;
      if (rms >= THRESH) {
        if (!_vadOpen) _vadOpen = { start: t, end: t };
        else _vadOpen.end = t;
      } else if (_vadOpen) {
        if ((_vadOpen.end - _vadOpen.start) * 1000 >= MIN_MS) _micActivity.push(_vadOpen);
        _vadOpen = null;
      }
      _vadTimer = setTimeout(tick, 100);
    };
    tick();
  } catch (e) { console.error('[meetings] Mic (mixed) failed:', e.message); }

  // System audio → mix (Windows desktop source, or macOS getDisplayMedia).
  try {
    if (systemSourceId) {
      const sysStream = await navigator.mediaDevices.getUserMedia({
        audio: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: systemSourceId } },
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: systemSourceId, maxWidth: 1, maxHeight: 1, maxFrameRate: 1 } },
      });
      sysStream.getVideoTracks().forEach(t => t.stop());
      _mixSources.push(sysStream);
      ctx.createMediaStreamSource(sysStream).connect(dest);
    } else if (window.electronAPI.platform === 'darwin') {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({ video: { width: 1, height: 1, frameRate: 1 }, audio: true });
      displayStream.getVideoTracks().forEach(t => t.stop());
      if (displayStream.getAudioTracks().length) {
        _mixSources.push(displayStream);
        ctx.createMediaStreamSource(displayStream).connect(dest);
      }
    }
  } catch (e) { console.error('[meetings] System (mixed) failed:', e.message); }

  // ONE recorder on the mixed output — sent on the existing system channel, so
  // the main-process single stream receives it.
  _systemRec = new MediaRecorder(dest.stream, {
    mimeType: MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm',
    audioBitsPerSecond: 64000,
  });
  _systemRec.ondataavailable = e => {
    if (e.data?.size > 0) e.data.arrayBuffer().then(ab => { try { window.electronAPI.meetingSendSystemChunk(ab); } catch {} });
  };
  _systemRec.start(200);
}

// Flush the mic-activity windows to main and tear down the mix graph. No-op in
// dual-stream mode. Safe to call more than once.
function _flushMixCapture() {
  if (!_mixCtx && !_mixSources.length && !_micActivity.length && !_vadOpen) return;
  if (_vadTimer) { clearTimeout(_vadTimer); _vadTimer = null; }
  if (_vadOpen) { _micActivity.push(_vadOpen); _vadOpen = null; }
  try { window.electronAPI.meetingSendMicActivity(_micActivity); } catch {}
  _micActivity = [];
  try { _mixSources.forEach(s => s.getTracks().forEach(t => t.stop())); } catch {}
  _mixSources = [];
  if (_mixCtx) { try { _mixCtx.close(); } catch {} _mixCtx = null; }
}

// ── Local/whisper PCM capture (captureMode === 'pcm') ────────────────────────
// The implementation moved to src/shared/pcmCapture.js so the STRIP can use the
// same one. It could not before — it built webm recorders unconditionally and
// fed compressed bytes to a helper expecting raw PCM — and a second copy here
// is exactly how those two surfaces drifted apart in the first place.
const _pcm = createPcmCapture({
  sendMic:     (buf) => window.electronAPI.meetingSendMicChunk(buf),
  sendSystem:  (buf) => window.electronAPI.meetingSendSystemChunk(buf),
  isRecording: () => _recording,
  log:         (m) => console.error('[meetings] ' + m),
});

async function _startPcmCapture(systemSourceId) {
  await _pcm.start({ acquireMic, systemSourceId, platform: window.electronAPI.platform });
}

function _stopPcmCapture() { _pcm.stop(); }

// Stop the meeting. If WE own the MediaRecorders (local recording), flush them
// first so the last audio chunk reaches Deepgram. We do NOT drive the UI here —
// the processing → View Note states are driven by the main-process broadcasts,
// identically on every surface, so the strip / overlay / pill always mirror.
async function _stopMeeting() {
  const owner = _recording; // we hold the MediaRecorders
  _recording = false;
  _remoteRecording = false;
  _stopTimer();
  if (owner) {
    await new Promise(resolve => {
      let pending = 0;
      function stopRec(rec) {
        if (!rec || rec.state === 'inactive') return;
        pending++;
        rec.addEventListener('stop', () => { pending--; if (pending === 0) resolve(); }, { once: true });
        rec.stop();
      }
      stopRec(_systemRec); stopRec(_micRec);
      if (pending === 0) resolve();
    });
    if (_systemRec) { _systemRec.stream?.getTracks().forEach(t => t.stop()); _systemRec = null; }
    if (_micRec)    { _micRec.stream?.getTracks().forEach(t => t.stop());    _micRec    = null; }
  }
  // Send mic voice-activity + tear down the mix graph BEFORE meetingStop, so the
  // main process has the "Me" windows when it finalizes the transcript. No-op in
  // dual-stream mode. Also tear down the local/whisper PCM graph if it was used.
  _flushMixCapture();
  _stopPcmCapture();
  try { await window.electronAPI.meetingStop(); }
  catch (e) { console.error('[meetings] Stop failed:', e.message); }
}

/**
 * Record was pressed.
 *
 * FOUR WAYS THIS USED TO DO NOTHING AND SAY NOTHING. Reported as "I click
 * Record Meeting and nothing happens", with a main-process log containing no
 * `meeting:start` line at all — the click never left the renderer, and which of
 * the guards below swallowed it was unknowable from either side. Every branch
 * now names itself, for the same reason `notify()` in main does.
 *
 * The dangerous one was `_recording || _remoteRecording`: if either flag is
 * stale — set true by a start that then failed, or left over from a recording
 * this window lost track of — the branch calls `_showLivePanel()`, and when
 * that panel is ALREADY on screen the click is a visual no-op. Forever. There
 * was no way out but restarting the app. So this no longer trusts the flags: it
 * asks main, which owns the recorder, and heals them when they disagree.
 */
async function _onRecordClick(e) {
  // Read the state off the button that was ACTUALLY clicked. This used to read
  // mtgRecordBtn/mtgRecordBtn2 no matter which one you pressed, so the live
  // meeting header pill (mtgRecordBtn3) was judged by a different button.
  const btn = e.currentTarget && e.currentTarget.dataset ? e.currentTarget : null;
  const st = btn?.dataset.recState
    || $('mtgRecordBtn')?.dataset.recState
    || $('mtgRecordBtn2')?.dataset.recState;

  // UNCONDITIONAL, FIRST LINE. Every branch below already names itself, but the
  // path that WORKS said nothing until _startRecording — so "the click reached
  // the handler and opened the dialog" and "the click never happened" produced
  // an identical (empty) log. That ambiguity cost three rounds. One line per
  // click, with the state that decides which branch takes it.
  console.log(`[meetings] Record clicked — button=${btn?.id || '?'} state=${st || 'none'} `
    + `recording=${_recording} remote=${_remoteRecording} processing=${_processing}`);

  if (st === 'ready') {
    _updateRecordBtns('idle', 'Record Meeting');
    if (_lastFinishedMeeting) _openMeeting(_lastFinishedMeeting);
    else console.warn('[meetings] Record click: "ready" state but no finished meeting to open');
    return;
  }

  if (_processing) {
    console.log('[meetings] Record click ignored — still processing the last meeting');
    return;
  }

  if (_recording || _remoteRecording) {
    // The round stop button stops; clicking anywhere else on the recording pill
    // reopens the live meeting page.
    if (e.target.closest('.stop-btn')) { _stopMeeting(); return; }

    // MAIN OWNS THE RECORDER, so main is the truth. A flag that says we are
    // recording when main is not is the state that made this button dead.
    let reallyRecording = true;
    try { reallyRecording = !!(await window.electronAPI.meetingIsRecording()); }
    catch (err) { console.warn('[meetings] could not verify recording state:', err.message); }

    if (reallyRecording) { _showLivePanel(); return; }

    console.warn('[meetings] Record click: local state said recording, main says it is not — clearing and starting fresh');
    _recording = false;
    _remoteRecording = false;
    _processing = false;
    _stopTimer();
    _updateRecordBtns('idle', 'Record Meeting');
    // fall through and start
  }

  _confirmAndStart();
}

// Same confirmation step as the strip — shown in the overlay before recording.
async function _confirmAndStart() {
  // The dialog is an AWAIT with no floor under it. Until this line, a confirm
  // that was open and waiting, one dismissed with Escape, and a qmConfirm that
  // never resolved at all were the same thing in the log: nothing.
  console.log('[meetings] asking for confirmation before recording');
  const ok = await qmConfirm({
    title: 'Ready to record your meeting?',
    body: "We'll capture your mic and any active meeting audio. Stop anytime.",
    confirmText: 'Start recording',
  });
  // The confirm dialog is a real place a Record click can die: dismissed with
  // Escape, or a qmConfirm that never resolves because its host element is
  // missing. Both look identical from the outside — a button that does nothing.
  if (ok) _startRecording();
  else console.log('[meetings] start cancelled at the confirmation dialog');
}

$('mtgRecordBtn')?.addEventListener('click',  _onRecordClick);
$('mtgRecordBtn2')?.addEventListener('click', _onRecordClick);
$('mtgRecordBtn3')?.addEventListener('click', _onRecordClick);  // live meeting header pill

// Delete button in detail view
$('mtgDeleteBtn')?.addEventListener('click', async () => {
  if (!_currentMeeting?.id) return;
  if (!await qmConfirm({
    title: 'Delete this meeting?',
    body: 'This removes the recording, transcript and note. This cannot be undone.',
    confirmText: 'Delete',
    danger: true,
  })) return;
  try {
    const title = _meetingTitle(_currentMeeting);
    await window.electronAPI.meetingDelete(_currentMeeting.id);
    showOk('Meeting deleted', toastName(title));
    // Go back to list and refresh
    $('meetingDetailPanel').style.display = 'none';
    $('meetingsListPanel').style.display = '';
    _currentMeeting = null;
    await renderMeetings();
  } catch (err) { console.error('[meetings] Delete failed:', err.message); }
});

// Meeting state is driven ENTIRELY by main-process broadcasts so every surface
// (overlay, strip, pill) mirrors exactly — regardless of where Stop was clicked.
try {
  window.electronAPI.onMeetingRecordingChanged((data) => {
    if (data.starting) {
      // Connecting → show "Recording Meeting" (bystanders mark the session active).
      if (!_recording && !_remoteRecording) _remoteRecording = true;
      _stopTimer();
      _updateRecordBtns('starting', 'Recording Meeting');
    } else if (data.recording) {
      // Connected → switch to the timer (drives the initiator AND bystanders).
      if (!_recording && !_remoteRecording) _remoteRecording = true;
      _stopTimer();
      _updateRecordBtns('recording', '00:00');
      _startTimer();
      // Open the live meeting page — transcript + AI notes build here in real time.
      _resetLiveUI();
      _showLivePanel();
    } else if (data.processing) {
      // Stopped anywhere → summarizing. Show "Processing…".
      _recording = false;
      _remoteRecording = false;
      _processing = true;
      _stopTimer();
      _abortLocalRecorders();
      _startProcessingEta(data.processingSince, data.estimateMs);
      _hideLivePanel();
    } else {
      // recording:false with no processing → aborted (logout/error)
      _recording = false;
      _remoteRecording = false;
      _processing = false;
      _stopTimer();
      _abortLocalRecorders();
      _updateRecordBtns('idle', 'Record Meeting');
      _hideLivePanel();
      renderMeetings().catch(() => {});
    }
  });
} catch {}

// ── The meeting is recording ONE side ────────────────────────────────────────
//
// Screen & System Audio Recording is not granted (or the capture failed), so
// the other participants are absent from the transcript. Main has already put
// System Settings and the drag-to-grant bar on screen when `coached` is true;
// then the banner is enough. Otherwise — the bar was shown and dismissed
// earlier this boot — the window that pressed Record (`owner`) asks once, and
// "Open System Settings" brings the pane and the bar back. Bystander surfaces
// only ever show the banner.
const _SCREEN_PANE = 'Screen & System Audio Recording';
async function _openScreenPane() {
  try { await window.electronAPI.requestScreenRecordingPermission(); } catch {}
}
try { $('lmNoticeFix')?.addEventListener('click', _openScreenPane); } catch {}
try {
  window.electronAPI.onMeetingDegraded?.((data = {}) => {
    // The mic is sending silence (lib/micSilence.js): the user's own side is
    // missing. Only the window that pressed Record asks.
    if (data.reason === 'no-mic-audio') {
      if (!data.owner) return;
      qmConfirm({
        title: 'QuickMind can’t hear your microphone',
        body: 'QuickMind is hearing the other people in the call but nothing from your microphone, so your side isn’t being recorded. Check System Settings → Sound → Input: pick the mic you’re talking into and make sure its level moves when you speak. The meeting keeps recording either way.',
        confirmText: 'OK',
        cancelText: 'Dismiss',
      }).catch(() => {});
      return;
    }
    if (data.reason !== 'no-system-audio') return;
    const notice = $('lmNotice');
    if (notice) notice.hidden = false;
    if (!data.owner || data.coached) return;
    qmConfirm({
      title: 'Only your side is being recorded',
      body: `QuickMind can hear you, but not the other participants: ${_SCREEN_PANE} isn't turned on for QuickMind. The meeting keeps recording either way — turn it on, then restart QuickMind, and the next meeting captures both sides.`,
      confirmText: 'Open System Settings',
      cancelText: 'Keep going',
    }).then((yes) => { if (yes) _openScreenPane(); }).catch(() => {});
  });
} catch {}

// ── The engine changed mid-recording; start feeding it audio ────────────────
//
// Only one transition sends this: the macOS native speech helper died (Speech
// permission revoked, an Apple asset download that never finished, an
// entitlement problem) and main fell back to the bundled whisper engine.
//
// That fallback is why this listener has to exist. mac-native is started with
// captureMode 'none' — the renderer deliberately does NOT open the mic, so it
// can't contend with the Swift helper for the device. When main swaps engines,
// nothing here has changed: no mic, no system source, no PCM. The whisper
// children spawn, warm up, report `status=listening`, and receive silence for
// the rest of the meeting while the watchdog logs
//   ⚠ NO audio chunks for 3.0s — recording stalled
// once and then goes quiet. The meeting saves with an empty transcript.
try {
  window.electronAPI.onMeetingCaptureMode?.(async ({ captureMode } = {}) => {
    if (captureMode !== 'pcm') return;
    if (_pcm.active()) return;             // already streaming — nothing to do
    if (!_recording) return;               // not our recording to feed
    console.warn('[meetings] transcription engine changed mid-recording — starting PCM capture');
    // Re-ask for the source rather than closing over the one from start(): on
    // macOS it is null either way, and on Windows the display can have changed
    // in the minutes since the meeting began.
    let systemSourceId = null;
    try {
      const src = await window.electronAPI.meetingGetSystemSource();
      if (src) systemSourceId = src.sourceId;
    } catch {}
    await _startPcmCapture(systemSourceId);
  });
} catch {}

// Main saw nothing but zeros from the call's audio while the mic was live: the
// system-audio track died without ending. Re-acquire it (shared/pcmCapture.js).
try {
  window.electronAPI.onMeetingRestartSystemAudio?.(({ why } = {}) => {
    if (!_recording || !_pcm.active()) return;
    _pcm.restartSystem(why || 'main');
  });
} catch {}

// Meeting finished (summarized) anywhere → show "View Note" on the record button
// and refresh the list so the new note appears. Mirrors strip + pill.
try {
  window.electronAPI.onMeetingFinished((data) => {
    const id = data?.summary?.id;
    if (id && _handledFinishId === id) return; // dedup
    if (id) _handledFinishId = id;
    _recording = false;
    _remoteRecording = false;
    _processing = false;
    _stopTimer();
    renderMeetings().catch(() => {});
    if (data && data.success && data.summary) {
      _lastFinishedMeeting = { ...data.summary, started_at: data.startedAt || data.summary.started_at, duration_seconds: data.summary.duration_seconds ?? data.durationSeconds, transcript_json: data.segments || [] };
      _updateRecordBtns('ready', 'View Note');
    } else {
      _updateRecordBtns('idle', 'Record Meeting');
    }
  });
} catch {}

// ── Live meeting page ─────────────────────────────────────────────────────────
// Shown while recording; the transcript + AI notes fill in live via the
// meeting:live-segment / meeting:live-notes broadcasts.
function _showLivePanel() {
  const list = $('meetingsListPanel'), detail = $('meetingDetailPanel'), live = $('meetingLivePanel');
  if (list)   list.style.display = 'none';
  if (detail) detail.style.display = 'none';
  if (live)   live.style.display = '';
  try { window._qm_switchView && window._qm_switchView('meetingsView'); } catch {}
  // Coming (back) to the live page lands on the newest line — the page was hidden,
  // so nothing the reader scrolled to is being interrupted.
  const wrap = $('lmTranscript'); if (wrap) jumpToNewest(wrap, $('lmTxNewer'));
  // What QuickMind can see of the call right now: the line may have been sent
  // before this page was reset or opened.
  try {
    window.electronAPI.meetingLiveState?.().then((st) => { if (st && st.eyes) _renderEyes(st.eyes); }).catch(() => {});
  } catch {}
}

// ── What QuickMind can see of the call ───────────────────────────────────────
// One line under the header (meeting:eyes, lib/meetingEyes.js): who is there
// and who is talking while it watches; why it cannot see, and what to do, when
// it cannot. Names come from watching the call, so this is where "no names"
// gets explained while the user can still fix it.
function _renderEyes(eyes) {
  const box = $('lmEyes'), text = $('lmEyesText'), fix = $('lmEyesFix');
  if (!box || !text) return;
  if (!eyes || !eyes.text) { box.hidden = true; return; }
  text.textContent = eyes.text;
  box.dataset.tone = eyes.tone || 'quiet';
  if (fix) fix.hidden = eyes.action !== 'accessibility';
  box.hidden = false;
}
try {
  $('lmEyesFix')?.addEventListener('click', () => {
    try { window.electronAPI.requestAccessibilityPermission?.(); } catch {}
  });
} catch {}
try {
  window.electronAPI.onMeetingEyes?.((eyes) => { if (_recording || _remoteRecording) _renderEyes(eyes); });
} catch {}
function _hideLivePanel() {
  const live = $('meetingLivePanel'), list = $('meetingsListPanel');
  if (live) live.style.display = 'none';
  // Fall back to the list unless a detail view is already up.
  if (list && $('meetingDetailPanel')?.style.display === 'none') list.style.display = '';
}
// Back button: leave the live page for the meetings list WITHOUT stopping —
// recording keeps going, and the recording pill re-opens this page.
function _leaveLivePanel() {
  const live = $('meetingLivePanel'), detail = $('meetingDetailPanel'), list = $('meetingsListPanel');
  if (live) live.style.display = 'none';
  if (detail) detail.style.display = 'none';
  if (list) list.style.display = '';
  renderMeetings().catch(() => {});
}
function _resetLiveUI() {
  _lmClearTyping();
  const notice = $('lmNotice'); if (notice) notice.hidden = true;
  _renderEyes(null);
  const title = $('lmTitle'); if (title) title.textContent = 'Live meeting';
  const sum = $('lmSummary'); if (sum) sum.textContent = 'Notes will appear here as the meeting gets going…';
  const kp = $('lmKeypoints'); if (kp) kp.innerHTML = '';
  const t = $('lmTranscript'); if (t) t.innerHTML = '';
  const nw = $('lmTxNewer'); if (nw) nw.hidden = true;
  const tm = $('lmTimer'); if (tm) tm.textContent = '00:00';
  const rf = $('lmRefining'); if (rf) rf.hidden = true;
  const cs = $('lmChatScroll');
  if (cs) cs.innerHTML = '<div class="lm-msg ai">Ask me anything as the meeting goes — “what did we decide?”, “any action items for me?”</div>';
}
function _appendLiveSegment(seg) {
  const wrap = $('lmTranscript');
  if (!wrap || !seg || !seg.text) return;
  const speaker = String(seg.speaker || 'Speaker');
  const isMe = speaker.toLowerCase() === 'me';

  // STREAMING vs COMMITTED. A partial (`interim`) hypothesis from the streaming
  // engine UPDATES the in-progress line for its speaker instead of appending —
  // that is what makes the transcript flow word-by-word rather than in ticks. A
  // final commits that line (or starts a new one if none was open). Keyed by
  // speaker so Me and others can be mid-sentence at the same time.
  // Follow the newest line only if the reader is at the bottom (transcriptDock.js):
  // someone scrolled up to re-read is left alone, and told below that lines arrived.
  withFollow(wrap, () => {
    let line = wrap.querySelector(`.lm-tx-line.is-interim[data-spk="${CSS.escape(speaker)}"]`);
    if (!line) {
      line = document.createElement('div');
      line.dataset.spk = speaker;
      wrap.appendChild(line);
    }
    wrap.querySelector('.lm-tx-line.is-latest')?.classList.remove('is-latest');
    line.className = `lm-tx-line is-latest ${isMe ? 'is-me' : 'is-others'}${seg.interim ? ' is-interim' : ''}`;
    // Tag the line with its start time so LIVE diarization can find and relabel it
    // (the far-end lines land as "others" first, then the diarizer splits them into
    // Speaker 2/3…). The key is the segment start stringified the same way both
    // sides do it, so the map lookup matches exactly.
    if (Number.isFinite(seg.start)) line.dataset.start = String(seg.start);
    line.innerHTML = `<div class="lm-tx-speaker">${_esc(speaker)}</div><div class="lm-tx-text">${_esc(seg.text)}</div>`;
  }, { newer: $('lmTxNewer') });
}

// LIVE diarization relabel: the diarizer sends `labels` ({ startKey: "Speaker N" })
// for the far-end lines already on screen and `splits` ({ startKey: [pieces] })
// for a line that spans a speaker change, which becomes one piece per speaker.
// The actual DOM walk lives in the shared, jsdom-tested applyLiveRelabel so the
// "never touch Me / skip unknown lines / same split is a no-op" rules are pinned
// by a real test rather than only by source shape. A split makes the transcript
// taller, so if the user was at the newest line keep them there — the same
// follow rule as a new line, but a relabel is not "new lines", so no pill.
function _applyLiveRelabel(payload) {
  const wrap = $('lmTranscript');
  if (!wrap || !payload) return;
  withFollow(wrap, () => applyLiveRelabel(wrap, payload.labels, payload.splits, payload.removes));
}
// ── Typewriter caret ─────────────────────────────────────────────────────────
// A single blinking caret lives at the end of whatever the AI wrote last, and
// new bullets TYPE in behind it instead of popping in — the notes read like
// someone is actively writing them. Bullets queue and type sequentially; speed
// scales with the backlog so typing always finishes well before the next tick.
let _lmTypeQueue = [];   // [{el, html, active}] — head is the bullet being typed
let _lmTypeTimer = null;
function _lmCaret() {
  let c = document.getElementById('lmCaret');
  if (!c) { c = document.createElement('span'); c.id = 'lmCaret'; c.className = 'lm-caret'; }
  return c;
}
function _lmClearTyping() {
  if (_lmTypeTimer) { clearInterval(_lmTypeTimer); _lmTypeTimer = null; }
  _lmTypeQueue = [];
  document.getElementById('lmCaret')?.remove();
}
function _lmEnqueueType(el, html) {
  _lmTypeQueue.push({ el, html, active: false });
  if (!_lmTypeTimer) _lmTypePump();
}
// Rewrite of a bullet the model reworded: if it's still waiting to type, just
// retarget the job; if it's mid-type, restart it with the new text; otherwise
// swap the content in place (no animation — edits shouldn't flicker).
function _lmRetargetOrSwap(li, html) {
  li.dataset.md = html;
  const job = _lmTypeQueue.find((j) => j.el === li);
  if (job) {
    job.html = html;
    if (job.active) { job.active = false; clearInterval(_lmTypeTimer); _lmTypeTimer = null; _lmTypePump(); }
    return;
  }
  const hadCaret = !!li.querySelector('#lmCaret');
  li.innerHTML = html;
  if (hadCaret) li.appendChild(_lmCaret());
}
function _lmTypePump() {
  const job = _lmTypeQueue[0];
  if (!job) { _lmTypeTimer = null; return; }
  if (!job.el.isConnected) { _lmTypeQueue.shift(); _lmTypePump(); return; }
  job.active = true;
  // Materialize the final markup, then blank all its text and reveal it
  // progressively — inline tags (the action-item owner) survive the typing.
  job.el.innerHTML = job.html;
  const walker = document.createTreeWalker(job.el, NodeFilter.SHOW_TEXT);
  const parts = [];
  while (walker.nextNode()) parts.push({ node: walker.currentNode, text: walker.currentNode.nodeValue });
  for (const p of parts) p.node.nodeValue = '';
  const caret = _lmCaret();
  job.el.appendChild(caret);
  // Pace so the entire backlog clears in ~2s no matter how much one tick added.
  const backlog = _lmTypeQueue.reduce((s, j) => s + j.html.length, 0);
  const perTick = Math.max(2, Math.ceil(backlog / 120));
  let pi = 0, ci = 0;
  _lmTypeTimer = setInterval(() => {
    if (!job.el.isConnected || _lmTypeQueue[0] !== job || !job.active) {
      clearInterval(_lmTypeTimer); _lmTypeTimer = null;
      if (_lmTypeQueue[0] === job && job.active) _lmTypeQueue.shift();
      _lmTypePump(); return;
    }
    let left = perTick;
    while (left > 0 && pi < parts.length) {
      const p = parts[pi];
      const take = Math.min(left, p.text.length - ci);
      ci += take; left -= take;
      p.node.nodeValue = p.text.slice(0, ci);
      p.node.parentNode.insertBefore(caret, p.node.nextSibling); // caret rides the reveal point
      if (ci >= p.text.length) { pi++; ci = 0; }
    }
    // Keep the typing point in view — same near-bottom rule as the tick scroll.
    const sc = document.querySelector('#meetingLivePanel .lm-notes-scroll');
    if (sc && sc.scrollHeight - sc.scrollTop - sc.clientHeight < 120) sc.scrollTop = sc.scrollHeight;
    if (pi >= parts.length) {
      clearInterval(_lmTypeTimer); _lmTypeTimer = null;
      job.el.appendChild(caret);   // rest blinking at the end of what was written
      _lmTypeQueue.shift();
      _lmTypePump();
    }
  }, 16);
}

// Update the key-points DOM in place instead of rebuilding it. Recreating every
// node each tick replayed the bullet fade-in across the whole page, so each
// refine looked like a full refresh. Diffing means only genuinely new or edited
// nodes are (re)inserted — and only those animate. Returns true if anything
// actually changed (drives the auto-follow scroll).
function _diffLiveGroups(kp, groups) {
  let changed = false;
  const existing = new Map();
  for (const g of kp.querySelectorAll(':scope > .lm-group')) {
    const t = g.querySelector('.lm-group-title');
    if (t) existing.set(t.textContent, g);
  }
  let cursor = null;  // last placed group — keeps DOM order matching the model
  for (const spec of groups) {
    let g = existing.get(spec.heading);
    if (!g) {
      g = document.createElement('div');
      g.className = 'lm-group';
      const t = document.createElement('div');
      t.className = 'lm-group-title';
      t.textContent = spec.heading;
      g.appendChild(t);
      g.appendChild(document.createElement('ul'));
      kp.insertBefore(g, cursor ? cursor.nextSibling : kp.firstChild);
      changed = true;
    } else {
      existing.delete(spec.heading);
      // Move only if actually out of order — re-inserting replays the fade.
      if (g.previousElementSibling !== cursor) kp.insertBefore(g, cursor ? cursor.nextSibling : kp.firstChild);
    }
    const ul = g.querySelector('ul');
    const lis = ul.children;
    for (let i = 0; i < spec.items.length; i++) {
      if (i < lis.length) {
        // Compare against the stored target markup (dataset.md), not innerHTML —
        // the caret span lives inside a bullet and would break equality.
        const cur = ('md' in lis[i].dataset) ? lis[i].dataset.md : lis[i].innerHTML;
        if (cur !== spec.items[i]) { _lmRetargetOrSwap(lis[i], spec.items[i]); changed = true; }
      } else {
        const li = document.createElement('li');
        li.dataset.md = spec.items[i];
        ul.appendChild(li);
        _lmEnqueueType(li, spec.items[i]);  // types in behind the caret
        changed = true;
      }
    }
    while (lis.length > spec.items.length) { ul.removeChild(ul.lastElementChild); changed = true; }
    cursor = g;
  }
  for (const g of existing.values()) { g.remove(); changed = true; }
  return changed;
}

function _renderLiveNotes(notes) {
  if (!notes) return;
  // Auto-follow: keep the newest key points in view as the AI adds them — but
  // only when the user is already at/near the bottom. If they scrolled up to
  // re-read something, never yank them back down.
  const scroller = document.querySelector('#meetingLivePanel .lm-notes-scroll');
  const follow = scroller && (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90);
  // Auto-title once the AI names the meeting; keep "Live meeting" until then.
  const title = $('lmTitle');
  if (title && notes.title && String(notes.title).trim()) {
    const t = notes.title.trim();
    if (title.textContent !== t) title.textContent = t;
  }
  // Summary — update the text in place. Changing textContent doesn't replay the
  // fade-in, so an unchanged-or-refined summary no longer blinks every tick.
  const sum = $('lmSummary');
  if (sum && notes.summary && sum.textContent !== notes.summary) sum.textContent = notes.summary;
  // Key points: topic sections, then decisions + action items as their own groups.
  const kp = $('lmKeypoints');
  let changed = false;
  if (kp) {
    const groups = [];
    for (const sec of (notes.sections || [])) {
      if (!sec || !sec.heading) continue;
      const items = (sec.bullets || []).map(_esc);
      if (items.length) groups.push({ heading: String(sec.heading), items });
    }
    if ((notes.decisions || []).length) groups.push({ heading: 'Decisions', items: notes.decisions.map(_esc) });
    if ((notes.action_items || []).length) {
      groups.push({ heading: 'Action items', items: notes.action_items.map((a) => {
        const owner = a.owner ? ` — <b>${_esc(a.owner)}</b>` : '';
        const due = a.deadline ? ` (${_esc(a.deadline)})` : '';
        return `${_esc(a.task)}${owner}${due}`;
      }) });
    }
    if (groups.length) changed = _diffLiveGroups(kp, groups); // keep prior render if the tick produced nothing
  }
  if (follow && scroller && changed) {
    try { scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }); }
    catch { scroller.scrollTop = scroller.scrollHeight; }
  }
}
try {
  window.electronAPI.onMeetingLiveSegment?.((data) => { if (data?.segment) _appendLiveSegment(data.segment); });
  window.electronAPI.onMeetingLiveRelabel?.((data) => { _applyLiveRelabel(data); });
  window.electronAPI.onMeetingLiveNotes?.((data) => {
    const rf = $('lmRefining');
    if (data?.notes) { _renderLiveNotes(data.notes); if (rf) rf.hidden = true; }
    else if (data?.refining) { if (rf) rf.hidden = false; }
    else if (rf) rf.hidden = true;
  });
} catch {}
$('lmBackBtn')?.addEventListener('click', () => { try { _leaveLivePanel(); } catch {} });
// Transcript dock: follow-the-newest + "new lines" pill + the draggable top edge.
try {
  let storage = null;
  try { storage = window.localStorage; } catch {}
  wireTranscriptDock({
    dock: $('lmTranscriptDock'), wrap: $('lmTranscript'), grip: $('lmDockGrip'), newer: $('lmTxNewer'),
    notes: document.querySelector('#meetingLivePanel .lm-notes'), storage,
  });
} catch {}

// ── Live meeting AI chat (right column) ──────────────────────────────────────
function _lmAddMsg(role, text) {
  const scroll = $('lmChatScroll');
  if (!scroll) return null;
  const el = document.createElement('div');
  el.className = `lm-msg ${role}`;
  if (role === 'ai') {
    // AI bubbles get a dedicated text node so the final markdown render can't
    // wipe out file cards / image grids appended after the text.
    const t = document.createElement('span');
    t.className = 'lm-msg-text';
    t.textContent = text;
    el.appendChild(t);
    el._text = t;
  } else {
    el.textContent = text;
  }
  scroll.appendChild(el);
  scroll.scrollTop = scroll.scrollHeight;
  return el;
}
// Streamed answers arrive as plain text; render markdown once at the end so
// **bold**, lists, and headings display properly instead of as raw markers.
function _lmFinishMsg(el, raw) {
  if (!el || !el._text) return;
  const text = (raw !== undefined ? raw : el._raw) || '';
  if (text) { try { el._text.innerHTML = renderReply(text); } catch { el._text.textContent = text; } }
}
let _lmChatBusy = false;
let _lmActiveMsg = null;   // AI bubble currently being streamed into
let _lmStreamedAny = false;
async function _lmSendChat() {
  const input = $('lmChatInput');
  const q = (input?.value || '').trim();
  if (!q || _lmChatBusy) return;
  _lmChatBusy = true;
  input.value = '';
  input.style.height = 'auto';   // collapse back to one line after sending
  $('lmChatSend')?.classList.remove('is-active');
  _lmAddMsg('user', q);
  _lmActiveMsg = _lmAddMsg('ai', '…');
  _lmStreamedAny = false;
  try {
    const res = await window.electronAPI.meetingLiveChat?.(q);
    // Fallback: if no stream events arrived (older main proc), show the final answer.
    if (!_lmStreamedAny && _lmActiveMsg) {
      const answer = (res && (res.answer || res.text)) || "I couldn't get that — try again in a moment.";
      if (_lmActiveMsg._text) _lmFinishMsg(_lmActiveMsg, answer);
      else _lmActiveMsg.textContent = answer;
    }
  } catch {
    if (_lmActiveMsg && !_lmStreamedAny) (_lmActiveMsg._text || _lmActiveMsg).textContent = 'Something went wrong answering that.';
  } finally {
    // The stream's 'done' IPC event can land after this promise resolves (when
    // _lmActiveMsg is already null there) — make sure the markdown render runs.
    if (_lmStreamedAny) _lmFinishMsg(_lmActiveMsg);
    _lmChatBusy = false;
    _lmActiveMsg = null;
  }
}
// Streamed events from the main process: text chunks, generated files, images.
try {
  window.electronAPI.onMeetingLiveChatEvent?.((ev) => {
    if (!ev || !_lmActiveMsg) return;
    const scroll = $('lmChatScroll');
    if (ev.type === 'chunk' && ev.text) {
      if (!_lmStreamedAny) { _lmActiveMsg._raw = ''; (_lmActiveMsg._text || _lmActiveMsg).textContent = ''; _lmStreamedAny = true; }
      _lmActiveMsg._raw = (_lmActiveMsg._raw || '') + ev.text;
      (_lmActiveMsg._text || _lmActiveMsg).textContent = _lmActiveMsg._raw;
      if (scroll) scroll.scrollTop = scroll.scrollHeight;
    } else if (ev.type === 'done') {
      // Stream finished → replace the plain streamed text with rendered markdown.
      _lmFinishMsg(_lmActiveMsg);
      if (scroll) scroll.scrollTop = scroll.scrollHeight;
    } else if (ev.type === 'file' && ev.file && ev.file.filename) {
      const f = ev.file;
      const card = document.createElement('button');
      card.className = 'lm-file-card';
      card.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg><span>${_esc(f.filename)}</span><em>Save</em>`;
      card.addEventListener('click', async () => {
        try {
          const r = await window.electronAPI.downloadFile(f.filename, f.base64);
          if (r && r.success !== false) card.querySelector('em').textContent = 'Saved ✓';
        } catch { card.querySelector('em').textContent = 'Failed'; }
      });
      _lmActiveMsg.appendChild(document.createElement('br'));
      _lmActiveMsg.appendChild(card);
      if (scroll) scroll.scrollTop = scroll.scrollHeight;
    } else if (ev.type === 'images' && Array.isArray(ev.images) && ev.images.length) {
      const grid = document.createElement('div');
      grid.className = 'lm-img-grid';
      for (const img of ev.images.slice(0, 4)) {
        // Server image shape is { url, imageUrl, title }: imageUrl is the photo,
        // url is the source PAGE (html) — using it as an <img> src renders a
        // broken tile, which is exactly what the old fallback chain did.
        const src = img && (img.imageUrl || img.thumbnail || img.src);
        if (!src) continue;
        const el = document.createElement('img');
        el.src = src; el.loading = 'lazy';
        if (img.title) el.title = img.title;
        grid.appendChild(el);
      }
      if (grid.children.length) {
        _lmActiveMsg.appendChild(grid);
        if (scroll) scroll.scrollTop = scroll.scrollHeight;
      }
    }
  });
} catch {}
$('lmChatInput')?.addEventListener('input', (e) => {
  $('lmChatSend')?.classList.toggle('is-active', !!e.target.value.trim());
  // Auto-grow with the text (up to the CSS max-height), shrink back when cleared.
  e.target.style.height = 'auto';
  e.target.style.height = Math.min(e.target.scrollHeight, 80) + 'px';
});
$('lmChatInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); _lmSendChat(); }
});
$('lmChatSend')?.addEventListener('click', _lmSendChat);

// Expose for views.js runViewInit
window._qm_renderMeetings = renderMeetings;

// Start a recording from outside the Meetings view (the meeting-detected popup's
// "Record Meeting" button). Switches to Meetings so the user sees it recording.
window._qm_startMeetingRecording = () => {
  try { window._qm_switchView?.('meetingsView'); } catch {}
  try { _startRecording(); } catch (e) { console.warn('[meeting] start from prompt failed:', e?.message); }
};

// Open a specific meeting by id (used by the floating pill's "View Note").
// _openMeeting fetches the full transcript by id when only { id } is passed.
window._qm_openMeetingById = async (id) => {
  if (!id) return;
  try { await _openMeeting({ id }); } catch (e) { console.error('[meetings] openMeetingById failed:', e.message); }
};
