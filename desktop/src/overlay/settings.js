/* ══ SETTINGS ══ (redesigned two-pane layout) */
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
// A company's app: the switches its admins can set (screen context, Quick
// Dot, open apps in the + menu), each with its lock (lib/companyPolicy.js).
import { loadCompanySettings } from './company-settings.js';
import { paintDownloading, paintTopbarUpdate } from './update-button.js';

/* ── Tab titles ─────────────────────────────────────────────────────────────── */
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

/* ── Sub-tab switching ──────────────────────────────────────────────────────── */
document.querySelectorAll('[data-settings-tab]').forEach(btn => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.settingsTab;
    // Rail active state
    document.querySelectorAll('.qm-rail-item').forEach(b => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    // Panel visibility
    document.querySelectorAll('.qm-settings__panel').forEach(p => p.classList.remove('is-active'));
    const panel = $(PANEL_MAP[tab]);
    if (panel) panel.classList.add('is-active');
    // Title
    const titleEl = $('qmSettingsTitle');
    if (titleEl) titleEl.textContent = TAB_TITLES[tab] || tab;
    // Lazy-render dynamic tabs
    if (tab === 'connect') loadConnectTab();
    if (tab === 'aimodel') renderModelTab();
    if (tab === 'ministrip') loadMinistripPanel();
    if (tab === 'import') { try { window._qm_renderImportedConvs && window._qm_renderImportedConvs(); } catch {} }
    // (A company's Organization page moved to the sidebar's Admin group,
    // src/overlay/admin.js, ADR 0037 addendum 2026-11-06.)
  });
});

/* ══════════════════════════════════════════════════════════════════════════════
   GENERAL TAB
   ══════════════════════════════════════════════════════════════════════════════ */

/* No voice mode to pick: every voice hotkey is held to talk and double-tapped
   for hands-free (lib/voiceGesture.js). */

/* ── Shortcut inputs auto-save ──────────────────────────────────────────────── */
['qmSetShortcut', 'qmSetDictation', 'qmSetStripToggle'].forEach(id => {
  $(id).addEventListener('change', autoSaveSettings);
});

/* ── Version + updates (Settings footer) ───────────────────────────────────── */
// The installed version, and one control for updates: a refresh button that
// checks; "Up to date" with a check mark when there is nothing newer; an
// "Update available — Download" button when there is; the download progress;
// then "Restart to update". The bell keeps its own update row (notifications.js);
// this is the same updater seen from Settings. The top bar shows the same
// button beside the account's photo, only while there is something newer.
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
    // The button fills with the download (update-button.js); nothing spins.
    case 'downloading': return paintDownloading(btn, _upd.percent, _UPD_ICON.down);
    // It installs by itself (next start, a quit, or when the computer is idle);
    // the button is only for restarting sooner.
    case 'downloaded':  return set('is-available', 'refresh', 'Installs automatically · Restart now', `Version ${_upd.version || ''} installs the next time QuickMind starts. Click to restart now.`);
    // Restart pressed during a meeting / dictation / command: main restarts the moment it ends.
    case 'deferred':    return set('is-busy', 'refresh', /meeting/i.test(_upd.why || '') ? 'Restarts after your meeting' : 'Restarts when this finishes', _upd.why || '');
    case 'error':       return set('is-error', 'refresh', "Couldn't check", _upd.error);
    // this build has no update feed (the unsigned Mac build): point at the site
    case 'manual':      return set('is-available', 'down', 'Get the latest', 'This build updates from tryquickmind.com');
    case 'unavailable': return set('is-muted', 'refresh', 'Updates: installed app only', 'A development run has no updater');
    default:            return set('', 'refresh', 'Check for updates');
  }
}
// Beside the account's photo in the top bar, and hidden while there is nothing
// newer (update-button.js). Pressed, it does what the Settings button does.
function _renderTopbarUpdate() {
  const wrap = $('topbarUpdateWrap'), btn = $('topbarUpdateBtn');
  if (wrap && btn) paintTopbarUpdate(wrap, btn, _upd, _UPD_ICON);
}
function _setUpdate(patch) { Object.assign(_upd, patch); _renderUpdate(); }
// A company's own app (ADR 0037) updates from its own feed only, and is never
// sent to QuickMind's download page: that is QuickMind's app, not theirs.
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
  // Whatever the updater already knows (an update found before this view opened).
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
    // No updater registered (a dev run): the invoke has no handler.
    if (r && r.ok === false) {
      if (r.manual) _setUpdate({ state: 'manual', url: r.url, error: r.error || '' });
      else _setUpdate({ state: /No handler|not registered|unavailable/i.test(r.error || '') ? 'unavailable' : 'error', error: r.error || '' });
    }
    // otherwise the result arrives as update:available / update:none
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

