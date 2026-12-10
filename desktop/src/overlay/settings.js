import { qmConfirm } from './dialog.js';
import { State } from './state.js';
import { $, showOk, showErr } from './utils.js';
import { loadMicDevices } from './microphone.js';
import { _coalescedSlider } from '../shared/coalesced-slider.js';
import * as glassShade from '../shared/glassShade.js';
import { scaleFromPercent, percentFromScale } from '../shared/strip-scale.js';
import { SHOW_COMING_SOON_INTEGRATIONS } from '../shared/flags.js';
import { loadAiApps } from './ai-apps.js';
import { loadOwnKey } from './own-key.js';
import { featureOff } from '../shared/company-features.js';
import { loadOrgSourcesMember } from './org-sources.js';
import { loadCompanySettings } from './company-settings.js';
import { paintDownloading, paintTopbarUpdate } from './update-button.js';

const TAB_TITLES = {
  general:   'General',
  ministrip: 'Assistant',
  connect:   'Connect',
  aimodel:   'AI Model',
  import:    'Import Chats',
};

const PANEL_MAP = {
  general:   'qmPanelGeneral',
  ministrip: 'qmPanelMinistrip',
  connect:   'qmPanelConnect',
  aimodel:   'qmPanelAimodel',
  import:    'qmPanelImport',
};

document.querySelectorAll('[data-settings-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.settingsTab;
    document.querySelectorAll('.qm-rail-item').forEach(b => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    document.querySelectorAll('.qm-settings__panel').forEach(p => p.classList.remove('is-active'));
    const panel = $(PANEL_MAP[tab]);
    if (panel) panel.classList.add('is-active');
    const titleEl = $('qmSettingsTitle');
    if (titleEl) titleEl.textContent = TAB_TITLES[tab] || tab;
    if (tab === 'connect') loadConnectTab();
    if (tab === 'aimodel') renderModelTab();
    if (tab === 'ministrip') loadMinistripPanel();
    if (tab === 'import') { try { window._qm_renderImportedConvs && window._qm_renderImportedConvs(); } catch {} }
  });
});



['qmSetShortcut', 'qmSetDictation', 'qmSetStripToggle'].forEach(id => {
  $(id).addEventListener('change', autoSaveSettings);
});

const _upd = { state: 'idle', version: '', percent: 0, error: '' };
const _UPD_ICON = {
  refresh: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
  check:   '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  down:    '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
};
function _renderUpdate() {
  _renderTopbarUpdate();
  const btn = $('qmUpdateBtn');
  if (!btn) return;
  const set = (cls, icon, label, title) => { btn.className = `qm-update-btn ${cls}`; btn.innerHTML = `${_UPD_ICON[icon] || ''}<span>${label}</span>`; btn.title = title || ''; btn.disabled = cls === 'is-busy'; };
  switch (_upd.state) {
    case 'checking':    return set('is-busy', 'refresh', 'Checking…');
    case 'none':        return set('is-ok', 'check', 'Up to date', 'This is the latest version');
    case 'available':   return set('is-available', 'down', `Update available${_upd.version ? ` — ${_upd.version}` : ''}`, 'Download the update');
    case 'downloading': return paintDownloading(btn, _upd.percent, _UPD_ICON.down);
    case 'downloaded':  return set('is-available', 'refresh', 'Installs automatically · Restart now', `Version ${_upd.version || ''} installs the next time QuickMind starts. Click to restart now.`);
    case 'deferred':    return set('is-busy', 'refresh', /meeting/i.test(_upd.why || '') ? 'Restarts after your meeting' : 'Restarts when this finishes', _upd.why || '');
    case 'error':       return set('is-error', 'refresh', "Couldn't check", _upd.error);
    case 'manual':      return set('is-available', 'down', 'Get the latest', 'This build updates from tryquickmind.com');
    case 'unavailable': return set('is-muted', 'refresh', 'Updates: installed app only', 'A development run has no updater');
    default:            return set('', 'refresh', 'Check for updates');
  }
}
function _renderTopbarUpdate() {
  const wrap = $('topbarUpdateWrap'), btn = $('topbarUpdateBtn');
  if (wrap && btn) paintTopbarUpdate(wrap, btn, _upd, _UPD_ICON);
}
function _setUpdate(patch) { Object.assign(_upd, patch); _renderUpdate(); }
function _isCompanyApp() {
  try { const b = window.qmBrand && window.qmBrand.get(); return !!(b && b.enterprise); } catch { return false; }
}
async function _initVersionFooter() {
  const el = $('qmAppVersion');
  if (el && window.electronAPI.getAppVersion) {
    try {
      const v = await window.electronAPI.getAppVersion();
      el.textContent = `QuickMind ${v.version}${v.commit ? ` (${v.commit})` : ''}${v.packaged ? '' : ' · dev'}`;
      el.title = v.commit ? `Build ${v.commit}` : '';
    } catch { el.textContent = 'QuickMind'; }
  }
  try {
    const st = window.electronAPI.getUpdateState ? await window.electronAPI.getUpdateState() : null;
    if (st && st.status) _setUpdate({ state: st.status, version: st.version || '', percent: st.percent || 0 });
    else _renderUpdate();
  } catch { _renderUpdate(); }
}
async function _onUpdatePress() {
  try {
    if (_upd.state === 'available') { _setUpdate({ state: 'downloading', percent: 0 }); const r = await window.electronAPI.downloadUpdate(); if (r && r.ok === false) _setUpdate({ state: 'error', error: r.error || '' }); return; }
    if (_upd.state === 'downloaded') {
      const r = await window.electronAPI.installUpdate();
      if (r && r.deferred) _setUpdate({ state: 'deferred', why: r.deferred });
      return;
    }
    if (_upd.state === 'manual') {
      if (_upd.url || !_isCompanyApp()) await window.electronAPI.openExternalUrl(_upd.url || 'https://tryquickmind.com/download');
      return;
    }
    if (_upd.state === 'checking' || _upd.state === 'downloading' || _upd.state === 'deferred') return;
    _setUpdate({ state: 'checking' });
    const r = await window.electronAPI.checkForUpdate();
    if (r && r.ok === false) {
      if (r.manual) _setUpdate({ state: 'manual', url: r.url, error: r.error || '' });
      else _setUpdate({ state: /No handler|not registered|unavailable/i.test(r.error || '') ? 'unavailable' : 'error', error: r.error || '' });
    }
    setTimeout(() => { if (_upd.state === 'checking') _setUpdate({ state: 'error', error: 'No answer from the update server' }); }, 20000);
  } catch (e) {
    _setUpdate({ state: /No handler/i.test(e?.message || '') ? 'unavailable' : 'error', error: e?.message || '' });
  }
}
$('qmUpdateBtn')?.addEventListener('click', _onUpdatePress);
$('topbarUpdateBtn')?.addEventListener('click', _onUpdatePress);
window.electronAPI?.onUpdateAvailable?.(({ version } = {}) => _setUpdate({ state: 'available', version: version || '' }));
window.electronAPI?.onUpdateNone?.(() => _setUpdate({ state: 'none' }));
window.electronAPI?.onUpdateManual?.(({ url } = {}) => _setUpdate({ state: 'manual', url: url || '' }));
window.electronAPI?.onUpdateProgress?.(({ percent } = {}) => _setUpdate({ state: 'downloading', percent: percent || 0 }));
window.electronAPI?.onUpdateDownloaded?.(({ version } = {}) => _setUpdate({ state: 'downloaded', version: version || '' }));
window.electronAPI?.onUpdateError?.(({ message } = {}) => {
  if (_upd.state !== 'checking' && _upd.state !== 'downloading') return;
  if (!_isCompanyApp() && /latest(-mac)?\.yml|404|Cannot find|ENOENT|status code 4\d\d/i.test(message || '')) _setUpdate({ state: 'manual', error: message || '' });
  else _setUpdate({ state: 'error', error: message || '' });
});
document.addEventListener('DOMContentLoaded', () => { _initVersionFooter(); });

