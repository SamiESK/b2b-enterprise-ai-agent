/* ══ INTEGRATIONS ══ */
import { qmConfirm } from './dialog.js';
import { $, showErr, showOk } from './utils.js';
import { SHOW_COMING_SOON_INTEGRATIONS } from '../shared/flags.js';

// `ready: true` → live, connectable now (shown under "Available"). Everything else
// is a "Coming soon" card — kept in the catalog, hidden from the page until
// SHOW_COMING_SOON_INTEGRATIONS (shared/flags.js) says otherwise.
const INT_PROVIDERS = {
  google:      { name: 'Google',      desc: 'Calendar, Gmail & Drive',          color: '#4285F4', icon: 'G',  cat: 'Productivity',   ready: true },
  microsoft:   { name: 'Microsoft',   desc: 'Outlook, Teams & OneDrive',        color: '#00A4EF', icon: 'M',  cat: 'Productivity' },
  notion:      { name: 'Notion',      desc: 'Pages, databases & workspaces',    color: '#888',    icon: 'N',  cat: 'Productivity' },
  dropbox:     { name: 'Dropbox',     desc: 'Files, folders & shared content',  color: '#0061FF', icon: 'DB', cat: 'Productivity' },
  slack:       { name: 'Slack',       desc: 'Messages, channels & notifications', color: '#4A154B', icon: 'S', cat: 'Communication' },
  github:      { name: 'GitHub',      desc: 'Issues, pull requests & repos',    color: '#24292E', icon: 'GH', cat: 'Development' },
  linear:      { name: 'Linear',      desc: 'Issues, cycles & project tracking', color: '#5E6AD2', icon: 'L', cat: 'Development' },
  jira:        { name: 'Jira',        desc: 'Issues, sprints & project boards', color: '#0052CC', icon: 'JR', cat: 'Development' },
  clickup:     { name: 'ClickUp',     desc: 'Tasks, spaces & team management',  color: '#7B68EE', icon: 'CU', cat: 'Development' },
  asana:       { name: 'Asana',       desc: 'Tasks, projects & workspaces',     color: '#F06A6A', icon: 'AS', cat: 'Project Mgmt' },
  trello:      { name: 'Trello',      desc: 'Boards, cards & lists',            color: '#0052CC', icon: 'TR', cat: 'Project Mgmt' },
  hubspot:     { name: 'HubSpot',     desc: 'Contacts, deals & CRM data',       color: '#FF7A59', icon: 'HS', cat: 'CRM' },
  salesforce:  { name: 'Salesforce',  desc: 'Leads, opportunities & accounts',  color: '#00A1E0', icon: 'SF', cat: 'CRM' },
  twitter:     { name: 'Twitter / X', desc: 'Tweets, mentions & timeline',      color: '#111',    icon: 'X',  cat: 'Social' },
};

let _intConnected = new Set();
let _intPolling = null;

export async function loadIntegrations() {
  const grid = $('intGrid');
  if (!grid) return;
  try {
    const list = await window.electronAPI.listIntegrations();
    _intConnected = new Set(list.map(i => i.provider));
    renderIntegrations();
    startIntPolling();
  } catch (e) {
    grid.innerHTML = '<div style="color:var(--txt-muted,#888);font-size:13px;text-align:center;padding:40px 0;">Failed to load integrations.</div>';
  }
  loadMcpServers();
}

