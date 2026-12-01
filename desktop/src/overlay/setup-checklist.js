/* ══ FINISH SETUP — what setup left off, quietly, in the sidebar ══
   Setup asks for three things on a Mac (onboarding.js PermissionsScreen,
   docs/adr/0030-asking-for-permissions.md): Microphone, Accessibility (with
   macOS's System Events pop-up), and Screen & audio. Each can be skipped.
   Whatever is still off shows here as one "Finish setup · N left" above the
   account, never a pop-up; the list it opens turns each one on with the same
   asks setup uses, and offers the reopen that Screen & audio needs before it
   applies (lib/screenGrant.js). "Hide this" puts it away on this Mac; it also
   goes by itself once nothing is left. Never on Windows: the microphone
   switch is all there is, and Settings › Permissions covers it. */
import { $, esc } from './utils.js';
import { featureOff } from '../shared/company-features.js';

const HIDE_KEY = 'qm_setup_hidden';

// `withoutMeetings`: what the row says in an app with no meetings (a company's,
// src/shared/company-features.js), where the screen is all it is for.
const ITEMS = [
  { key: 'mic', name: 'Microphone', what: 'Voice commands, dictation and meeting notes', withoutMeetings: 'Voice commands and dictation' },
  { key: 'access', name: 'Accessibility', what: 'Your hotkey in every app, and pasting answers' },
  { key: 'screen', name: 'Screen & audio', what: 'Context from your screen, the other side of meetings', withoutMeetings: 'Context from your screen' },
];

/**
 * The rows from a check-permissions answer. `reopen`: Screen & audio is on,
 * but only a reopen brings it into this process. Pure, for the tests.
 */
export function setupState(p, { reopen = false, meetings = !featureOff('meetings') } = {}) {
  if (!p || p.platform !== 'darwin') return { show: false, rows: [], left: 0 };
  const rows = ITEMS.map(({ withoutMeetings, ...item }) => (meetings || !withoutMeetings ? item : { ...item, what: withoutMeetings })).map((it) => {
    let state = 'off';
    if (it.key === 'mic') state = p.mic === 'granted' ? 'on' : 'off';
    else if (it.key === 'access') state = p.accessibility ? 'on' : 'off';
    else state = p.screen === 'granted' ? 'on' : (reopen ? 'reopen' : 'off');
    return { ...it, state };
  });
  const left = rows.filter((r) => r.state !== 'on').length;
  return { show: left > 0, rows, left };
}

const RING_R = 8;
const RING_C = 2 * Math.PI * RING_R;
/** The ring's dash for `done` of `total`: the arc that is lit. Pure. */
export function ringDash(done, total) {
  const lit = total > 0 ? (RING_C * Math.max(0, Math.min(done, total))) / total : 0;
  return `${lit.toFixed(2)} ${RING_C.toFixed(2)}`;
}

function isHidden() { try { return localStorage.getItem(HIDE_KEY) === '1'; } catch { return false; } }
function setHidden() { try { localStorage.setItem(HIDE_KEY, '1'); } catch { /* the chip still goes for this run */ } }

let _state = { show: false, rows: [], left: 0 };
let _pop = null;
let _poll = null;
let _checking = false;
let _lastCheck = 0;

// What "Turn on" was pressed for and is now waiting on System Settings. The
// moment one turns on, main closes Settings if QuickMind opened it and brings
// the app back (permissions:done), as setup does. Watched for a few minutes
// even with the list closed: the user is in Settings, not here.
const _asked = new Set();
let _watch = null;
let _watchUntil = 0;
function _watchAsked() {
  _watchUntil = Date.now() + 3 * 60 * 1000;
  if (_watch) return;
  _watch = setInterval(() => {
    if (!_asked.size || Date.now() > _watchUntil) { clearInterval(_watch); _watch = null; _asked.clear(); return; }
    if (!_pop) refreshSetup();   // the open list checks on its own
  }, 1500);
}

export async function refreshSetup() {
  const wrap = $('setupChipWrap');
  const api = window.electronAPI;
  if (!wrap || !api || typeof api.checkPermissions !== 'function' || _checking) return;
  _checking = true;
  _lastCheck = Date.now();
  try {
    let p = null;
    try { p = await api.checkPermissions(); } catch { /* unknown: show nothing */ }
    let reopen = false;
    if (p && p.platform === 'darwin' && p.screen !== 'granted') {
      try { reopen = !!(await api.screenReopenNeeded?.()); } catch { /* treated as off */ }
    }
    _state = setupState(p, { reopen });
  } finally { _checking = false; }
  // Asked for from here and now on (Screen & audio counts once it waits on the
  // reopen): back to QuickMind.
  for (const key of [..._asked]) {
    const row = _state.rows.find((r) => r.key === key);
    if (row && row.state !== 'off') {
      _asked.delete(key);
      try { api.permissionsDone?.(key); } catch { /* best effort */ }
    }
  }
  const show = _state.show && !isHidden();
  wrap.hidden = !show;
  if (!show) { closePop(); return; }
  const left = $('setupChipLeft');
  if (left) left.textContent = `${_state.left} left`;
  const arc = $('setupChipArc');
  if (arc) arc.setAttribute('stroke-dasharray', ringDash(ITEMS.length - _state.left, ITEMS.length));
  if (_pop) renderPop();
}