async function renderVoiceProfiles() {
  const list = $('qmVoiceProfilesList');
  if (!list || !window.electronAPI.voiceProfilesList) return;
  let r = null;
  try { r = await window.electronAPI.voiceProfilesList(); } catch { r = null; }
  const people = (r && r.people) || [];
  const btn = $('qmVoiceProfilesRemoveAll');
  if (btn) btn.disabled = !people.length;
  if (!people.length) { list.innerHTML = '<div class="qm-voice-empty">Nobody yet — names are learned from meetings.</div>'; return; }
  list.innerHTML = people.map((p) => `
    <div class="qm-voice-row" data-name="${_escAttr(p.name)}">
      <span class="qm-voice-name">${_escHtml(p.name)}</span>
      <span class="qm-voice-meta">${p.n} meeting${p.n === 1 ? '' : 's'} · ${Math.round((p.seconds || 0) / 60)} min</span>
      <button class="qm-voice-remove" type="button" title="Forget this voice">Remove</button>
    </div>`).join('');
  list.querySelectorAll('.qm-voice-remove').forEach((b) => b.addEventListener('click', async () => {
    const name = b.closest('.qm-voice-row')?.dataset.name;
    if (!name) return;
    try { await window.electronAPI.voiceProfilesRemove(name); } catch {}
    renderVoiceProfiles();
  }));
}
const _escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const _escAttr = _escHtml;
$('qmVoiceProfilesRemoveAll')?.addEventListener('click', async () => {
  try { await window.electronAPI.voiceProfilesRemoveAll(); showOk('Voice profiles removed'); } catch (e) { showErr('Could not remove: ' + (e.message || 'unknown error')); }
  renderVoiceProfiles();
});
document.addEventListener('DOMContentLoaded', () => { renderVoiceProfiles(); });

$('qmWipeAllData').addEventListener('click', async () => {
  if (!await qmConfirm({
    title: 'Wipe all your data?',
    body: 'This permanently deletes everything — conversations, memories, dictation logs, dictionary, snippets, notes and stats.',
    confirmText: 'Wipe everything',
    danger: true,
    badge: 'Double confirm · two-step',
  })) return;
  if (!await qmConfirm({
    title: 'This cannot be undone',
    body: 'Your data will be permanently deleted. Continue?',
    confirmText: 'Wipe everything',
    danger: true,
  })) return;
  try {
    await window.electronAPI.wipeAllData();
    localStorage.clear();
    showOk('All data wiped');
    renderVoiceProfiles();
    setTimeout(() => location.reload(), 600);
  } catch (e) {
    showErr('Failed to wipe data: ' + (e.message || 'unknown error'));
  }
});
try {
  $('wipeAllDataBtn').addEventListener('click', () => $('qmWipeAllData').click());
} catch {}

let _saveDebounce = null;
let _defaultShortcut = '';
export function autoSaveSettings() {
  clearTimeout(_saveDebounce);
  _saveDebounce = setTimeout(async () => {
    try {
      const stripHotkey = $('qmSetStripToggle').value.trim();
      await window.electronAPI.saveStripSettings({ stripHotkey });
      try { $('setStripToggle').value = stripHotkey; } catch {}
    } catch {}
    try {
      await window.electronAPI.saveSettings({
        shortcut: $('qmSetShortcut').value.trim() || _defaultShortcut || (/Mac/.test(navigator.platform || '') ? 'RightCommand' : 'RightCtrl'),
        dictationShortcut: $('qmSetDictation').value.trim(),
      });
      try { $('setShortcut').value = $('qmSetShortcut').value; } catch {}
      try { $('setDictation').value = $('qmSetDictation').value; } catch {}
    } catch {}
    showOk('Settings saved');
  }, 400);
}

export async function loadSettings() {
  try {
    const s = await window.electronAPI.getSettings();
    _defaultShortcut = s.defaultShortcut || '';
    $('qmSetShortcut').value = s.shortcut || '';
    $('qmSetDictation').value = s.dictationShortcut || '';
    State.vadSilenceMs = s.vadSilenceMs || State.vadSilenceMs;
    State.vadMaxSeconds = s.vadMaxSeconds || State.vadMaxSeconds;

    try { $('setShortcut').value = s.shortcut || ''; } catch {}
    try { $('setDictation').value = s.dictationShortcut || ''; } catch {}
    try { $('toggleFloatingBtn').classList.toggle('on', s.floatingBtnEnabled !== false); } catch {}
    try { $('toggleMagicDot').classList.toggle('on', s.magicDotEnabled === true); } catch {}
    try { $('toggleLaunchAtLogin').classList.toggle('on', s.launchAtLogin !== false); } catch {}

    try { $('qmToggleMagicDot').classList.toggle('is-on', s.magicDotEnabled === true); } catch {}
    try { $('qmToggleLaunchAtLogin').classList.toggle('is-on', s.launchAtLogin !== false); } catch {}

    if (s.preferredModel) {
      _selectedModel = s.preferredModel;
    }
  } catch {}

  try { await loadMicDevices(); } catch {}

  try {
    const ss = await window.electronAPI.getStripSettings();
    $('qmSetStripToggle').value = ss.stripHotkey || '';
    try { $('setStripToggle').value = ss.stripHotkey || ''; } catch {}
  } catch {}

  try { await renderPermissions(); startPermsPolling(); } catch {}
}


const _AUTOMATION_LABELS = {
  systemEvents: 'App Control — System Events',
  chrome: 'App Control — Google Chrome',
  safari: 'App Control — Safari',
  arc: 'App Control — Arc',
  edge: 'App Control — Microsoft Edge',
  brave: 'App Control — Brave',
};
let _permsPolling = null;

function _permRow({ label, sub, state, fixLabel, onFix, chip, busyLabel, rerender }) {
  const colors = { granted: '#34D399', denied: '#F87171', ask: '#FBBF24' };
  const chipText = chip || (state === 'granted' ? 'Granted' : state === 'denied' ? 'Denied' : 'Not asked');
  const row = document.createElement('div');
  row.className = 'qm-row qm-row--top';
  row.innerHTML = `
    <div class="qm-row__main">
      <div class="qm-row__label">${label}</div>
      <div class="qm-row__sub">${sub}</div>
    </div>
    <div class="qm-row__control" style="display:flex;align-items:center;gap:10px;">
      <span style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:${colors[state] || colors.ask};">
        <svg width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="${colors[state] || colors.ask}"/></svg>${chipText}
      </span>
    </div>`;
  if (state !== 'granted' && onFix) {
    const btn = document.createElement('button');
    btn.className = 'qm-mictest__btn';
    btn.textContent = fixLabel || (state === 'denied' ? 'Open Settings' : 'Enable');
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = busyLabel || 'Requesting…';
      try { await onFix(); } catch {}
      setTimeout(() => (rerender || renderPermissions)().catch(() => {}), 800);
    });
    row.querySelector('.qm-row__control').appendChild(btn);
  }
  return row;
}