function renderIntegrations() {
  const grid = $('intGrid');
  if (!grid) return;

  const entries = Object.entries(INT_PROVIDERS);
  const ready = entries.filter(([, v]) => v.ready);
  const soon = SHOW_COMING_SOON_INTEGRATIONS ? entries.filter(([, v]) => !v.ready) : [];

  // A ready (connectable) card: Connect / Disconnect.
  const readyCard = ([key, meta]) => {
    const connected = _intConnected.has(key);
    return `<div class="int-card${connected ? ' int-card--connected' : ''}" data-provider="${key}">
  <div class="int-card-logo" style="background:${meta.color}22;color:${meta.color};">${meta.icon}</div>
  <div class="int-card-body">
    <div class="int-card-name">${meta.name}</div>
    <div class="int-card-desc">${meta.desc}</div>
  </div>
  ${connected
    ? `<button class="int-btn int-btn--disconnect" data-provider="${key}">Disconnect</button>`
    : `<button class="int-btn int-btn--connect" data-provider="${key}">Connect</button>`}
</div>`;
  };

  // A not-yet-available card: greyed out, inert, "Coming Soon" badge instead of a button.
  const soonCard = ([key, meta]) => `<div class="int-card int-card--soon" data-provider="${key}">
  <div class="int-card-logo" style="background:${meta.color}22;color:${meta.color};">${meta.icon}</div>
  <div class="int-card-body">
    <div class="int-card-name">${meta.name}</div>
    <div class="int-card-desc">${meta.desc}</div>
  </div>
  <span class="int-soon-badge">Coming Soon</span>
</div>`;

  let html = `<div class="int-category"><h3 class="int-cat-label">Available</h3><div class="int-row">${ready.map(readyCard).join('')}</div></div>`;
  if (soon.length) {
    html += `<div class="int-category"><h3 class="int-cat-label">Coming soon</h3><div class="int-row">${soon.map(soonCard).join('')}</div></div>`;
  }
  grid.innerHTML = html;

  grid.querySelectorAll('.int-btn--connect').forEach(btn => {
    btn.addEventListener('click', async () => {
      const provider = btn.dataset.provider;
      btn.textContent = 'Opening…';
      btn.disabled = true;
      // Opens the provider consent in the browser. The connect finalizes in the
      // main process (app-bound flow) and reports back via the
      // integrations-updated / integration-connect-error events wired below.
      const res = await window.electronAPI.connectIntegration(provider);
      if (res && res.error) showErr('Couldn’t connect', res.error);
      setTimeout(() => { btn.textContent = 'Connect'; btn.disabled = false; }, 5000);
    });
  });

  grid.querySelectorAll('.int-btn--disconnect').forEach(btn => {
    btn.addEventListener('click', async () => {
      const provider = btn.dataset.provider;
      if (!await qmConfirm({
        title: `Disconnect ${INT_PROVIDERS[provider]?.name || provider}?`,
        body: 'QuickMind will lose access until you reconnect.',
        confirmText: 'Disconnect',
        icon: 'plug',
      })) return;
      btn.textContent = 'Removing…';
      btn.disabled = true;
      await window.electronAPI.disconnectIntegration(provider);
      _intConnected.delete(provider);
      renderIntegrations();
    });
  });
}

function startIntPolling() {
  if (_intPolling) return;
  _intPolling = setInterval(async () => {
    const currentView = document.querySelector('.view.active')?.id;
    if (currentView !== 'integrationsView') return;
    try {
      const list = await window.electronAPI.listIntegrations();
      const newSet = new Set(list.map(i => i.provider));
      const changed = newSet.size !== _intConnected.size ||
        [...newSet].some(p => !_intConnected.has(p));
      if (changed) { _intConnected = newSet; renderIntegrations(); }
    } catch {}
  }, 3000);
}

window._qm_loadIntegrations = loadIntegrations;

// App-bound connect completes asynchronously in the main process — refresh the
// connected-apps grid the moment it reports success, and surface failures.
try {
  window.electronAPI.onIntegrationsUpdated?.(({ provider } = {}) => {
    if (provider) _intConnected.add(provider);
    showOk('Connected', provider ? (INT_PROVIDERS[provider]?.name || provider) : undefined);
    loadIntegrations();
  });
  window.electronAPI.onIntegrationConnectError?.(({ provider, error } = {}) => {
    showErr(`Couldn’t connect${provider ? ` ${INT_PROVIDERS[provider]?.name || provider}` : ''}`, error);
  });
} catch {}

try {
  $('intRefreshBtn').addEventListener('click', () => loadIntegrations());
} catch {}

