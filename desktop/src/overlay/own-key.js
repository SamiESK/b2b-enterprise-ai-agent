/* ══ SETTINGS → AI MODEL → YOUR OWN AI KEY ══ (ADR 0022)
 *
 * Add an OpenRouter, Anthropic or OpenAI key, see whether it works and what it
 * has spent, switch it on or off, replace or remove it. The server checks a key
 * with its provider before saving it and only ever sends back the last four
 * characters; this file never keeps the pasted key past the save call.
 *
 * `ownKeyView(model)` is pure (state → HTML) and tested directly; the rest wires
 * it to the main process (preload `aiKeys*`).
 *
 * Plans: Free sees a lock pointing at the plans. Pro and Max may switch a key on
 * or off (off = QuickMind's AI). Bring Your Own needs one: there is no
 * QuickMind AI to switch back to, so no off switch, and a missing or broken key
 * says AI is paused until it is fixed.
 */

import { escHtml } from '../shared/action-cards.js';
import { qmConfirm } from './dialog.js';

export const PROVIDER_META = {
  openrouter: { label: 'OpenRouter', sub: 'Any model, one bill', placeholder: 'sk-or-v1-…', where: 'openrouter.ai → Settings → Keys' },
  anthropic: { label: 'Anthropic', sub: 'Claude', placeholder: 'sk-ant-…', where: 'console.anthropic.com → API keys' },
  openai: { label: 'OpenAI', sub: 'GPT', placeholder: 'sk-…', where: 'platform.openai.com → API keys' },
};

const OR_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12h5c3 0 4-6 7-6h4"/><path d="M3 12h5c3 0 4 6 7 6h4"/><path d="M17 4l2 2-2 2M17 16l2 2-2 2"/></svg>';
const KEY_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2 20 3M17 6l3 3M14 9l2 2"/></svg>';
const LOCK_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="4" y="10" width="16" height="11" rx="2.5"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>';
export const CHECK_SVG = '<svg width="11" height="11" viewBox="0 0 14 14" fill="none"><path d="M2.5 7.5L5.5 10.5L11.5 4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
export const ERR_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.01"/></svg>';

export function providerIcon(provider, cls = '') {
  if (provider === 'anthropic') return `<span class="qm-ok__icon qm-ok__icon--logo ${cls}"><img src="assets/icons/claude-ai-icon.svg" alt=""></span>`;
  if (provider === 'openai') return `<span class="qm-ok__icon qm-ok__icon--logo ${cls}"><img src="assets/icons/chatgpt-icon.svg" alt=""></span>`;
  if (provider === 'openrouter') return `<span class="qm-ok__icon qm-ok__icon--or ${cls}">${OR_SVG}</span>`;
  return `<span class="qm-ok__icon ${cls}">${KEY_SVG}</span>`;
}

function _label(p) { return (PROVIDER_META[p] && PROVIDER_META[p].label) || p; }

/** "$1.84" for an estimate, or '' when there is nothing to say. */
export function spendText(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n) || n <= 0) return '';
  return n < 0.01 ? 'under $0.01' : `$${n.toFixed(2)}`;
}

/**
 * Profile → Subscription, the period box: one row for AI on the user's own key.
 * `ownKey` is /api/subscription's { provider, estCostUsd, calls } (or null);
 * `required` is the Bring Your Own plan, where a missing key means no AI. Empty
 * string when there is nothing to say (no key on a plan that doesn't need one).
 * The spend is an estimate at list prices; the provider's bill is the real one.
 */
