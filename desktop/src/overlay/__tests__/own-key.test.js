import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import { ownKeyView, ownKeyUsageRow, spendText } from '../own-key.js';
import { isOwnKeyCode, ownKeyCopy, buildOwnKeyCard } from '../../shared/own-key-card.js';
import { planFeaturesOwnKey } from '../../shared/plan-copy.js';

// Your own AI key on the desktop (ADR 0022, phase 4): Settings → AI Model, the
// card a command gets when the key can't be used (with Retry), and the
// Bring Your Own plan on the Subscription screen.
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const require_ = createRequire(import.meta.url);

const PROVIDERS = [
  { id: 'openrouter', label: 'OpenRouter', usable: true, needsTrainingAck: false },
  { id: 'anthropic', label: 'Anthropic', usable: true, needsTrainingAck: true },
  { id: 'openai', label: 'OpenAI', usable: true, needsTrainingAck: true },
];
const snap = (over = {}) => ({ keys: [], active: null, providers: PROVIDERS, plan: { name: 'Pro', allowed: true, required: false }, ...over });
const key = (provider, over = {}) => ({ provider, hint: '…a1b2', status: 'ok', active: true, ...over });

describe('Settings → AI Model: ownKeyView', () => {
  it('says which side failed when it cannot load, and never suggests a key exists', () => {
    const offline = ownKeyView({ loadError: { status: null } });
    expect(offline).toContain("Couldn't load this section");
    expect(offline).toContain("QuickMind couldn't be reached");
    expect(offline).toContain('data-ok-act="reload"');
    expect(ownKeyView({ loadError: { status: 500 } })).toContain("server ran into a problem");
    expect(ownKeyView({ loadError: { status: 404 } })).toContain("doesn't offer your own AI key yet");
    for (const status of [null, 404, 500]) {
      expect(ownKeyView({ loadError: { status } }), String(status)).not.toMatch(/your key settings|load your key/i);
    }
    // The controller hands the view the status of the failed read.
    expect(read('src/overlay/own-key.js')).toContain('_loadError = _snap ? false : { status: (k && k.status) || null };');
  });

  it('locks Free and points at the plans', () => {
    const h = ownKeyView({ snap: snap({ plan: { name: 'Free', allowed: false, required: false } }) });
    expect(h).toContain('Available on Bring Your Own, Pro and Max');
    expect(h).toContain('data-ok-act="plans"');
    expect(h).not.toContain('data-ok-act="add"');
  });

  it('Pro without a key: QuickMind AI is included, and a key can be added', () => {
    const h = ownKeyView({ snap: snap() });
    expect(h).toContain('Not using your own key');
    expect(h).toContain('data-ok-act="add"');
    expect(h).not.toContain('qm-ok--warn');
  });

  it('Bring Your Own without a key: AI is paused until one is added', () => {
    const h = ownKeyView({ snap: snap({ plan: { name: 'Bring Your Own', allowed: true, required: true } }) });
    expect(h).toContain('Add your key to use AI');
    expect(h).toContain('AI commands are paused');
    expect(h).toContain('qm-ok--warn');
    expect(h).not.toContain('credits stop counting');   // it has none
  });

  it('every button is a styled one', () => {
    const all = [ownKeyView({ loadError: true }), ownKeyView({ snap: snap(), ui: { mode: 'add', provider: 'openai' } }),
      ownKeyView({ snap: snap({ keys: [key('openai', { status: 'invalid' })] }) })].join('');
    expect(all).not.toContain('qm-btn-secondary');   // only Help styles that class
  });

  it('a working key shows its spend and, on Pro, an off switch', () => {
    const h = ownKeyView({ snap: snap({ keys: [key('anthropic')] }), spend: 3.12 });
    expect(h).toContain('Working');
    expect(h).toContain('About <b>$3.12</b> this month');
    expect(h).toContain('role="switch"');
    expect(h).toContain('…a1b2');
  });

  it('Bring Your Own has no off switch and no "use QuickMind\'s AI": there is none to fall back to', () => {
    const plan = { name: 'Bring Your Own', allowed: true, required: true };
    for (const status of ['ok', 'invalid', 'no_credit']) {
      const h = ownKeyView({ snap: snap({ plan, keys: [key('openai', { status })] }) });
      expect(h, status).not.toContain('role="switch"');
      expect(h, status).not.toContain("Use QuickMind's AI instead");
    }
  });

  it('a rejected key offers Replace; an empty account offers the provider\'s billing page', () => {
    const bad = ownKeyView({ snap: snap({ keys: [key('anthropic', { status: 'invalid' })] }) });
    expect(bad).toContain('Rejected');
    expect(bad).toContain('data-ok-act="replace"');
    expect(bad).toContain("QuickMind won't switch to its own AI without asking");
    const broke = ownKeyView({ snap: snap({ keys: [key('openrouter', { status: 'no_credit' })] }) });
    expect(broke).toContain('Out of credit');
    expect(broke).toContain('data-ok-act="billing" data-provider="openrouter"');
  });

  it('lists saved keys that are not in use, each with Use and Remove', () => {
    const h = ownKeyView({ snap: snap({ keys: [key('anthropic'), key('openrouter', { active: false, hint: '…zz99' })] }) });
    expect(h).toContain('Saved, not in use');
    expect(h).toContain('data-ok-act="use" data-provider="openrouter"');
    expect(h).toContain('data-ok-act="remove" data-provider="openrouter"');
  });

  it('the add form: a password field, and for Anthropic/OpenAI a training box that gates Save', () => {
    const or = ownKeyView({ snap: snap(), ui: { mode: 'add', provider: 'openrouter' } });
    expect(or).toContain('type="password"');
    expect(or).not.toContain('qmOwnKeyAck');
    expect(or).toMatch(/data-ok-act="save">Check and save/);

    const an = ownKeyView({ snap: snap(), ui: { mode: 'add', provider: 'anthropic' } });
    expect(an).toContain('id="qmOwnKeyAck"');
    expect(an).toContain("doesn't let Anthropic train on my API data");
    expect(an).toMatch(/data-ok-act="save" disabled>/);
    expect(ownKeyView({ snap: snap(), ui: { mode: 'add', provider: 'anthropic', ackChecked: true } }))
      .toMatch(/data-ok-act="save">/);
  });

  it('escapes what the server sends back', () => {
    const h = ownKeyView({ snap: snap({ keys: [key('anthropic', { hint: '<img src=x onerror=1>' })] }) });
    expect(h).not.toContain('<img src=x');
    const e = ownKeyView({ snap: snap(), ui: { mode: 'view', error: '<b>x</b>' } });
    expect(e).not.toContain('<b>x</b>');
  });

  it('spendText rounds to cents and says so under a cent', () => {
    expect(spendText(3.1249)).toBe('$3.12');
    expect(spendText(0.004)).toBe('under $0.01');
    expect(spendText(0)).toBe('');
    expect(spendText(undefined)).toBe('');
  });

  it('the controller never keeps the pasted key, and confirms before removing one', () => {
    const src = read('src/overlay/own-key.js');
    expect(src).toContain("key = '';                                    // never kept past the call");
    expect(src).toMatch(/qmConfirm\(\{[\s\S]*?confirmText: 'Remove', danger: true/);
    expect(src).not.toMatch(/console\.(log|info|warn|error)\([^)]*key/i);
  });
});

describe('Profile → Subscription: the own-key usage row', () => {
  it('names the provider and what the key spent, billed by them', () => {
    const h = ownKeyUsageRow({ provider: 'anthropic', estCostUsd: 3.12 });
    expect(h).toContain('AI on your Anthropic key');
    expect(h).toContain('about $3.12 this period · billed by Anthropic');
    expect(ownKeyUsageRow({ provider: 'openai', estCostUsd: 0 })).toContain('nothing spent yet this period');
  });

  it('Bring Your Own without a key says AI is paused and links to the fix', () => {
    const h = ownKeyUsageRow(null, { required: true });
    expect(h).toContain('AI is paused until you add one');
    expect(h).toContain('data-open-view="aimodel"');
  });

  it('Pro with no key says nothing, unless a key spent money earlier this period', () => {
    expect(ownKeyUsageRow(null)).toBe('');
    expect(ownKeyUsageRow({ provider: null, estCostUsd: 0 })).toBe('');
    expect(ownKeyUsageRow({ provider: null, estCostUsd: 1.5 })).toContain('about $1.50 this period · now off');
  });
});

describe('the card a command gets when the key cannot be used', () => {
  it('recognises every byok_ code and nothing else', () => {
    for (const c of ['byok_invalid_key', 'byok_no_credit', 'byok_key_required', 'byok_rate_limited']) expect(isOwnKeyCode(c), c).toBe(true);
    for (const c of ['premium_exhausted', 'plan_required', 'byok-', '', null, undefined, 'BYOK_X']) expect(isOwnKeyCode(c), String(c)).toBe(false);
  });

  it('splits the server\'s sentence into title and detail', () => {
    expect(ownKeyCopy('byok_invalid_key', 'Your Anthropic key was rejected. Update it in Settings → AI Model.'))
      .toEqual({ title: 'Your Anthropic key was rejected', detail: 'Update it in Settings → AI Model.', settings: true });
    const one = ownKeyCopy('byok_key_required', 'Your plan runs AI on your own key.');
    expect(one.title).toBe('Your plan runs AI on your own key');
    expect(one.detail).toMatch(/Settings → AI Model, then retry/);
  });

  it('a rate limit is waited out: no Settings button', () => {
    expect(ownKeyCopy('byok_rate_limited', 'Your OpenAI key hit its rate limit.').settings).toBe(false);
    const card = buildOwnKeyCard({ code: 'byok_rate_limited', message: 'x.', onSettings: () => {}, onRetry: () => {} });
    expect(card.textContent).not.toContain('Fix in Settings');
    expect(card.textContent).toContain('Retry');
  });

  it('Fix in Settings and Retry call their handlers; Retry fires once', () => {
    const onSettings = vi.fn(); const onRetry = vi.fn();
    const card = buildOwnKeyCard({ code: 'byok_no_credit', message: 'Your OpenRouter account is out of credit. Add credit, then retry.', onSettings, onRetry });
    expect(card.className).toContain('qmac-own-key');
    expect(card.querySelector('.qmac-ctitle').textContent).toBe('Your OpenRouter account is out of credit');
    const [fix, retry] = card.querySelectorAll('button');
    expect(fix.textContent).toContain('Fix in Settings');
    fix.click(); expect(onSettings).toHaveBeenCalledTimes(1);
    retry.click(); retry.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(retry.disabled).toBe(true);
  });

  it('escapes the server\'s sentence', () => {
    const card = buildOwnKeyCard({ code: 'byok_invalid_key', message: '<img src=x onerror=alert(1)>. y' });
    expect(card.querySelector('img')).toBeNull();
  });

  it('the strip retries the last command, after removing the failed exchange', () => {
    const strip = read('src/strip/ipc-handlers.js');
    expect(strip).toContain("import { isOwnKeyCode, buildOwnKeyCard } from '../shared/own-key-card.js';");
    expect(strip).toContain("const failed = window._qm_lastCommand || transcript || '';");
    expect(strip).toMatch(/if \(typeof window\._qm_runCommand === 'function'\) window\._qm_runCommand\(\);/);
    expect(strip).toMatch(/openOverlayView\('aimodel'\)/);
    expect(read('src/strip/run-command.js')).toContain('window._qm_lastCommand = effectiveCmd;');
  });

  it('the main window resends the last message and opens AI Model', () => {
    const ov = read('src/overlay/ipc-handlers.js');
    const at = ov.indexOf('if (isOwnKeyCode(code)) {');
    expect(at).toBeGreaterThan(-1);
    const block = ov.slice(at, at + 1600);
    expect(block).toContain('sendMessage(');
    expect(block).toContain("switchView('aimodel')");
    expect(read('src/overlay/views.js')).toContain("aimodel:      { view: 'settingsView', select: '[data-settings-tab=\"aimodel\"]' },");
  });

  it('QuickDot shows the server\'s sentence for a byok_ code', () => {
    expect(read('ipc/magicDot.js')).toMatch(/byok_/);
  });
});

// A company's own AI key (ADR 0037, addendum 2026-11-02): the server stops a
// member's request with the same byok_ codes and a sentence that names no
// provider. The company's app has no AI Model page and its people cannot fix
// the company's key, so the card points at their admin and offers Retry only.
describe('in a company\'s app the key is the company\'s', () => {
  const MSG = "Your company's AI key was refused. Let your admin know; AI is paused until it's replaced.";
  const company = () => { window.qmBrand = { get: () => ({ enterprise: true, name: 'GOFSCO' }) }; };
  const quickmind = () => { delete window.qmBrand; };

  it('says who can help and offers Retry only', () => {
    company();
    try {
      const onSettings = vi.fn(); const onRetry = vi.fn();
      const card = buildOwnKeyCard({ code: 'byok_invalid_key', message: MSG, onSettings, onRetry });
      expect(card.querySelector('.qmac-ctitle').textContent).toBe("Your company's AI key was refused");
      expect(card.querySelector('.qmac-csub').textContent).toBe("Let your admin know; AI is paused until it's replaced.");
      expect(card.textContent).not.toContain('Fix in Settings');
      const buttons = [...card.querySelectorAll('button')];
      expect(buttons).toHaveLength(1);
      buttons[0].click();
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onSettings).not.toHaveBeenCalled();
      // No sentence from the server: still the company's words, never Settings.
      expect(ownKeyCopy('byok_unavailable', '')).toEqual({ title: "Your company's AI key couldn't be used", detail: 'Let your admin know, then retry.', settings: false });
    } finally { quickmind(); }
  });

  it('QuickMind\'s own app keeps Fix in Settings', () => {
    quickmind();
    expect(ownKeyCopy('byok_invalid_key', 'Your Anthropic key was rejected. Update it in Settings → AI Model.').settings).toBe(true);
    expect(ownKeyCopy('byok_invalid_key', MSG, { company: true }).settings).toBe(false);
  });

  it('a task that did not run says the company\'s key needs attention, not Settings', () => {
    const T = read('src/overlay/tasks.js');
    expect(T).toContain("import { isCompanyApp } from '../shared/own-key-card.js';");
    expect(T).toMatch(/if \(String\(reason \|\| ''\)\.startsWith\('byok'\) && isCompanyApp\(\)\) return "your company's AI key needs attention, so let your admin know";/);
  });
});

// The REAL client is the repo-root server/apiClient.js: a dev run loads it from
// there (main.js serverPath), and packaging copies it into desktop/server/,
// which is gitignored (scripts/stage-server.js). Phase 4 first landed in that
// copy, so it never reached the repo: nothing could fetch or save a key, and
// the section said "QuickMind couldn't be reached". These read the real file.
describe('the desktop\'s server client carries the own-key calls', () => {
  const API = read('..', 'server', 'apiClient.js');

  it('exports every call the key bridge makes', () => {
    const bridge = read('ipc/aiKeys.js');
    const calls = [...new Set([...bridge.matchAll(/\bapi\.(\w+)\(/g)].map((m) => m[1]))].sort();
    expect(calls).toEqual(['checkAiKey', 'getAiKeys', 'removeAiKey', 'saveAiKey', 'setActiveAiKey']);
    const exported = API.slice(API.lastIndexOf('module.exports'));
    for (const name of calls) {
      expect(API, name).toMatch(new RegExp(`async function ${name}\\(`));
      expect(exported, name).toMatch(new RegExp(`\\b${name}\\b`));
    }
  });

  it('never queues a key write for replay', () => {
    for (const name of ['saveAiKey', 'checkAiKey', 'setActiveAiKey', 'removeAiKey']) {
      const at = API.indexOf(`async function ${name}(`);
      expect(API.slice(at, API.indexOf('\n}', at)), name).toContain('noQueue: true');
    }
  });
});

describe('a refusal before the stream starts reaches the surface', () => {
  it('the stream client turns an HTTP error into an error event with its code', () => {
    const src = read('..', 'server', 'apiClient.js');
    const at = src.indexOf('if (response.statusCode >= 400) {');
    expect(at).toBeGreaterThan(-1);
    const block = src.slice(at, at + 2000);
    expect(block).toContain('const code = (b && b.code) || null;');
    expect(block).toContain("enqueue({ type: 'event', data: { type: 'error', error: msg, message: msg, code, status: response.statusCode } });");
    expect(block).toContain("enqueue({ type: 'done' });");
  });
});

// ipc/aiKeys.js takes ipcMain/shell from electron at require time: load it
// with a stand-in electron and collect the handlers it registers.
function loadBridge({ api = {}, shell = {} } = {}) {
  const handlers = {};
  const Module = require_('node:module');
  const origLoad = Module._load;
  const modPath = path.resolve(D, 'ipc/aiKeys.js');
  delete require_.cache[modPath];
  Module._load = function (req, ...rest) {
    return req === 'electron' ? { ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } }, shell } : origLoad.call(this, req, ...rest);
  };
  try {
    const mod = require_(modPath);
    mod.register({ api });
    return { handlers, PROVIDER_PAGES: mod.PROVIDER_PAGES };
  } finally {
    Module._load = origLoad;
    delete require_.cache[modPath];
  }
}