/* ── Voice profiles (ADR 0016) ─────────────────────────────────────────────── */
// The people this machine recognises by voice: names and counts only (the
// vectors never reach the renderer), one Remove per person, Remove all.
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

/* ── Wipe All Data ──────────────────────────────────────────────────────────── */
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
    // Clear renderer-side localStorage too (stats, favs, etc.)
    localStorage.clear();
    showOk('All data wiped');
    renderVoiceProfiles();
    setTimeout(() => location.reload(), 600);
  } catch (e) {
    showErr('Failed to wipe data: ' + (e.message || 'unknown error'));
  }
});
// Wire compat element too
try {
  $('wipeAllDataBtn').addEventListener('click', () => $('qmWipeAllData').click());
} catch {}

/* ── Auto-save ──────────────────────────────────────────────────────────────── */
let _saveDebounce = null;
let _defaultShortcut = '';   // this computer's Command default, from get-settings
export function autoSaveSettings() {
  clearTimeout(_saveDebounce);
  _saveDebounce = setTimeout(async () => {
    // Strip hotkey
    try {
      const stripHotkey = $('qmSetStripToggle').value.trim();
      await window.electronAPI.saveStripSettings({ stripHotkey });
      // Sync compat
      try { $('setStripToggle').value = stripHotkey; } catch {}
    } catch {}
    // Main settings
    try {
      await window.electronAPI.saveSettings({
        // = lib/shortcuts.js DEFAULT_MAIN_SHORTCUT for this computer (get-settings)
        shortcut: $('qmSetShortcut').value.trim() || _defaultShortcut || (/Mac/.test(navigator.platform || '') ? 'RightCommand' : 'RightCtrl'),
        dictationShortcut: $('qmSetDictation').value.trim(),
      });
      // Sync compat
      try { $('setShortcut').value = $('qmSetShortcut').value; } catch {}
      try { $('setDictation').value = $('qmSetDictation').value; } catch {}
    } catch {}
    showOk('Settings saved');
  }, 400);
}

/* ── Load settings ──────────────────────────────────────────────────────────── */
export async function loadSettings() {
  try {
    const s = await window.electronAPI.getSettings();
    _defaultShortcut = s.defaultShortcut || '';
    $('qmSetShortcut').value = s.shortcut || '';
    $('qmSetDictation').value = s.dictationShortcut || '';
    State.vadSilenceMs = s.vadSilenceMs || State.vadSilenceMs;
    State.vadMaxSeconds = s.vadMaxSeconds || State.vadMaxSeconds;

    // Compat: sync old hidden elements
    try { $('setShortcut').value = s.shortcut || ''; } catch {}
    try { $('setDictation').value = s.dictationShortcut || ''; } catch {}
    try { $('toggleFloatingBtn').classList.toggle('on', s.floatingBtnEnabled !== false); } catch {}
    try { $('toggleMagicDot').classList.toggle('on', s.magicDotEnabled === true); } catch {}
    try { $('toggleLaunchAtLogin').classList.toggle('on', s.launchAtLogin !== false); } catch {}

    // New toggles in Mini Strip panel
    try { $('qmToggleMagicDot').classList.toggle('is-on', s.magicDotEnabled === true); } catch {}
    try { $('qmToggleLaunchAtLogin').classList.toggle('is-on', s.launchAtLogin !== false); } catch {}

    // Model
    if (s.preferredModel) {
      // The cards' ids are the stored choice ids (shared with the strip's
      // dropdown, lib/modelPicks.js); main hands back today's choice for an
      // older one.
      _selectedModel = s.preferredModel;
    }
  } catch {}

  // Load mic devices
  try { await loadMicDevices(); } catch {}

  // Strip settings
  try {
    const ss = await window.electronAPI.getStripSettings();
    $('qmSetStripToggle').value = ss.stripHotkey || '';
    try { $('setStripToggle').value = ss.stripHotkey || ''; } catch {}
  } catch {}

  // macOS permission health (renders nothing on Windows)
  try { await renderPermissions(); startPermsPolling(); } catch {}
}