async function renderPermissions() {
  const section = $('qmPermsSection'); const list = $('qmPermsList');
  if (!section || !list) return;
  let p;
  try { p = await window.electronAPI.checkPermissions(); } catch { return; }
  const api = window.electronAPI;
  const tri = (v) => v === 'granted' ? 'granted' : v === 'not-determined' ? 'ask' : 'denied';

  if (p && p.platform === 'win32') {
    if (featureOff('voice')) { section.style.display = 'none'; list.replaceChildren(); return; }
    section.style.display = '';
    list.replaceChildren(_permRow({
      label: 'Microphone (Windows privacy)',
      sub: 'Settings → Privacy & security → Microphone — both "Microphone access" and "Let desktop apps access your microphone" must be on.',
      state: tri(p.mic), fixLabel: 'Open Settings',
      onFix: () => api.openPrivacyPane('Win_Microphone'),
    }));
    return;
  }
  if (!p || p.platform !== 'darwin') { section.style.display = 'none'; return; }
  section.style.display = '';
  const rows = [];

  if (!featureOff('voice')) rows.push(_permRow({
    label: 'Microphone', sub: featureOff('meetings') ? 'Voice commands and dictation.' : 'Voice commands, dictation, and meeting capture.',
    state: tri(p.mic),
    onFix: () => p.mic === 'not-determined' ? api.requestMicPermission() : api.openPrivacyPane('Privacy_Microphone'),
  }));
  rows.push(_permRow({
    label: 'Screen & System Audio Recording', sub: featureOff('meetings') ? 'Screen context for your questions.' : 'Screen context for your questions, and hearing the other side of meetings.',
    state: tri(p.screen),
    onFix: () => api.openPrivacyPane('Privacy_ScreenCapture'),
  }));
  rows.push(_permRow({
    label: 'Accessibility', sub: 'Hotkey detection from anywhere on your Mac.',
    state: p.accessibility ? 'granted' : 'denied',
    onFix: () => api.requestAccessibilityPermission(),
  }));
  const auto = p.automation || {};
  for (const [key, st] of Object.entries(auto)) {
    if (!_AUTOMATION_LABELS[key]) continue;
    if (key !== 'systemEvents' && (st === 'not-running' || st === 'unknown')) continue;
    const shown = (key === 'systemEvents' && (st === 'not-running' || st === 'unknown')) ? 'not-determined' : st;
    rows.push(_permRow({
      label: _AUTOMATION_LABELS[key],
      sub: key === 'systemEvents'
        ? 'Pastes answers into the app you\'re working in and detects the focused app.'
        : 'Reads the active tab for context and brings the browser forward when pasting.',
      state: tri(shown),
      onFix: () => api.requestAutomationPermission(key),
    }));
  }
  if (p.chromeJsAe && p.chromeJsAe !== 'not-running') {
    rows.push(_permRow({
      label: 'Chrome Page Reading (JavaScript from Apple Events)',
      sub: 'Unlocks reading a page\'s complete text. QuickMind can switch it on for the Chrome profile you\'re using — per profile, one click.',
      state: p.chromeJsAe === 'granted' ? 'granted' : 'ask', fixLabel: 'Enable',
      onFix: () => api.chromeJsAeHelp(),
    }));
  }
  if (p.safariJsAe === 'granted' || p.safariJsAe === 'off') {
    const on = p.safariJsAe === 'granted';
    rows.push(_permRow({
      label: 'Safari Meeting Names (JavaScript from Apple Events)',
      sub: 'Shows who\'s speaking in Google Meet calls in Safari, and lets QuickMind read whole pages there. QuickMind opens the setting and points at it; you make the one click.',
      state: on ? 'granted' : 'ask', chip: on ? 'On' : 'Off', fixLabel: 'Set Up', busyLabel: 'Opening Safari…',
      onFix: () => api.safariJsAeHelp(),
    }));
  }
  rows.push(_permRow({
    label: 'Full Disk Access (optional)', sub: 'Lets QuickMind answer questions about your iMessage conversations.',
    state: p.fullDisk ? 'granted' : 'ask', fixLabel: 'Open Settings',
    onFix: () => api.requestFullDiskAccess(),
  }));

  list.replaceChildren(...rows);
}

function startPermsPolling() {
  if (_permsPolling) return;
  _permsPolling = setInterval(() => {
    const panel = $('qmPanelGeneral');
    if (!panel || !panel.classList.contains('is-active') || !panel.offsetParent) return;
    renderPermissions().catch(() => {});
  }, 3000);
}


async function loadMinistripPanel() {
  loadCompanySettings().catch(() => {});
  try {
    const ss = await window.electronAPI.getStripSettings();
    const cfg = {
      autoDismiss: true, dismissDelay: 7, autoReplace: false,
      autoCopy: false, alwaysShow: false, opacity: 100,
      position: 'bottom-center', ...ss,
    };
    $('qmToggleAutoDismiss').classList.toggle('is-on', cfg.autoDismiss !== false);
    $('qmToggleAutoCopy').classList.toggle('is-on', !!cfg.autoCopy);
    $('qmToggleAutoReplace').classList.toggle('is-on', !!cfg.autoReplace);
    $('qmToggleAlwaysShow').classList.toggle('is-on', !!cfg.alwaysShow);
    $('qmDismissDelay').value = cfg.dismissDelay || 7;
    $('qmDismissDelayVal').textContent = (cfg.dismissDelay || 7) + 's';
    $('qmDismissDelayLabel').textContent = cfg.dismissDelay || 7;
    updateDismissRangeState();
  } catch {}
  try {
    const s = await window.electronAPI.getSettings();
    $('qmToggleLaunchAtLogin').classList.toggle('is-on', s.launchAtLogin !== false);
    $('qmToggleMagicDot').classList.toggle('is-on', s.magicDotEnabled === true);
    $('qmToggleFloatingPill').classList.toggle('is-on', s.floatingBtnEnabled !== false);
    $('qmToggleNotifySound')?.classList.toggle('is-on', s.notificationSound !== false);
    $('qmToggleDailyBrief')?.classList.toggle('is-on', s.dailyBriefNotify !== false);
  } catch {}
  loadAssistantSection().catch(() => {});
}


const _ASSIST_INTRO_KEY = 'qm_assistant_intro_seen';
let _assistantAllowed = true;

async function _assistantPlanAllows() {
  try {
    if (!window.__qmPlan) {
      const r = await window.electronAPI.getSubscription();
      window.__qmPlan = r && (r.subscription || r);
    }
    return !(window.__qmPlan && window.__qmPlan.assistant === false);
  } catch { return true; }
}

function _assistantOptions(on) {
  $('qmAssistantOptions')?.classList.toggle('is-off', !on);
}

