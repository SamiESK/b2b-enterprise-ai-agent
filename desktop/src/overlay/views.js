/* ══ VIEW SWITCHING ══ */
import { State } from './state.js';
import { $ } from './utils.js';
import { viewOff } from '../shared/company-features.js';

export const TITLES = {
  homeView: 'Home', historyView: 'Chats', miniStripView: 'Assistant',
  notesView: 'Notes', tasksView: 'Tasks', settingsView: 'Settings', helpView: 'Help',
  memoryView: 'Memory', snippetsView: 'Snippets', dictionaryView: 'Dictionary',
  integrationsView: 'Connect', meetingsView: 'Meetings', styleView: 'Styles & Rules',
  transformsView: 'Transforms', insightsView: 'Insights',
  dictationsView: 'Dictations', quickDotView: 'QuickDot',
  profileView: 'Profile',
  // A company's app, its admins only (organization.js, ADR 0037 addendum 2026-11-06).
  adminActivityView: 'Activity', adminKeysView: 'AI models & keys', adminSourcesView: 'Data sources',
  adminPeopleView: 'People & invites', adminPoliciesView: 'Policies',
};

export function runViewInit(viewId) {
  if (viewId === 'historyView')       {
    // Always show the History tab (not the Chat tab) when navigating to this view
    document.querySelectorAll('.chats-tab').forEach(t => t.classList.remove('active'));
    const histTab = document.querySelector('.chats-tab[data-chats-tab="history"]');
    if (histTab) histTab.classList.add('active');
    const histPanel = document.getElementById('chatsHistoryPanel');
    const chatPanel = document.getElementById('chatsChatPanel');
    if (histPanel) histPanel.style.display = '';
    if (chatPanel) chatPanel.style.display = 'none';
    if (typeof window._qm_renderHistory === 'function') window._qm_renderHistory();
  }
  if (viewId === 'meetingsView')      { if (typeof window._qm_renderMeetings === 'function') window._qm_renderMeetings(); }
  if (viewId === 'homeView')          { if (typeof window._qm_updateHome === 'function') window._qm_updateHome(); }
  if (viewId === 'settingsView')      { if (typeof window._qm_loadSettings === 'function') window._qm_loadSettings(); }
  if (viewId === 'miniStripView')     { if (typeof window._qm_msRenderTab === 'function') window._qm_msRenderTab(); }
  // Opening Notes shows the list, a note left open saved and closed (notes.js
  // enterNotesView). _qm_loadNotes only refreshes it: an AI note action calls
  // that, and must not close the note the user has open.
  if (viewId === 'notesView')         {
    if (typeof window._qm_enterNotes === 'function') window._qm_enterNotes();
    else if (typeof window._qm_loadNotes === 'function') window._qm_loadNotes();
  }
  if (viewId === 'tasksView')         { if (typeof window._qm_loadTasks === 'function') window._qm_loadTasks(); }
  if (viewId === 'memoryView')        { if (typeof window._qm_showMemoryPanel === 'function') window._qm_showMemoryPanel('map'); }
  if (viewId !== 'memoryView' && window._qm_3dMapInitialized) { if (typeof window._qm_destroyMemoryMap === 'function') window._qm_destroyMemoryMap(); }
  if (viewId === 'snippetsView')      { if (typeof window._qm_loadSnippetsView === 'function') window._qm_loadSnippetsView(); }
  if (viewId === 'dictionaryView')    { if (typeof window._qm_loadDictionaryView === 'function') window._qm_loadDictionaryView(); }
  if (viewId === 'integrationsView')  { if (typeof window._qm_loadIntegrations === 'function') window._qm_loadIntegrations(); }
  if (viewId === 'dictationsView')    { if (typeof window._qm_renderDictations === 'function') window._qm_renderDictations(); }
  if (viewId === 'quickDotView')      { if (typeof window._qm_loadQuickDotView === 'function') window._qm_loadQuickDotView(); }
  if (viewId === 'styleView')         { if (typeof window._qm_loadStyleView === 'function') window._qm_loadStyleView(); }
  if (viewId === 'profileView')       { if (typeof window._qm_loadProfile === 'function') window._qm_loadProfile(); }
  if (viewId === 'insightsView')      { if (typeof window._qm_loadInsights === 'function') window._qm_loadInsights(); }
  if (/^admin[A-Z]\w*View$/.test(viewId)) { if (typeof window._qm_loadAdminView === 'function') window._qm_loadAdminView(viewId); }
}