/* ══════════════════════════════════════════════════════════════════════════════
   PERMISSIONS (macOS) — live status + repair for every TCC grant QuickMind
   needs, INCLUDING the per-target Automation consents ("control Google
   Chrome" / "control System Events") that macOS only ever asks once: a user
   who clicked Don't Allow and moved on has no OS-provided way back, so this
   page is the recovery path. Fix buttons fire the native prompt while that's
   still possible (not-determined) and deep-link the exact System Settings
   pane once denied.
   ══════════════════════════════════════════════════════════════════════════════ */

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
  // `chip` overrides the status word for rows that are a setting rather than a
  // grant ("On" / "Off" reads right for a switch; "Not asked" does not).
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

  // Windows: no TCC — the one OS gate that silently breaks the app is the mic
  // privacy switch pair (master + "Let desktop apps access your microphone");
  // either off and recordings are silence with no error. One row, deep link.
  if (p && p.platform === 'win32') {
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

  rows.push(_permRow({
    // A company's app has no meetings (src/shared/company-features.js).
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
  // Automation: System Events always shown (the paste/focus workhorse — a
  // faceless daemon, so the prompt can fire any time). Browser targets can
  // only be checked/prompted while running; closed ones are simply omitted.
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
  // Chrome's own switch, not an OS permission — but it behaves like one: full
  // DOM page reading is off until the user flips it once (Chrome ignores
  // automated clicks on it by design, so the fix shows the how-to dialog).
  // Row hidden while Chrome isn't running — the probe can't see the truth.
  if (p.chromeJsAe && p.chromeJsAe !== 'not-running') {
    rows.push(_permRow({
      label: 'Chrome Page Reading (JavaScript from Apple Events)',
      sub: 'Unlocks reading a page\'s complete text. QuickMind can switch it on for the Chrome profile you\'re using — per profile, one click.',
      state: p.chromeJsAe === 'granted' ? 'granted' : 'ask', fixLabel: 'Enable',
      onFix: () => api.chromeJsAeHelp(),
    }));
  }
  // Safari's version of the same switch, and what decides whether a Google
  // Meet call in Safari shows who is speaking or is "Speaker 1" throughout.
  // Set Up walks Safari's Settings to the box and points at it; the click is
  // the user's (lib/safariSetup.js). Shown only on a definite answer:
  // 'unknown' means the probe could not ask (no Safari window, no Automation),
  // and a row that guessed would be wrong in both directions.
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
    // Only poll while the General panel is actually on screen — grants made in
    // System Settings then show up here without reopening.
    if (!panel || !panel.classList.contains('is-active') || !panel.offsetParent) return;
    renderPermissions().catch(() => {});
  }, 3000);
}

/* ══════════════════════════════════════════════════════════════════════════════
   MINI STRIP TAB
   ══════════════════════════════════════════════════════════════════════════════ */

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
  // Launch at login
  try {
    const s = await window.electronAPI.getSettings();
    $('qmToggleLaunchAtLogin').classList.toggle('is-on', s.launchAtLogin !== false);
    $('qmToggleMagicDot').classList.toggle('is-on', s.magicDotEnabled === true);
    $('qmToggleFloatingPill').classList.toggle('is-on', s.floatingBtnEnabled !== false);
    // Notification sound — default ON, so only an explicit false is off.
    $('qmToggleNotifySound')?.classList.toggle('is-on', s.notificationSound !== false);
    $('qmToggleDailyBrief')?.classList.toggle('is-on', s.dailyBriefNotify !== false);
    // Meeting detection, transcription engine and usage stats have no toggle
    // any more — they are always on / always on-device (see ipc/meeting.js and
    // lib/analytics.js), so there is nothing to seed here.
  } catch {}
  loadAssistantSection().catch(() => {});
}

