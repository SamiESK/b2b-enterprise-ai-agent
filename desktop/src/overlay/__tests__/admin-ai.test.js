// @vitest-environment jsdom
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Admin › AI models & keys, in a company's own app (ADR 0037, addendum
// 2026-11-06, phase 2): "AI models & keys: one key per provider, Automatic or
// a model per task, a monthly budget that only warns." This runs the real
// module on the real Admin page, with the main process stood in for, and
// pins: a key goes to the server once, for its own provider, and leaves the
// page; Anthropic and OpenAI need the training confirmation; a model no key
// reaches cannot be picked; the budget's line and emails are what is saved;
// one Save sends what changed; and nothing on the page says QuickMind.

vi.mock('../dialog.js', () => ({ qmConfirm: vi.fn(async () => true) }));

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const html = read('overlay.html');
const PANEL = html.slice(html.indexOf('<!-- ADMIN VIEWS START'), html.indexOf('<!-- ADMIN VIEWS END -->'));
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

const ANT_KEY = 'sk-ant-api03-company-' + 'a'.repeat(36) + 'WXYZ';
const OR_KEY = 'sk-or-v1-company-' + 'c'.repeat(36) + 'ABCD';

// What the server answers (server/companyModels.js choicesFor), for the keys present.
const CHOICE = {
  'claude-opus': { label: 'Claude Opus 5.5', cost: 3, family: 'anthropic' },
  'claude-sonnet': { label: 'Claude Sonnet 4.6', cost: 2, family: 'anthropic' },
  'claude-haiku': { label: 'Claude Haiku 5.5', cost: 1, family: 'anthropic' },
  gpt: { label: 'GPT-6.1 Terra', cost: 2, family: 'openai' },
  'gpt-mini': { label: 'GPT-6 Luna', cost: 1, family: 'openai' },
  gemini: { label: 'Gemini 3.8 Flash', cost: 1, family: 'google' },
};
const NEEDS = { anthropic: 'an Anthropic or OpenRouter key', openai: 'an OpenAI or OpenRouter key', google: 'an OpenRouter key' };
function choices(present) {
  return Object.entries(CHOICE).map(([id, c]) => {
    const runsOn = present.includes(c.family) ? c.family : present.includes('openrouter') ? 'openrouter' : null;
    return { id, ...c, reachable: !!runsOn, runsOn, needs: runsOn ? null : NEEDS[c.family] };
  });
}
const keyRow = (provider, o = {}) => ({
  provider, label: { anthropic: 'Anthropic', openai: 'OpenAI', openrouter: 'OpenRouter' }[provider], hint: provider === 'anthropic' ? '…WXYZ' : '…ABCD',
  status: 'ok', workspaceId: null, trainingAcknowledged: provider !== 'openrouter', setBy: { name: 'Jordan', email: 'jordan@gofsco.com' },
  checkedAt: '2026-11-06T11:58:00Z', updatedAt: '2026-11-03T09:00:00Z', ...o,
});
function page({ keys = [], models = {}, budget = {}, spend } = {}) {
  const present = keys.map((k) => k.provider);
  const ch = choices(present);
  return {
    ok: true,
    keys,
    spend: spend === undefined ? (keys.length ? { costUsd: 412.3, calls: 1200 } : null) : spend,
    models: { mode: 'auto', commands: null, quick: null, long: null, web: null, tasks: ['commands', 'quick', 'long', 'web'], choices: ch, autoUses: ch.filter((c) => c.reachable).map((c) => c.label), ...models },
    budget: { limitUsd: null, warnPct: 80, spentUsd: keys.length ? 412.3 : 0, month: '2026-11', resetsOn: '2026-12-01', reached: false, warned: false, notifiedPct: 0, ...budget },
  };
}

let M, calls, answers;
const host = () => document.getElementById('qmOrgAi');
const row = (p) => host().querySelector(`.qm-ai-key[data-provider="${p}"]`);
const click = async (sel, root = host()) => { const el = root.querySelector(sel); if (!el) throw new Error(`no ${sel}`); el.click(); await flush(); };
const change = async (el, value) => { el.value = String(value); el.dispatchEvent(new Event('change', { bubbles: true })); await flush(); };
const saveBtn = () => host().querySelector('[data-ai-act="save"]');