async function renderAssistantPerms() {
  const host = $('qmAssistantPerms');
  if (!host) return;
  let p;
  try { p = await window.electronAPI.checkPermissions(); } catch { return; }
  if (!p || p.platform !== 'darwin') { host.replaceChildren(); return; }
  const auto = p.automation || {};
  const rows = [
    ['messages', 'Use Messages', 'Sends the texts you approve. macOS asks once.'],
    ['contacts', 'Look up Contacts', 'Finds who you mean by name. Your contacts stay on this Mac.'],
  ].map(([key, label, sub]) => {
    const st = auto[key] === 'granted' ? 'granted' : auto[key] === 'denied' ? 'denied' : 'ask';
    return _permRow({
      label, sub, state: st,
      fixLabel: st === 'denied' ? 'Open Settings' : 'Allow',
      busyLabel: 'Asking macOS…',
      onFix: () => window.electronAPI.requestAutomationPermission(key),
      rerender: renderAssistantPerms,
    });
  });
  host.replaceChildren(...rows);
}

async function loadAssistantSection() {
  const section = $('qmAssistantSection');
  if (!section) return;
  let s = {};
  try { s = await window.electronAPI.getSettings(); } catch { return; }
  const supported = !!s.assistantSupported;
  section.style.display = supported ? '' : 'none';
  $('qmMinistripBehaviorHeading')?.classList.toggle('qm-heading--first', !supported);
  if (!supported) return;
  _assistantAllowed = await _assistantPlanAllows();
  const on = s.assistantEnabled === true && _assistantAllowed;
  $('qmToggleAssistant').classList.toggle('is-on', on);
  $('qmToggleAssistant').disabled = !_assistantAllowed;
  $('qmAssistantPlanBadge').hidden = _assistantAllowed;
  $('qmAssistantSub').textContent = _assistantAllowed
    ? 'QuickMind shows you who and what before anything is sent, and Esc stops it at any time.'
    : 'QuickMind Assistant comes with Pro. Upgrade under Account › Subscription to turn it on.';
  $('qmToggleAssistantSpeak').classList.toggle('is-on', s.assistantSpeakQuestions !== false);
  $('qmToggleAssistantMic').classList.toggle('is-on', s.assistantMicAnswers !== false);
  _assistantOptions(on);
  renderAssistantPerms().catch(() => {});
}

wireToggle('qmToggleAssistant', async () => {
  const btn = $('qmToggleAssistant');
  const on = btn.classList.contains('is-on');
  if (on && !_assistantAllowed) { btn.classList.remove('is-on'); return; }
  if (on) {
    let seen = false;
    try { seen = localStorage.getItem(_ASSIST_INTRO_KEY) === '1'; } catch {}
    if (!seen) {
      const yes = await qmConfirm({
        title: 'Turn on QuickMind Assistant?',
        body: 'Ask QuickMind to do something and it does it in your apps while you watch, starting with texting people from Messages.',
        checklist: [
          'It shows you who and what before anything is sent, every time.',
          'If it needs to know something, it asks you out loud. Answer by voice, tap or typing.',
          'Esc stops it at any moment.',
          'It never touches password managers, Terminal or System Settings.',
          'macOS asks once to let QuickMind use Messages and Contacts.',
        ],
        confirmText: 'Turn on',
        cancelText: 'Not now',
        icon: 'buddy',
        tone: 'blue',
      });
      if (!yes) { btn.classList.remove('is-on'); return; }
      try { localStorage.setItem(_ASSIST_INTRO_KEY, '1'); } catch {}
    }
  }
  try {
    await window.electronAPI.saveSettings({ assistantEnabled: on });
    _assistantOptions(on);
    if (on) renderAssistantPerms().catch(() => {});
  } catch {
    btn.classList.toggle('is-on', !on);
    showErr("Couldn't save that. Try again.");
  }
});
wireToggle('qmToggleAssistantSpeak', async () => {
  const on = $('qmToggleAssistantSpeak').classList.contains('is-on');
  try { await window.electronAPI.saveSettings({ assistantSpeakQuestions: on }); } catch {}
});
wireToggle('qmToggleAssistantMic', async () => {
  const on = $('qmToggleAssistantMic').classList.contains('is-on');
  try { await window.electronAPI.saveSettings({ assistantMicAnswers: on }); } catch {}
});

function updateDismissRangeState() {
  const alwaysShow = $('qmToggleAlwaysShow').classList.contains('is-on');
  const dismissOn = $('qmToggleAutoDismiss').classList.contains('is-on');
  const dismissRow = $('qmToggleAutoDismiss').closest('.qm-row');
  if (dismissRow) {
    dismissRow.style.opacity = alwaysShow ? '0.38' : '1';
    dismissRow.style.pointerEvents = alwaysShow ? 'none' : '';
  }
  $('qmDismissRangeWrap').classList.toggle('is-disabled', alwaysShow || !dismissOn);
}

function saveMinistripSettings() {
  clearTimeout(_msSaveTimer);
  _msSaveTimer = setTimeout(async () => {
    try {
      const cfg = {
        autoDismiss: $('qmToggleAutoDismiss').classList.contains('is-on'),
        dismissDelay: parseInt($('qmDismissDelay').value, 10),
        autoCopy: $('qmToggleAutoCopy').classList.contains('is-on'),
        autoReplace: $('qmToggleAutoReplace').classList.contains('is-on'),
        alwaysShow: $('qmToggleAlwaysShow').classList.contains('is-on'),
        position: 'bottom-center',
      };
      await window.electronAPI.saveStripSettings(cfg);
      try { $('msToggleAutoDismiss').classList.toggle('on', cfg.autoDismiss); } catch {}
      try { $('msToggleAutoReplace').classList.toggle('on', cfg.autoReplace); } catch {}
      try { $('msToggleAutoCopy').classList.toggle('on', cfg.autoCopy); } catch {}
      try { $('msDismissDelay').value = cfg.dismissDelay; } catch {}
      try { $('msDismissDelayVal').textContent = cfg.dismissDelay + 's'; } catch {}
    } catch {}
    showOk('Settings saved');
  }, 400);
}
let _msSaveTimer = null;

function wireToggle(id, onChange) {
  $(id).addEventListener('click', () => {
    $(id).classList.toggle('is-on');
    if (onChange) onChange();
  });
}

wireToggle('qmToggleAutoDismiss', () => { updateDismissRangeState(); saveMinistripSettings(); });
wireToggle('qmToggleAutoCopy', saveMinistripSettings);
wireToggle('qmToggleAutoReplace', saveMinistripSettings);
wireToggle('qmToggleAlwaysShow', () => { updateDismissRangeState(); saveMinistripSettings(); });

(async () => {
  try {
    const s = await window.electronAPI.getSettings();
    const row = $('qmLiquidGlassRow');
    if (!row || !s.liquidGlassSupported) return;
    row.style.display = '';
    $('qmToggleLiquidGlass').classList.toggle('is-on', !!s.liquidGlass);
    const sub = $('qmLiquidGlassSub');
    if (sub && s.liquidGlassNote) sub.textContent = `Off on this Mac: ${s.liquidGlassNote}. Switch it on to use it anyway; QuickMind restarts.`;
  } catch {}
})();
wireToggle('qmToggleLiquidGlass', async () => {
  const on = $('qmToggleLiquidGlass').classList.contains('is-on');
  const sub = $('qmLiquidGlassSub');
  try {
    await window.electronAPI.saveSettings({ liquidGlass: on });
    if (sub) sub.textContent = 'Restarting QuickMind…';
    setTimeout(() => { try { window.electronAPI.relaunchApp(); } catch {} }, 600);
  } catch {
    $('qmToggleLiquidGlass').classList.toggle('is-on', !on);
    if (sub) sub.textContent = "Couldn't save that. Try again.";
  }
});

