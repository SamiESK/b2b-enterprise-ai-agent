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
  adminActivityView: 'Activity', adminKeysView: 'AI models & keys', adminSourcesView: 'Data sources',
  adminPeopleView: 'People & invites', adminPoliciesView: 'Policies',
};

export function runViewInit(viewId) {
  if (viewId === 'historyView')       {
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

const SUBVIEWS = {
  subscription: { view: 'profileView', select: '[data-acc-tab="subscription"]' },
  aimodel:      { view: 'settingsView', select: '[data-settings-tab="aimodel"]' },
  connect:      { view: 'settingsView', select: '[data-settings-tab="connect"]' },
  shortcuts:    { view: 'settingsView', select: '[data-settings-tab="general"]', scrollTo: '#settingsShortcuts' },
  support:      { view: 'helpView', scrollTo: '#qmTicketForm' },
  feedback:     { view: 'helpView', scrollTo: '#qmFeedback' },
  newChat:      { view: 'historyView', select: ['.chats-tab[data-chats-tab="chat"]', '#chatsNewBtn'], focus: '#chatsInputField' },
  newNote:      { view: 'notesView', select: '#ntNewBtn', focus: '#ntBodyEditor' },
};

const COMPANY_NOWHERE = new Set(['subscription', 'aimodel']);
function _isCompanyApp() {
  try { const b = window.qmBrand && window.qmBrand.get(); return !!(b && b.enterprise); } catch { return false; }
}

export function switchView(id) {
  if (COMPANY_NOWHERE.has(id) && _isCompanyApp()) id = 'profile';
  if (viewOff(id)) id = 'homeView';
  const sub = id === 'profile' ? { view: 'profileView', select: '[data-acc-tab="profile"]' } : SUBVIEWS[id];
  if (sub) {
    switchView(sub.view);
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

document.querySelectorAll('.home-col-link[data-view]').forEach(link => {
  link.addEventListener('click', () => switchView(link.dataset.view));
});


try {
  window.electronAPI.onNavigateToView((viewId) => {
    if (viewId) switchView(viewId);
  });
} catch {}

try {
  window.electronAPI.onOpenMeeting((meetingId) => {
    if (viewOff('meetingsView')) return;
    switchView('meetingsView');
    if (meetingId && typeof window._qm_openMeetingById === 'function') {
      setTimeout(() => window._qm_openMeetingById(meetingId), 0);
    }
  });
} catch {}

try {
  window.electronAPI.onOpenNote((noteId) => {
    switchView('notesView');
    if (noteId != null && typeof window._qm_openNoteById === 'function') {
      setTimeout(() => window._qm_openNoteById(noteId), 0);
    }
  });
} catch {}