/* ══════════════════════════════════════════════════════════════════════════════
   QUICKMIND ASSISTANT (ADR 0025) — the first section of this tab
   One switch, off by default: QuickMind doing things in the user's apps. The
   first time it goes on, a sheet says what it does and what it never does.
   The plan is the server's gate (it fails closed); the page only stays honest
   about it, and fails open if the plan cannot be read.
   ══════════════════════════════════════════════════════════════════════════════ */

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
    // macOS can only answer for an app once it has asked; until then (or while
    // the app is closed) this reads as not asked yet, which is what it means here.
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
  // Disable auto-dismiss row when always-show is on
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
        position: 'bottom-center',  // position picker removed — strip is always bottom-center
      };
      await window.electronAPI.saveStripSettings(cfg);
      // saveStripSettings already opens/closes the strip only when alwaysShow
      // changes. Calling setAlwaysShowStrip here re-showed the strip on every
      // auto-save, popping it back open after any settings change.
      // Sync old mini-strip view toggles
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

// Toggle handlers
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

// ── Liquid Glass (macOS 26, lib/liquidGlass.js) ────────────────────────────
// Shown only where it can work. On by default (automatic until the user picks);
// switching saves an explicit choice. The window is created with or without
// it, so a change restarts QuickMind; there is no live switch.
(async () => {
  try {
    const s = await window.electronAPI.getSettings();
    const row = $('qmLiquidGlassRow');
    if (!row || !s.liquidGlassSupported) return;
    row.style.display = '';
    $('qmToggleLiquidGlass').classList.toggle('is-on', !!s.liquidGlass);
    // Automatic is off on this Mac (Reduce transparency, a failed attach, or
    // the crash breaker): say why, so the toggle being off is not a mystery.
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

// Floating pill — saveSettings creates/destroys the window in main (floatingBtnEnabled).
wireToggle('qmToggleFloatingPill', async () => {
  const enabled = $('qmToggleFloatingPill').classList.contains('is-on');
  try { await window.electronAPI.saveSettings({ floatingBtnEnabled: enabled }); } catch {}
});

// The notification voice — a two-note rise, read by ipc/pill.js's `notify()`
// on every push and stamped onto the item as `silent` (there is no settings
// mirror in the strip renderer to go stale). AMBIENT is silent regardless: it
// is most notifications, and a chime on every one is how an app teaches you to
// mute it.
wireToggle('qmToggleNotifySound', async () => {
  const enabled = $('qmToggleNotifySound').classList.contains('is-on');
  try { await window.electronAPI.saveSettings({ notificationSound: enabled }); } catch {}
});

// Morning daily brief notification — read by ipc/dailyBrief.js before firing.
wireToggle('qmToggleDailyBrief', async () => {
  const enabled = $('qmToggleDailyBrief').classList.contains('is-on');
  try { await window.electronAPI.saveSettings({ dailyBriefNotify: enabled }); } catch {}
});

// There is no meeting-engine toggle and no usage-stats toggle. Meetings always
// transcribe on-device (ipc/meeting.js pins the engine; Deepgram is only its
// automatic fallback when the bundled engine is missing on a machine, and the
// meetings view shows that setup's progress itself), and analytics are always
// on (lib/analytics.js). Both used to be rows here — removed on purpose, not
// lost: a preference nobody should flip is not a preference.

// Dismiss delay slider
$('qmDismissDelay').addEventListener('input', e => {
  const v = e.target.value;
  $('qmDismissDelayVal').textContent = v + 's';
  $('qmDismissDelayLabel').textContent = v;
});
$('qmDismissDelay').addEventListener('change', saveMinistripSettings);

// ── Strip size slider — LIVE ─────────────────────────────────────────────────
// Fires on every `input`, so the strip resizes under the cursor while the user
// drags: you cannot choose a size by reading a number, only by watching the
// panel change. The first interaction passes preview:true so main OPENS the
// strip when it is collapsed — otherwise the slider moves and nothing visible
// happens. Main clamps and persists; it returns the value it actually applied,
// which is what the label shows.
// ── GLASS TINT ──────────────────────────────────────────────────────────────
//
// A tuning knob, deliberately: the tint was already overridable with
// QM_GLASS_TINT=r,g,b,a and a relaunch, described in backdrop.js as "a
// judgement about pixels on a machine I cannot see". This is the same judgement
// with the relaunch removed, which is the difference between finding the right
// number and giving up on the third restart.
//
// The slider is 0..100 and main speaks 0..1 — the same split the strip-scale
// slider uses, where the UI talks in position and the window talks in factors.
// ALPHA ONLY. backdrop.js is explicit that the alpha is what the eye reacts to
// and that matching hue alone never fixed anything; a colour picker is a
// different feature, not a bigger version of this one.
(() => {
  const slider = $('qmGlassTint');
  const label  = $('qmGlassTintVal');
  if (!slider || !label) return;

  // ── macOS USED TO BE DISABLED HERE, AND THAT WAS HALF RIGHT ────────────────
  // The reasoning was "the material is a NAME (NSVisualEffectMaterialPopover),
  // not a colour with an alpha". True of the MATERIAL, and beside the point for
  // the app: the vibrancy supplies the blur, but the shade the eye reads is an
  // ordinary CSS colour on top of it — `--bg-base`, sitting at 0.86, which is
  // opaque enough that the window reads as solid. That is the exact complaint
  // this slider exists to answer, so on darwin it drives the CSS instead.
  //
  // Main still owns the number: it persists it, and it pushes the strip's own
  // (deliberately different) alpha. The local write below is only so the drag
  // is instant instead of one IPC hop behind the cursor; the echo that arrives
  // carries the same value and lands as a no-op.
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
  // Two inline vars, one number. --bg-base is the finished colour the app
  // paints with. --bg-alpha is the bare alpha, written alongside so the
  // fullscreen rule in css/overlay/01-tokens.css can DERIVE its own opacity
  // from it — that rule has to be !important to beat this inline write at
  // all, and a fixed value there would have made the slider dead in
  // fullscreen. Every writer of one writes both (the boot seed in overlay.html
  // is the third), so the pair can't drift.
  // `alpha` is the shade's alpha (lib/glassShade.js darkA),
  // which the fullscreen rule derives from. Without it, it is read off the
  // colour, which is right for every dark shade.
  const writeTint = (css, alpha) => {
    const m = /^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([\d.]+)\s*\)$/.exec(css);
    const bare = Number.isFinite(alpha) ? String(alpha) : (m ? m[1] : null);
    document.documentElement.style.setProperty('--bg-base', css);
    if (bare !== null) document.documentElement.style.setProperty('--bg-alpha', bare);
    // The boot seed (overlay.html, pre-stylesheet) reads this back, so the
    // FIRST paint of the next session already wears this colour instead of the
    // stylesheet default — the boot colour-switch the user watched every start.
    try {
      localStorage.setItem('qm-bg-base', css);
      if (bare !== null) localStorage.setItem('qm-bg-alpha', bare);
    } catch {}
  };
  // The same function main uses for the strip (lib/glassShade.js; this is its
  // renderer copy), so the instant local paint and main's echo agree.
  const liquid = () => document.documentElement.classList.contains('qm-liquid-glass');
  const setLocal = (t) => {
    if (!isMac) return;
    const sh = glassShade.shade(t, { liquid: liquid() });
    if (sh) writeTint(glassShade.css(t, { liquid: liquid() }), sh.darkA);
  };
  // 0..100 on macOS: 0 is the bare glass ("just keep the 0 be a liquid
  // glass"); its white frost below 0 was removed. 70..100 on Windows, where
  // the acrylic under a thin shade washed out over a white page ("70% is the
  // minimum, and the max can go to 100", 2026-11-08; main holds the same
  // floor: lib/glassTintPref.js TINT_FLOOR).
  const MIN = isMac ? 0 : 70;
  slider.min = String(MIN);
  if (Number(slider.value) < MIN) slider.value = String(MIN);
  const showValue = (v) => { label.textContent = String(v); };
  showValue(Number(slider.value));

  // Main is the source of truth — a value synced from another machine, or the
  // seed on open, arrives here and repaints without the slider being touched.
  try {
    window.electronAPI.onGlassTintCss(({ css, alpha } = {}) => {
      if (!css) return;
      writeTint(css, Number(alpha));
    });
  } catch { /* older preload — the drag still works locally */ }

  const tintLive = _coalescedSlider((alpha) => window.electronAPI.setGlassTintLive(alpha));

  slider.addEventListener('input', () => {
    showValue(Number(slider.value));
    const a = Number(slider.value) / 100;
    setLocal(a);
    tintLive(a);
  });

  // Seed from the stored value so the handle starts where the glass actually
  // is, not at the markup's placeholder.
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

  let opened = false;      // only ask to open the strip once per drag session

  // COALESCE, DON'T DROP. `input` fires faster than the IPC round trip, and
  // this used to answer that with `if (inFlight) return` — which throws the
  // value away. Most of a fast drag was discarded and the panel arrived in
  // bursts, one per completed round trip, which reads as stuttering.
  //
  // Now the newest value is always kept and sent the instant the previous
  // round trip returns, at most one per frame. Nothing is lost and nothing
  // queues up behind the drag.
  // ONE-WAY WHILE DRAGGING — the invoke is a promise round trip and the
  // coalescer waits on it, so the send rate was capped by latency rather than
  // by the frame rate. A live tick needs nothing back.
  //
  // THE SLIDER SPEAKS IN POSITION, THE WINDOW IN FACTORS. 0% is as small as the
  // strip goes and 100% is as large; `scaleFromPercent` is the only place that
  // knows what those two ends actually are. Main never sees a percentage.
  const scaleLive = _coalescedSlider((value) => window.electronAPI.setStripScaleLive(value));

  slider.addEventListener('input', () => {
    label.textContent = slider.value + '%';
    const scale = scaleFromPercent(slider.value);
    if (!opened) {
      // The FIRST tick still goes through the round trip, because `preview`
      // asks main to OPEN a collapsed strip — a size slider whose effect you
      // cannot see is the request backwards. Only once.
      opened = true;
      try { window.electronAPI.setStripScale(scale, true); } catch {}
      return;
    }
    scaleLive(scale);
  });
  // The drag ended — commit through the round trip (that is where the clamped
  // value comes back from) and re-arm the open-once latch.
  slider.addEventListener('change', async () => {
    opened = false;
    try {
      const applied = await window.electronAPI.setStripScale(scaleFromPercent(slider.value), false, true);
      // Back through the SAME mapping: main answers in factors, and echoing one
      // into a label that says "%" is how the two units get confused.
      if (Number.isFinite(applied)) label.textContent = percentFromScale(applied) + '%';
    } catch {}
  });

  // Seed from the stored value when settings open.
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

/* ══ INTERFACE SIZE ══
   The overlay is laid out in CSS pixels, so on a 34" ultrawide or a 42" 4K at
   1x the whole app renders at laptop size and is hard to read. Auto derives a
   zoom factor from the display (lib/uiScale.js); the fixed values are for
   anyone the heuristic guesses wrong for — a heuristic with no override is a
   bug the user cannot work around.

   The sub-line reports what Auto actually resolved to, so "Auto" is never an
   opaque setting: you can see it chose 120% and pin that if you want it
   everywhere. */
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
      // Only select a value the menu actually offers; a stored figure from a
      // future build (or a hand-edited config) must not blank the control out.
      if ([...sel.options].some(o => o.value === mode)) sel.value = mode;
      describe(mode, r.applied);
    } catch {}
  })();
})();