wireToggle('qmToggleLaunchAtLogin', async () => {
  const enabled = $('qmToggleLaunchAtLogin').classList.contains('is-on');
  try { await window.electronAPI.saveSettings({ launchAtLogin: enabled }); } catch {}
  try { $('toggleLaunchAtLogin').classList.toggle('on', enabled); } catch {}
});

wireToggle('qmToggleMagicDot', async () => {
  const enabled = $('qmToggleMagicDot').classList.contains('is-on');
  try { await window.electronAPI.saveSettings({ magicDotEnabled: enabled }); } catch {}
  try { $('toggleMagicDot').classList.toggle('on', enabled); } catch {}
});

wireToggle('qmToggleFloatingPill', async () => {
  const enabled = $('qmToggleFloatingPill').classList.contains('is-on');
  try { await window.electronAPI.saveSettings({ floatingBtnEnabled: enabled }); } catch {}
});

wireToggle('qmToggleNotifySound', async () => {
  const enabled = $('qmToggleNotifySound').classList.contains('is-on');
  try { await window.electronAPI.saveSettings({ notificationSound: enabled }); } catch {}
});

wireToggle('qmToggleDailyBrief', async () => {
  const enabled = $('qmToggleDailyBrief').classList.contains('is-on');
  try { await window.electronAPI.saveSettings({ dailyBriefNotify: enabled }); } catch {}
});


$('qmDismissDelay').addEventListener('input', e => {
  const v = e.target.value;
  $('qmDismissDelayVal').textContent = v + 's';
  $('qmDismissDelayLabel').textContent = v;
});
$('qmDismissDelay').addEventListener('change', saveMinistripSettings);

(() => {
  const slider = $('qmGlassTint');
  const label  = $('qmGlassTintVal');
  if (!slider || !label) return;

  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
  const writeTint = (css, alpha) => {
    const m = /^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([\d.]+)\s*\)$/.exec(css);
    const bare = Number.isFinite(alpha) ? String(alpha) : (m ? m[1] : null);
    document.documentElement.style.setProperty('--bg-base', css);
    if (bare !== null) document.documentElement.style.setProperty('--bg-alpha', bare);
    try {
      localStorage.setItem('qm-bg-base', css);
      if (bare !== null) localStorage.setItem('qm-bg-alpha', bare);
    } catch {}
  };
  const liquid = () => document.documentElement.classList.contains('qm-liquid-glass');
  const setLocal = (t) => {
    if (!isMac) return;
    const sh = glassShade.shade(t, { liquid: liquid() });
    if (sh) writeTint(glassShade.css(t, { liquid: liquid() }), sh.darkA);
  };
  const MIN = isMac ? 0 : 70;
  slider.min = String(MIN);
  if (Number(slider.value) < MIN) slider.value = String(MIN);
  const showValue = (v) => { label.textContent = String(v); };
  showValue(Number(slider.value));

  try {
    window.electronAPI.onGlassTintCss(({ css, alpha, vars } = {}) => {
      if (vars && Object.prototype.hasOwnProperty.call(vars, '--qm-win-shade')) {
        const v = vars['--qm-win-shade'];
        if (v) document.documentElement.style.setProperty('--qm-win-shade', v);
        else document.documentElement.style.removeProperty('--qm-win-shade');
      }
      if (!css) return;
      writeTint(css, Number(alpha));
    });
  } catch { }

  const tintLive = _coalescedSlider((alpha) => window.electronAPI.setGlassTintLive(alpha));

  slider.addEventListener('input', () => {
    showValue(Number(slider.value));
    const a = Number(slider.value) / 100;
    setLocal(a);
    tintLive(a);
  });

  (async () => {
    try {
      const s = await window.electronAPI.getSettings();
      const a = Number(s && s.glassTint);
      if (Number.isFinite(a)) {
        slider.value = String(Math.max(MIN, Math.round(a * 100)));
        showValue(Number(slider.value));
        setLocal(a);
      }
    } catch {}
  })();
})();

(() => {
  const slider = $('qmStripScale');
  const label  = $('qmStripScaleVal');
  if (!slider || !label) return;

  let opened = false;

  const scaleLive = _coalescedSlider((value) => window.electronAPI.setStripScaleLive(value));

  slider.addEventListener('input', () => {
    label.textContent = slider.value + '%';
    const scale = scaleFromPercent(slider.value);
    if (!opened) {
      opened = true;
      try { window.electronAPI.setStripScale(scale, true); } catch {}
      return;
    }
    scaleLive(scale);
  });
  slider.addEventListener('change', async () => {
    opened = false;
    try {
      const applied = await window.electronAPI.setStripScale(scaleFromPercent(slider.value), false, true);
      if (Number.isFinite(applied)) label.textContent = percentFromScale(applied) + '%';
    } catch {}
  });

  (async () => {
    try {
      const s = await window.electronAPI.getStripScale();
      if (Number.isFinite(s)) {
        const pct = percentFromScale(s);
        slider.value = String(pct);
        label.textContent = pct + '%';
      }
    } catch {}
  })();
})();

(() => {
  const sel = $('qmUiScale');
  const sub = $('qmUiScaleSub');
  if (!sel) return;

  const AUTO_SUB = "Auto sizes the app for the display it's on — bigger on ultrawide and large 4K screens.";
  const describe = (mode, applied) => {
    if (!sub) return;
    sub.textContent = (mode === 'auto' && Number.isFinite(applied))
      ? `${AUTO_SUB} Currently ${Math.round(applied * 100)}%.`
      : AUTO_SUB;
  };

  sel.addEventListener('change', async () => {
    try {
      const applied = await window.electronAPI.setUiScale(sel.value);
      describe(sel.value, applied);
    } catch {}
  });

  (async () => {
    try {
      const r = await window.electronAPI.getUiScale();
      if (!r) return;
      const mode = (r.mode === undefined || r.mode === null || r.mode === '') ? 'auto' : String(r.mode);
      if ([...sel.options].some(o => o.value === mode)) sel.value = mode;
      describe(mode, r.applied);
    } catch {}
  })();
})();

try {
  window.electronAPI.onMagicDotChanged((enabled) => {
    try { $('toggleMagicDot').classList.toggle('on', enabled); } catch {}
    try { $('qmToggleMagicDot').classList.toggle('is-on', enabled); } catch {}
  });
} catch {}