export function ownKeyUsageRow(ownKey, { required = false } = {}) {
  const provider = ownKey && ownKey.provider;
  if (!provider) {
    if (!required) {
      // A key used earlier this period and since switched off still cost money.
      const spent = spendText(ownKey && ownKey.estCostUsd);
      return spent
        ? `<div class="qm-ok-use"><span class="qm-ok-use__name">${providerIcon(null, 'qm-ok__icon--xs')}AI on your own key</span><span class="qm-ok-use__value">about ${spent} this period · now off</span></div>`
        : '';
    }
    return `<div class="qm-ok-use qm-ok-use--warn"><span class="qm-ok-use__name">${providerIcon(null, 'qm-ok__icon--xs')}No AI key added</span>`
      + '<span class="qm-ok-use__value">AI is paused until you add one · <button class="qm-ok-use__link" data-open-view="aimodel">Add a key</button></span></div>';
  }
  const label = escHtml(_label(provider));
  const spent = spendText(ownKey.estCostUsd);
  return `<div class="qm-ok-use"><span class="qm-ok-use__name">${providerIcon(provider, 'qm-ok__icon--xs')}AI on your ${label} key</span>`
    + `<span class="qm-ok-use__value">${spent ? `about ${spent} this period` : 'nothing spent yet this period'} · billed by ${label}</span></div>`;
}

/**
 * The section's HTML. `m`:
 *   snap   GET /api/ai-keys: { keys, active, providers, plan:{allowed,required}, runsAs }
 *   spend  this period's estimated spend on the key (Subscription ownKey.estCostUsd)
 *   ui     { mode: 'view'|'add', provider, error, busy, ackChecked }
 *   loadError  the snapshot could not be read
 */
export function ownKeyView(m = {}) {
  const snap = m.snap || null;
  const ui = m.ui || { mode: 'view' };
  // Bring Your Own has no QuickMind credits to stop counting, so it says what
  // the plan is instead.
  const intro = snap && snap.plan && snap.plan.required
    ? 'Your plan runs QuickMind\'s AI on your own OpenRouter, Anthropic or OpenAI account. You pay them directly. Dictation and meetings are included.'
    : 'Run QuickMind\'s AI on your own OpenRouter, Anthropic or OpenAI account. You pay them directly, and your QuickMind credits stop counting. Dictation and meetings stay included.';
  const head = `<h3 class="qm-heading qm-heading--first">Your own AI key</h3><p class="qm-intro">${intro}</p>`;

  if (m.loadError || !snap) {
    // Nothing here is about a key: the section's settings did not arrive. It
    // used to say "Couldn't load your key settings", which read as "your key
    // could not be loaded" to someone who had never added one. Say which side
    // failed instead: no answer at all, a server without the feature (an older
    // API), or a server error.
    const status = Number(m.loadError && m.loadError.status) || 0;
    const why = !status ? 'QuickMind couldn\'t be reached. Check your connection and try again.'
      : status === 404 ? 'This QuickMind server doesn\'t offer your own AI key yet.'
        : 'QuickMind\'s server ran into a problem. Try again in a moment.';
    return head + `<div class="qm-ok"><div class="qm-ok__row">${providerIcon(null)}<div class="qm-ok__body">` +
      `<div class="qm-ok__title">Couldn't load this section</div><div class="qm-ok__sub">${why}</div></div>` +
      '<button class="qm-btn-ghost" data-ok-act="reload">Try again</button></div></div>';
  }

  const plan = snap.plan || {};
  if (!plan.allowed) {
    return head + `<div class="qm-ok"><div class="qm-ok__row">${providerIcon(null).replace(KEY_SVG, LOCK_SVG)}<div class="qm-ok__body">` +
      '<div class="qm-ok__title">Use your own AI key <span class="qm-ok__pill qm-ok__pill--plan">Bring Your Own · $10/mo</span></div>' +
      '<div class="qm-ok__sub">Available on Bring Your Own, Pro and Max. Bring Your Own is everything in Pro, with your AI on your own key.</div></div>' +
      '<button class="qm-btn-primary" data-ok-act="plans">See plans</button></div></div>';
  }

  if (ui.mode === 'add') return head + _addForm(snap, ui);

  const keys = Array.isArray(snap.keys) ? snap.keys : [];
  const active = keys.find((k) => k.active) || null;
  const others = keys.filter((k) => !k.active);
  const required = !!plan.required;

  let html = head;
  if (!active) {
    const title = required ? 'Add your key to use AI' : 'Not using your own key';
    const sub = required
      ? 'Your plan runs all AI on your own key. Until you add one, AI commands are paused. Dictation, meetings and notes still work.'
      : "QuickMind's AI is included in your plan.";
    html += `<div class="qm-ok${required ? ' qm-ok--warn' : ''}"><div class="qm-ok__row">${providerIcon(null)}<div class="qm-ok__body">` +
      `<div class="qm-ok__title">${title}</div><div class="qm-ok__sub">${sub}</div></div>` +
      '<button class="qm-btn-primary" data-ok-act="add">Add a key</button></div></div>';
  } else {
    html += _activeCard(active, { required, spend: m.spend, busy: ui.busy, error: ui.error });
  }

  if (others.length) {
    html += '<div class="qm-ok__saved">' + others.map((k) =>
      `<div class="qm-ok__savedrow">${providerIcon(k.provider, 'qm-ok__icon--sm')}` +
      `<span class="qm-ok__savedname">${escHtml(_label(k.provider))} <span class="qm-ok__mono">${escHtml(k.hint || '')}</span></span>` +
      `<span class="qm-ok__savedstate">Saved, not in use</span>` +
      `<button class="qm-ok__link" data-ok-act="use" data-provider="${escHtml(k.provider)}">Use this key</button>` +
      `<button class="qm-ok__link qm-ok__link--danger" data-ok-act="remove" data-provider="${escHtml(k.provider)}">Remove</button></div>`
    ).join('') + '</div>';
  }
  if (!active && ui.error) html += `<div class="qm-ok__error">${ERR_SVG}${escHtml(ui.error)}</div>`;
  return html;
}

/** wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ → wrkspc_01Jw…HKfFUJ: enough to tell two apart. */
function _shortWorkspace(id) {
  const s = String(id || '');
  return s.length > 22 ? `${s.slice(0, 11)}…${s.slice(-6)}` : s;
}

function _activeCard(k, { required, spend, busy, error }) {
  const provider = k.provider;
  const label = _label(provider);
  const problem = k.status === 'invalid' || k.status === 'no_credit';
  const pill = k.status === 'invalid' ? '<span class="qm-ok__pill qm-ok__pill--warn">Rejected</span>'
    : k.status === 'no_credit' ? '<span class="qm-ok__pill qm-ok__pill--warn">Out of credit</span>'
    : '<span class="qm-ok__pill qm-ok__pill--ok">Working</span>';
  const pause = required ? 'AI commands are paused until it\'s fixed.' : 'AI requests stop until it\'s fixed; QuickMind won\'t switch to its own AI without asking.';
  const sub = k.status === 'invalid'
    ? `${label} rejected this key. It may have been revoked. ${pause}`
    : k.status === 'no_credit'
      ? `Your ${label} account is out of credit. ${pause}`
      : (() => {
        const s = spendText(spend);
        const ws = k.workspaceId ? `, in workspace <span class="qm-ok__mono">${escHtml(_shortWorkspace(k.workspaceId))}</span>` : '';
        return `Your AI runs on this key${ws}.${s ? ` About <b>${s}</b> this month, estimated.` : ''}`;
      })();
  const sw = required
    ? ''
    : `<span class="qm-ok__switchlbl">On</span><button class="qm-ok-switch" role="switch" aria-checked="true" aria-label="Use this key" data-ok-act="off"></button>`;

  let actions;
  if (k.status === 'no_credit') {
    actions = `<button class="qm-btn-primary" data-ok-act="billing" data-provider="${provider}">Add credit at ${escHtml(label)}</button>` +
      `<button class="qm-btn-ghost" data-ok-act="check" data-provider="${provider}">Check again</button><span class="qm-ok__spacer"></span>` +
      (required ? '' : '<button class="qm-ok__link" data-ok-act="off">Use QuickMind\'s AI instead</button>');
  } else if (k.status === 'invalid') {
    actions = `<button class="qm-btn-primary" data-ok-act="replace" data-provider="${provider}">Replace key</button>` +
      `<button class="qm-btn-ghost" data-ok-act="check" data-provider="${provider}">Check again</button><span class="qm-ok__spacer"></span>` +
      (required ? '' : '<button class="qm-ok__link" data-ok-act="off">Use QuickMind\'s AI instead</button>');
  } else {
    actions = `<button class="qm-ok__link" data-ok-act="check" data-provider="${provider}">Check again</button>` +
      `<button class="qm-ok__link" data-ok-act="replace" data-provider="${provider}">Replace key</button>` +
      '<button class="qm-ok__link" data-ok-act="add">Add another provider</button><span class="qm-ok__spacer"></span>' +
      `<button class="qm-ok__link qm-ok__link--danger" data-ok-act="remove" data-provider="${provider}">Remove</button>`;
  }
  return `<div class="qm-ok ${problem ? 'qm-ok--warn' : 'qm-ok--on'}${busy ? ' is-busy' : ''}"><div class="qm-ok__row">${providerIcon(provider)}<div class="qm-ok__body">` +
    `<div class="qm-ok__title">${escHtml(label)} <span class="qm-ok__mono">${escHtml(k.hint || '')}</span>${pill}</div>` +
    `<div class="qm-ok__sub">${sub}</div></div>${sw}</div>` +
    `<div class="qm-ok__actions">${actions}</div>` +
    (error ? `<div class="qm-ok__error">${ERR_SVG}${escHtml(error)}</div>` : '') + '</div>';
}