// Live sync Magic Dot toggle from strip
try {
  window.electronAPI.onMagicDotChanged((enabled) => {
    try { $('toggleMagicDot').classList.toggle('on', enabled); } catch {}
    try { $('qmToggleMagicDot').classList.toggle('is-on', enabled); } catch {}
  });
} catch {}

/* ══════════════════════════════════════════════════════════════════════════════
   CONNECT TAB
   ══════════════════════════════════════════════════════════════════════════════ */

// Provider catalog — all known integrations with metadata
const _intIconBase = 'assets/integrations/';
// `ready: true` → live now (shown under "Available", connectable). Everything else
// is shown greyed-out under "Coming soon" until its backend is wired up. Flip a
// provider on with a single `ready: true`. `companyOnly`: live in a company's
// own app only (Microsoft 365, ADR 0043). `reconnectWhy`: the Reconnect hint.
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
// Connections whose grant predates a permission QuickMind now asks for (Google
// gained drive.file for Save to Drive) — shown with Reconnect.
let _intReconnect = new Set();
// The connected account's address, where the server knows it (Microsoft 365).
let _intAccount = new Map();
let _intPolling = null;
// Microsoft 365 in a company's app runs on the organization's own Microsoft
// app (ADR 0043 addendum 2026-11-08): until an admin sets it up there is
// nothing to connect. null: not known (QuickMind's own app, or not read yet).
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
  // A company's own app (ADR 0040): its MCP servers are the organization's,
  // added by its admins in Settings › Organization and listed here for each
  // person to connect. Nobody adds a server of their own there, and the
  // "use it in your AI apps" connector is QuickMind's (brand-preload hides it).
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
    // Pending MCP servers flip to connected/error asynchronously (the OAuth
    // browser round-trip) — poll while the panel is open, same as above.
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
  // Microsoft 365 before the organization's app is set up: shown, not connectable.
  const unset = (a) => a.id === 'microsoft' && a.companyOnly && _msReady === false;
  const available = allApps.filter(a => !a.connected && a.ready);
  // Hidden until shared/flags.js says otherwise — the rows stay, the section does not render.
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

  // Wire connect buttons
  list.querySelectorAll('.qm-btn-connect').forEach(btn => {
    btn.addEventListener('click', async () => {
      const provider = btn.dataset.provider;
      btn.textContent = 'Opening…'; btn.disabled = true;
      try { await window.electronAPI.connectIntegration(provider); } catch {}
      setTimeout(() => { btn.textContent = btn.dataset.reconnect ? 'Reconnect' : 'Connect'; btn.disabled = false; }, 5000);
    });
  });
  // Wire disconnect buttons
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