describe('the main-process bridge', () => {
  it('opens only fixed provider pages; nothing from the renderer becomes a URL', async () => {
    const openExternal = vi.fn(async () => {});
    const { handlers, PROVIDER_PAGES } = loadBridge({ shell: { openExternal } });
    expect(Object.keys(PROVIDER_PAGES).sort()).toEqual(['anthropic', 'openai', 'openrouter']);
    for (const p of Object.values(PROVIDER_PAGES)) for (const u of Object.values(p)) expect(u).toMatch(/^https:\/\//);
    expect(await handlers['aikeys:open'](null, { provider: 'anthropic', page: 'billing' })).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledWith(PROVIDER_PAGES.anthropic.billing);
    expect(await handlers['aikeys:open'](null, { provider: 'https://evil.example', page: 'keys' })).toEqual({ ok: false });
    expect(await handlers['aikeys:open'](null, { provider: 'anthropic', page: 'javascript:alert(1)' })).toEqual({ ok: false });
    expect(await handlers['aikeys:open'](null, { provider: '__proto__', page: 'constructor' })).toEqual({ ok: false });
    expect(openExternal).toHaveBeenCalledTimes(1);
  });

  it('errors come back as the server\'s code and sentence, never a stack', async () => {
    const err = Object.assign(new Error('boom at /x.js:1'), { statusCode: 403, body: { code: 'plan_required', error: 'Your plan does not include your own key.' } });
    const { handlers } = loadBridge({ api: { saveAiKey: async () => { throw err; } } });
    expect(await handlers['aikeys:save'](null, { provider: 'openai', apiKey: 'sk-test' }))
      .toEqual({ ok: false, status: 403, code: 'plan_required', error: 'Your plan does not include your own key.' });
  });

  it('is registered in main and exposed in preload', () => {
    expect(read('main.js')).toContain("require('./ipc/aiKeys').register(");
    const pre = read('preload.js');
    for (const f of ['aiKeysGet', 'aiKeysSave', 'aiKeysCheck', 'aiKeysSetActive', 'aiKeysRemove', 'aiKeysOpen']) expect(pre, f).toContain(f);
  });
});

describe('Profile → Subscription: the Bring Your Own plan (layout B)', () => {
  it('its card says what it is, not Pro\'s list again', () => {
    const lines = planFeaturesOwnKey({ name: 'Bring Your Own', ownKeyRequired: true }, { name: 'Pro' });
    expect(lines).toEqual([
      'Everything in Pro',
      'AI runs on your own OpenRouter, Anthropic or OpenAI key',
      'No credit limits on AI: you pay your provider',
      'Dictation and meetings included',
    ]);
    expect(lines.join(' ')).not.toMatch(/premium-model credits/);
  });

  it('is a wide card under the three, hidden until the API offers the plan', () => {
    const html = read('overlay.html');
    expect(html).toMatch(/<div class="qm-plan-card qm-plan-card--wide" data-plan="byo" hidden>/);
    expect(html.indexOf('data-plan="byo"')).toBeGreaterThan(html.indexOf('data-plan="max"'));
    expect(html).toContain('data-plan-cta="byo"');
    const css = read('css/overlay/31-own-key.css');
    expect(css).toContain('.qm-plan-card--wide { display: grid; grid-template-columns: 170px 1fr auto;');
    expect(css).toContain('.qm-plan-card--wide[hidden] { display: none; }');
  });

  it('ranks between Free and Pro, so Upgrade and Downgrade read right', () => {
    const src = read('src/overlay/profile.js');
    expect(src).toContain('const _PLAN_RANK = { free: 0, byo: 1, pro: 2, max: 3 };');
    expect(src).toContain('const RANK = _PLAN_RANK;');
    expect(src).toContain('if (plans.byo) lines.byo = planFeaturesOwnKey(plans.byo, plans.pro);');
    expect(src).toContain('if (byoCard) byoCard.hidden = !plans.byo;');
  });

  it('on Bring Your Own the usage box is rows, the key\'s spend first; on Pro/Max the key sits over the credits', () => {
    const src = read('src/overlay/profile.js');
    expect(src).toContain('html += ownKeyUsageRow(sub.ownKey, { required: true });');
    expect(src).toMatch(/} else if \(sub\.creditBreakdown\) \{[\s\S]*?html \+= ownKeyUsageRow\(sub\.ownKey\);[\s\S]*?_creditBarHTML\(/);
    expect(src).toContain("metersEl.classList.toggle('qm-usage--rows', !!curPlan.ownKeyRequired);");
  });
});

// An Anthropic key made outside any workspace must name one on every request
// (ADR 0022). The form asks for the workspace only once the server says the
// key needs one, and never makes the user paste the key twice.
describe('an Anthropic key that needs a workspace', () => {
  const WS = 'wrkspc_01JwQvzr7rXLA5AGx3HKfFUJ';

  it('the field appears only for Anthropic, and only once the key needs it', () => {
    const asked = ownKeyView({ snap: snap(), ui: { mode: 'add', provider: 'anthropic', needsWorkspace: true } });
    expect(asked).toContain('id="qmOwnKeyWorkspace"');
    expect(asked).toContain('>Workspace ID</label>');
    expect(asked).toContain('console.anthropic.com → Settings → Workspaces');
    expect(ownKeyView({ snap: snap(), ui: { mode: 'add', provider: 'anthropic' } })).not.toContain('qmOwnKeyWorkspace');
    expect(ownKeyView({ snap: snap(), ui: { mode: 'add', provider: 'openrouter', needsWorkspace: true } })).not.toContain('qmOwnKeyWorkspace');
  });

  it('an error then belongs to the workspace field, not the key', () => {
    const h = ownKeyView({ snap: snap(), ui: { mode: 'add', provider: 'anthropic', needsWorkspace: true, error: "That doesn't look like a workspace ID." } });
    expect(h).toMatch(/id="qmOwnKeyWorkspace" class="qm-ok-input has-error"/);
    expect(h).toMatch(/id="qmOwnKeyInput" class="qm-ok-input" type="password"/);
  });

  it('a replaced key brings its workspace along, escaped', () => {
    expect(ownKeyView({ snap: snap(), ui: { mode: 'add', provider: 'anthropic', needsWorkspace: true, workspaceId: WS } })).toContain(`value="${WS}"`);
    expect(ownKeyView({ snap: snap(), ui: { mode: 'add', provider: 'anthropic', needsWorkspace: true, workspaceId: '"><img src=x>' } })).not.toContain('<img src=x>');
  });

  it('the key\'s card says which workspace it runs in', () => {
    const h = ownKeyView({ snap: snap({ keys: [key('anthropic', { workspaceId: WS })] }) });
    expect(h).toContain('Your AI runs on this key, in workspace <span class="qm-ok__mono">wrkspc_01Jw…HKfFUJ</span>.');
    expect(ownKeyView({ snap: snap({ keys: [key('anthropic')] }) })).toContain('Your AI runs on this key.');
  });

  it('saving sends the workspace; "needs a workspace" opens the field and keeps the key', () => {
    const src = read('src/overlay/own-key.js');
    expect(src).toContain('const saved = await a.aiKeysSave(sel, key, workspaceId || undefined);');
    expect(src).toMatch(/saved\.code === 'key_needs_workspace'\) \{[\s\S]*?needsWorkspace: true \};/);
    // what was typed moves from the old field to the new one on every re-render
    expect(src).toContain("const TYPED_FIELDS = ['qmOwnKeyInput', 'qmOwnKeyWorkspace'];");
    expect(src).toMatch(/for \(const \[id, value\] of typed\) \{ const el = value && host\.querySelector/);
    // and the JS copy of the key still goes the moment the call returns
    expect(src).toContain("key = '';                                    // never kept past the call");
  });

  it('the bridge and preload pass it through, and only when there is one', async () => {
    const calls = [];
    const { handlers } = loadBridge({ api: { saveAiKey: async (...a) => { calls.push(a); return { ok: 1 }; } } });
    await handlers['aikeys:save'](null, { provider: 'anthropic', apiKey: 'sk-ant-x', workspaceId: WS });
    await handlers['aikeys:save'](null, { provider: 'openai', apiKey: 'sk-x' });
    expect(calls).toEqual([['anthropic', 'sk-ant-x', WS], ['openai', 'sk-x', undefined]]);
    expect(read('preload.js')).toContain('aiKeysSave:      (provider, apiKey, workspaceId) => ipcRenderer.invoke("aikeys:save", { provider, apiKey, workspaceId }),');
  });
});