function _addForm(snap, ui) {
  const providers = (snap.providers || []).filter((p) => p.usable !== false);
  const sel = ui.provider || (providers[0] && providers[0].id) || 'openrouter';
  const meta = PROVIDER_META[sel] || { label: sel, placeholder: '', where: '' };
  const needsAck = !!((providers.find((p) => p.id === sel) || {}).needsTrainingAck);
  const canSave = !ui.busy && (!needsAck || ui.ackChecked);
  // An Anthropic key made outside any workspace must name one on every request.
  // Most keys are made inside one, so the field appears only once the server
  // says this key needs it (key_needs_workspace), or when replacing a key that
  // had one.
  const wsField = sel === 'anthropic' && !!ui.needsWorkspace;
  const errOn = wsField ? 'ws' : 'key';
  return '<div class="qm-ok qm-ok--form"><div class="qm-ok__title">Add your own key</div>' +
    '<div class="qm-ok-prov" role="radiogroup" aria-label="Provider">' + providers.map((p) => {
      const pm = PROVIDER_META[p.id] || { label: p.label, sub: '' };
      return `<button class="qm-ok-prov__opt${p.id === sel ? ' is-on' : ''}" role="radio" aria-checked="${p.id === sel}" data-ok-act="provider" data-provider="${escHtml(p.id)}">` +
        `${providerIcon(p.id, 'qm-ok__icon--sm')}<span>${escHtml(pm.label)}<small>${escHtml(pm.sub || '')}</small></span></button>`;
    }).join('') + '</div>' +
    `<label class="qm-ok-label" for="qmOwnKeyInput">${escHtml(meta.label)} API key</label>` +
    `<input id="qmOwnKeyInput" class="qm-ok-input${ui.error && errOn === 'key' ? ' has-error' : ''}" type="password" autocomplete="off" spellcheck="false" placeholder="${escHtml(meta.placeholder)}">` +
    (wsField
      ? '<label class="qm-ok-label qm-ok-label--ws" for="qmOwnKeyWorkspace">Workspace ID</label>' +
        `<input id="qmOwnKeyWorkspace" class="qm-ok-input${ui.error ? ' has-error' : ''}" type="text" autocomplete="off" spellcheck="false" placeholder="wrkspc_…" value="${escHtml(ui.workspaceId || '')}">` +
        (ui.error ? `<div class="qm-ok__error">${ERR_SVG}${escHtml(ui.error)}</div>` : '') +
        '<div class="qm-ok-hint">This key isn\'t tied to a workspace, so QuickMind names one with every request. Find its ID in console.anthropic.com → Settings → Workspaces, or paste a key made inside a workspace instead.</div>'
      : (ui.error ? `<div class="qm-ok__error">${ERR_SVG}${escHtml(ui.error)}</div>` : '') +
        `<div class="qm-ok-hint">Create one at ${escHtml(meta.where)}. QuickMind checks it with ${escHtml(meta.label)} before saving, and only ever shows its last 4 characters again.</div>`) +
    (needsAck
      ? `<label class="qm-ok-ack"><input type="checkbox" id="qmOwnKeyAck"${ui.ackChecked ? ' checked' : ''}><span class="qm-ok-ack__box">${CHECK_SVG}</span>` +
        `<span><b>My ${escHtml(meta.label)} account doesn't let ${escHtml(meta.label)} train on my API data.</b> Your prompts can include Gmail, Calendar and Drive content, which Google doesn't allow to be used for training.</span></label>`
      : '') +
    `<div class="qm-ok__actions"><span class="qm-ok-note">${ui.busy ? `Checking with ${escHtml(meta.label)}…` : 'Takes a few seconds.'}</span><span class="qm-ok__spacer"></span>` +
    '<button class="qm-btn-ghost" data-ok-act="cancel">Cancel</button>' +
    `<button class="qm-btn-primary" data-ok-act="save"${canSave ? '' : ' disabled'}>Check and save</button></div></div>`;
}