// state: 'connected' | 'available' | 'soon'
function appRowHTML(app, state) {
  const tile = app.icon
    ? `<div class="qm-app-row__tile" style="background:transparent;"><img src="${app.icon}" style="width:100%;height:100%;object-fit:contain;border-radius:8px;" alt="${app.name}"></div>`
    : `<div class="qm-app-row__tile" style="background:${app.color};">${app.letter}</div>`;
  let action;
  if (state === 'connected' && app.needsReconnect) {
    // Still connected, but missing a newer permission (Google: Save to Drive;
    // Microsoft 365: a tenant that granted fewer than were asked for).
    // Reconnecting re-runs the consent with the full list; nothing is lost.
    action = `<div class="qm-app-row__status" title="${_mcpEscHtml(app.reconnectWhy || 'Reconnect to allow everything it needs')}"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><circle cx="5" cy="5" r="4" fill="#F59E0B"/></svg>Update needed</div>
         <button class="qm-btn-connect" data-provider="${app.id}" data-reconnect="1">Reconnect</button>`;
  } else if (state === 'connected') {
    action = `<div class="qm-app-row__status"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><circle cx="5" cy="5" r="4" fill="#34D399"/></svg>Connected</div>
         <button class="qm-btn-disconnect" data-provider="${app.id}">Disconnect</button>`;
  } else if (state === 'soon') {
    action = `<span class="qm-app-row__soon">Coming Soon</span>`;
  } else if (state === 'unset') {
    // Microsoft 365 before its organization's own app is set up (ADR 0043).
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

// Search
$('qmConnectSearch').addEventListener('input', e => renderConnectTab(e.target.value));

/* ══════════════════════════════════════════════════════════════════════════════
   MCP SERVERS (ADR 0011) — a sibling section below the fixed OAuth catalog
   above. Servers are arbitrary user-supplied URLs, not a pre-known provider,
   so they get their own container rather than an INT_PROVIDERS entry; the
   search filter above only ever applies to that fixed catalog, not here.
   ══════════════════════════════════════════════════════════════════════════════ */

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
  // Below "Use QuickMind in your AI apps" (ai-apps.js) when that rendered
  // first — the two load in parallel, and the order must not depend on which
  // IPC round trip wins.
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
      try { await window.electronAPI.removeMcpServer(id); showOk('Removed', server?.name || 'MCP server'); } catch { /* the list below shows what is left */ }
      loadMcpServersTab();
    });
  });
}