/* ══ MCP SERVERS (ADR 0011) ══
   A separate section from the fixed OAuth catalog above — servers are
   arbitrary user-supplied URLs, not a pre-known provider, and there can be
   several. Section is created on demand right after #intGrid so no HTML
   template edit is needed. */

let _mcpServers = [];
let _mcpAdding = false;

function _escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function _mcpSectionEl() {
  let el = $('mcpSection');
  if (el) return el;
  const grid = $('intGrid');
  if (!grid || !grid.parentElement) return null;
  el = document.createElement('div');
  el.id = 'mcpSection';
  el.className = 'int-category';
  grid.parentElement.insertBefore(el, grid.nextSibling);
  return el;
}

export async function loadMcpServers() {
  try {
    _mcpServers = await window.electronAPI.listMcpServers();
  } catch {
    _mcpServers = [];
  }
  renderMcpServers();
}

function renderMcpServers() {
  const el = _mcpSectionEl();
  if (!el) return;

  const card = (s) => `<div class="int-card${s.status === 'connected' ? ' int-card--connected' : ''}" data-id="${s.id}">
  <div class="int-card-logo" style="background:#6b5cff22;color:#6b5cff;">🔌</div>
  <div class="int-card-body">
    <div class="int-card-name">${_escHtml(s.name)}</div>
    <div class="int-card-desc">${s.status === 'connected' ? `${s.toolCount} tool${s.toolCount === 1 ? '' : 's'}` : (s.status === 'error' ? _escHtml(s.lastError || 'Connection failed') : 'Waiting for authorization…')}</div>
  </div>
  <button class="int-btn int-btn--disconnect" data-mcp-remove="${s.id}">Remove</button>
</div>`;

  const addForm = `<div class="int-card" id="mcpAddForm" style="flex-direction:column;align-items:stretch;gap:8px;${_mcpAdding ? '' : 'display:none;'}">
  <input id="mcpNameInput" type="text" placeholder="Name (e.g. Notion)" style="padding:8px;border-radius:8px;border:1px solid var(--border,#333);background:var(--bg-2,#1a1a1a);color:inherit;" />
  <input id="mcpUrlInput" type="text" placeholder="https://your-mcp-server.example.com/mcp" style="padding:8px;border-radius:8px;border:1px solid var(--border,#333);background:var(--bg-2,#1a1a1a);color:inherit;" />
  <div style="display:flex;gap:8px;justify-content:flex-end;">
    <button class="int-btn" id="mcpAddCancel">Cancel</button>
    <button class="int-btn int-btn--connect" id="mcpAddConfirm">Add</button>
  </div>
</div>`;

  el.innerHTML =
    `<h3 class="int-cat-label">MCP Servers</h3>` +
    `<div class="int-row">${_mcpServers.map(card).join('')}` +
    `<div class="int-card" id="mcpAddTile" style="${_mcpAdding ? 'display:none;' : 'cursor:pointer;justify-content:center;'}">` +
    `<div class="int-card-body"><div class="int-card-name">+ Add MCP Server</div></div></div>` +
    addForm +
    `</div>`;

  $('mcpAddTile')?.addEventListener('click', () => { _mcpAdding = true; renderMcpServers(); $('mcpNameInput')?.focus(); });
  $('mcpAddCancel')?.addEventListener('click', () => { _mcpAdding = false; renderMcpServers(); });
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
      // authorizeUrl case: the browser is opened by the main process; this
      // just refreshes the list to show the new 'pending' row. The
      // alreadyAuthorized case (no browser step) is already connected.
      loadMcpServers();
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
      btn.textContent = 'Removing…';
      btn.disabled = true;
      await window.electronAPI.removeMcpServer(id);
      showOk('Removed', server?.name || 'MCP server');
      loadMcpServers();
    });
  });
}

window._qm_loadMcpServers = loadMcpServers;

try {
  window.electronAPI.onMcpServersUpdated?.(() => {
    showOk('Connected', 'MCP server');
    loadMcpServers();
  });
  window.electronAPI.onMcpConnectError?.(({ error } = {}) => {
    showErr('Couldn’t connect MCP server', error);
    loadMcpServers();
  });
} catch {}
