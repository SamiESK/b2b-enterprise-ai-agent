/* ══ THE ORGANIZATION'S DATA SOURCES ══ (a company's own app — ADR 0040)
 *
 * An enterprise tester, 2026-11-05: "how do we add MCPs from an admin panel …
 * the Custom MCPs are centralized so all users of that organization can call
 * it through the agent."
 *
 * Two places show them:
 *   Settings › Organization (admins)  add one, choose who signs in, turn its
 *                                     tools on or off, sign in again, remove it
 *   Settings › Connect (everyone)     "From <company>": connect your own
 *                                     account to one that asks each person to
 *
 * Adding one and signing in open the browser (ipc/auth.js, the loopback); the
 * answer comes back as 'org-mcp-updated' / 'org-mcp-error' and both lists
 * load again. Everything a server or an admin wrote goes in as textContent.
 */
import { $, showErr, showOk } from './utils.js';
import { qmConfirm } from './dialog.js';

const api = () => window.electronAPI || {};
const brand = () => (window.qmBrand && window.qmBrand.get && window.qmBrand.get()) || { enterprise: false };

function h(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const k of kids.flat()) if (k != null && k !== false) n.append(k instanceof Node ? k : String(k));
  return n;
}

const TILE_COLORS = ['#3B82F6', '#10B981', '#8B5CF6', '#F59E0B', '#EF4444', '#06B6D4', '#EC4899'];
function tile(name) {
  const s = String(name || '?');
  let n = 0;
  for (const ch of s) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return h('div', { class: 'qm-app-row__tile qm-src__tile', style: `background:${TILE_COLORS[n % TILE_COLORS.length]};`, 'aria-hidden': 'true' },
    s.trim().charAt(0).toUpperCase() || '?');
}
function hostOf(url) { try { return new URL(url).host; } catch { return ''; } }
function statusPill(text, tone) { return h('div', { class: `qm-app-row__status qm-src__status qm-src__status--${tone}` }, h('span', { class: 'qm-src__dot' }), text); }

let _sources = [];
let _admin = false;
let _loaded = false;   // a list has arrived at least once
let _loadError = '';   // why the last read failed, while nothing has arrived

async function _load() {
  let r = null;
  try { r = await api().entMcpList?.(); } catch { /* said below */ }
  if (r && r.ok) {
    _sources = Array.isArray(r.servers) ? r.servers : [];
    _admin = !!r.admin;
    _loaded = true;
    _loadError = '';
    return true;
  }
  // A failed read keeps the list that was on screen; with none yet, say so
  // rather than "none added".
  if (!_loaded) _loadError = (r && r.error) || 'Couldn’t load the data sources. Try again in a moment.';
  return false;
}

/* ── Settings › Organization (admins) ─────────────────────────────────────── */

function toolsLine(s) {
  const on = s.tools.filter((t) => t.on).length;
  return s.tools.length ? `${on} of ${s.tools.length} tool${s.tools.length === 1 ? '' : 's'} on` : 'No tools listed yet';
}

// The switch's look is its class (07-settings.css); aria-checked is what it says.
function setSwitch(sw, on) {
  sw.setAttribute('aria-checked', String(!!on));
  sw.classList.toggle('is-on', !!on);
}
const isOn = (sw) => sw.getAttribute('aria-checked') === 'true';

