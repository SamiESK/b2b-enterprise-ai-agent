/* ══ USE QUICKMIND IN YOUR AI APPS ══ (ADR 0014, ADR 0015)
 *
 * Settings → Connect, between "Connected apps" and "MCP Servers". Everything
 * else on that screen is QuickMind reaching INTO an app; this is the other
 * direction — Claude, ChatGPT, Gemini or any MCP app reading QuickMind's meeting
 * notes, memory, notes and past commands. Read-only; dictations are never
 * shared.
 *
 * ONE CARD PER APP, ONE BUTTON EACH — the shape Wispr Flow's MCP page made
 * familiar. Every app connects to the same hosted connector (`<API>/mcp`), so
 * a Claude connection covers the web, desktop and phone apps at once. What an
 * app may read is chosen on QuickMind's consent screen as it connects; a
 * connected app shows "Connected" and Disconnect here instead of its button.
 *
 * Pro and Max only: Free sees the cards with Upgrade; main re-checks the plan
 * before opening anything, and the server on every call.
 */
import { qmConfirm } from './dialog.js';
import { $, showErr, showOk } from './utils.js';
import { switchView } from './views.js';

// `match` finds an app's connection among the grants by the name it registered
// under (the client_name it sent to QuickMind's /connector/register).
const APPS = [
  { id: 'claude',  name: 'Claude',  icon: 'assets/icons/claude-ai-icon.svg',     match: /claude/i,
    desc: 'Ask Claude about your meetings and notes — on the web, desktop and phone.' },
  { id: 'chatgpt', name: 'ChatGPT', icon: 'assets/icons/chatgpt-icon.svg',       match: /chatgpt|openai/i,
    desc: 'Let ChatGPT read your meeting notes, notes and memory.' },
  { id: 'gemini',  name: 'Gemini',  icon: 'assets/icons/google-gemini-icon.svg', match: /gemini/i,
    desc: 'Let Gemini read your meeting notes, notes and memory.' },
];

const CAT_LABEL = { meetings: 'Meeting notes', memory: 'Memory', notes: 'Notes', commands: 'Commands' };

/** Why the section is locked (ipc/aiApps.js `_access`). Only `plan` means the
 *  account lacks it; the other two must never ask a paying user to upgrade. */
const LOCK = {
  plan:       { text: 'Included with Pro and Max — ask Claude or ChatGPT about yesterday’s meeting and your notes.', btn: 'Upgrade' },
  server:     { text: 'Your plan includes this, but it hasn’t reached your account yet. Try again in a few minutes.', btn: 'Try again' },
  unverified: { text: 'Couldn’t check your plan — are you online and signed in?', btn: 'Try again' },
};

let _state = { allowed: false, reason: 'unverified', url: null };
let _grants = [];
const _pending = new Map();   // app id → the steps shown after its button was pressed

function _esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function _tile(app) {
  return app.icon
    ? `<div class="qm-app-row__tile" style="background:transparent;"><img src="${app.icon}" style="width:100%;height:100%;object-fit:contain;border-radius:8px;" alt="${_esc(app.name)}"></div>`
    : `<div class="qm-app-row__tile" style="background:${app.color};">${_esc(app.letter)}</div>`;
}

/** Between the app list and the MCP section, whichever of the two renders
 *  first (settings.js `_mcpSectionEl` defers to this one the same way). */
function _sectionEl() {
  let el = $('aiAppsSection');
  if (el) return el;
  const list = $('qmConnectList');
  if (!list || !list.parentElement) return null;
  el = document.createElement('div');
  el.id = 'aiAppsSection';
  list.parentElement.insertBefore(el, list.nextSibling);
  return el;
}

export async function loadAiApps() {
  try {
    _state = (await window.electronAPI.aiAppsStatus()) || _state;
  } catch {
    _state = { allowed: false, reason: 'unverified', url: null };
  }
  _grants = [];
  if (_state.allowed) {
    try {
      const r = await window.electronAPI.aiAppsWebGrants();
      _grants = (r && Array.isArray(r.grants)) ? r.grants : [];
    } catch { /* the cards still work; the Connected state waits for the next load */ }
  }
  renderAiApps();
}

// Coming back from the browser after connecting is the moment the Connected
// state changes — re-read then, while the Connect panel is open.
let _focusTimer = null;
window.addEventListener('focus', () => {
  if (!_pending.size) return;
  const panel = $('qmPanelConnect');
  if (!panel || !panel.classList.contains('is-active')) return;
  clearTimeout(_focusTimer);
  _focusTimer = setTimeout(() => loadAiApps(), 400);
});

const _head = (label) =>
  `<div style="margin-top:24px;margin-bottom:6px;font-size:14px;font-weight:600;color:rgba(255,255,255,0.92);">${label}</div>`;

function _grantLine(g) {
  const what = (Array.isArray(g.categories) ? g.categories : []).map((c) => CAT_LABEL[c] || c).join(', ');
  const when = g.last_used_at ? `last used ${new Date(g.last_used_at).toLocaleDateString()}` : `connected ${new Date(g.created_at).toLocaleDateString()}`;
  return `${what || 'Nothing shared'} · ${when}`;
}