beforeAll(async () => { M = await import('../admin-ai.js'); });

beforeEach(() => {
  document.body.innerHTML = PANEL;
  M._resetAdminAiForTests();
  calls = [];
  answers = { get: page(), setKey: null, check: null, remove: null, models: null, budget: null };
  window.qmBrand = { get: () => ({ enterprise: true, name: 'GOFSCO' }) };
  window.electronAPI = {
    entAi: async () => { calls.push(['get']); return answers.get; },
    entAiSetKey: async (p, input) => { calls.push(['setKey', p, input]); return answers.setKey; },
    entAiCheckKey: async (p) => { calls.push(['check', p]); return answers.check; },
    entAiRemoveKey: async (p) => { calls.push(['remove', p]); return answers.remove; },
    entAiSetModels: async (input) => { calls.push(['models', input]); return answers.models; },
    entAiSetBudget: async (input) => { calls.push(['budget', input]); return answers.budget; },
    aiKeysOpen: async (p, pg) => { calls.push(['open', p, pg]); return { ok: true }; },
  };
});

describe('where the page lives, and what it calls', () => {
  it('Admin › AI models & keys, for admins only; the single-key section is gone', () => {
    const view = PANEL.slice(PANEL.indexOf('id="adminKeysView"'), PANEL.indexOf('id="adminSourcesView"'));
    expect(view).toContain('id="qmOrgAi"');
    expect(view).toContain('Only admins see this page');
    expect(view).not.toContain('qmOrgAiKey');
    expect(existsSync(path.join(D, 'src/overlay/org-ai-key.js'))).toBe(false);
    expect(read('src/overlay/organization.js')).toContain("if (viewId === 'adminKeysView') return loadAdminAi();");
    expect(html).toMatch(/<button class="nav-btn" data-view="adminKeysView" id="navAdminKeys" hidden>/);
  });

  it('six calls through the main process, each to its own route; a provider that is not one never leaves the app', () => {
    const pre = read('preload.js');
    for (const ch of ['"enterprise:ai"', '"enterprise:ai-key-set", provider, input', '"enterprise:ai-key-check", provider', '"enterprise:ai-key-remove", provider', '"enterprise:ai-models"', '"enterprise:ai-budget"']) expect(pre).toContain(ch);
    const ipc = read('ipc/enterprise.js');
    expect(ipc).toContain("const PROVIDERS = ['anthropic', 'openai', 'openrouter'];");
    expect(ipc).toMatch(/if \(!PROVIDERS\.includes\(p\)\) throw/);
    const client = readFileSync(path.join(D, '..', 'server', 'apiClient.js'), 'utf8');
    expect(client).toContain("const _aiKeyPath = (provider) => `/api/enterprise/ai-keys/${encodeURIComponent(String(provider || ''))}`;");
    expect(client).toContain("return request('PUT', _aiKeyPath(provider), body, { noQueue: true, timeoutMs: 20000 });");
    expect(client).toContain("request('PUT', '/api/enterprise/ai-models', models, { noQueue: true })");
    expect(client).toContain("request('PUT', '/api/enterprise/ai-budget', budget, { noQueue: true })");
    // The old single-key calls went with the old section.
    expect(pre).not.toMatch(/entAiKey:|entSetAiKey|entCheckAiKey|entRemoveAiKey/);
    expect(client).not.toMatch(/function enterpriseAiKey\(|enterpriseSetAiKey/);
  });
});

describe('with no key yet', () => {
  it('each provider says what a key would unlock; per task waits for a key; the AI included with the license runs meanwhile', async () => {
    await M.loadAdminAi();
    for (const p of ['anthropic', 'openai', 'openrouter']) {
      expect(row(p).textContent).toContain('Not connected');
      expect(row(p).querySelector('[data-ai-act="add"]')).not.toBe(null);
    }
    expect(row('anthropic').textContent).toContain('Add a key to let your organization use Claude Opus 5.5, Claude Sonnet 4.6 and Claude Haiku 5.5.');
    expect(row('openai').textContent).toContain('Add a key to let your organization use GPT-6.1 Terra and GPT-6 Luna.');
    expect(row('openrouter').textContent).toContain('One key reaches Claude, GPT and Gemini, billed by OpenRouter. Needed for Gemini 3.8 Flash.');
    expect(host().querySelector('[data-mode="per_task"]').disabled).toBe(true);
    expect(host().textContent).toContain('everyone uses the AI included with your license');
    expect(saveBtn().disabled).toBe(true);
    expect(host().textContent).not.toMatch(/quick\s?mind/i);
  });

  it('a read that fails says so, with Try again', async () => {
    answers.get = { ok: false, error: 'Only an admin can do that.' };
    await M.loadAdminAi();
    expect(host().textContent).toContain('Only an admin can do that.');
    answers.get = page();
    await click('[data-ai-act="reload"]');
    expect(row('anthropic')).not.toBe(null);
  });
});

describe('adding a key', () => {
  it('Anthropic: the training confirmation first; the key goes to the server once, for Anthropic, then leaves the page', async () => {
    await M.loadAdminAi();
    await click('[data-ai-act="add"][data-provider="anthropic"]');
    const input = host().querySelector('#qmAiKeyInput');
    expect(input.type).toBe('password');
    expect(input.autocomplete).toBe('off');
    const save = () => host().querySelector('[data-ai-act="save-key"]');
    expect(save().disabled).toBe(true);
    expect(host().textContent).toContain('Our Anthropic account doesn’t let Anthropic train on our API data.');
    const ack = host().querySelector('#qmAiKeyAck');
    ack.checked = true;
    ack.dispatchEvent(new Event('change', { bubbles: true }));
    expect(save().disabled).toBe(false);
    input.value = ANT_KEY;
    answers.setKey = page({ keys: [keyRow('anthropic')] });
    await click('[data-ai-act="save-key"]');
    expect(calls.filter((c) => c[0] === 'setKey')).toEqual([['setKey', 'anthropic', { apiKey: ANT_KEY, workspaceId: undefined, acknowledgeTraining: true }]]);
    expect(host().querySelector('#qmAiKeyInput')).toBe(null);
    expect(host().innerHTML).not.toContain(ANT_KEY);
    const r = row('anthropic').textContent;
    expect(r).toContain('Connected');
    expect(r).toContain('…WXYZ');
    expect(r).toContain('Jordan');
    // Its models are now the ones Automatic can use.
    expect([...host().querySelectorAll('.qm-ai-chip')].map((c) => c.textContent)).toEqual(['Claude Opus 5.5', 'Claude Sonnet 4.6', 'Claude Haiku 5.5']);
    expect(host().querySelector('[data-mode="per_task"]').disabled).toBe(false);
  });

  it('OpenRouter needs no confirmation (it is told on every request)', async () => {
    await M.loadAdminAi();
    await click('[data-ai-act="add"][data-provider="openrouter"]');
    expect(host().querySelector('#qmAiKeyAck')).toBe(null);
    expect(host().querySelector('[data-ai-act="save-key"]').disabled).toBe(false);
    await click('[data-ai-act="cancel"]');
    expect(host().querySelector('#qmAiKeyInput')).toBe(null);
  });

  it('a key that needs a workspace opens the field and keeps what was typed', async () => {
    await M.loadAdminAi();
    await click('[data-ai-act="add"][data-provider="anthropic"]');
    const ack = host().querySelector('#qmAiKeyAck');
    ack.checked = true; ack.dispatchEvent(new Event('change', { bubbles: true }));
    host().querySelector('#qmAiKeyInput').value = ANT_KEY;
    answers.setKey = { ok: false, code: 'key_needs_workspace', error: "This Anthropic key isn't tied to a workspace." };
    await click('[data-ai-act="save-key"]');
    expect(host().querySelector('#qmAiKeyWorkspace')).not.toBe(null);
    expect(host().querySelector('#qmAiKeyInput').value).toBe(ANT_KEY);
  });

  it('a refused key says why, in the server\'s words, and keeps the form', async () => {
    await M.loadAdminAi();
    await click('[data-ai-act="add"][data-provider="openrouter"]');
    host().querySelector('#qmAiKeyInput').value = OR_KEY;
    answers.setKey = { ok: false, code: 'key_rejected', error: 'OpenRouter rejected that key. Check all of it was copied.' };
    await click('[data-ai-act="save-key"]');
    expect(host().textContent).toContain('OpenRouter rejected that key.');
    expect(host().querySelector('#qmAiKeyInput').value).toBe(OR_KEY);
  });
});

describe('a key in use', () => {
  it('rejected: Replace key first, and requests on it stop until then', async () => {
    answers.get = page({ keys: [keyRow('anthropic', { status: 'invalid', workspaceId: 'wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ' })] });
    await M.loadAdminAi();
    expect(row('anthropic').textContent).toContain('Rejected');
    expect(row('anthropic').textContent).toContain('Requests that run on it stop until it’s replaced.');
    expect(row('anthropic').querySelector('.qm-btn-primary').dataset.aiAct).toBe('replace');
    await click('[data-ai-act="replace"]', row('anthropic'));
    // A key that named a workspace is replaced with its workspace field open.
    expect(host().querySelector('#qmAiKeyWorkspace').value).toBe('wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ');
  });

  it('out of credit: Add credit opens the provider\'s billing page', async () => {
    answers.get = page({ keys: [keyRow('openrouter', { status: 'no_credit' })] });
    await M.loadAdminAi();
    expect(row('openrouter').textContent).toContain('out of credit');
    await click('[data-ai-act="billing"]');
    expect(calls).toContainEqual(['open', 'openrouter', 'billing']);
  });

  it('Check again asks that provider only; Remove asks first, and a key a chosen model needs stays, with why', async () => {
    answers.get = page({ keys: [keyRow('openrouter'), keyRow('anthropic')] });
    await M.loadAdminAi();
    answers.check = page({ keys: [keyRow('openrouter'), keyRow('anthropic', { status: 'invalid' })] });
    await click('[data-ai-act="check"][data-provider="anthropic"]');
    expect(calls).toContainEqual(['check', 'anthropic']);
    expect(row('anthropic').textContent).toContain('Rejected');
    answers.remove = { ok: false, code: 'key_in_use', error: 'This OpenRouter key runs the model you chose for web answers. Choose another model for it first.' };
    await click('[data-ai-act="remove"][data-provider="openrouter"]');
    const { qmConfirm } = await import('../dialog.js');
    expect(qmConfirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'Remove the OpenRouter key?', danger: true }));
    expect(calls).toContainEqual(['remove', 'openrouter']);
    expect(row('openrouter').textContent).toContain('Choose another model for it first.');
    expect(row('openrouter').textContent).toContain('Connected');
  });
});