function adminRow(s) {
  const who = s.signIn === 'shared' ? 'Shared sign-in' : 'Each person signs in';
  const healthy = s.status === 'connected';
  const status = healthy ? statusPill('Connected', 'ok')
    : s.status === 'pending' ? statusPill('Sign-in not finished', 'warn')
      : statusPill('Needs attention', 'bad');
  const toolsBox = h('div', { class: 'qm-src__tools', hidden: true });
  const toggleTools = h('button', { class: 'qm-btn-ghost', type: 'button', 'aria-expanded': 'false', onclick: () => {
    const open = toolsBox.hidden;
    toolsBox.hidden = !open;
    toggleTools.setAttribute('aria-expanded', String(open));
    toggleTools.textContent = open ? 'Hide tools' : 'Tools';
  } }, 'Tools');
  // The shared sign-in is the admin's to renew at any time. A server that asks
  // each person signs the admin in here only to finish setting it up; once it
  // works, everyone (the admin too) connects their own account in Connect.
  const signLabel = s.status === 'pending' ? 'Finish signing in'
    : (s.signIn === 'shared' || !healthy) ? 'Sign in again' : null;
  const actions = h('div', { class: 'qm-src__actions' },
    s.tools.length ? toggleTools : null,
    signLabel ? h('button', { class: 'qm-btn-ghost', type: 'button', onclick: () => signIn(s, true) }, signLabel) : null,
    h('button', { class: 'qm-btn-ghost qm-org__danger', type: 'button', onclick: () => removeSource(s) }, 'Remove'));

  for (const t of s.tools) {
    const sw = h('button', { class: 'qm-toggle', type: 'button', role: 'switch', 'aria-label': `Let the assistant use ${t.name}` },
      h('span', { class: 'qm-toggle__thumb' }));
    setSwitch(sw, t.on);
    sw.addEventListener('click', () => setTool(s, t.name, !isOn(sw), sw));
    toolsBox.append(h('div', { class: 'qm-src__tool' },
      h('div', { class: 'qm-src__tool-main' },
        h('div', { class: 'qm-src__tool-name' }, h('span', { class: 'qm-src__tool-id' }, t.name), t.readOnly ? h('span', { class: 'qm-src__ro' }, 'read-only') : null),
        t.description ? h('div', { class: 'qm-src__tool-desc' }, t.description) : null),
      sw));
  }
  if (s.tools.length) {
    toolsBox.append(h('div', { class: 'qm-src__tools-foot' },
      h('p', { class: 'qm-src__hint' },
        'The assistant calls the tools that are on by itself, to look things up for anyone here. Turn on only tools that read: a tool the server marks read-only is on from the start.'),
      h('button', { class: 'qm-btn-ghost', type: 'button', onclick: (e) => refreshTools(s, e.currentTarget) }, 'Check for new tools')));
  }

  return h('div', { class: 'qm-src', 'data-source-id': s.id },
    h('div', { class: 'qm-app-row' },
      tile(s.name),
      h('div', { class: 'qm-app-row__body' },
        h('div', { class: 'qm-app-row__name-row' }, h('span', { class: 'qm-app-row__name' }, s.name), h('span', { class: 'qm-app-row__cat' }, who)),
        h('div', { class: 'qm-app-row__desc' }, [hostOf(s.serverUrl), toolsLine(s), s.signIn === 'shared' && s.connectedBy ? `signed in as ${s.connectedBy}` : null].filter(Boolean).join(' · ')),
        s.description ? h('div', { class: 'qm-app-row__desc qm-src__about' }, s.description) : null,
        !healthy && s.lastError ? h('div', { class: 'qm-src__err' }, s.lastError) : null),
      status,
      actions),
    toolsBox);
}

function addForm() {
  const name = h('input', { type: 'text', id: 'qmSrcName', maxlength: '60', placeholder: 'Compass', spellcheck: 'false' });
  const url = h('input', { type: 'url', id: 'qmSrcUrl', placeholder: 'https://compass.example.com/api/mcp', spellcheck: 'false' });
  const about = h('input', { type: 'text', id: 'qmSrcDesc', maxlength: '300', placeholder: 'Our facilities: names, cities, status', spellcheck: 'false' });
  const radio = (value, label, sub, checked) => h('label', { class: 'qm-src__choice' },
    h('input', { type: 'radio', name: 'qmSrcSignIn', value, checked }),
    h('span', {}, h('span', { class: 'qm-src__choice-label' }, label), h('span', { class: 'qm-src__choice-sub' }, sub)));
  const form = h('div', { class: 'qm-src__form', id: 'qmSrcForm', hidden: true },
    h('label', { class: 'qm-src__field' }, h('span', {}, 'Name'), name),
    h('label', { class: 'qm-src__field' }, h('span', {}, 'Server address (MCP)'), url),
    h('label', { class: 'qm-src__field' }, h('span', {}, 'What it holds'), about),
    // One sign-in for everyone is the default: set up once, and everyone here
    // can ask about it at once (ADR 0040).
    h('div', { class: 'qm-src__choices', role: 'radiogroup', 'aria-label': 'Who signs in' },
      radio('shared', 'Everyone uses my sign-in', 'You sign in once, and everyone here can ask about it right away. Their lookups use your access.', true),
      radio('each', 'Each person signs in with their own account', 'Lookups run as each person, and the server sees who asked. Each person connects it once in Settings › Connect.', false)),
    h('div', { class: 'qm-src__form-row' },
      h('button', { class: 'qm-btn-ghost', type: 'button', onclick: () => { form.hidden = true; $('qmOrgSourceAdd').hidden = false; } }, 'Cancel'),
      h('button', { class: 'qm-btn-connect', type: 'button', id: 'qmSrcAddBtn', onclick: () => addSource() }, 'Add and sign in')));
  return form;
}

