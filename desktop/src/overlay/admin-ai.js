
import { escHtml } from '../shared/action-cards.js';
import { qmConfirm } from './dialog.js';
import { providerIcon, PROVIDER_META, CHECK_SVG, ERR_SVG } from './own-key.js';

export const KEY_ROWS = [
  { provider: 'anthropic', sub: 'Claude models' },
  { provider: 'openai', sub: 'GPT models' },
  { provider: 'openrouter', sub: 'Many providers, one key' },
];
const NEEDS_ACK = new Set(['anthropic', 'openai']);

export const TASKS = [
  { id: 'commands', title: 'Commands and chat', sub: 'Answers, drafts, actions' },
  { id: 'quick', title: 'Note transforms', sub: 'Polish, More concise and your own' },
  { id: 'long', title: 'Long documents', sub: 'Summaries of long files and pages' },
  { id: 'web', title: 'Web answers', sub: 'Questions that need the web' },
];

export const WARN_CHOICES = [
  { pct: 50, label: '50% of the limit' },
  { pct: 80, label: '80% of the limit' },
  { pct: 100, label: 'Only at the limit' },
];

const CARET = '<svg class="qm-select__caret" width="10" height="6" viewBox="0 0 10 6" fill="none" aria-hidden="true"><path d="M1 1l4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const label = (p) => (PROVIDER_META[p] && PROVIDER_META[p].label) || p;
const money = (n) => `$${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function listJoin(items) {
  const a = items.filter(Boolean);
  return a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`;
}