/* ── Controller ───────────────────────────────────────────────────────────── */

let _snap = null;
let _spend = 0;
let _ui = { mode: 'view' };
let _loadError = false;
let _onRunsAs = null;

const api = () => window.electronAPI || {};

// The form's typed fields. What the user typed stays in its field across a
// re-render (a refused save, the workspace field appearing, a provider tile),
// so a missing workspace ID never means pasting the key again. The text moves
// from the old field to the new one; nothing here holds on to it.
const TYPED_FIELDS = ['qmOwnKeyInput', 'qmOwnKeyWorkspace'];

function _render() {
  const host = document.getElementById('qmOwnKey');
  if (!host) return;
  const typed = TYPED_FIELDS.map((id) => { const el = host.querySelector(`#${id}`); return [id, el ? el.value : '']; });
  host.innerHTML = ownKeyView({ snap: _snap, spend: _spend, ui: _ui, loadError: _loadError });
  for (const [id, value] of typed) { const el = value && host.querySelector(`#${id}`); if (el) el.value = value; }
  if (typeof _onRunsAs === 'function') { try { _onRunsAs(_snap && _snap.runsAs, _snap && _snap.active); } catch {} }
}

async function _refresh() {
  const [k, s] = await Promise.all([
    Promise.resolve(api().aiKeysGet ? api().aiKeysGet() : null).catch(() => null),
    Promise.resolve(api().getSubscription ? api().getSubscription() : null).catch(() => null),
  ]);
  // A failed refresh keeps a snapshot already on screen; with none, the
  // section says why it is empty (the status picks the sentence).
  if (k && k.ok) { _snap = k.data; _loadError = false; } else { _loadError = _snap ? false : { status: (k && k.status) || null }; }
  const sub = s && (s.subscription || s);
  _spend = sub && sub.ownKey ? sub.ownKey.estCostUsd : 0;
  _render();
}