// The admin panel's status line. Kept here, not only in the page: the list is
// drawn again after every change, and the line must survive that.
let _note = { text: '', bad: false };
function _paintNote() {
  const el = $('qmOrgSourcesMsg');
  if (!el) return;
  el.textContent = _note.text;
  el.classList.toggle('is-bad', _note.bad);
}
function msg(text, bad = false) {
  _note = { text: text || '', bad: !!bad };
  _paintNote();
}

const _adminRows = () => (_sources.length
  ? _sources.map(adminRow)
  : [h('p', { class: 'qm-src__empty' }, 'None yet. Add one, and everyone here can ask about it.')]);

/* ── Microsoft 365 (ADR 0043, addendum 2026-11-08) ──────────────────────────
 * Not an MCP server: each person connects their own account in Settings ›
 * Connect, on the organization's OWN Microsoft app. Its IT registers that app
 * in its own Microsoft Entra ("Copy steps for IT" gives them the steps, with
 * the exact values), and an admin pastes its three values here: the server
 * checks them with Microsoft before saving, and keeps the secret encrypted.
 * Microsoft's pages then show the organization's app, and nobody is asked to
 * approve anything. Shown to admins always: it is where Microsoft 365 starts. */
let _ms = null;       // the server's answer: { app, connected, ready, redirectUri, permissions, guide }
let _msForm = null;   // the form open on the card: null | 'setup' | 'change' | 'secret'
let _msError = '';    // why the last save was refused, in the form
let _msBusy = false;
// What was typed in the form, kept while it is open: a refused save draws the
// card again and must not make the admin type it all again. Only in this page.
let _msDraft = {};

async function _loadMicrosoft() {
  const r = await api().entMicrosoft?.().catch(() => null);
  _ms = r && r.ok && r.admin ? r : null;
}

function _day(at) {
  const d = new Date(at);
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
}

// What Microsoft last said about a saved app (server/companyMicrosoftApp.js STATUSES).
const MS_STATUS_WORDS = {
  secret_rejected: 'Microsoft no longer accepts the client secret, so nobody can connect or sign in with Microsoft. Make a new secret and replace it.',
  secret_expired: 'The client secret has expired, so nobody can connect or sign in with Microsoft. Make a new one and replace it.',
  app_missing: 'Microsoft can’t find the app any more. It may have been deleted in Microsoft Entra: ask your IT, then change the app here.',
  tenant_missing: 'Microsoft doesn’t know the directory any more. Check the Directory (tenant) ID with your IT.',
};

async function _copy(text, what) {
  try { await navigator.clipboard.writeText(String(text || '')); showOk('Copied', what); }
  catch { msg('Couldn’t copy it. Try again.', true); }
}

function _msField(id, label, attrs, value) {
  const input = h('input', { id, spellcheck: 'false', autocomplete: 'off', ...attrs });
  if (value) input.value = value;
  return h('label', { class: 'qm-src__field' }, h('span', {}, label), input);
}

/** What IT registers that people most often get wrong, to copy. */
function msNeeds() {
  return h('div', { class: 'qm-ms__needs' },
    h('div', { class: 'qm-ms__need' },
      h('span', { class: 'qm-ms__need-label' }, 'Redirect URI (platform Web)'),
      h('code', { class: 'qm-ms__need-value' }, _ms.redirectUri),
      h('button', { class: 'qm-btn-ghost', type: 'button', onclick: () => _copy(_ms.redirectUri, 'The redirect URI') }, 'Copy')),
    h('div', { class: 'qm-ms__need' },
      h('span', { class: 'qm-ms__need-label' }, 'Delegated permissions'),
      h('code', { class: 'qm-ms__need-value' }, (_ms.permissions || []).join(', '))));
}