export function ago(iso, now = Date.now()) {
  const t = iso ? new Date(iso).getTime() : NaN;
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function calendarDay(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return '';
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function normLimit(v) {
  const s = String(v == null ? '' : v).replace(/[$,\s]/g, '');
  if (s === '') return '';
  const n = Number(s);
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : s;
}

export function draftFrom(data) {
  const m = (data && data.models) || {};
  const b = (data && data.budget) || {};
  const out = { mode: m.mode === 'per_task' ? 'per_task' : 'auto' };
  for (const t of TASKS) out[t.id] = m[t.id] || null;
  out.limit = b.limitUsd == null ? '' : String(b.limitUsd);
  out.warnPct = WARN_CHOICES.some((w) => w.pct === b.warnPct) ? b.warnPct : 80;
  return out;
}

export function modelsDirty(draft, data) {
  const saved = draftFrom(data);
  if (draft.mode !== saved.mode) return true;
  return draft.mode === 'per_task' && TASKS.some((t) => draft[t.id] !== saved[t.id]);
}

export function budgetDirty(draft, data) {
  const saved = draftFrom(data);
  return normLimit(draft.limit) !== normLimit(saved.limit) || draft.warnPct !== saved.warnPct;
}

export function defaultsFor(choices = []) {
  const ok = choices.filter((c) => c.reachable);
  if (!ok.length) return { commands: null, quick: null, long: null, web: null };
  const cheapest = ok.reduce((a, c) => (c.cost < a.cost ? c : a));
  const strongest = ok.reduce((a, c) => (c.cost > a.cost ? c : a));
  const middle = ok.find((c) => c.cost === 2) || strongest;
  return { commands: middle.id, quick: cheapest.id, long: strongest.id, web: middle.id };
}


export function adminAiView(s = {}) {
  if (s.loadError && !s.loaded) {
    return '<div class="qm-ai-load is-bad">' +
      `<p>${escHtml((s.loadError && s.loadError.error) || 'Couldn’t load your organization’s AI settings. Check your connection and try again.')}</p>` +
      '<button class="qm-btn-ghost" data-ai-act="reload">Try again</button></div>';
  }
  if (!s.loaded || !s.data) return '<div class="qm-ai-load"><p>Loading…</p></div>';
  const draft = s.draft || draftFrom(s.data);
  return _keysSection(s) + _modelsSection(s, draft) + _budgetSection(s, draft) + _failSection() + _saveBar(s, draft);
}

function _keysSection(s) {
  const keys = (s.data.keys || []);
  const rows = KEY_ROWS.map((r) => _keyRow(r, keys.find((k) => k.provider === r.provider) || null, s)).join('');
  return '<section class="qm-ai__section" aria-labelledby="qmAiKeysTitle">' +
    '<h3 class="qm-heading qm-heading--first" id="qmAiKeysTitle">Provider keys</h3>' +
    '<p class="qm-intro">The accounts your organization’s AI runs on. Add one for each provider you want to use.</p>' +
    `<div class="qm-ai-keys">${rows}</div>` +
    '<p class="qm-ai__fine">Keys are encrypted when saved. Nobody can read a key back, admins included: only its last 4 characters are shown.</p>' +
    '</section>';
}

function _unlocks(provider, choices) {
  if (provider === 'openrouter') {
    const others = choices.filter((c) => c.family !== 'anthropic' && c.family !== 'openai' && !c.reachable).map((c) => c.label);
    return `One key reaches Claude, GPT and Gemini, billed by OpenRouter.${others.length ? ` Needed for ${listJoin(others)}.` : ''}`;
  }
  const mine = choices.filter((c) => c.family === provider).map((c) => c.label);
  return mine.length ? `Add a key to let your organization use ${listJoin(mine)}.` : `Add a key to run requests on your ${label(provider)} account.`;
}

function _keyRow(row, key, s) {
  const p = row.provider;
  const choices = (s.data.models && s.data.models.choices) || [];
  const busy = s.rowBusy === p;
  const formOpen = s.form && s.form.provider === p;
  const err = s.rowError && s.rowError.provider === p ? `<div class="qm-ok__error" role="alert">${ERR_SVG}${escHtml(s.rowError.error)}</div>` : '';
  const name = `<div class="qm-ai-key__name"><b>${escHtml(label(p))}</b><span>${escHtml(row.sub)}</span></div>`;
  if (!key) {
    return `<div class="qm-ai-key qm-ai-key--off${formOpen ? ' is-open' : ''}" data-provider="${p}">` +
      `<div class="qm-ai-key__main">${providerIcon(p)}${name}` +
      '<div class="qm-ai-key__state"><span class="qm-ai-pill">Not connected</span></div>' +
      `<div class="qm-ai-key__info"><p class="qm-ai-key__why">${escHtml(_unlocks(p, choices))}</p></div>` +
      (formOpen ? '' : `<div class="qm-ai-key__actions"><button class="qm-btn-ghost" data-ai-act="add" data-provider="${p}">Add key</button></div>`) +
      `</div>${err}${formOpen ? _keyForm(s.form) : ''}</div>`;
  }
  const status = key.status === 'invalid' ? '<span class="qm-ai-pill qm-ai-pill--warn">Rejected</span>'
    : key.status === 'no_credit' ? '<span class="qm-ai-pill qm-ai-pill--warn">Out of credit</span>'
    : '<span class="qm-ai-pill qm-ai-pill--ok">Connected</span>';
  const facts = [];
  if (key.checkedAt) facts.push(`<div><dt>Checked</dt><dd>${escHtml(ago(key.checkedAt, s.now))}</dd></div>`);
  if (key.setBy) facts.push(`<div><dt>Added by</dt><dd>${escHtml(key.setBy.name || key.setBy.email)}${key.updatedAt ? `, ${escHtml(new Date(key.updatedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))}` : ''}</dd></div>`);
  if (key.workspaceId) facts.push(`<div><dt>Workspace</dt><dd class="qm-ai-mono">${escHtml(key.workspaceId)}</dd></div>`);
  let problem = '';
  let actions;
  if (key.status === 'invalid') {
    problem = `<p class="qm-ai-key__problem">${escHtml(label(p))} rejected this key; it may have been revoked. Requests that run on it stop until it’s replaced.</p>`;
    actions = `<button class="qm-btn-primary" data-ai-act="replace" data-provider="${p}">Replace key</button>` +
      `<button class="qm-ok__link" data-ai-act="check" data-provider="${p}">Check again</button>` +
      `<button class="qm-ok__link qm-ok__link--danger" data-ai-act="remove" data-provider="${p}">Remove</button>`;
  } else if (key.status === 'no_credit') {
    problem = `<p class="qm-ai-key__problem">Your ${escHtml(label(p))} account is out of credit. Requests that run on it stop until it’s topped up.</p>`;
    actions = `<button class="qm-btn-primary" data-ai-act="billing" data-provider="${p}">Add credit at ${escHtml(label(p))}</button>` +
      `<button class="qm-ok__link" data-ai-act="check" data-provider="${p}">Check again</button>` +
      `<button class="qm-ok__link qm-ok__link--danger" data-ai-act="remove" data-provider="${p}">Remove</button>`;
  } else {
    actions = `<button class="qm-ok__link" data-ai-act="check" data-provider="${p}">Check again</button>` +
      `<button class="qm-ok__link" data-ai-act="replace" data-provider="${p}">Replace</button>` +
      `<button class="qm-ok__link qm-ok__link--danger" data-ai-act="remove" data-provider="${p}">Remove</button>`;
  }
  const tone = key.status === 'ok' ? 'on' : 'warn';
  return `<div class="qm-ai-key qm-ai-key--${tone}${busy ? ' is-busy' : ''}${formOpen ? ' is-open' : ''}" data-provider="${p}">` +
    `<div class="qm-ai-key__main">${providerIcon(p)}${name}` +
    `<div class="qm-ai-key__state">${status}<span class="qm-ai-mono">${escHtml(key.hint || '')}</span></div>` +
    `<div class="qm-ai-key__info">${problem}${facts.length ? `<dl class="qm-ai-key__facts">${facts.join('')}</dl>` : ''}</div>` +
    (formOpen ? '' : `<div class="qm-ai-key__actions">${busy ? '<span class="qm-ai-key__busy">Checking…</span>' : actions}</div>`) +
    `</div>${err}${formOpen ? _keyForm(s.form) : ''}</div>`;
}

function _keyForm(f) {
  const p = f.provider;
  const meta = PROVIDER_META[p] || { label: p, placeholder: '', where: '' };
  const needsAck = NEEDS_ACK.has(p);
  const canSave = !f.busy && (!needsAck || f.ackChecked);
  const ws = p === 'anthropic' && !!f.needsWorkspace;
  const error = f.error ? `<div class="qm-ok__error" role="alert">${ERR_SVG}${escHtml(f.error)}</div>` : '';
  return `<div class="qm-ai-form${f.busy ? ' is-busy' : ''}">` +
    `<label class="qm-ok-label" for="qmAiKeyInput">${escHtml(meta.label)} API key</label>` +
    `<input id="qmAiKeyInput" class="qm-ok-input${f.error && !ws ? ' has-error' : ''}" type="password" autocomplete="off" spellcheck="false" placeholder="${escHtml(meta.placeholder || '')}">` +
    (ws
      ? '<label class="qm-ok-label qm-ok-label--ws" for="qmAiKeyWorkspace">Workspace ID</label>' +
        `<input id="qmAiKeyWorkspace" class="qm-ok-input${f.error ? ' has-error' : ''}" type="text" autocomplete="off" spellcheck="false" placeholder="wrkspc_…" value="${escHtml(f.workspaceId || '')}">` +
        error +
        '<div class="qm-ok-hint">This key isn’t tied to a workspace, so one is named with every request. Find its ID in console.anthropic.com → Settings → Workspaces, or paste a key made inside a workspace instead.</div>'
      : error + `<div class="qm-ok-hint">Create one at ${escHtml(meta.where || '')}. It’s checked with ${escHtml(meta.label)} before it’s saved, and only its last 4 characters are shown again.</div>`) +
    (needsAck
      ? `<label class="qm-ok-ack"><input type="checkbox" id="qmAiKeyAck"${f.ackChecked ? ' checked' : ''}><span class="qm-ok-ack__box">${CHECK_SVG}</span>` +
        `<span><b>Our ${escHtml(meta.label)} account doesn’t let ${escHtml(meta.label)} train on our API data.</b> Everyone’s requests that run on this key go to this account.</span></label>`
      : '') +
    `<div class="qm-ai-form__actions"><span class="qm-ai-form__note">${f.busy ? `Checking with ${escHtml(meta.label)}…` : 'Takes a few seconds.'}</span><span class="qm-ok__spacer"></span>` +
    '<button class="qm-btn-ghost" data-ai-act="cancel">Cancel</button>' +
    `<button class="qm-btn-primary" data-ai-act="save-key" data-provider="${p}"${canSave ? '' : ' disabled'}>Check and save</button></div></div>`;
}

function _cost(n) {
  const c = Math.max(1, Math.min(3, Number(n) || 1));
  const words = { 1: 'Lower cost', 2: 'Medium cost', 3: 'Higher cost' };
  return `<span class="qm-ai-cost" title="${words[c]}" aria-label="${words[c]}">${'$'.repeat(c)}<span class="qm-ai-cost__off" aria-hidden="true">${'$'.repeat(3 - c)}</span></span>`;
}

function _modelsSection(s, draft) {
  const m = s.data.models || {};
  const choices = m.choices || [];
  const hasKey = (s.data.keys || []).length > 0;
  const perTask = draft.mode === 'per_task';
  const seg = '<div class="qm-ai-seg" role="radiogroup" aria-label="How models are chosen">' +
    `<button role="radio" aria-checked="${!perTask}" class="qm-ai-seg__opt${!perTask ? ' is-on' : ''}" data-ai-act="mode" data-mode="auto">Automatic</button>` +
    `<button role="radio" aria-checked="${perTask}" class="qm-ai-seg__opt${perTask ? ' is-on' : ''}" data-ai-act="mode" data-mode="per_task"${hasKey || perTask ? '' : ' disabled'}>Choose per task</button>` +
    '</div>';
  let body;
  if (!perTask) {
    const uses = (m.autoUses || []).map((l) => `<span class="qm-ai-chip">${escHtml(l)}</span>`).join('');
    body = hasKey
      ? '<p class="qm-ai__text">Automatic picks a model for every request from the keys you’ve added: a fast one for note transforms, a stronger one for long documents.</p>' +
        `<div class="qm-ai-uses"><span class="qm-ai-uses__label">Can use</span>${uses}</div>` +
        '<p class="qm-ai__fine">Models your keys can’t reach are never used.</p>'
      : '<p class="qm-ai__text">With no key of your own, everyone uses the AI included with your license. Add a key above to choose its models.</p>';
  } else {
    const rows = TASKS.map((t) => {
      const chosen = choices.find((c) => c.id === draft[t.id]) || null;
      const opts = (chosen ? '' : '<option value="" selected disabled>Choose a model</option>') + choices.map((c) =>
        `<option value="${escHtml(c.id)}"${c.id === draft[t.id] ? ' selected' : ''}${c.reachable ? '' : ' disabled'}>${escHtml(c.label)}${c.reachable ? '' : ` (needs ${escHtml(c.needs || 'another key')})`}</option>`).join('');
      const runs = chosen && chosen.reachable
        ? `${escHtml(label(chosen.runsOn))} key`
        : `<span class="qm-ai-warn">${chosen ? `Needs ${escHtml(chosen.needs || 'another key')}` : 'No model chosen'}</span>`;
      return `<tr data-task="${t.id}">` +
        `<td class="qm-ai-tasks__task"><b>${escHtml(t.title)}</b><span>${escHtml(t.sub)}</span></td>` +
        `<td class="qm-ai-tasks__model"><div class="qm-select"><select id="qmAiTask-${t.id}" data-ai-task="${t.id}" aria-label="Model for ${escHtml(t.title.toLowerCase())}"${s.saving ? ' disabled' : ''}>${opts}</select>${CARET}</div></td>` +
        `<td class="qm-ai-tasks__runs">${runs}</td>` +
        `<td class="qm-ai-tasks__cost">${chosen ? _cost(chosen.cost) : ''}</td></tr>`;
    }).join('');
    body = '<div class="qm-ai-tasks-wrap"><table class="qm-ai-tasks">' +
      '<thead><tr><th scope="col">Task</th><th scope="col">Model</th><th scope="col">Runs on</th><th scope="col">Cost</th></tr></thead>' +
      `<tbody>${rows}</tbody></table></div>` +
      '<p class="qm-ai__fine">Only models your keys reach can be chosen. A model never moves to another key or model on its own.</p>';
  }
  return '<section class="qm-ai__section" aria-labelledby="qmAiModelsTitle">' +
    '<h3 class="qm-heading" id="qmAiModelsTitle">Models</h3>' +
    '<p class="qm-intro">Which model answers each kind of request.</p>' +
    seg + body + '</section>';
}

function _budgetSection(s, draft) {
  const b = s.data.budget || {};
  const limit = b.limitUsd == null ? null : Number(b.limitUsd);
  const spent = b.spentUsd == null ? null : Number(b.spentUsd);
  const resets = calendarDay(b.resetsOn);
  let top;
  if (spent == null) top = '<span class="qm-ai-budget__spent">This month’s spend couldn’t be read.</span>';
  else if (limit != null) top = `<span class="qm-ai-budget__spent"><b>${money(spent)}</b> of ${money(limit)} this month</span>`;
  else top = `<span class="qm-ai-budget__spent">${spent > 0 ? `<b>${money(spent)}</b> this month on your keys` : 'Nothing spent on your keys this month'}</span>`;
  const pct = limit != null && spent != null ? Math.min(100, Math.round((spent / limit) * 1000) / 10) : null;
  const tone = b.reached ? ' is-over' : b.warned ? ' is-warn' : '';
  const meter = pct == null ? '' : `<div class="qm-ai-meter" role="img" aria-label="${pct}% of the monthly limit"><span style="width:${pct}%"></span></div>`;
  const notice = b.reached
    ? '<p class="qm-ai-budget__notice">Your organization reached this month’s limit. Admins were emailed; nobody’s AI has stopped.</p>'
    : '';
  const warn = WARN_CHOICES.map((w) => `<option value="${w.pct}"${w.pct === draft.warnPct ? ' selected' : ''}>${w.label}</option>`).join('');
  return '<section class="qm-ai__section" aria-labelledby="qmAiBudgetTitle">' +
    '<h3 class="qm-heading" id="qmAiBudgetTitle">Monthly budget</h3>' +
    '<p class="qm-intro">A monthly spending line for your keys. Reaching it warns admins; nobody’s AI stops.</p>' +
    `<div class="qm-ai-budget${tone}">` +
    `<div class="qm-ai-budget__top">${top}${resets ? `<span class="qm-ai-budget__reset">Resets ${escHtml(resets)}</span>` : ''}</div>` +
    meter + notice +
    '<div class="qm-ai-budget__fields">' +
    `<label class="qm-ai-field" for="qmAiLimit"><span class="qm-ai-field__label">Monthly limit</span><span class="qm-ai-money"><span aria-hidden="true">$</span><input id="qmAiLimit" type="text" inputmode="decimal" autocomplete="off" placeholder="No limit" value="${escHtml(draft.limit || '')}"${s.saving ? ' disabled' : ''}></span></label>` +
    `<label class="qm-ai-field" for="qmAiWarn"><span class="qm-ai-field__label">Email admins at</span><div class="qm-select"><select id="qmAiWarn"${s.saving ? ' disabled' : ''}>${warn}</select>${CARET}</div></label>` +
    '</div>' +
    '<p class="qm-ai__fine">At the limit, every admin gets an email. People keep working: nothing pauses. Spend is an estimate at list prices; your provider’s bill is the real figure.</p>' +
    '</div></section>';
}

function _failSection() {
  return '<section class="qm-ai__section"><div class="qm-ai-note">' +
    '<b>If a key stops working</b>' +
    '<p>Requests that run on it stop at once, and people are told to let their admin know. This page shows what failed and how to fix it. Your requests never move to another account or model on their own.</p>' +
    '</div></section>';
}

function _saveBar(s, draft) {
  const dirty = modelsDirty(draft, s.data) || budgetDirty(draft, s.data);
  const msg = s.saveMsg && s.saveMsg.text ? s.saveMsg : { text: 'Changes apply to everyone’s next request.' };
  return '<div class="qm-ai-save">' +
    `<button class="qm-btn-primary" data-ai-act="save"${dirty && !s.saving ? '' : ' disabled'}>${s.saving ? 'Saving…' : 'Save changes'}</button>` +
    `<span class="qm-ai-save__msg${msg.bad ? ' is-bad' : ''}" role="status">${escHtml(msg.text)}</span></div>`;
}


const HOST_ID = 'qmOrgAi';
const api = () => window.electronAPI || {};
const TYPED_FIELDS = ['qmAiKeyInput', 'qmAiKeyWorkspace'];

let _data = null;
let _loaded = false;
let _loadError = null;
let _form = null;
let _rowBusy = null;
let _rowError = null;
let _draft = null;
let _saving = false;
let _saveMsg = null;

const _view = (r) => ({ keys: r.keys || [], spend: r.spend || null, models: r.models || {}, budget: r.budget || {} });

function _take(r) {
  const dirty = _draft && _data && (modelsDirty(_draft, _data) || budgetDirty(_draft, _data));
  _data = _view(r);
  _loaded = true;
  _loadError = null;
  if (!dirty) _draft = draftFrom(_data);
}

function _render() {
  const host = document.getElementById(HOST_ID);
  if (!host) return;
  const typed = TYPED_FIELDS.map((id) => { const el = host.querySelector(`#${id}`); return [id, el ? el.value : '']; });
  const active = document.activeElement && host.contains(document.activeElement) ? document.activeElement.id : null;
  host.innerHTML = adminAiView({ data: _data, loaded: _loaded, loadError: _loadError, form: _form, rowBusy: _rowBusy, rowError: _rowError, draft: _draft, saving: _saving, saveMsg: _saveMsg });
  for (const [id, value] of typed) { const el = value && host.querySelector(`#${id}`); if (el) el.value = value; }
  if (active) { const el = host.querySelector(`#${active}`); if (el && !el.disabled) el.focus(); }
}

async function _refresh() {
  let r = null;
  try { r = await api().entAi?.(); } catch { r = null; }
  if (r && r.ok) _take(r);
  else if (!_loaded) _loadError = { error: (r && r.error) || null };
  _render();
}

function _keyOf(provider) { return ((_data && _data.keys) || []).find((k) => k.provider === provider) || null; }

async function _saveKey(provider, host) {
  const input = host.querySelector('#qmAiKeyInput');
  const ack = host.querySelector('#qmAiKeyAck');
  const ws = host.querySelector('#qmAiKeyWorkspace');
  let apiKey = input ? input.value : '';
  const workspaceId = ws ? ws.value.trim() : '';
  _form = { ..._form, busy: true, error: null, ackChecked: !!(ack && ack.checked) };
  _rowError = null;
  _render();
  let r = null;
  try {
    r = await api().entAiSetKey?.(provider, { apiKey, workspaceId: workspaceId || undefined, acknowledgeTraining: _form.ackChecked });
  } catch { r = null; }
  apiKey = '';
  if (r && !r.ok && r.code === 'key_needs_workspace') {
    _form = { ..._form, busy: false, error: _form.needsWorkspace ? r.error : null, needsWorkspace: true };
    return _render();
  }
  if (!r || !r.ok) { _form = { ..._form, busy: false, error: (r && r.error) || 'Couldn’t save the key. Try again.' }; return _render(); }
  _take(r);
  _form = null;
  for (const id of TYPED_FIELDS) { const el = host.querySelector(`#${id}`); if (el) el.value = ''; }
  return _render();
}

async function _save() {
  if (_saving || !_data || !_draft) return;
  const d = { ..._draft };
  const mDirty = modelsDirty(d, _data);
  const bDirty = budgetDirty(d, _data);
  if (!mDirty && !bDirty) return;
  _saving = true;
  _saveMsg = { text: 'Saving…' };
  _render();
  const a = api();
  if (mDirty) {
    const payload = d.mode === 'per_task' ? { mode: 'per_task', ...Object.fromEntries(TASKS.map((t) => [t.id, d[t.id]])) } : { mode: 'auto' };
    let r = null;
    try { r = await a.entAiSetModels?.(payload); } catch { r = null; }
    if (!r || !r.ok) {
      _saving = false;
      _saveMsg = { text: (r && r.error) || 'Couldn’t save the models. Try again.', bad: true };
      return _render();
    }
    _data = _view(r);
  }
  if (bDirty) {
    const raw = String(d.limit || '').trim();
    let r = null;
    try { r = await a.entAiSetBudget?.({ limitUsd: raw === '' ? null : raw, warnPct: d.warnPct }); } catch { r = null; }
    if (!r || !r.ok) {
      _saving = false;
      _draft = { ...draftFrom(_data), limit: d.limit, warnPct: d.warnPct };
      _saveMsg = { text: (r && r.error) || 'Couldn’t save the budget. Try again.', bad: true };
      return _render();
    }
    _data = _view(r);
  }
  _saving = false;
  _draft = draftFrom(_data);
  _saveMsg = { text: 'Saved. Everyone’s next request uses it.' };
  return _render();
}

async function _act(act, el, host) {
  const a = api();
  const provider = el.dataset.provider || null;
  if (act === 'reload') return _refresh();
  if (act === 'add' || act === 'replace') {
    const key = _keyOf(provider);
    const ws = (act === 'replace' && key && key.workspaceId) || '';
    _form = { provider, ackChecked: false, needsWorkspace: !!ws, workspaceId: ws, replacing: act === 'replace' };
    _rowError = null;
    _render();
    const input = host.querySelector('#qmAiKeyInput');
    if (input) input.focus();
    return;
  }
  if (act === 'cancel') { _form = null; return _render(); }
  if (act === 'save-key') return _saveKey(provider, host);
  if (act === 'billing') { try { await a.aiKeysOpen?.(provider, 'billing'); } catch { } return; }
  if (act === 'check') {
    _rowBusy = provider; _rowError = null; _render();
    let r = null;
    try { r = await a.entAiCheckKey?.(provider); } catch { r = null; }
    _rowBusy = null;
    if (r && r.ok) _take(r); else _rowError = { provider, error: (r && r.error) || 'Couldn’t check the key. Try again.' };
    return _render();
  }
  if (act === 'remove') {
    const ok = await qmConfirm({
      title: `Remove the ${label(provider)} key?`,
      body: 'Requests that ran on it move to your other keys, or to the AI included with your license if it was the last one.',
      confirmText: 'Remove', danger: true,
    });
    if (!ok) return;
    _rowBusy = provider; _rowError = null; _render();
    let r = null;
    try { r = await a.entAiRemoveKey?.(provider); } catch { r = null; }
    _rowBusy = null;
    if (r && r.ok) { _take(r); if (_form && _form.provider === provider) _form = null; } else _rowError = { provider, error: (r && r.error) || 'Couldn’t remove the key. Try again.' };
    return _render();
  }
  if (act === 'mode') {
    const mode = el.dataset.mode === 'per_task' ? 'per_task' : 'auto';
    _draft = { ..._draft, mode };
    if (mode === 'per_task' && TASKS.some((t) => !_draft[t.id])) {
      const picks = defaultsFor((_data.models && _data.models.choices) || []);
      for (const t of TASKS) if (!_draft[t.id]) _draft[t.id] = picks[t.id];
    }
    _saveMsg = null;
    return _render();
  }
  if (act === 'save') return _save();
}

export function loadAdminAi() {
  const host = document.getElementById(HOST_ID);
  if (!host) return Promise.resolve();
  if (!host.dataset.wired) {
    host.dataset.wired = '1';
    host.addEventListener('click', (e) => {
      const b = e.target.closest('[data-ai-act]');
      if (!b || b.disabled || !host.contains(b)) return;
      e.preventDefault();
      _act(b.dataset.aiAct, b, host).catch(() => {});
    });
    host.addEventListener('change', (e) => {
      const t = e.target;
      if (!t) return;
      if (t.id === 'qmAiKeyAck') {
        _form = { ..._form, ackChecked: t.checked };
        const save = host.querySelector('[data-ai-act="save-key"]');
        if (save) save.disabled = !!_form.busy || !t.checked;
        return;
      }
      if (t.dataset && t.dataset.aiTask) { _draft = { ..._draft, [t.dataset.aiTask]: t.value }; _saveMsg = null; _render(); return; }
      if (t.id === 'qmAiWarn') { _draft = { ..._draft, warnPct: Number(t.value) }; _saveMsg = null; _render(); }
    });
    host.addEventListener('input', (e) => {
      if (!e.target || e.target.id !== 'qmAiLimit' || !_draft) return;
      _draft = { ..._draft, limit: e.target.value };
      const save = host.querySelector('[data-ai-act="save"]');
      if (save && _data) save.disabled = _saving || !(modelsDirty(_draft, _data) || budgetDirty(_draft, _data));
    });
  }
  _render();
  return _refresh();
}

export function _resetAdminAiForTests() {
  _data = null; _loaded = false; _loadError = null; _form = null; _rowBusy = null; _rowError = null;
  _draft = null; _saving = false; _saveMsg = null;
}
