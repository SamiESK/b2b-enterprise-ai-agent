/* ══ HOME — DASHBOARD ══ */
import morphdom from 'morphdom';
import { State } from './state.js';
import { $, esc, escA, cleanPreview } from './utils.js';
import { getStats, saveStats } from './stats.js';
import { setNavCount } from './nav-counts.js';

// First dashboard render shows skeletons; later refreshes (after each command/
// dictation) patch the lists in place via morphdom — no skeleton flash, no
// 600ms delay, no scroll reset. Click handling is delegated (bound once) so
// morphdom reusing nodes never duplicates or drops listeners.
let _homeFirstRender = true;
let _homeChatsById = new Map();
let _homeDelegationBound = false;

// Replace a list's children with `html`, diffing so unchanged rows aren't touched.
function _patchList(listEl, html) {
  const wrapper = document.createElement(listEl.tagName);
  wrapper.innerHTML = html;
  morphdom(listEl, wrapper, { childrenOnly: true });
}

// Tag mapping from intent/title keywords
const TAG_MAP = [
  { re: /\brewrite\b/i,    cls: 'home-tag-rewrite',      label: 'Rewrite' },
  { re: /\btranslat/i,     cls: 'home-tag-translation',  label: 'Translation' },
  { re: /\bsummariz/i,     cls: 'home-tag-notes',        label: 'Notes' },
  { re: /\bbrainstorm/i,   cls: 'home-tag-brainstorm',   label: 'Brainstorm' },
  { re: /\bdraft\b/i,      cls: 'home-tag-draft',        label: 'Draft' },
  { re: /\b(explain|what|how|why)\b/i, cls: 'home-tag-qa', label: 'Q&A' },
];

function inferTag(title) {
  if (!title) return null;
  for (const t of TAG_MAP) { if (t.re.test(title)) return t; }
  return { cls: 'home-tag-general', label: 'General' };
}

function timeStr(ts) {
  const d = new Date(ts);
  const now = new Date();
  const todayStr = now.toDateString();
  const yestStr = new Date(now - 86400000).toDateString();
  const dStr = d.toDateString();
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (dStr === todayStr) return time;
  if (dStr === yestStr) return 'Yesterday ' + time;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + time;
}

function formatNum(n) {
  if (n >= 10000) return (n / 1000).toFixed(1) + 'k';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}

function getGreeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

function getDateLabel() {
  return new Date().toLocaleDateString(undefined, {
    weekday: 'long', month: 'long', day: 'numeric'
  }).toUpperCase();
}

export function updateHome() {
  renderDashboard();
}

// ── Daily brief card ──────────────────────────────────────────────────────────
// Fetched once per local day (module cache) — the server caches per-day too,
// so re-renders of Home never re-hit the LLM. Hidden entirely on quiet days.
// One line unless opened (the headline, and how many follow-ups), so it never
// pushes Home down; open, it lists the meetings and follow-ups. × hides it
// until the next day's brief.
let _briefCache = null;      // { dateKey, brief }
let _briefInFlight = false;
const BRIEF_OPEN = 'qm_brief_open';       // '1' when the card was left open
const BRIEF_HIDDEN = 'qm_brief_hidden';   // the date of the brief the user hid

const _pref = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
const _setPref = (k, v) => { try { localStorage.setItem(k, v); } catch { /* not remembered */ } };

const _BRIEF_CHEVRON = '<svg viewBox="0 0 12 12" fill="none" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const _BRIEF_X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';

function _briefDayLabel(dateStr) {
  try {
    const d = new Date(`${dateStr}T12:00:00`);
    const yest = new Date(Date.now() - 86400000);
    if (d.toDateString() === yest.toDateString()) return 'Yesterday';
    return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
  } catch { return dateStr; }
}

const _plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