try {
  window.electronAPI.onMcpServersUpdated?.(() => { showOk('Connected', 'MCP server'); loadMcpServersTab(); });
  window.electronAPI.onMcpConnectError?.(({ error } = {}) => { showErr('Couldn’t connect MCP server', error); loadMcpServersTab(); });
} catch {}

/* ══════════════════════════════════════════════════════════════════════════════
   AI MODEL TAB
   ══════════════════════════════════════════════════════════════════════════════ */

// speed/quality are on a 1–4 scale, calibrated RELATIVE to each other so the
// tradeoff is visible at a glance (the old 3-dot scale had almost every model
// at 3/3 — zero information). Auto rates high on both because it switches:
// simple queries go to fast models, hard ones to top reasoning models.
// The ids are the choices the server offers (server/config.js MODEL_PICKS),
// the same as the strip's dropdown; the model behind each is the server's.
const MODELS = [
  { id: 'auto',        name: 'Auto',             provider: 'Adaptive', badge: 'RECOMMENDED', tileStyle: 'background:none;', icon: 'assets/icons/1-icon.png', desc: 'Automatically picks the best model for each task based on complexity, speed, and context size.', speed: 3, quality: 4, cost: 2, ctx: 'Adapts per task' },
  { id: 'claude-opus', name: 'Claude Opus 5.5',  provider: 'Anthropic', badge: '',           tileStyle: 'background:none;', icon: 'assets/icons/claude-ai-icon.svg', desc: 'Top-tier reasoning with exceptional writing quality and nuance. The slowest — worth it for hard problems.', speed: 1, quality: 4, cost: 4, ctx: '1M' },
  { id: 'gpt',         name: 'GPT-6.1 Terra',    provider: 'OpenAI',    badge: '',           tileStyle: 'background:none;', icon: 'assets/icons/chatgpt-icon.svg', desc: 'OpenAI’s newest model: strong all-round reasoning and broad tool use.',                     speed: 2, quality: 4, cost: 2, ctx: '922K' },
  { id: 'gemini',      name: 'Gemini 3.8 Flash', provider: 'Google',    badge: '',           tileStyle: 'background:none;', icon: 'assets/icons/google-gemini-icon.svg', desc: 'Google’s newest Flash: quick, multimodal, and made for long documents.',                   speed: 4, quality: 3, cost: 1, ctx: '1M' },
];