function msForm() {
  const mode = _msForm;
  const app = _ms.app;
  const ids = mode !== 'secret';
  const n = Number(_ms.connected) || 0;
  const d = _msDraft;
  return h('div', { class: 'qm-src__form qm-ms__form', id: 'qmMsForm' },
    ids ? _msField('qmMsClientId', 'Application (client) ID', { type: 'text', maxlength: '36', placeholder: '00000000-0000-0000-0000-000000000000' }, d.clientId != null ? d.clientId : (mode === 'change' && app ? app.clientId : '')) : null,
    ids ? _msField('qmMsTenantId', 'Directory (tenant) ID', { type: 'text', maxlength: '36', placeholder: '00000000-0000-0000-0000-000000000000' }, d.tenantId != null ? d.tenantId : (mode === 'change' && app ? app.tenantId : '')) : null,
    _msField('qmMsSecret', mode === 'secret' ? 'New client secret value' : 'Client secret value', { type: 'password', maxlength: '255', placeholder: 'The Value column, not the Secret ID' }, d.secret || ''),
    h('p', { class: 'qm-src__hint' }, ids
      ? 'Both IDs are on the app’s Overview page in Microsoft Entra, and the secret’s Value under Certificates & secrets. They’re checked with Microsoft before they’re saved; the secret is kept encrypted and never shown again.'
      : 'Make it in Microsoft Entra: the app → Certificates & secrets → New client secret. Nobody has to connect again.'),
    mode === 'change' && n ? h('p', { class: 'qm-src__hint qm-src__why' }, `A different app or directory signs everyone out of Microsoft 365: the ${n} ${n === 1 ? 'person' : 'people'} connected now will connect again.`) : null,
    _msError ? h('p', { class: 'qm-src__err', role: 'alert' }, _msError) : null,
    h('div', { class: 'qm-src__form-row' },
      h('button', { class: 'qm-btn-ghost', type: 'button', onclick: () => { _msForm = null; _msError = ''; _msDraft = {}; _repaintMicrosoft(); } }, 'Cancel'),
      h('button', { class: 'qm-btn-connect', type: 'button', id: 'qmMsSave', disabled: _msBusy, onclick: () => saveMicrosoft() },
        _msBusy ? 'Checking with Microsoft…' : (mode === 'secret' ? 'Check and replace' : 'Check and save'))));
}

function microsoftCard() {
  if (!_ms) return null;
  const app = _ms.app;
  const n = Number(_ms.connected) || 0;
  let pill;
  let facts;
  let why = null;
  if (!app) {
    pill = statusPill('Not set up', 'warn');
    facts = 'Your IT registers an app for it in your organization’s Microsoft Entra, then you paste its three values here.';
  } else {
    const by = app.setBy ? (app.setBy.name || app.setBy.email) : null;
    facts = [
      `Set up${by ? ` by ${by}` : ''}${_day(app.updatedAt) ? ` on ${_day(app.updatedAt)}` : ''}`,
      `${n} ${n === 1 ? 'person' : 'people'} connected`,
      app.secretHint ? `secret ${app.secretHint}` : null,
    ].filter(Boolean).join(' · ');
    if (app.ready) pill = statusPill('Ready', 'ok');
    else { pill = statusPill('Needs attention', 'bad'); why = MS_STATUS_WORDS[app.status] || 'Microsoft refused the app. Check it again, or replace the secret.'; }
  }
  const open = (mode) => () => {
    _msForm = mode; _msError = ''; _msDraft = {};
    _repaintMicrosoft();
    setTimeout(() => { try { document.getElementById(mode === 'secret' ? 'qmMsSecret' : 'qmMsClientId').focus(); } catch { /* gone */ } }, 0);
  };
  const btn = (label, onclick, cls = 'qm-btn-ghost') => h('button', { class: cls, type: 'button', disabled: _msBusy, onclick }, label);
  const steps = () => _copy(_ms.guide, 'Send them to your IT.');
  const actions = h('div', { class: 'qm-src__actions' }, ...(!app
    ? [btn('Copy steps for IT', steps), _msForm ? null : btn('Set up', open('setup'), 'qm-btn-connect')]
    : [btn('Replace secret', open('secret'), app.ready ? 'qm-btn-ghost' : 'qm-btn-connect'),
      btn('Check again', () => checkMicrosoft()),
      btn('Change app', open('change')),
      btn('Copy steps for IT', steps),
      h('button', { class: 'qm-btn-ghost qm-org__danger', type: 'button', disabled: _msBusy, onclick: () => removeMicrosoft() }, 'Remove')]));
  return h('div', { class: 'qm-src qm-src--microsoft', 'data-source-id': 'microsoft-365' },
    h('div', { class: 'qm-app-row' },
      h('div', { class: 'qm-app-row__tile qm-src__tile', style: 'background:transparent;', 'aria-hidden': 'true' },
        h('img', { src: 'assets/integrations/Microsoft_logo.svg', alt: '', style: 'width:100%;height:100%;object-fit:contain;border-radius:8px;' })),
      h('div', { class: 'qm-app-row__body' },
        h('div', { class: 'qm-app-row__name-row' }, h('span', { class: 'qm-app-row__name' }, 'Microsoft 365'),
          h('span', { class: 'qm-app-row__cat' }, 'Each person’s account')),
        h('div', { class: 'qm-app-row__desc' }, 'Outlook, calendar and OneDrive, and signing in with Microsoft, on your organization’s own Microsoft app. Each person connects their own account in Settings › Connect, and reaches only their own.'),
        h('div', { class: 'qm-app-row__desc' }, facts),
        why ? h('div', { class: 'qm-src__err' }, why) : null),
      pill,
      actions),
    !app ? msNeeds() : null,
    _msForm ? msForm() : null);
}