function _briefHTML(b, open) {
  const c = b.counts || {};
  const stats = [
    c.meetings ? _plural(c.meetings, 'meeting') : '',
    c.dictations ? _plural(c.dictations, 'dictation') : '',
    c.chats ? _plural(c.chats, 'chat') : '',
  ].filter(Boolean).join(' · ');
  const meetings = (b.meetings || []).map((m) => `
    <button class="home-brief-mtg" data-meeting-id="${escA(m.id)}" title="Open meeting notes">
      ${esc(m.title)}${m.duration_min ? `<span class="home-brief-mtg-dur">${m.duration_min}m</span>` : ''}
    </button>`).join('');
  const items = b.action_items || [];
  const actions = items.slice(0, 6).map((a) => `
    <div class="home-brief-action" data-meeting-id="${escA(a.meeting_id || '')}" title="${escA(a.meeting_title || '')}">
      <span class="home-brief-action-dot"></span>
      <span class="home-brief-action-text">${esc(a.task)}</span>
    </div>`).join('');
  const more = items.length ? _plural(items.length, 'follow-up') : meetings ? _plural((b.meetings || []).length, 'meeting') : '';
  const line = b.headline || stats;
  return `
    <div class="home-brief-row">
      <span class="home-brief-tag">☀️ Daily brief</span>
      <span class="home-brief-day">${esc(_briefDayLabel(b.date))}</span>
      <span class="home-brief-headline" title="${escA(line)}">${esc(line)}</span>
      ${more ? `<button class="home-brief-more" data-brief-act="toggle" aria-expanded="${open}">${esc(more)}${_BRIEF_CHEVRON}</button>` : ''}
      <button class="home-brief-x" data-brief-act="hide" title="Hide until tomorrow" aria-label="Hide until tomorrow">${_BRIEF_X}</button>
    </div>
    ${more && open ? `<div class="home-brief-body">
      ${b.headline && stats ? `<div class="home-brief-stats">${esc(stats)}</div>` : ''}
      ${meetings ? `<div class="home-brief-mtgs">${meetings}</div>` : ''}
      ${actions ? `<div class="home-brief-actions">${actions}</div>` : ''}
    </div>` : ''}`;
}

function _drawBrief(card, brief) {
  const open = _pref(BRIEF_OPEN) === '1';
  card.innerHTML = _briefHTML(brief, open);
  card.classList.toggle('is-open', open);
  card.style.display = '';
}

async function _renderDailyBrief() {
  const card = $('homeBriefCard');
  if (!card) return;
  const todayKey = new Date().toDateString();
  if (!_briefCache || _briefCache.dateKey !== todayKey) {
    if (_briefInFlight) return;
    _briefInFlight = true;
    try {
      const r = await window.electronAPI.getDailyBrief?.();
      _briefCache = { dateKey: todayKey, brief: r?.brief || null };
    } catch { _briefCache = { dateKey: todayKey, brief: null }; }
    finally { _briefInFlight = false; }
  }
  const brief = _briefCache.brief;
  if (!brief || _pref(BRIEF_HIDDEN) === brief.date) { card.style.display = 'none'; return; }
  _drawBrief(card, brief);
  if (!card._qmBound) {
    card._qmBound = true;
    card.addEventListener('click', (e) => {
      const act = e.target.closest('[data-brief-act]')?.dataset.briefAct;
      const shown = _briefCache && _briefCache.brief;
      if (act && shown) {
        if (act === 'toggle') {
          _setPref(BRIEF_OPEN, _pref(BRIEF_OPEN) === '1' ? '0' : '1');
          _drawBrief(card, shown);
        } else if (act === 'hide') {
          _setPref(BRIEF_HIDDEN, shown.date);
          card.style.display = 'none';
        }
        return;
      }
      const el = e.target.closest('[data-meeting-id]');
      const id = el?.dataset.meetingId;
      if (!id) return;
      try {
        window._qm_switchView?.('meetingsView');
        setTimeout(() => window._qm_openMeetingById?.(id), 0);
      } catch {}
    });
  }
}

document.addEventListener('qm:stats-updated', () => updateHome());

const TYPING_WPM  = 40;   // average typing speed baseline
const SPEAKING_WPM = 150; // average speaking speed

function calcWeekInsight(dictEntries) {
  const now = Date.now();
  const weekStart = now - 7 * 24 * 60 * 60 * 1000;
  const weekEntries = dictEntries.filter(d => d.timestamp >= weekStart);
  if (weekEntries.length < 2) return null;

  let totalSavedMins = 0;
  let totalWords = 0;
  let totalSpeakingMins = 0;

  for (const d of weekEntries) {
    const words = (d.command || '').split(/\s+/).filter(Boolean).length;
    if (words < 5) continue;
    const speakMins  = words / SPEAKING_WPM;
    const typeMins   = words / TYPING_WPM;
    totalSavedMins  += typeMins - speakMins;
    totalWords      += words;
    totalSpeakingMins += speakMins;
  }

  if (totalSavedMins < 1) return null;

  const totalMins   = Math.round(totalSavedMins);
  const h = Math.floor(totalMins / 60);
  const m = totalMins % 60;
  const timeStr = h > 0 ? `${h}h ${m}m` : `${m}m`;
  const wordsK = totalWords >= 1000 ? `${(totalWords / 1000).toFixed(1)}k` : String(totalWords);
  const pctDictated = totalWords > 0 ? Math.round((totalWords / (totalWords + totalWords * 0.5)) * 100) : 0;

  return { timeStr, wordsK, pctDictated, sessions: weekEntries.length };
}