async function _act(act, provider, host) {
  const a = api();
  if (act === 'reload') return _refresh();
  if (act === 'plans') { try { window._qm_switchView && window._qm_switchView('subscription'); } catch {} return; }
  if (act === 'add') { _ui = { mode: 'add', provider: null, ackChecked: false }; return _render(); }
  if (act === 'replace') {
    // A key with a workspace is most likely replaced by one that needs it too.
    const had = ((_snap && _snap.keys) || []).find((k) => k.provider === provider);
    const ws = (had && had.workspaceId) || '';
    _ui = { mode: 'add', provider, ackChecked: false, needsWorkspace: !!ws, workspaceId: ws };
    return _render();
  }
  if (act === 'cancel') { _ui = { mode: 'view' }; return _render(); }
  if (act === 'provider') { _ui = { ..._ui, provider, error: null, ackChecked: false }; return _render(); }
  if (act === 'billing') { try { await a.aiKeysOpen(provider, 'billing'); } catch {} return; }
  if (act === 'off' || act === 'use') {
    const r = await a.aiKeysSetActive(act === 'off' ? null : provider, false);
    if (r && r.ok) { _snap = r.data; _ui = { mode: 'view' }; } else _ui = { mode: 'view', error: (r && r.error) || 'That didn\'t work. Try again.' };
    return _render();
  }
  if (act === 'check') {
    _ui = { mode: 'view', busy: true }; _render();
    const r = await a.aiKeysCheck(provider);
    _ui = r && r.ok ? { mode: 'view' } : { mode: 'view', error: (r && r.error) || 'Couldn\'t check the key. Try again.' };
    if (r && r.ok) _snap = r.data;
    return _refresh();
  }
  if (act === 'remove') {
    const required = !!(_snap && _snap.plan && _snap.plan.required);
    const ok = await qmConfirm({
      title: `Remove your ${_label(provider)} key?`,
      body: required ? 'AI commands will pause until you add another key.' : 'QuickMind\'s own AI will be used instead.',
      confirmText: 'Remove', danger: true,
    });
    if (!ok) return;
    const r = await a.aiKeysRemove(provider);
    if (r && r.ok) _snap = r.data;
    return _refresh();
  }
  if (act === 'save') {
    const input = host.querySelector('#qmOwnKeyInput');
    const ack = host.querySelector('#qmOwnKeyAck');
    const ws = host.querySelector('#qmOwnKeyWorkspace');
    let key = input ? input.value : '';
    const workspaceId = ws ? ws.value.trim() : '';
    const sel = _ui.provider || ((_snap.providers || [])[0] || {}).id;
    _ui = { ..._ui, provider: sel, busy: true, error: null, ackChecked: !!(ack && ack.checked) }; _render();
    const saved = await a.aiKeysSave(sel, key, workspaceId || undefined);
    key = '';                                    // never kept past the call
    if (saved && !saved.ok && saved.code === 'key_needs_workspace') {
      // Open the workspace field (the key stays in its field). Its own hint
      // says why; the server's sentence shows only if they save without one.
      _ui = { ..._ui, busy: false, error: _ui.needsWorkspace ? saved.error : null, needsWorkspace: true };
      return _render();
    }
    if (!saved || !saved.ok) { _ui = { ..._ui, busy: false, error: (saved && saved.error) || 'Couldn\'t save the key. Try again.' }; return _render(); }
    const on = await a.aiKeysSetActive(sel, _ui.ackChecked);
    if (!on || !on.ok) { _snap = saved.data; _ui = { mode: 'view', error: (on && on.error) || 'Saved, but couldn\'t switch it on. Try again.' }; return _render(); }
    _snap = on.data; _ui = { mode: 'view' };
    return _refresh();
  }
}

/**
 * Render the section into #qmOwnKey and keep it live. `onRunsAs(runsAs, active)`
 * lets the model list below say what each choice runs as on the key.
 */
export function loadOwnKey({ onRunsAs } = {}) {
  _onRunsAs = onRunsAs || null;
  const host = document.getElementById('qmOwnKey');
  if (!host) return Promise.resolve();
  if (!host.dataset.wired) {
    host.dataset.wired = '1';
    host.addEventListener('click', (e) => {
      const b = e.target.closest('[data-ok-act]');
      if (!b || b.disabled) return;
      e.preventDefault();
      _act(b.dataset.okAct, b.dataset.provider || null, host).catch(() => {});
    });
    host.addEventListener('change', (e) => {
      if (e.target && e.target.id === 'qmOwnKeyAck') {
        _ui = { ..._ui, ackChecked: e.target.checked };
        const save = host.querySelector('[data-ok-act="save"]');
        if (save) save.disabled = !!_ui.busy || !e.target.checked;
      }
    });
  }
  _ui = { mode: 'view' };
  _render();
  return _refresh();
}