/** The card alone, drawn again: the add form below and what was typed in it stay. */
function _repaintMicrosoft() {
  const box = $('qmOrgSources');
  if (!box) return;
  const was = box.querySelector('.qm-src--microsoft');
  const now = microsoftCard();
  if (was && now) was.replaceWith(now);
  else if (was) was.remove();
  else if (now && _loaded) box.prepend(now);
}

async function _saveMicrosoft(input, done) {
  if (_msBusy) return;
  _msBusy = true; _msError = '';
  _repaintMicrosoft();
  const r = await api().entMicrosoftSave?.(input).catch(() => null);
  _msBusy = false;
  if (!r || !r.ok) {
    _msError = (r && r.error) || 'Couldn’t save it. Try again.';
    if (!_msForm) msg(_msError, true);
    await _loadMicrosoft();
    _repaintMicrosoft();
    return;
  }
  _ms = r;
  _msForm = null;
  _msDraft = {};
  _repaintMicrosoft();
  done(r);
}

async function saveMicrosoft() {
  const val = (id) => (document.getElementById(id) || {}).value || '';
  const mode = _msForm;
  const input = { secret: val('qmMsSecret') };
  if (mode !== 'secret') { input.clientId = val('qmMsClientId'); input.tenantId = val('qmMsTenantId'); }
  _msDraft = { ...input };
  await _saveMicrosoft(input, (r) => {
    const n = Number(r.signedOut) || 0;
    if (r.changed === 'secret') msg('The new secret works. Nobody has to connect again.');
    else msg(`Microsoft 365 is ready. Everyone can connect their own account in Settings › Connect, and sign in with Microsoft.${n ? ` ${n} ${n === 1 ? 'person' : 'people'} connected to the old app will connect again.` : ''}`);
  });
}

/** Check the saved app with Microsoft again (after IT fixed something). */
async function checkMicrosoft() {
  await _saveMicrosoft({}, () => msg('Microsoft accepted the app. Microsoft 365 is ready.'));
}

async function removeMicrosoft() {
  const n = Number(_ms && _ms.connected) || 0;
  if (!await qmConfirm({
    title: 'Remove Microsoft 365?',
    body: `Nobody here can use Outlook, calendar or OneDrive with the assistant, or sign in with Microsoft, until it is set up again.${n ? ` ${n} ${n === 1 ? 'person is' : 'people are'} signed out of it.` : ''} The app stays in your Microsoft Entra until your IT deletes it.`,
    confirmText: 'Remove', danger: true,
  })) return;
  const r = await api().entMicrosoftRemove?.().catch(() => null);
  if (!r || !r.ok) { msg((r && r.error) || 'Couldn’t remove it.', true); return; }
  showOk('Removed', 'Microsoft 365');
  await _loadMicrosoft();
  _repaintMicrosoft();
}

function renderAdmin() {
  const box = $('qmOrgSources');
  if (!box) return;
  if (!_loaded) { box.replaceChildren(h('p', { class: 'qm-src__empty is-bad' }, _loadError)); return; }
  box.replaceChildren(
    ...[microsoftCard()].filter(Boolean),
    h('div', { class: 'qm-src__list' }, _adminRows()),
    addForm(),
    h('button', { class: 'qm-btn-ghost qm-src__add', type: 'button', id: 'qmOrgSourceAdd', onclick: () => {
      $('qmSrcForm').hidden = false; $('qmOrgSourceAdd').hidden = true; $('qmSrcName')?.focus();
    } }, '+ Add a data source'),
    h('p', { class: 'qm-org__msg', id: 'qmOrgSourcesMsg', role: 'status' }));
  _paintNote();
}