function _homeListSkeleton() {
  const widths = [70, 58, 74, 62, 55, 68];
  return widths.map(w => `
    <div style="padding:10px 18px;display:flex;align-items:center;justify-content:space-between;gap:16px;pointer-events:none;">
      <div style="flex:1;min-width:0;">
        <div class="mtg-skel" style="height:13px;width:${w}%;border-radius:4px;margin-bottom:7px;"></div>
        <div class="mtg-skel" style="height:10px;width:${Math.round(w * 0.65)}%;border-radius:4px;"></div>
      </div>
      <div class="mtg-skel" style="height:10px;width:44px;border-radius:4px;flex-shrink:0;"></div>
    </div>`).join('');
}

export async function renderDashboard() {
  // Daily brief card — independent fetch, never blocks the rest of the render.
  _renderDailyBrief().catch(() => {});

  // ── Greeting ──
  const dateEl = $('homeDate');
  const nameEl = $('homeGreetingName');
  if (dateEl) dateEl.textContent = getDateLabel();

  // The signed-in name, set by populateProfile (ipc-handlers.js)
  const firstName = (State.userName || '').split(' ')[0];
  if (nameEl) nameEl.textContent = firstName || '';

  // Update greeting text based on time of day
  const greetingEl = $('homeGreetingName')?.parentElement;
  if (greetingEl) {
    greetingEl.innerHTML = `${getGreeting()}, <span class="home-greeting-name" id="homeGreetingName">${esc(firstName || '')}</span>`;
  }

  // ── Show skeletons ONLY on the very first render ──
  // Subsequent refreshes (after a command/dictation) patch the lists in place,
  // so the dashboard updates live instead of flashing skeletons every time.
  const _firstRender = _homeFirstRender;
  if (_firstRender) {
    const skelHtml = _homeListSkeleton();
    const _skelChats = $('recentChatsList');
    const _skelDict  = $('recentDictationsList');
    if (_skelChats) _skelChats.innerHTML = skelHtml;
    if (_skelDict)  _skelDict.innerHTML  = skelHtml;

    // Stat card skeletons
    ['statChatsToday', 'statWordsDictated', 'statMicTime', 'statMeetings'].forEach(id => {
      const el = $(id);
      if (el) el.innerHTML = '<div class="mtg-skel" style="height:20px;width:48px;border-radius:5px;"></div>';
    });
    ['statChatsSub', 'statWordsSub', 'statMicSub', 'statMeetingsSub'].forEach(id => {
      const el = $(id);
      if (el) el.innerHTML = '<div class="mtg-skel" style="height:10px;width:60px;border-radius:4px;margin-top:4px;"></div>';
    });
  }

  // ── Load data (only the first render holds for the skeleton min-display time) ──
  const _skelMinDelay = _firstRender ? new Promise(r => setTimeout(r, 600)) : Promise.resolve();
  let aiHistory = [];
  try { aiHistory = await window.electronAPI.getChatHistory() || []; } catch (e) {}

  const stats = getStats();
  const dictEntries = (stats.history || []).filter(h => h.intent === 'dictation');

  // Wait for minimum skeleton time before replacing with real content (first render only)
  await _skelMinDelay;
  _homeFirstRender = false;

  // ── Insight banner ──
  const insightBanner = $('homeInsightBanner');
  const insightCta = $('homeInsightCta');
  if (insightBanner) {
    const insight = calcWeekInsight(dictEntries);
    if (insight) {
      $('insightTimeSaved').textContent = insight.timeStr;
      $('insightLabel').textContent = 'saved this week';
      $('insightSub').textContent = `You dictated ${insight.wordsK} words across ${insight.sessions} session${insight.sessions !== 1 ? 's' : ''} instead of typing them.`;
      $('insightTag').textContent = 'Insight';
      $('insightWeek').textContent = 'This week';
      if (insightCta) insightCta.style.visibility = '';
    } else {
      $('insightTimeSaved').textContent = 'Welcome';
      $('insightLabel').textContent = '';
      $('insightSub').textContent = 'Dictate, chat, or take meeting notes — your activity will show up here.';
      $('insightTag').textContent = 'Getting started';
      $('insightWeek').textContent = '';
      if (insightCta) insightCta.style.visibility = 'hidden';
    }
    _bindInsightCta(insightCta);
  }

  // ── Stats ──
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const chatsToday = stats.dailyCounts?.[today] || 0;
  const chatsYesterday = stats.dailyCounts?.[yesterday] || 0;
  const diff = chatsToday - chatsYesterday;

  $('statChatsToday').textContent = String(chatsToday);
  const chatsSub = $('statChatsSub');
  if (chatsSub) chatsSub.textContent = diff > 0 ? `+${diff} vs yesterday` : diff < 0 ? `${diff} vs yesterday` : '';

  const wordsTotal = stats.wordsProcessed || 0;
  $('statWordsDictated').textContent = formatNum(wordsTotal);
  const wordsSub = $('statWordsSub');
  if (wordsSub) {
    const minsSaved = Math.round(wordsTotal / 225); // ~225 words/min saved by dictation
    wordsSub.textContent = minsSaved > 0 ? `\u2248 ${minsSaved} min saved` : '';
  }

  // Mic time estimate: dictation entries * avg 15s each
  const micMins = Math.round(dictEntries.length * 0.25);
  $('statMicTime').textContent = micMins >= 60 ? `${Math.floor(micMins / 60)}h ${micMins % 60}m` : `${micMins}m`;
  const micSub = $('statMicSub');
  if (micSub) micSub.textContent = '';

  // Meetings: count from stats or use 0
  $('statMeetings').textContent = String(stats.meetingsCount || 0);
  const meetSub = $('statMeetingsSub');
  if (meetSub) meetSub.textContent = '';

  // ── Sidebar counts (nav-counts.js: Meetings and Rules fill themselves) ──
  setNavCount('navCountChats', aiHistory.length);

  // Fetch dictionary and snippets counts (non-blocking)
  try { window.electronAPI.getDictionary().then(d => setNavCount('navCountDictionary', d?.length || 0)).catch(() => {}); } catch {}
  try { window.electronAPI.getSnippets().then(s => setNavCount('navCountSnippets', s?.length || 0)).catch(() => {}); } catch {}

  // ── Recent chats (last 6) ──
  const chatsList = $('recentChatsList');
  const chatsCount = $('recentChatsCount');
  if (chatsList) {
    const recent = aiHistory.slice(0, 6);
    if (chatsCount) chatsCount.textContent = String(aiHistory.length);

    // Keep an id→session lookup for the delegated click handler.
    _homeChatsById = new Map(aiHistory.map(h => [String(h.id || ''), h]));

    if (!recent.length) {
      _patchList(chatsList, '<div class="qm-empty" style="padding:30px 16px;"><svg class="qm-empty__icon" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg><div class="qm-empty__title" style="font-size:13px;">No chats yet</div></div>');
    } else {
      const html = recent.map(h => {
        const title = (cleanPreview((h.title || '').replace(/^\[File:[^\]]+\]\s*/, '')) || 'Untitled chat').slice(0, 90);
        const time = timeStr(h.timestamp);
        const lastAI = (h.messages || []).slice().reverse().find(m => m.role === 'assistant');
        const preview = cleanPreview(lastAI?.content || '').slice(0, 100);
        return `<div class="home-col-item" data-id="${escA(h.id || '')}">
          <div class="home-col-item-body">
            <div class="home-col-item-title">${esc(title)}</div>
            ${preview ? `<div class="home-col-item-desc">${esc(preview)}</div>` : ''}
          </div>
          <div class="home-col-item-time">${time}</div>
        </div>`;
      }).join('');
      _patchList(chatsList, html);
    }
  }

  // ── Recent dictations (last 6) ──
  const dictList = $('recentDictationsList');
  const dictCount = $('recentDictationsCount');
  if (dictList) {
    const recent = dictEntries.slice(0, 6);
    if (dictCount) dictCount.textContent = String(dictEntries.length);

    if (!recent.length) {
      _patchList(dictList, '<div class="qm-empty" style="padding:30px 16px;"><svg class="qm-empty__icon" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/></svg><div class="qm-empty__title" style="font-size:13px;">No dictations yet</div></div>');
    } else {
      _patchList(dictList, recent.map(d => {
        const text = d.command || '';
        const title = text.length > 60 ? text.slice(0, 60) + '\u2026' : text;
        const time = timeStr(d.timestamp);
        const words = text.split(/\s+/).filter(Boolean).length;
        // Estimate duration: ~150 words/min spoken
        const secs = Math.max(1, Math.round(words / 2.5));
        const durStr = secs >= 60 ? `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}` : `0:${String(secs).padStart(2, '0')}`;

        const appLabel = d.app ? `<span class="home-dict-meta-sep">\u00B7</span><span>\u2192 ${esc(d.app)}</span>` : '';

        return `<div class="home-col-item" data-dict-ts="${d.timestamp}">
          <div class="home-col-item-body">
            <div class="home-col-item-title">${esc(title)}</div>
            <div class="home-dict-meta">
              <span>${durStr}</span>
              <span class="home-dict-meta-sep">\u00B7</span>
              <span>${words} words</span>
              ${appLabel}
            </div>
          </div>
          <div class="home-col-item-right">
            <div class="home-dict-copy-wrap">
              <button class="home-dict-copy" data-text="${escA(text)}">
                <svg class="home-dict-copy-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                <svg class="home-dict-check-icon" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
              </button>
            </div>
            <div class="home-col-item-time">${time}</div>
          </div>
        </div>`;
      }).join(''));
    }
  }

  _bindHomeListDelegation();
}