function renderAiApps() {
  const el = _sectionEl();
  if (!el) return;

  const intro = _head('Use QuickMind in your AI apps') +
    `<p class="qm-intro" style="margin-bottom:8px;">Ask Claude, ChatGPT and other AI apps about your meetings, notes and memory. Read-only — your dictations are never shared.</p>`;

  if (!_state.allowed) {
    const lock = LOCK[_state.reason] || LOCK.unverified;
    const upgrade = _state.reason === 'plan';
    el.innerHTML = intro +
      `<div class="qm-app-row ai-apps-lock" data-reason="${_esc(_state.reason || 'unverified')}">` +
        _tile(APPS[0]) +
        `<div class="qm-app-row__body">` +
          `<div class="qm-app-row__name-row"><span class="qm-app-row__name">Claude, ChatGPT &amp; more</span>${upgrade ? '<span class="qm-app-row__cat">PRO</span>' : ''}</div>` +
          `<div class="qm-app-row__desc">${lock.text}</div>` +
        `</div>` +
        `<button class="${upgrade ? 'qm-btn-connect' : 'qm-btn-disconnect'}" id="aiAppsLockBtn">${lock.btn}</button>` +
      `</div>`;
    $('aiAppsLockBtn')?.addEventListener('click', () => { if (upgrade) switchView('subscription'); else loadAiApps(); });
    return;
  }

  const claimed = new Set();
  const card = (app) => {
    const mine = _grants.filter((g) => app.match.test(g.client_name || ''));
    mine.forEach((g) => claimed.add(g.id));
    const connected = mine.length > 0;
    const desc = connected ? _grantLine(mine[0]) : (_pending.get(app.id) || app.desc);
    const action = connected
      ? `<div class="qm-app-row__status"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><circle cx="5" cy="5" r="4" fill="#34D399"/></svg>Connected</div>` +
        // All of this app's connections go together — connecting twice must not
        // leave one behind a "Disconnected" card.
        `<button class="qm-btn-disconnect" data-grant-revoke="${_esc(mine.map((g) => g.id).join(','))}" data-app-name="${_esc(app.name)}">Disconnect</button>`
      : `<button class="qm-btn-connect" data-ai-open="${app.id}">Add to ${app.name}</button>`;
    return `<div class="qm-app-row" data-ai-app="${app.id}">` + _tile(app) +
      `<div class="qm-app-row__body">` +
        `<div class="qm-app-row__name-row"><span class="qm-app-row__name">${app.name}</span></div>` +
        `<div class="qm-app-row__desc">${_esc(desc)}</div>` +
      `</div>${action}</div>`;
  };
  const cards = APPS.map(card).join('');

  // Anything else that connected (VS Code, Claude Code, …) still gets a row and
  // a Disconnect — a connection the user cannot see is one they cannot end.
  const others = _grants.filter((g) => !claimed.has(g.id)).map((g) =>
    `<div class="qm-app-row">` + _tile({ letter: String(g.client_name || '?').slice(0, 2), color: '#3f3f46' }) +
      `<div class="qm-app-row__body">` +
        `<div class="qm-app-row__name-row"><span class="qm-app-row__name">${_esc(g.client_name || 'An AI app')}</span></div>` +
        `<div class="qm-app-row__desc">${_esc(_grantLine(g))}</div>` +
      `</div>` +
      `<div class="qm-app-row__status"><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><circle cx="5" cy="5" r="4" fill="#34D399"/></svg>Connected</div>` +
      `<button class="qm-btn-disconnect" data-grant-revoke="${_esc(g.id)}" data-app-name="${_esc(g.client_name || 'this app')}">Disconnect</button>` +
    `</div>`).join('');

  // "All other apps": any MCP client can connect with the address — the three
  // steps Wispr's page uses, because they are the whole story.
  const other = _head('All other apps') +
    `<div class="ai-apps-other">` +
      `<div class="ai-apps-step"><span class="ai-apps-num">1</span><span>Copy your connection URL</span></div>` +
      `<div class="ai-apps-url"><code>${_esc(_state.url || '')}</code><button class="qm-btn-disconnect" id="aiAppsCopyUrl" title="Copy">Copy</button></div>` +
      `<div class="ai-apps-step"><span class="ai-apps-num">2</span><span>Add it to your AI app as a custom connector or MCP server</span></div>` +
      `<div class="ai-apps-step"><span class="ai-apps-num">3</span><span>Approve access in your browser, then ask about your meetings and notes</span></div>` +
    `</div>`;
  el.innerHTML = intro + cards + others + other;

  el.querySelectorAll('[data-ai-open]').forEach((btn) => btn.addEventListener('click', async () => {
    const id = btn.dataset.aiOpen;
    const app = APPS.find((a) => a.id === id);
    btn.disabled = true;
    const r = await window.electronAPI.aiAppsOpen(id);
    btn.disabled = false;
    if (r && (r.code === 'plan_required' || r.code === 'plan_unverified')) { _state.allowed = false; _state.reason = r.reason; renderAiApps(); return; }
    if (r && r.error) { showErr(`Couldn’t open ${app.name}`, r.error); }
    if (r && r.steps) {
      _pending.set(id, r.steps);
      if (r.copied) showOk('Address copied', `Paste it in ${app.name}`);
      renderAiApps();
    }
  }));

  $('aiAppsCopyUrl')?.addEventListener('click', async () => {
    await window.electronAPI.aiAppsCopyUrl();
    showOk('Copied', 'Paste it into your AI app');
  });

  el.querySelectorAll('[data-grant-revoke]').forEach((btn) => btn.addEventListener('click', async () => {
    const name = btn.dataset.appName || 'this app';
    if (!await qmConfirm({
      title: `Disconnect ${name}?`,
      body: `${name} will lose access to your QuickMind right away, everywhere you use it. You can connect again anytime.`,
      confirmText: 'Disconnect',
      icon: 'plug',
    })) return;
    btn.disabled = true; btn.textContent = 'Disconnecting…';
    for (const id of String(btn.dataset.grantRevoke || '').split(',').filter(Boolean)) {
      const r = await window.electronAPI.aiAppsWebRevoke(id);
      if (r && r.error) { showErr(`Couldn’t disconnect ${name}`, r.error); break; }
    }
    loadAiApps();
  }));
}