async function addSource() {
  const name = ($('qmSrcName')?.value || '').trim();
  const serverUrl = ($('qmSrcUrl')?.value || '').trim();
  const description = ($('qmSrcDesc')?.value || '').trim();
  const signIn = (document.querySelector('input[name="qmSrcSignIn"]:checked') || {}).value === 'each' ? 'each' : 'shared';
  if (!name || !serverUrl) { msg('Give it a name and the server’s https address.', true); return; }
  const btn = $('qmSrcAddBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Opening sign-in…'; }
  const r = await api().entMcpAdd?.({ name, serverUrl, description, signIn }).catch(() => null);
  if (btn) { btn.disabled = false; btn.textContent = 'Add and sign in'; }
  if (!r || !r.ok) {
    msg((r && r.error) || 'Couldn’t add it. Check the address and try again.', true);
    // A sign-in that could not start leaves the source on the server, marked,
    // with the reason (a tester's Compass, 2026-11-05: the list still said
    // "None yet"). The list is drawn again; the form keeps what was typed.
    if (r && r.error) await _refreshList();
    return;
  }
  msg(r.alreadyAuthorized ? 'Added.' : 'Finish signing in in your browser. It shows up here when you do.');
  await reloadAll();
}

/** The admin's list alone, from the server, leaving the form as it is. */
async function _refreshList() {
  await _load();
  const list = document.querySelector('#qmOrgSources .qm-src__list');
  if (list && _loaded) list.replaceChildren(..._adminRows());
}

async function signIn(s, asAdmin) {
  const r = await api().entMcpSignIn?.(s.id).catch(() => null);
  if (!r || !r.ok) { (asAdmin ? msg : (t) => showErr('Couldn’t connect', t))((r && r.error) || 'Couldn’t start signing in.', true); return; }
  if (asAdmin) msg('Finish signing in in your browser.');
}

async function setTool(s, toolName, on, sw) {
  const enabled = new Set(s.tools.filter((t) => t.on).map((t) => t.name));
  if (on) enabled.add(toolName); else enabled.delete(toolName);
  setSwitch(sw, on);
  const r = await api().entMcpUpdate?.(s.id, { enabledTools: [...enabled] }).catch(() => null);
  if (!r || !r.ok) { setSwitch(sw, !on); msg((r && r.error) || 'Couldn’t save that.', true); return; }
  const t = s.tools.find((x) => x.name === toolName);
  if (t) t.on = on;
  const row = document.querySelector(`.qm-src[data-source-id="${s.id}"] .qm-app-row__desc`);
  if (row) row.textContent = [hostOf(s.serverUrl), toolsLine(s), s.signIn === 'shared' && s.connectedBy ? `signed in as ${s.connectedBy}` : null].filter(Boolean).join(' · ');
}

async function refreshTools(s, btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Checking…'; }
  const r = await api().entMcpRefresh?.(s.id).catch(() => null);
  if (btn) { btn.disabled = false; btn.textContent = 'Check for new tools'; }
  if (!r || !r.ok) { msg((r && r.error) || 'Couldn’t read its tools.', true); return; }
  const n = Number(r.toolCount);
  msg(Number.isFinite(n) ? `${s.name} has ${n} tool${n === 1 ? '' : 's'}.` : `${s.name}’s tools are up to date.`);
  await reloadAll();
}

async function removeSource(s) {
  if (!await qmConfirm({
    title: `Remove ${s.name}?`,
    body: 'Nobody here will be able to ask about it, and every sign-in to it is forgotten. You can add it again later.',
    confirmText: 'Remove', danger: true,
  })) return;
  const r = await api().entMcpRemove?.(s.id).catch(() => null);
  if (!r || !r.ok) { msg((r && r.error) || 'Couldn’t remove it.', true); return; }
  showOk('Removed', s.name);
  await reloadAll();
}