// "Learn more" on the Home insight banner — a static button (not part of a
// morphdom-diffed list), so a plain listener bound once is enough; guarded so
// re-rendering the dashboard doesn't attach a second one.
let _insightCtaBound = false;
function _bindInsightCta(btn) {
  if (_insightCtaBound || !btn) return;
  _insightCtaBound = true;
  btn.addEventListener('click', () => {
    if (typeof window._qm_switchView === 'function') window._qm_switchView('insightsView');
  });
}

// Delegated click handling for the recent-chats and recent-dictations lists.
// Bound once on the container, so morphdom re-using rows never duplicates or
// loses listeners. Chats open the conversation; dictation rows copy their text.
function _bindHomeListDelegation() {
  if (_homeDelegationBound) return;
  const chatsList = $('recentChatsList');
  const dictList  = $('recentDictationsList');
  if (chatsList) {
    chatsList.addEventListener('click', (e) => {
      const item = e.target.closest('.home-col-item[data-id]');
      if (!item) return;
      const session = _homeChatsById.get(String(item.dataset.id || ''));
      if (session && typeof window._qm_openConversation === 'function') window._qm_openConversation(session);
    });
  }
  if (dictList) {
    dictList.addEventListener('click', (e) => {
      const item = e.target.closest('.home-col-item');
      if (!item) return;
      const btn = item.querySelector('.home-dict-copy');
      if (!btn) return;
      try { window.electronAPI.copyToClipboard(btn.dataset.text || ''); }
      catch { navigator.clipboard.writeText(btn.dataset.text || '').catch(() => {}); }
      const wrap = btn.closest('.home-dict-copy-wrap');
      if (wrap) wrap.classList.add('home-dict-copied');
      item.classList.add('home-dict-item-copied');
      setTimeout(() => {
        if (wrap) wrap.classList.remove('home-dict-copied');
        item.classList.remove('home-dict-item-copied');
      }, 1500);
    });
  }
  if (chatsList || dictList) _homeDelegationBound = true;
}