let _selectedModel = 'auto';
let _modelRendered = false;

// What each model choice runs as on the user's own Anthropic or OpenAI key
// (ADR 0022): a tag under each card, and the intro says why. Cleared on an
// OpenRouter key or no key, where every model runs as itself.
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

  // Plan lock — Free users are pinned to Auto and can't switch models. Read the
  // plan (cached on window.__qmPlan; fetch once if not loaded yet). Fail OPEN:
  // if the lookup errors we leave the picker unlocked rather than trap a user.
  let locked = false;
  try {
    if (!window.__qmPlan) {
      const r = await window.electronAPI.getSubscription();
      window.__qmPlan = r && (r.subscription || r);
    }
    locked = window.__qmPlan && window.__qmPlan.modelSelection === false;
  } catch {}
  // If locked while on a non-Auto model, snap back to Auto and persist it.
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

  // Wire clicks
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

// Cost on a 1–4 "$" scale — lit $s show the price tier, dim ones the ceiling.
function dollars(n) {
  let html = '<span class="qm-cost">';
  for (let i = 1; i <= 4; i++) {
    html += `<span class="qm-cost__d${i <= n ? ' is-on' : ''}">$</span>`;
  }
  return html + '</span>';
}

/* ══════════════════════════════════════════════════════════════════════════════
   COMPAT — Keep old toggles working so strip-settings.js doesn't break
   ══════════════════════════════════════════════════════════════════════════════ */

// Old toggle handlers (hidden compat elements)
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

// Old hotkey inputs sync
['setShortcut', 'setDictation', 'setStripToggle'].forEach(id => {
  try { $(id).addEventListener('change', autoSaveSettings); } catch {}
});

// Hide old save/reset buttons
try { $('saveSetBtn').style.display = 'none'; } catch {}
try { $('resetSCBtn').style.display = 'none'; } catch {}
try { $('saveBehaviorBtn').style.display = 'none'; } catch {}