describe('models: Automatic, or a model per task', () => {
  it('per task starts from what the keys reach, offers only those, and says what each runs on and costs', async () => {
    answers.get = page({ keys: [keyRow('anthropic')] });
    await M.loadAdminAi();
    await click('[data-ai-act="mode"][data-mode="per_task"]');
    const sel = (t) => host().querySelector(`select[data-ai-task="${t}"]`);
    expect(['commands', 'quick', 'long', 'web'].map((t) => sel(t).value)).toEqual(['claude-sonnet', 'claude-haiku', 'claude-opus', 'claude-sonnet']);
    const gem = [...sel('web').options].find((o) => o.value === 'gemini');
    expect(gem.disabled).toBe(true);
    expect(gem.textContent).toBe('Gemini 3.8 Flash (needs an OpenRouter key)');
    const quick = host().querySelector('tr[data-task="quick"]').textContent;
    expect(quick).toContain('Note transforms');
    expect(host().textContent).not.toMatch(/magic\s?dot|meeting/i);   // neither is in a company's app (2026-11-08)
    expect(quick).toContain('Anthropic key');
    expect(host().querySelector('tr[data-task="long"] .qm-ai-cost').getAttribute('aria-label')).toBe('Higher cost');
    expect(saveBtn().disabled).toBe(false);

    await change(sel('commands'), 'claude-opus');
    answers.models = page({ keys: [keyRow('anthropic')], models: { mode: 'per_task', commands: 'claude-opus', quick: 'claude-haiku', long: 'claude-opus', web: 'claude-sonnet' } });
    await click('[data-ai-act="save"]');
    expect(calls.filter((c) => c[0] === 'models')).toEqual([['models', { mode: 'per_task', commands: 'claude-opus', quick: 'claude-haiku', long: 'claude-opus', web: 'claude-sonnet' }]]);
    expect(calls.filter((c) => c[0] === 'budget')).toEqual([]);         // the budget did not change
    expect(saveBtn().disabled).toBe(true);
    expect(host().querySelector('.qm-ai-save__msg').textContent).toContain('Saved.');
  });

  it('a refused save says why and keeps the choices; back to Automatic sends just that', async () => {
    answers.get = page({ keys: [keyRow('anthropic')] });
    await M.loadAdminAi();
    await click('[data-ai-act="mode"][data-mode="per_task"]');
    answers.models = { ok: false, code: 'unreachable', error: 'Gemini 3.8 Flash needs an OpenRouter key.' };
    await click('[data-ai-act="save"]');
    expect(host().querySelector('.qm-ai-save__msg').textContent).toBe('Gemini 3.8 Flash needs an OpenRouter key.');
    expect(host().querySelector('.qm-ai-save__msg').classList.contains('is-bad')).toBe(true);
    expect(host().querySelector('select[data-ai-task="long"]').value).toBe('claude-opus');
    await click('[data-ai-act="mode"][data-mode="auto"]');
    // Back where it was saved: nothing to save.
    expect(saveBtn().disabled).toBe(true);
  });
});