const _intIconBase = 'assets/integrations/';
const INT_PROVIDERS = {
  google:      { name: 'Google',          desc: 'Calendar, Gmail & Drive',            color: '#4285F4', letter: 'G',  cat: 'Productivity',   icon: _intIconBase + 'Google_Favicon_2025.svg', ready: true,
                 reconnectWhy: 'Reconnect to allow saving files to Google Drive' },
  microsoft:   { name: 'Microsoft 365',   desc: 'Outlook, Calendar & OneDrive',       color: '#00A4EF', letter: 'M',  cat: 'Productivity',   icon: _intIconBase + 'Microsoft_logo.svg', companyOnly: true,
                 reconnectWhy: 'Reconnect: your organization’s Microsoft 365 app changed, or it was granted fewer permissions than it needs (your IT grants them in Microsoft Entra)' },
  notion:      { name: 'Notion',          desc: 'Pages, databases & workspaces',      color: '#191919', letter: 'N',  cat: 'Docs',           icon: _intIconBase + 'Notion-logo.svg' },
  slack:       { name: 'Slack',           desc: 'Messages, channels & threads',       color: '#4A154B', letter: 'S',  cat: 'Messaging',      icon: _intIconBase + 'Slack_icon_2019.svg' },
  github:      { name: 'GitHub',          desc: 'Issues, pull requests & repos',      color: '#24292E', letter: 'G',  cat: 'Development',    icon: _intIconBase + 'github-icon.svg' },
  linear:      { name: 'Linear',          desc: 'Issues, cycles & project tracking',  color: '#5E6AD2', letter: 'L',  cat: 'Development',    icon: _intIconBase + 'linear-dark.svg' },
  jira:        { name: 'Jira',            desc: 'Issues, sprints & project boards',   color: '#0052CC', letter: 'J',  cat: 'Development',    icon: _intIconBase + 'jira.svg' },
  hubspot:     { name: 'HubSpot',         desc: 'Contacts, deals & CRM data',         color: '#FF7A59', letter: 'H',  cat: 'CRM',            icon: _intIconBase + 'hubspot-icon.svg' },
  salesforce:  { name: 'Salesforce',      desc: 'Leads, opportunities & accounts',    color: '#00A1E0', letter: 'S',  cat: 'CRM',            icon: _intIconBase + 'Salesforce.com_logo.svg' },
  dropbox:     { name: 'Dropbox',         desc: 'Files, folders & shared content',    color: '#0061FF', letter: 'D',  cat: 'Productivity',   icon: _intIconBase +  'dropbox-icon.svg' },
};

let _intConnected = new Set();
let _intReconnect = new Set();
let _intAccount = new Map();
let _intPolling = null;
let _msReady = null;
let _msAdmin = false;

const _intReady = (meta) => !!(meta.ready || (meta.companyOnly && _isCompanyApp()));
const _accountsOf = (list) => new Map(list.filter(i => i && i.account).map(i => [i.provider, String(i.account)]));

async function loadConnectTab() {
  try {
    const list = await window.electronAPI.listIntegrations();
    _intConnected = new Set(list.map(i => i.provider));
    _intReconnect = new Set(list.filter(i => i && i.needsReconnect).map(i => i.provider));
    _intAccount = _accountsOf(list);
  } catch {}
  if (_isCompanyApp()) {
    try {
      const r = await window.electronAPI.entMicrosoft?.();
      _msReady = r && r.ok ? !!r.ready : null;
      _msAdmin = !!(r && r.ok && r.admin);
    } catch { _msReady = null; }
  }
  renderConnectTab();
  startConnectPolling();
  if (_isCompanyApp()) { loadOrgSourcesMember(); return; }
  loadMcpServersTab();
  loadAiApps();
}

function startConnectPolling() {
  if (_intPolling) return;
  _intPolling = setInterval(async () => {
    const panel = $('qmPanelConnect');
    if (!panel || !panel.classList.contains('is-active')) return;
    try {
      const list = await window.electronAPI.listIntegrations();
      const newSet = new Set(list.map(i => i.provider));
      const newRe = new Set(list.filter(i => i && i.needsReconnect).map(i => i.provider));
      const changed = newSet.size !== _intConnected.size || [...newSet].some(p => !_intConnected.has(p))
        || newRe.size !== _intReconnect.size || [...newRe].some(p => !_intReconnect.has(p));
      if (changed) { _intConnected = newSet; _intReconnect = newRe; _intAccount = _accountsOf(list); renderConnectTab(); }
    } catch {}
    if (_mcpServers.some(s => s.status === 'pending')) loadMcpServersTab();
  }, 3000);
}

function renderConnectTab(filter) {
  const list = $('qmConnectList');
  if (!list) return;
  const q = (filter || '').toLowerCase();

  const allApps = Object.entries(INT_PROVIDERS)
    .map(([id, meta]) => ({ id, ...meta, ready: _intReady(meta), connected: _intConnected.has(id), needsReconnect: _intReconnect.has(id), account: _intAccount.get(id) || '' }))
    .filter(a => !q || a.name.toLowerCase().includes(q) || a.cat.toLowerCase().includes(q) || a.desc.toLowerCase().includes(q));

  const connected = allApps.filter(a => a.connected);
  const unset = (a) => a.id === 'microsoft' && a.companyOnly && _msReady === false;
  const available = allApps.filter(a => !a.connected && a.ready);
  const soon      = SHOW_COMING_SOON_INTEGRATIONS ? allApps.filter(a => !a.connected && !a.ready) : [];

  const sectionHead = (label, count) =>
    `<div style="margin-top:24px;margin-bottom:6px;font-size:14px;font-weight:600;color:rgba(255,255,255,0.92);">${label}${count != null ? ` <span style="font-weight:400;color:rgba(255,255,255,0.42);font-size:12px;">${count}</span>` : ''}</div>`;

  let html = '';
  if (connected.length) {
    html += sectionHead('Connected', connected.length).replace('margin-top:24px;', '');
    connected.forEach(a => { html += appRowHTML(a, 'connected'); });
  }
  if (available.length) {
    html += sectionHead('Available');
    available.forEach(a => { html += appRowHTML(a, unset(a) ? 'unset' : 'available'); });
  }
  if (soon.length) {
    html += sectionHead('Coming soon');
    soon.forEach(a => { html += appRowHTML(a, 'soon'); });
  }
  if (!connected.length && !available.length && !soon.length) {
    html = '<div style="color:rgba(255,255,255,0.4);font-size:13px;text-align:center;padding:40px 0;">No matching integrations.</div>';
  }
  list.innerHTML = html;

  list.querySelectorAll('.qm-btn-connect').forEach(btn => {
    btn.addEventListener('click', async () => {
      const provider = btn.dataset.provider;
      btn.textContent = 'Opening…'; btn.disabled = true;
      try { await window.electronAPI.connectIntegration(provider); } catch {}
      setTimeout(() => { btn.textContent = btn.dataset.reconnect ? 'Reconnect' : 'Connect'; btn.disabled = false; }, 5000);
    });
  });
  list.querySelectorAll('.qm-btn-disconnect').forEach(btn => {
    btn.addEventListener('click', async () => {
      const provider = btn.dataset.provider;
      const meta = INT_PROVIDERS[provider];
      if (!await qmConfirm({
        title: `Disconnect ${meta?.name || provider}?`,
        body: 'QuickMind will lose access until you reconnect.',
        confirmText: 'Disconnect',
        icon: 'plug',
      })) return;
      btn.textContent = 'Removing…'; btn.disabled = true;
      try { await window.electronAPI.disconnectIntegration(provider); } catch {}
      _intConnected.delete(provider);
      renderConnectTab(q);
    });
  });
}

