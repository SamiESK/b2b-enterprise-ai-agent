#!/usr/bin/env node
'use strict';

/**
 * admin-ai-probe.js — Admin › AI models & keys in a company's own app (ADR
 * 0037 addendum 2026-11-06, phase 2), on the real page:
 *
 *   - a row per provider: Anthropic connected (its last four, who added it),
 *     OpenAI and OpenRouter not connected, each saying what a key unlocks;
 *   - adding the OpenRouter key: the form under its row, the key sent once
 *     for OpenRouter, then gone from the page;
 *   - models: Automatic lists what it can use; per task starts from what the
 *     keys reach, offers nothing they don't, and saves with one Save;
 *   - the monthly budget: spent of the limit, the meter, when it resets, and
 *     a new limit saved with the same Save;
 *   - nothing on the page says QuickMind, and nothing runs off its side at a
 *     narrow window.
 *
 *   npm run build:renderer && node scripts/admin-ai-probe.js [outDir]
 *
 * The page is the real HTML, CSS and scripts, served from desktop/, with
 * brand-preload.js as a company's app runs it. Only the Electron side is a
 * stand-in that records what the page asks main for (window.__calls) and
 * answers from window.__answers. Prints one line per check; exits 1 if any
 * failed. Screenshots go to outDir (default: a temp folder).
 */

/* global window, document, getComputedStyle */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-admin-ai-'));
const PRELOAD = fs.readFileSync(path.join(ROOT, 'brand-preload.js'), 'utf8');
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };

function serve() {
  const srv = http.createServer((req, res) => {
    const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
    fs.createReadStream(p).pipe(res);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

let failed = 0;
function check(name, ok, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

// What the server answers (server/companyModels.js choicesFor, routes/enterprise.js aiView).
const CHOICE = {
  'claude-opus': { label: 'Claude Opus 5.5', cost: 3, family: 'anthropic' },
  'claude-sonnet': { label: 'Claude Sonnet 4.6', cost: 2, family: 'anthropic' },
  'claude-haiku': { label: 'Claude Haiku 5.5', cost: 1, family: 'anthropic' },
  gpt: { label: 'GPT-6.1 Terra', cost: 2, family: 'openai' },
  'gpt-mini': { label: 'GPT-6 Luna', cost: 1, family: 'openai' },
  gemini: { label: 'Gemini 3.8 Flash', cost: 1, family: 'google' },
};
const NEEDS = { anthropic: 'an Anthropic or OpenRouter key', openai: 'an OpenAI or OpenRouter key', google: 'an OpenRouter key' };
const keyRow = (provider, o = {}) => ({
  provider, label: { anthropic: 'Anthropic', openai: 'OpenAI', openrouter: 'OpenRouter' }[provider],
  hint: { anthropic: '…7f2c', openai: '…91ab', openrouter: '…d04e' }[provider], status: 'ok', workspaceId: null,
  trainingAcknowledged: provider !== 'openrouter', setBy: { name: 'Dana Ruiz', email: 'dana@acme.com' },
  checkedAt: new Date(Date.now() - 2 * 60000).toISOString(), updatedAt: '2026-11-03T09:00:00Z', ...o,
});
function pageData({ keys, models = {}, budget = {} }) {
  const present = keys.map((k) => k.provider);
  const choices = Object.entries(CHOICE).map(([id, c]) => {
    const runsOn = present.includes(c.family) ? c.family : present.includes('openrouter') ? 'openrouter' : null;
    return { id, ...c, reachable: !!runsOn, runsOn, needs: runsOn ? null : NEEDS[c.family] };
  });
  return {
    ok: true, keys, spend: { costUsd: 412.3, calls: 1840 },
    models: { mode: 'auto', commands: null, quick: null, long: null, web: null, tasks: ['commands', 'quick', 'long', 'web'], choices, autoUses: choices.filter((c) => c.reachable).map((c) => c.label), ...models },
    budget: { limitUsd: 1000, warnPct: 80, spentUsd: 412.3, month: '2026-11', resetsOn: '2026-12-01', reached: false, warned: false, notifiedPct: 0, ...budget },
  };
}

const ANT_ONLY = pageData({ keys: [keyRow('anthropic')] });
const BOTH = pageData({ keys: [keyRow('openrouter', { checkedAt: new Date().toISOString() }), keyRow('anthropic')] });
const OR_KEY = 'sk-or-v1-probe-' + 'q'.repeat(40);

function initScript({ brand, answers }) {
  return `(() => {
  const brand = ${JSON.stringify(brand)};
  const fakeElectron = {
    ipcRenderer: { sendSync: () => brand, on: () => {}, invoke: async () => null, send: () => {} },
    contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } },
  };
  const require = (m) => (m === 'electron' ? fakeElectron : null);
  (function (require) { ${PRELOAD} })(require);
  window.__calls = [];
  window.__answers = ${JSON.stringify(answers)};
  const api = new Proxy({}, { get: (_t, n) => {
    if (typeof n !== 'string') return undefined;
    if (n === 'platform') return 'darwin';
    if (n.startsWith('on')) return () => () => {};
    return async (...args) => { window.__calls.push([n, ...args]); return Object.prototype.hasOwnProperty.call(window.__answers, n) ? window.__answers[n] : undefined; };
  } });
  window.electronAPI = api; window.floatAPI = api; window.stripAPI = api;
})();`;
}

async function brandLeaks(page) {
  return page.evaluate(() => {
    const RE = /quick\s?(mind|dot)/i;
    const out = [];
    const view = document.getElementById('adminKeysView');
    const walker = document.createTreeWalker(view, 4);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) if (RE.test(t.nodeValue)) out.push(t.nodeValue.trim().slice(0, 80));
    for (const el of view.querySelectorAll('*')) for (const a of ['title', 'placeholder', 'aria-label', 'alt']) { const v = el.getAttribute(a); if (v && RE.test(v)) out.push(`${a}: ${v}`); }
    return out;
  });
}

async function overflow(page) {
  return page.evaluate(() => {
    const scroller = document.querySelector('#adminKeysView .view-scroll');
    const body = document.getElementById('qmOrgAi');
    const tooWide = [];
    const limit = scroller.getBoundingClientRect().right + 1;
    for (const el of body.querySelectorAll('*')) {
      if (el.closest('.qm-ai-tasks-wrap')) continue;            // the task table scrolls inside its own frame
      const r = el.getBoundingClientRect();
      if (r.width && r.right > limit) tooWide.push(`${el.className || el.tagName} ${Math.round(r.right - limit)}px`);
    }
    return { sideways: scroller.scrollWidth > scroller.clientWidth + 1, tooWide: tooWide.slice(0, 5) };
  });
}

async function main() {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();
  const brand = { enterprise: true, companyId: '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c', name: 'Acme', dotName: 'MagicDot', logoDataUrl: null, needsActivation: false };
  const answers = {
    entMe: { ok: true, role: 'admin', email: 'dana@acme.com', seats: { total: 25, members: 2, invited: 0 } },
    entAi: ANT_ONLY,
    getAuthUser: { email: 'dana@acme.com', name: 'Dana Ruiz' },
    companyPolicyGet: { active: true, screenContext: { on: false, locked: false }, magicDot: { on: false, locked: false }, runningApps: { on: true, locked: false } },
    listIntegrations: [], listMcpServers: [],
  };
  try {
    const page = await browser.newPage({ viewport: { width: 1320, height: 940 }, deviceScaleFactor: 2 });
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    await page.addInitScript(initScript({ brand, answers }));
    await page.goto(`${base}/overlay.html`);
    await page.waitForTimeout(1200);
    await page.evaluate(() => document.getElementById('navAdminKeys').click());
    await page.waitForTimeout(600);

    // ── The page as it opens: one key, Automatic, a budget ──────────────────
    const first = await page.evaluate(() => {
      const row = (p) => (document.querySelector(`#qmOrgAi .qm-ai-key[data-provider="${p}"]`) || {}).innerText || '';
      return {
        visible: !document.getElementById('adminKeysView').hidden && getComputedStyle(document.getElementById('adminKeysView')).display !== 'none',
        anthropic: row('anthropic'), openai: row('openai'), openrouter: row('openrouter'),
        chips: [...document.querySelectorAll('#qmOrgAi .qm-ai-chip')].map((c) => c.textContent),
        budget: (document.querySelector('#qmOrgAi .qm-ai-budget') || {}).innerText || '',
        meter: (document.querySelector('#qmOrgAi .qm-ai-meter > span') || { style: {} }).style.width,
        only: (document.querySelector('#adminKeysView .qm-admin__only') || {}).textContent,
      };
    });
    check('the page opens from the Admin group', first.visible && first.only === 'Only admins see this page');
    check('Anthropic connected: its last four, when checked, who added it', /CONNECTED/i.test(first.anthropic) && /…7f2c/.test(first.anthropic) && /2 minutes ago/.test(first.anthropic) && /Dana Ruiz/.test(first.anthropic), first.anthropic.replace(/\s+/g, ' ').slice(0, 120));
    check('OpenAI and OpenRouter not connected, each saying what a key unlocks',
      /NOT CONNECTED/i.test(first.openai) && /GPT-6\.1 Terra and GPT-6 Luna/.test(first.openai) && /Needed for Gemini 3\.8 Flash/.test(first.openrouter));
    check('Automatic lists the models it can use', JSON.stringify(first.chips) === JSON.stringify(['Claude Opus 5.5', 'Claude Sonnet 4.6', 'Claude Haiku 5.5']), JSON.stringify(first.chips));
    check('the budget: spent of the limit, the meter, when it resets', /\$412\.30 of \$1,000\.00 this month/.test(first.budget) && /Resets Dec 1/.test(first.budget) && first.meter === '41.2%', `${first.meter} ${first.budget.replace(/\s+/g, ' ').slice(0, 90)}`);
    const leaks = await brandLeaks(page);
    check('nothing on the page says QuickMind', !leaks.length, leaks.slice(0, 4).join(' | '));
    await page.screenshot({ path: path.join(OUT, '1-ai-models-keys.png') });

    // ── Choose per task ─────────────────────────────────────────────────────
    await page.evaluate(() => document.querySelector('#qmOrgAi [data-mode="per_task"]').click());
    await page.waitForTimeout(200);
    const per = await page.evaluate(() => {
      const sel = (t) => document.querySelector(`#qmOrgAi select[data-ai-task="${t}"]`);
      const gem = [...sel('web').options].find((o) => o.value === 'gemini');
      return {
        picks: ['commands', 'quick', 'long', 'web'].map((t) => sel(t).value),
        gem: gem && { disabled: gem.disabled, text: gem.textContent },
        runs: [...document.querySelectorAll('#qmOrgAi .qm-ai-tasks__runs')].map((td) => td.textContent),
        save: document.querySelector('#qmOrgAi [data-ai-act="save"]').disabled,
      };
    });
    check('per task starts from what the Anthropic key reaches', JSON.stringify(per.picks) === JSON.stringify(['claude-sonnet', 'claude-haiku', 'claude-opus', 'claude-sonnet']), JSON.stringify(per.picks));
    check('a model no key reaches cannot be picked, and says what it needs', !!(per.gem && per.gem.disabled && per.gem.text === 'Gemini 3.8 Flash (needs an OpenRouter key)'), JSON.stringify(per.gem));
    check('each task says which key it runs on; Save is ready', per.runs.every((r) => r === 'Anthropic key') && per.save === false, JSON.stringify(per.runs));
    await page.evaluate(() => document.getElementById('qmAiModelsTitle').scrollIntoView({ block: 'start', behavior: 'instant' }));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(OUT, '2-models-per-task.png') });

    // ── Add the OpenRouter key ──────────────────────────────────────────────
    await page.evaluate(() => document.querySelector('#qmOrgAi [data-ai-act="add"][data-provider="openrouter"]').click());
    await page.waitForTimeout(150);
    const form = await page.evaluate(() => {
      const input = document.getElementById('qmAiKeyInput');
      return { type: input && input.type, inRow: !!(input && input.closest('.qm-ai-key[data-provider="openrouter"]')), ack: !!document.getElementById('qmAiKeyAck') };
    });
    check('the key form opens under OpenRouter\'s row: hidden typing, no training box (told per request)', form.type === 'password' && form.inRow && !form.ack, JSON.stringify(form));
    await page.evaluate(() => document.getElementById('qmAiKeyInput').scrollIntoView({ block: 'center', behavior: 'instant' }));
    await page.waitForTimeout(100);
    await page.screenshot({ path: path.join(OUT, '3-add-openrouter-key.png') });
    await page.fill('#qmAiKeyInput', OR_KEY);
    await page.evaluate((both) => { window.__answers.entAiSetKey = both; }, BOTH);
    await page.evaluate(() => document.querySelector('#qmOrgAi [data-ai-act="save-key"]').click());
    await page.waitForTimeout(250);
    const added = await page.evaluate((key) => ({
      calls: window.__calls.filter((c) => c[0] === 'entAiSetKey').map((c) => [c[1], c[2] && c[2].apiKey === key]),
      row: document.querySelector('#qmOrgAi .qm-ai-key[data-provider="openrouter"]').innerText,
      leftover: document.getElementById('qmOrgAi').innerHTML.includes(key),
      gem: (() => { const o = [...document.querySelector('#qmOrgAi select[data-ai-task="web"]').options].find((x) => x.value === 'gemini'); return o && o.disabled; })(),
      picks: ['commands', 'quick', 'long', 'web'].map((t) => document.querySelector(`#qmOrgAi select[data-ai-task="${t}"]`).value),
    }), OR_KEY);
    check('the key went to the server once, for OpenRouter, and left the page', JSON.stringify(added.calls) === JSON.stringify([['openrouter', true]]) && !added.leftover, JSON.stringify(added.calls));
    check('OpenRouter now connected; Gemini can be picked; the unsaved choices stayed', /CONNECTED/i.test(added.row) && !/NOT CONNECTED/i.test(added.row) && added.gem === false
      && JSON.stringify(added.picks) === JSON.stringify(['claude-sonnet', 'claude-haiku', 'claude-opus', 'claude-sonnet']), JSON.stringify(added.picks));

    // ── One Save: a model for web answers, and a new limit ──────────────────
    await page.selectOption('#qmOrgAi select[data-ai-task="web"]', 'gemini');
    await page.fill('#qmAiLimit', '1,500');
    await page.selectOption('#qmAiWarn', '50');
    const savedModels = { mode: 'per_task', commands: 'claude-sonnet', quick: 'claude-haiku', long: 'claude-opus', web: 'gemini' };
    await page.evaluate(({ m, b }) => { window.__answers.entAiSetModels = m; window.__answers.entAiSetBudget = b; }, {
      m: pageData({ keys: BOTH.keys, models: savedModels }),
      b: pageData({ keys: BOTH.keys, models: savedModels, budget: { limitUsd: 1500, warnPct: 50 } }),
    });
    const runsWeb = await page.evaluate(() => document.querySelector('#qmOrgAi tr[data-task="web"] .qm-ai-tasks__runs').textContent);
    check('web answers on Gemini run on the OpenRouter key', runsWeb === 'OpenRouter key', runsWeb);
    await page.evaluate(() => document.querySelector('#qmOrgAi [data-ai-act="save"]').click());
    await page.waitForTimeout(300);
    const saved = await page.evaluate(() => ({
      models: window.__calls.filter((c) => c[0] === 'entAiSetModels').map((c) => c[1]),
      budget: window.__calls.filter((c) => c[0] === 'entAiSetBudget').map((c) => c[1]),
      msg: document.querySelector('#qmOrgAi .qm-ai-save__msg').textContent,
      saveDisabled: document.querySelector('#qmOrgAi [data-ai-act="save"]').disabled,
      budgetText: document.querySelector('#qmOrgAi .qm-ai-budget').innerText,
    }));
    check('Save sent the models, then the budget', JSON.stringify(saved.models) === JSON.stringify([savedModels]) && JSON.stringify(saved.budget) === JSON.stringify([{ limitUsd: '1,500', warnPct: 50 }]), JSON.stringify(saved));
    check('saved: the page shows the new limit and nothing left to save', /Saved\./.test(saved.msg) && saved.saveDisabled && /of \$1,500\.00 this month/.test(saved.budgetText), saved.msg);
    await page.evaluate(() => document.getElementById('qmAiBudgetTitle').scrollIntoView({ block: 'start', behavior: 'instant' }));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(OUT, '4-saved-budget.png') });

    // ── A key that stopped working ──────────────────────────────────────────
    await page.evaluate((d) => { window.__answers.entAi = d; }, pageData({ keys: [keyRow('openrouter', { status: 'no_credit' }), keyRow('anthropic', { status: 'invalid' })], budget: { spentUsd: 1012.4, warned: true, reached: true } }));
    await page.evaluate(() => { document.querySelector('[data-view="newChat"], [data-view="homeView"]')?.click(); });
    await page.waitForTimeout(200);
    await page.evaluate(() => document.getElementById('navAdminKeys').click());
    await page.waitForTimeout(500);
    const bad = await page.evaluate(() => ({
      ant: document.querySelector('#qmOrgAi .qm-ai-key[data-provider="anthropic"]').innerText,
      or: document.querySelector('#qmOrgAi .qm-ai-key[data-provider="openrouter"]').innerText,
      over: document.querySelector('#qmOrgAi .qm-ai-budget').classList.contains('is-over'),
      notice: (document.querySelector('#qmOrgAi .qm-ai-budget__notice') || {}).textContent || '',
    }));
    check('a refused key says requests on it stop, with Replace key first', /REJECTED/i.test(bad.ant) && /Requests that run on it stop until it’s replaced/.test(bad.ant) && /Replace key/.test(bad.ant));
    check('a key out of credit offers Add credit at OpenRouter', /OUT OF CREDIT/i.test(bad.or) && /Add credit at OpenRouter/.test(bad.or));
    check('the limit reached: the meter turns, and nobody\'s AI has stopped', bad.over && /nobody’s AI has stopped/.test(bad.notice), bad.notice);
    await page.evaluate(() => document.getElementById('qmAiKeysTitle').scrollIntoView({ block: 'start', behavior: 'instant' }));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(OUT, '5-key-problems.png') });

    // ── A narrow window: nothing runs off the side ──────────────────────────
    for (const width of [1320, 980, 860]) {
      await page.setViewportSize({ width, height: 900 });
      await page.waitForTimeout(250);
      const o = await overflow(page);
      check(`at ${width}px nothing runs off the side`, !o.sideways && !o.tooWide.length, JSON.stringify(o));
    }
    await page.evaluate(() => document.getElementById('qmAiKeysTitle').scrollIntoView({ block: 'start', behavior: 'instant' }));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(OUT, '6-narrow-window.png') });
    check('no page errors', !errs.length, errs.slice(0, 3).join(' | '));
  } finally {
    await browser.close();
    srv.close();
  }
  console.log(`\n${failed ? `${failed} FAILED` : 'All passed'}. Screenshots: ${OUT}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