describe('the monthly budget', () => {
  it('spent of the limit, when it resets, and the line; reached says nobody stopped', async () => {
    answers.get = page({ keys: [keyRow('anthropic')], budget: { limitUsd: 1000, warnPct: 80, spentUsd: 412.3 } });
    await M.loadAdminAi();
    const b = host().querySelector('.qm-ai-budget');
    expect(b.textContent).toContain('$412.30 of $1,000.00 this month');
    expect(b.textContent).toContain('Resets Dec 1');
    expect(b.querySelector('.qm-ai-meter > span').style.width).toBe('41.2%');
    expect(host().querySelector('#qmAiWarn').value).toBe('80');
    // Opening the page again reads it again.
    answers.get = page({ keys: [keyRow('anthropic')], budget: { limitUsd: 400, spentUsd: 412.3, warned: true, reached: true } });
    await M.loadAdminAi();
    expect(host().querySelector('.qm-ai-budget').classList.contains('is-over')).toBe(true);
    expect(host().textContent).toContain('nobody’s AI has stopped');
  });

  it('a limit typed and a line picked go out with one Save; the caret stays where it was', async () => {
    answers.get = page({ keys: [keyRow('anthropic')] });
    await M.loadAdminAi();
    const limit = host().querySelector('#qmAiLimit');
    limit.value = '$250';
    limit.dispatchEvent(new Event('input', { bubbles: true }));
    expect(host().querySelector('#qmAiLimit')).toBe(limit);            // no re-render while typing
    expect(saveBtn().disabled).toBe(false);
    await change(host().querySelector('#qmAiWarn'), 50);
    expect(host().querySelector('#qmAiLimit').value).toBe('$250');
    answers.budget = page({ keys: [keyRow('anthropic')], budget: { limitUsd: 250, warnPct: 50 } });
    await click('[data-ai-act="save"]');
    expect(calls.filter((c) => c[0] === 'budget')).toEqual([['budget', { limitUsd: '$250', warnPct: 50 }]]);
    expect(calls.filter((c) => c[0] === 'models')).toEqual([]);
    expect(saveBtn().disabled).toBe(true);
  });

  it('models and budget changed together: models first; a budget that fails keeps what was typed', async () => {
    answers.get = page({ keys: [keyRow('anthropic')], budget: { limitUsd: 100 } });
    await M.loadAdminAi();
    await click('[data-ai-act="mode"][data-mode="per_task"]');
    const limit = host().querySelector('#qmAiLimit');
    limit.value = '';
    limit.dispatchEvent(new Event('input', { bubbles: true }));
    const PT = { mode: 'per_task', commands: 'claude-sonnet', quick: 'claude-haiku', long: 'claude-opus', web: 'claude-sonnet' };
    answers.models = page({ keys: [keyRow('anthropic')], models: PT, budget: { limitUsd: 100 } });
    answers.budget = { ok: false, code: 'bad_limit', error: 'Enter a monthly limit in dollars, or leave it empty for none.' };
    await click('[data-ai-act="save"]');
    expect(calls.filter((c) => c[0] === 'models' || c[0] === 'budget').map((c) => c[0])).toEqual(['models', 'budget']);
    expect(calls.find((c) => c[0] === 'budget')[1]).toEqual({ limitUsd: null, warnPct: 80 });
    expect(host().querySelector('.qm-ai-save__msg').textContent).toContain('Enter a monthly limit');
    expect(host().querySelector('#qmAiLimit').value).toBe('');
    expect(saveBtn().disabled).toBe(false);                           // the budget is still to save
  });
});