// Destinations that are a TAB inside a view rather than a view of their own.
// 'subscription' is what every Upgrade button asks for (the plan-limit card,
// the pill's limit notification, the Memory lock); spelling the two steps out
// at each call site is how they drift.
const SUBVIEWS = {
  subscription: { view: 'profileView', select: '[data-acc-tab="subscription"]' },
  // Settings → AI Model: where the user's own AI key lives (ADR 0022).
  aimodel:      { view: 'settingsView', select: '[data-settings-tab="aimodel"]' },
  // The menu bar menu's destinations (lib/trayMenu.js).
  connect:      { view: 'settingsView', select: '[data-settings-tab="connect"]' },
  shortcuts:    { view: 'settingsView', select: '[data-settings-tab="general"]', scrollTo: '#settingsShortcuts' },
  support:      { view: 'helpView', scrollTo: '#qmTicketForm' },
  feedback:     { view: 'helpView', scrollTo: '#qmFeedback' },
  // The Dock menu's (lib/trayMenu.js buildDockTemplate). Clicked in order: the
  // Chat tab, then New chat (which does nothing when the chat is already new).
  newChat:      { view: 'historyView', select: ['.chats-tab[data-chats-tab="chat"]', '#chatsNewBtn'], focus: '#chatsInputField' },
  // Straight into the body: an untitled note is titled from it (notes.js autoTitle).
  newNote:      { view: 'notesView', select: '#ntNewBtn', focus: '#ntBodyEditor' },
};

// A company's app (ADR 0037) has no plans and no model to choose: its people are
// never billed and run on the company's AI. A button that still asks for one of
// those pages (an own-key or upgrade prompt, a limit card) lands on the
// person's Profile, never on an empty page — a GOFSCO admin pressed "See plans"
// and got a blank Subscription tab (2026-11-02).
const COMPANY_NOWHERE = new Set(['subscription', 'aimodel']);
function _isCompanyApp() {
  try { const b = window.qmBrand && window.qmBrand.get(); return !!(b && b.enterprise); } catch { return false; }
}

export function switchView(id) {
  if (COMPANY_NOWHERE.has(id) && _isCompanyApp()) id = 'profile';
  // Meetings and QuickDot are not in a company's app (src/shared/company-features.js):
  // anything that still asks for their page lands on Home, never on a page with no way in.
  if (viewOff(id)) id = 'homeView';
  const sub = id === 'profile' ? { view: 'profileView', select: '[data-acc-tab="profile"]' } : SUBVIEWS[id];
  if (sub) {
    switchView(sub.view);
    // profile.js loads live plan data in the tab's own click handler.
    setTimeout(() => {
      for (const sel of [].concat(sub.select || [])) document.querySelector(sel)?.click();
      if (sub.focus) setTimeout(() => document.querySelector(sub.focus)?.focus(), 200);
      if (sub.scrollTo) setTimeout(() => document.querySelector(sub.scrollTo)?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
    }, 40);
    return;
  }
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  const v = $(id); if (v) v.classList.add('active');
  const b = document.querySelector(`.nav-btn[data-view="${id}"]:not([data-tab])`); if (b) b.classList.add('active');
  // An Admin page opened from elsewhere (the account menu): its entry sits at
  // the end of a long sidebar, so bring it into view.
  if (b && /^admin[A-Z]/.test(id)) { try { b.scrollIntoView({ block: 'nearest' }); } catch {} }
  runViewInit(id);
}
window._qm_switchView = switchView;

document.querySelectorAll('.nav-btn[data-view]').forEach(b => b.addEventListener('click', () => {
  const viewId = b.dataset.view, tab = b.dataset.tab;
  if (!viewId) return;
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(btn => btn.classList.remove('active'));
  const v = $(viewId); if (v) v.classList.add('active');
  b.classList.add('active');
  if (tab) {
    if (typeof window._qm_loadSettings === 'function') window._qm_loadSettings();
  } else {
    runViewInit(viewId);
  }
}));

// "All chats" / "All dictations" links in home columns
document.querySelectorAll('.home-col-link[data-view]').forEach(link => {
  link.addEventListener('click', () => switchView(link.dataset.view));
});

// ── Filling the screen means there is no desktop worth sampling ─────────────
// `.app` is a translucent surface over an 80px backdrop-filter, which is right
// for a floating window and wrong for one covering the display: the whole
// wallpaper gets blurred flat and averaged into every surface, so a coloured
// photo tints the entire product. The class swaps the glass for a flat
// surface — see css/overlay/02-layout.css and windowManager._macGlassForSize.
// NO MAXIMIZED-STATE SURFACE SWITCH. Six builds tried to detect "the window
// covers the screen" and swap the app between glass and a flat fill; between
// them they produced three appearances and never fixed the colour cast. The
// cast came from how much the window transmits, which is one number in
// 01-tokens.css (--bg-base), and that is where it is fixed. One surface, every
// size, nothing to detect.

// Navigate to a view from the strip (via IPC)
try {
  window.electronAPI.onNavigateToView((viewId) => {
    if (viewId) switchView(viewId);
  });
} catch {}

// Open a specific meeting note (from the floating pill's "View Note")
try {
  window.electronAPI.onOpenMeeting((meetingId) => {
    if (viewOff('meetingsView')) return;
    switchView('meetingsView');
    if (meetingId && typeof window._qm_openMeetingById === 'function') {
      // Defer so switchView's meetingsView init settles before opening the detail.
      setTimeout(() => window._qm_openMeetingById(meetingId), 0);
    }
  });
} catch {}

// Open a specific note (from a strip note action card)
try {
  window.electronAPI.onOpenNote((noteId) => {
    switchView('notesView');
    if (noteId != null && typeof window._qm_openNoteById === 'function') {
      setTimeout(() => window._qm_openNoteById(noteId), 0);
    }
  });
} catch {}