function appRowHTML(app, state) {
  const tile = app.icon
    ? `<div class="qm-app-row__tile" style="background:transparent;"><img src="${app.icon}" style="width:100%;height:100%;object-fit:contain;border-radius:8px;" alt="${app.name}"></div>`
    : `<div class="qm-app-row__tile" style="background:${app.color};">${app.letter}</div>`;
  let action;
  if (state === 'connected' && app.needsReconnect) {
    action = `<div class="qm-app-row__status" title="${_mcpEscHtml(app.reconnectWhy || 'Reconnect to allow everything it needs')}"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><circle cx="5" cy="5" r="4" fill="#F59E0B"/></svg>Update needed</div>
         <button class="qm-btn-connect" data-provider="${app.id}" data-reconnect="1">Reconnect</button>`;
  } else if (state === 'connected') {
    action = `<div class="qm-app-row__status"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><circle cx="5" cy="5" r="4" fill="#34D399"/></svg>Connected</div>
         <button class="qm-btn-disconnect" data-provider="${app.id}">Disconnect</button>`;
  } else if (state === 'soon') {
    action = `<span class="qm-app-row__soon">Coming Soon</span>`;
  } else if (state === 'unset') {
    action = `<span class="qm-app-row__soon" title="${_mcpEscHtml(_msAdmin ? 'Set it up in Admin › Data sources › Microsoft 365' : 'Your admin sets it up for everyone')}">Not set up</span>`;
  } else {
    action = `<button class="qm-btn-connect" data-provider="${app.id}">Connect</button>`;
  }
  return `<div class="qm-app-row${state === 'soon' ? ' qm-app-row--soon' : ''}">${tile}
    <div class="qm-app-row__body">
      <div class="qm-app-row__name-row">
        <span class="qm-app-row__name">${app.name}</span>
        <span class="qm-app-row__cat">${app.cat}</span>
      </div>
      <div class="qm-app-row__desc">${app.desc}${state === 'connected' && app.account ? ` · ${_mcpEscHtml(app.account)}` : ''}</div>
      ${state === 'unset' ? `<div class="qm-app-row__desc qm-src__why">${_msAdmin ? 'Set it up first in Admin › Data sources › Microsoft 365, with your IT.' : 'Your admin hasn’t set it up for your organization yet.'}</div>` : ''}
    </div>
    ${action}
  </div>`;
}

$('qmConnectSearch').addEventListener('input', e => renderConnectTab(e.target.value));


let _mcpServers = [];
let _mcpAdding = false;

function _mcpEscHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function _mcpSectionEl() {
  let el = $('mcpConnectSection');
  if (el) return el;
  const list = $('qmConnectList');
  if (!list || !list.parentElement) return null;
  el = document.createElement('div');
  el.id = 'mcpConnectSection';
  const anchor = $('aiAppsSection') || list;
  anchor.parentElement.insertBefore(el, anchor.nextSibling);
  return el;
}

async function loadMcpServersTab() {
  try {
    _mcpServers = await window.electronAPI.listMcpServers();
  } catch {
    _mcpServers = [];
  }
  renderMcpSection();
}

function renderMcpSection() {
  const el = _mcpSectionEl();
  if (!el) return;

  const sectionHead = (label) =>
    `<div style="margin-top:24px;margin-bottom:6px;font-size:14px;font-weight:600;color:rgba(255,255,255,0.92);">${label}</div>`;

  const row = (s) => {
    const desc = s.status === 'connected'
      ? `${s.toolCount} tool${s.toolCount === 1 ? '' : 's'}`
      : (s.status === 'error' ? _mcpEscHtml(s.lastError || 'Connection failed') : 'Waiting for authorization…');
    const status = s.status === 'connected'
      ? `<div class="qm-app-row__status"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><circle cx="5" cy="5" r="4" fill="#34D399"/></svg>Connected</div>`
      : (s.status === 'error' ? `<span class="qm-app-row__soon" style="color:#f87171;">Error</span>` : `<span class="qm-app-row__soon">Pending</span>`);
    return `<div class="qm-app-row">
    <div class="qm-app-row__tile" style="background:#6b5cff;">🔌</div>
    <div class="qm-app-row__body">
      <div class="qm-app-row__name-row"><span class="qm-app-row__name">${_mcpEscHtml(s.name)}</span></div>
      <div class="qm-app-row__desc">${desc}</div>
    </div>
    ${status}
    <button class="qm-btn-disconnect" data-mcp-remove="${s.id}">Remove</button>
  </div>`;
  };

  const addForm = `<div class="qm-app-row" id="mcpAddForm" style="flex-direction:column;align-items:stretch;gap:8px;${_mcpAdding ? '' : 'display:none;'}">
    <input id="mcpNameInput" type="text" placeholder="Name (e.g. Notion)" style="padding:8px;border-radius:8px;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:inherit;" />
    <input id="mcpUrlInput" type="text" placeholder="https://your-mcp-server.example.com/mcp" style="padding:8px;border-radius:8px;border:1px solid rgba(255,255,255,0.12);background:rgba(255,255,255,0.04);color:inherit;" />
    <div style="display:flex;gap:8px;justify-content:flex-end;">
      <button class="qm-btn-disconnect" id="mcpAddCancel">Cancel</button>
      <button class="qm-btn-connect" id="mcpAddConfirm">Add</button>
    </div>
  </div>`;

  const addRow = `<div class="qm-app-row" id="mcpAddTile" style="${_mcpAdding ? 'display:none;' : 'cursor:pointer;'}">
    <div class="qm-app-row__tile" style="background:rgba(255,255,255,0.08);">+</div>
    <div class="qm-app-row__body"><div class="qm-app-row__name-row"><span class="qm-app-row__name">Add MCP Server</span></div></div>
  </div>`;

  el.innerHTML = sectionHead('MCP Servers') + _mcpServers.map(row).join('') + addRow + addForm;

  $('mcpAddTile')?.addEventListener('click', () => { _mcpAdding = true; renderMcpSection(); $('mcpNameInput')?.focus(); });
  $('mcpAddCancel')?.addEventListener('click', () => { _mcpAdding = false; renderMcpSection(); });
  $('mcpAddConfirm')?.addEventListener('click', async () => {
    const name = $('mcpNameInput')?.value.trim();
    const url = $('mcpUrlInput')?.value.trim();
    if (!name || !url) { showErr('Couldn’t add server', 'Name and server URL are required.'); return; }
    const btn = $('mcpAddConfirm');
    btn.disabled = true; btn.textContent = 'Adding…';
    try {
      const res = await window.electronAPI.addMcpServer(name, url);
      if (res && res.error) { showErr('Couldn’t add server', res.error); return; }
      _mcpAdding = false;
      loadMcpServersTab();
    } finally {
      btn.disabled = false; btn.textContent = 'Add';
    }
  });

  el.querySelectorAll('[data-mcp-remove]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.mcpRemove;
      const server = _mcpServers.find(s => s.id === id);
      if (!await qmConfirm({
        title: `Remove ${server?.name || 'this server'}?`,
        body: 'QuickMind will lose access to its tools until you add it again.',
        confirmText: 'Remove',
        icon: 'plug',
      })) return;
      btn.textContent = 'Removing…'; btn.disabled = true;
      try { await window.electronAPI.removeMcpServer(id); showOk('Removed', server?.name || 'MCP server'); } catch { }
      loadMcpServersTab();
    });
  });
}

try {
  window.electronAPI.onMcpServersUpdated?.(() => { showOk('Connected', 'MCP server'); loadMcpServersTab(); });
  window.electronAPI.onMcpConnectError?.(({ error } = {}) => { showErr('Couldn’t connect MCP server', error); loadMcpServersTab(); });
} catch {}