// ── Kept for compat: old renderHomeFeed still exported ──
export function renderHomeFeed(filterText) {
  renderDashboard();
}

// ── Kept for compat: utility exports ──
export function sessionDurationStr(startIso, endIso) {
  if (!startIso) return null;
  const mins = Math.round((new Date(endIso || Date.now()) - new Date(startIso)) / 60000);
  if (mins < 1) return '< 1 min';
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60), m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function mdToHtml(text) {
  let s = esc(text);
  s = s.replace(/`([^`]+)`/g, '<code class="feed-code">$1</code>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/^(\d+)\.\s+(.+)$/gm, '<span class="feed-li"><span class="feed-li-num">$1.</span> $2</span>');
  s = s.replace(/^[-*]\s+(.+)$/gm, '<span class="feed-li"><span class="feed-li-num">\u2022</span> $1</span>');
  s = s.replace(/\n/g, '<br>');
  return s;
}

export function detectArtifact(text) {
  if (!text || text.length < 50) return null;
  if (/^subject\s*:/im.test(text)) return { type: 'email', label: 'Email' };
  if (/```[\s\S]{20,}```/.test(text)) return { type: 'code', label: 'Code' };
  if (/^dear\b/im.test(text) && /\b(sincerely|regards|best regards)\b/im.test(text)) return { type: 'letter', label: 'Letter' };
  return null;
}

export function makeFeedResponse(text) {
  if (!text) return '';
  const artifact = detectArtifact(text);
  if (artifact) {
    return `<div class="feed-response feed-response-artifact">
      <div class="feed-response-hdr"><span class="feed-artifact-label">${artifact.label}</span></div>
      <div class="feed-response-text">${mdToHtml(text)}</div>
    </div>`;
  }
  return `<div class="feed-response-plain">${mdToHtml(text)}</div>`;
}

export function renderFeedItem(item) { return ''; }