async function turnOn(key) {
  const api = window.electronAPI || {};
  if (key !== 'reopen') { _asked.add(key); _watchAsked(); }
  try {
    if (key === 'mic') {
      const r = await api.requestMicPermission?.();
      if (!(r === 'granted' || r === true)) await api.openPrivacyPane?.('Privacy_Microphone');
    } else if (key === 'access') {
      // The Apple Events pop-up while macOS has never been asked, then
      // Accessibility in System Settings with the drag helper (as setup does).
      const p = await api.checkPermissions?.();
      const se = p && p.automation && p.automation.systemEvents;
      if (se === 'not-determined' || se === 'not-running') await api.requestAutomationPermission?.('systemEvents');
      await api.requestAccessibilityPermission?.();
    } else if (key === 'screen') {
      await api.requestScreenRecordingPermission?.();
    } else if (key === 'reopen') {
      await api.relaunchApp?.();
    }
  } catch { /* the next check says how it went */ }
}

function rowHTML(r) {
  if (r.state === 'on') {
    return `<div class="setup-pop__row is-on">
      <svg class="setup-pop__check" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12.5l5 5L19.5 7"/></svg>
      <span class="setup-pop__name">${esc(r.name)}</span><span class="setup-pop__state">On</span>
    </div>`;
  }
  const act = r.state === 'reopen'
    ? '<button class="setup-pop__btn" type="button" data-setup-act="reopen">Reopen QuickMind</button>'
    : `<button class="setup-pop__btn" type="button" data-setup-act="${r.key}">Turn on</button>`;
  const what = r.state === 'reopen' ? 'On. QuickMind needs to reopen to use it' : r.what;
  return `<div class="setup-pop__row is-off">
    <div class="setup-pop__main"><span class="setup-pop__name">${esc(r.name)}</span><span class="setup-pop__what">${esc(what)}</span></div>
    ${act}
  </div>`;
}

function renderPop() {
  if (!_pop) return;
  const n = _state.left;
  _pop.innerHTML = `
    <div class="setup-pop__head">
      <span class="setup-pop__title">Finish setting up</span>
      <span class="setup-pop__sub">${n === 1 ? 'One thing is' : `${n} things are`} still off. Turn ${n === 1 ? 'it' : 'them'} on whenever you like.</span>
    </div>
    <div class="setup-pop__rows">${_state.rows.map(rowHTML).join('')}</div>
    <div class="setup-pop__foot">
      <button class="setup-pop__link" type="button" data-setup-act="all">All permissions</button>
      <button class="setup-pop__link" type="button" data-setup-act="hide">Hide this</button>
    </div>`;
  place();
}

function place() {
  const chip = $('setupChip');
  if (!_pop || !chip) return;
  const r = chip.getBoundingClientRect();
  _pop.style.left = `${Math.round(r.right + 10)}px`;
  _pop.style.bottom = `${Math.max(12, Math.round(window.innerHeight - r.bottom))}px`;
}

function openPop() {
  if (_pop) return;
  _pop = document.createElement('div');
  _pop.className = 'setup-pop';
  _pop.setAttribute('role', 'dialog');
  _pop.setAttribute('aria-label', 'Finish setting up');
  document.body.appendChild(_pop);
  renderPop();
  $('setupChip')?.setAttribute('aria-expanded', 'true');
  // While it is open, follow the grants as they land (System Settings is
  // usually in front, and focus never comes back to tell us).
  clearInterval(_poll);
  _poll = setInterval(() => { refreshSetup(); }, 1500);
}

function closePop() {
  clearInterval(_poll); _poll = null;
  if (_pop) { _pop.remove(); _pop = null; }
  $('setupChip')?.setAttribute('aria-expanded', 'false');
}

document.addEventListener('click', async (e) => {
  const chip = e.target.closest('#setupChip');
  if (chip) { if (_pop) closePop(); else openPop(); return; }
  const btn = e.target.closest('[data-setup-act]');
  if (btn && _pop && _pop.contains(btn)) {
    const act = btn.dataset.setupAct;
    if (act === 'hide') { setHidden(); closePop(); const w = $('setupChipWrap'); if (w) w.hidden = true; return; }
    if (act === 'all') {
      closePop();
      if (typeof window._qm_switchView === 'function') window._qm_switchView('settingsView');
      document.querySelector('[data-settings-tab="general"]')?.click();
      setTimeout(() => { $('qmPermsSection')?.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, 120);
      return;
    }
    btn.disabled = true;
    await turnOn(act);
    btn.disabled = false;
    refreshSetup();
    return;
  }
  if (_pop && !_pop.contains(e.target)) closePop();
});

document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && _pop) closePop(); });
window.addEventListener('resize', () => place());
// Coming back from System Settings: look again, at most every few seconds.
window.addEventListener('focus', () => { if (Date.now() - _lastCheck > 4000) refreshSetup(); });

setTimeout(() => { refreshSetup(); }, 2500);
setInterval(() => { if (!_pop) refreshSetup(); }, 60000);