const MODELS = [
  { id: 'auto',        name: 'Auto',             provider: 'Adaptive', badge: 'RECOMMENDED', tileStyle: 'background:none;', icon: 'assets/icons/1-icon.png', desc: 'Automatically picks the best model for each task based on complexity, speed, and context size.', speed: 3, quality: 4, cost: 2, ctx: 'Adapts per task' },
  { id: 'claude-opus', name: 'Claude Opus 5.5',  provider: 'Anthropic', badge: '',           tileStyle: 'background:none;', icon: 'assets/icons/claude-ai-icon.svg', desc: 'Top-tier reasoning with exceptional writing quality and nuance. The slowest — worth it for hard problems.', speed: 1, quality: 4, cost: 4, ctx: '1M' },
  { id: 'gpt',         name: 'GPT-6.1 Terra',    provider: 'OpenAI',    badge: '',           tileStyle: 'background:none;', icon: 'assets/icons/chatgpt-icon.svg', desc: 'OpenAI’s newest model: strong all-round reasoning and broad tool use.',                     speed: 2, quality: 4, cost: 2, ctx: '922K' },
  { id: 'gemini',      name: 'Gemini 3.8 Flash', provider: 'Google',    badge: '',           tileStyle: 'background:none;', icon: 'assets/icons/google-gemini-icon.svg', desc: 'Google’s newest Flash: quick, multimodal, and made for long documents.',                   speed: 4, quality: 3, cost: 1, ctx: '1M' },
];

let _selectedModel = 'auto';
let _modelRendered = false;

const _MODEL_INTRO = 'The model QuickMind uses for AI commands and the Assistant. You can still override it per request from the strip.';
let _runsAs = null, _runsOn = null;
function _applyRunsAs(runsAs, active) {
  _runsAs = runsAs || null; _runsOn = active || null;
  const list = $('qmModelList');
  const intro = $('qmModelIntro');
  const name = _runsOn === 'anthropic' ? 'Anthropic' : _runsOn === 'openai' ? 'OpenAI' : '';
  const family = _runsOn === 'anthropic' ? 'Claude' : 'OpenAI';
  if (intro) intro.textContent = _runsAs ? `On your ${name} key, each choice runs as the closest ${family} model.` : _MODEL_INTRO;
  if (!list) return;
  list.querySelectorAll('.qm-model__runs').forEach((el) => el.remove());
  if (!_runsAs) return;
  list.querySelectorAll('.qm-model[data-model-id]').forEach((card) => {
    const r = _runsAs[card.dataset.modelId];
    const body = card.querySelector('.qm-model__body');
    if (!r || !body) return;
    const tag = document.createElement('div');
    tag.className = 'qm-model__runs';
    tag.textContent = card.dataset.modelId === 'auto' ? `Picks ${r}` : `Runs as ${r} on your key`;
    body.appendChild(tag);
  });
}

async function renderModelTab() {
  const list = $('qmModelList');
  if (!list) return;
  loadOwnKey({ onRunsAs: _applyRunsAs }).catch(() => {});

  let locked = false;
  try {
    if (!window.__qmPlan) {
      const r = await window.electronAPI.getSubscription();
      window.__qmPlan = r && (r.subscription || r);
    }
    locked = window.__qmPlan && window.__qmPlan.modelSelection === false;
  } catch {}
  if (locked && _selectedModel !== 'auto') {
    _selectedModel = 'auto';
    try { await window.electronAPI.saveSettings({ preferredModel: 'auto' }); } catch {}
  }

  list.innerHTML = MODELS.map(m => {
    const active = m.id === _selectedModel;
    const isLocked = locked && m.id !== 'auto';
    const tileAttr = m.tileClass ? `class="qm-model__tile ${m.tileClass}"` : `class="qm-model__tile" style="${m.tileStyle}"`;
    const icoSz = m.iconSize || '36px';
    const tileContent = m.icon
      ? `<img src="${m.icon}" alt="" style="width:${icoSz};height:${icoSz};object-fit:contain;border-radius:10px;">`
      : (m.letter || '');
    return `<button class="qm-model${active ? ' is-active' : ''}${isLocked ? ' is-locked' : ''}" data-model-id="${m.id}"${isLocked ? ' data-locked="1" style="opacity:.55;"' : ''}>
      <div class="qm-model__radio"></div>
      <div ${tileAttr}>${tileContent}</div>
      <div class="qm-model__body">
        <div class="qm-model__name-row">
          <span class="qm-model__name">${m.name}</span>
          <span class="qm-model__provider">${m.provider}</span>
          ${isLocked ? '<span class="qm-badge">Pro</span>' : (m.badge ? `<span class="qm-badge">${m.badge}</span>` : '')}
        </div>
        <div class="qm-model__desc">${m.desc}</div>
        <div class="qm-model__meta">
          <span class="qm-model__metric">Speed ${dots(m.speed, false)}</span>
          <span class="qm-model__metric">Quality ${dots(m.quality, true)}</span>
          <span class="qm-model__metric">Cost ${dollars(m.cost)}</span>
          <span class="qm-model__ctx">${m.ctx}</span>
        </div>
      </div>
    </button>`;
  }).join('');
  _modelRendered = true;
  _applyRunsAs(_runsAs, _runsOn);

  list.querySelectorAll('[data-model-id]').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (btn.dataset.locked === '1') {
        showOk('Model selection is a Pro feature. Free uses Auto (QuickMind picks the best model per task).');
        return;
      }
      _selectedModel = btn.dataset.modelId;
      list.querySelectorAll('.qm-model').forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      try { await window.electronAPI.saveSettings({ preferredModel: _selectedModel }); } catch {}
      showOk('Model updated');
    });
  });
}

function dots(n, isQuality) {
  let html = `<span class="qm-dots${isQuality ? ' qm-dots--quality' : ''}">`;
  for (let i = 1; i <= 4; i++) {
    html += `<span class="qm-dots__dot${i <= n ? ' is-on' : ''}"></span>`;
  }
  return html + '</span>';
}

function dollars(n) {
  let html = '<span class="qm-cost">';
  for (let i = 1; i <= 4; i++) {
    html += `<span class="qm-cost__d${i <= n ? ' is-on' : ''}">$</span>`;
  }
  return html + '</span>';
}


try {
  $('toggleFloatingBtn').addEventListener('click', async () => {
    $('toggleFloatingBtn').classList.toggle('on');
    const enabled = $('toggleFloatingBtn').classList.contains('on');
    try { await window.electronAPI.saveSettings({ floatingBtnEnabled: enabled }); } catch {}
  });
} catch {}

try {
  $('toggleMagicDot').addEventListener('click', async () => {
    $('toggleMagicDot').classList.toggle('on');
    const enabled = $('toggleMagicDot').classList.contains('on');
    try { await window.electronAPI.saveSettings({ magicDotEnabled: enabled }); } catch {}
    try { $('qmToggleMagicDot').classList.toggle('is-on', enabled); } catch {}
  });
} catch {}

try {
  $('toggleLaunchAtLogin').addEventListener('click', async () => {
    $('toggleLaunchAtLogin').classList.toggle('on');
    const enabled = $('toggleLaunchAtLogin').classList.contains('on');
    try { await window.electronAPI.saveSettings({ launchAtLogin: enabled }); } catch {}
    try { $('qmToggleLaunchAtLogin').classList.toggle('is-on', enabled); } catch {}
  });
} catch {}

['setShortcut', 'setDictation', 'setStripToggle'].forEach(id => {
  try { $(id).addEventListener('change', autoSaveSettings); } catch {}
});

try { $('saveSetBtn').style.display = 'none'; } catch {}
try { $('resetSCBtn').style.display = 'none'; } catch {}
try { $('saveBehaviorBtn').style.display = 'none'; } catch {}