/** Settings › Organization: the admin's panel. */
export async function loadOrgSourcesAdmin() {
  if (!brand().enterprise || !$('qmOrgSources')) return;
  _note = { text: '', bad: false };
  _msForm = null; _msError = ''; _msDraft = {};
  await Promise.all([_load(), _loadMicrosoft()]);
  renderAdmin();
}

/* ── Settings › Connect (everyone in the company) ─────────────────────────── */

function memberRow(s) {
  let right;
  let sub = s.description || '';
  let why = null;
  if (s.status !== 'connected' || (s.signIn === 'shared' && !s.ready)) {
    right = [statusPill('Not ready yet', 'warn')];
    why = s.status === 'connected' ? 'Your admin needs to sign in to it again.' : 'Your admin is still setting this up.';
  } else if (s.signIn === 'shared') {
    right = [statusPill('Ready', 'ok')];
    sub = sub || 'Set up by your admin for everyone.';
  } else if (s.connectedForMe) {
    right = [statusPill('Connected', 'ok'),
      h('button', { class: 'qm-btn-disconnect', type: 'button', onclick: () => disconnect(s) }, 'Disconnect')];
  } else {
    right = [h('button', { class: 'qm-btn-connect', type: 'button', onclick: async (e) => {
      const b = e.currentTarget; b.disabled = true; b.textContent = 'Opening…';
      await signIn(s, false);
      setTimeout(() => { b.disabled = false; b.textContent = 'Connect'; }, 4000);
    } }, 'Connect')];
  }
  return h('div', { class: 'qm-app-row', 'data-source-id': s.id },
    tile(s.name),
    h('div', { class: 'qm-app-row__body' },
      h('div', { class: 'qm-app-row__name-row' }, h('span', { class: 'qm-app-row__name' }, s.name),
        h('span', { class: 'qm-app-row__cat' }, s.signIn === 'shared' ? 'Organization' : 'Your account')),
      sub ? h('div', { class: 'qm-app-row__desc' }, sub) : null,
      why ? h('div', { class: 'qm-app-row__desc qm-src__why' }, why) : null),
    ...right);
}

async function disconnect(s) {
  if (!await qmConfirm({ title: `Disconnect ${s.name}?`, body: 'The assistant stops looking things up in it for you until you connect again.', confirmText: 'Disconnect', icon: 'plug' })) return;
  const r = await api().entMcpDisconnect?.(s.id).catch(() => null);
  if (!r || !r.ok) { showErr('Couldn’t disconnect', (r && r.error) || 'Try again.'); return; }
  await reloadAll();
}

function memberSectionEl() {
  let el = $('orgSourcesConnect');
  if (el) return el;
  const list = $('qmConnectList');
  if (!list || !list.parentElement) return null;
  el = document.createElement('div');
  el.id = 'orgSourcesConnect';
  list.parentElement.insertBefore(el, list.nextSibling);
  return el;
}

function renderMember() {
  const el = memberSectionEl();
  if (!el) return;
  const org = brand().name || 'your organization';
  const head = h('div', { class: 'qm-src__section-head' }, `From ${org}`);
  if (!_loaded) { el.replaceChildren(head, h('p', { class: 'qm-src__empty is-bad' }, _loadError)); return; }
  if (!_sources.length) {
    el.replaceChildren(head, h('p', { class: 'qm-src__empty' }, _admin
      ? 'Your organization has no data sources yet. Add them in Admin › Data sources.'
      : 'Your organization has not added any data sources yet.'));
    return;
  }
  el.replaceChildren(head, ..._sources.map(memberRow));
}

/** Settings › Connect, in a company's app: the organization's sources. */
export async function loadOrgSourcesMember() {
  if (!brand().enterprise) return;
  await _load();
  renderMember();
}

async function reloadAll() {
  await _load();
  if ($('qmOrgSources')) renderAdmin();
  if ($('orgSourcesConnect')) renderMember();
}

/** Tests: forget the last list. */
export function _resetOrgSourcesForTests() { _sources = []; _admin = false; _loaded = false; _loadError = ''; _note = { text: '', bad: false }; _ms = null; _msForm = null; _msError = ''; _msBusy = false; _msDraft = {}; }

try {
  api().onEntMcpUpdated?.(() => { _note = { text: '', bad: false }; showOk('Connected'); reloadAll(); });
  api().onEntMcpError?.(({ error } = {}) => { showErr('Couldn’t connect', error || 'Try again.'); reloadAll(); });
} catch { /* not a company's app */ }