describe('the view, pure', () => {
  const full = page({ keys: [keyRow('anthropic'), keyRow('openrouter', { status: 'no_credit' })], budget: { limitUsd: 500, spentUsd: 450, warned: true } });

  it('escapes whatever came from the server', () => {
    const evil = page({ keys: [keyRow('anthropic', { hint: '<img src=x onerror=1>', setBy: { name: '<b>x</b>', email: 'a@b.c' } })] });
    evil.models.choices[0].label = '<script>1</script>';
    evil.models.autoUses = ['<i>y</i>'];
    const out = M.adminAiView({ loaded: true, data: evil, rowError: { provider: 'anthropic', error: '<svg onload=1>' }, saveMsg: { text: '<u>z</u>' } });
    expect(out).not.toMatch(/<img src=x|<b>x<\/b>|<script>|<i>y<\/i>|<svg onload|<u>z<\/u>/);
  });

  it('names no QuickMind in any state', () => {
    const states = [
      { loaded: false },
      { loaded: false, loadError: { error: 'x' } },
      { loaded: true, data: page() },
      { loaded: true, data: full },
      { loaded: true, data: full, draft: { ...M.draftFrom(full), mode: 'per_task', ...M.defaultsFor(full.models.choices) } },
      ...['anthropic', 'openai', 'openrouter'].map((p) => ({ loaded: true, data: full, form: { provider: p, needsWorkspace: p === 'anthropic' } })),
    ];
    for (const s of states) expect(M.adminAiView(s), JSON.stringify(s).slice(0, 80)).not.toMatch(/quick\s?mind/i);
  });

  it('its small rules', () => {
    expect(M.listJoin(['A'])).toBe('A');
    expect(M.listJoin(['A', 'B', 'C'])).toBe('A, B and C');
    const now = Date.parse('2026-11-06T12:00:00Z');
    expect(M.ago('2026-11-06T11:59:40Z', now)).toBe('just now');
    expect(M.ago('2026-11-06T11:58:00Z', now)).toBe('2 minutes ago');
    expect(M.ago('2026-11-06T09:00:00Z', now)).toBe('3 hours ago');
    expect(M.calendarDay('2026-12-01')).toBe('Dec 1');
    expect(M.normLimit('$1,500.00')).toBe('1500');
    expect(M.normLimit('')).toBe('');
    expect(M.defaultsFor(choices(['openai']))).toEqual({ commands: 'gpt', quick: 'gpt-mini', long: 'gpt', web: 'gpt' });
    expect(M.defaultsFor(choices([]))).toEqual({ commands: null, quick: null, long: null, web: null });
    const d = M.draftFrom(full);
    expect(M.budgetDirty({ ...d, limit: '500.00' }, full)).toBe(false);
    expect(M.budgetDirty({ ...d, limit: '501' }, full)).toBe(true);
    expect(M.modelsDirty({ ...d, mode: 'per_task' }, full)).toBe(true);
  });
});
