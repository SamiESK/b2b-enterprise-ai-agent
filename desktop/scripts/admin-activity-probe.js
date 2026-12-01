#!/usr/bin/env node
'use strict';

/**
 * admin-activity-probe.js — Admin › Activity in a company's own app (ADR 0037
 * addendum 2026-11-06, phase 3), on the real page:
 *
 *   - Activity is the Admin group's first page;
 *   - Overview: six totals, requests per day with a tip on each bar, by
 *     feature, spend by model, the most active and what needs attention;
 *   - By person: everyone and their app, a person's details, the apps that
 *     can't update; "See … 's requests" opens the log filtered to them;
 *   - Request log: a request's details, what went wrong, the privacy line,
 *     and Live while it shows today;
 *   - Admin changes; Export CSV through main;
 *   - nothing on the page says QuickMind, and nothing runs off its side at a
 *     narrow window (the tables scroll in their own frame).
 *
 *   npm run build:renderer && node scripts/admin-activity-probe.js [outDir]
 *
 * The page is the real HTML, CSS and scripts, served from desktop/, with
 * brand-preload.js as a company's app runs it. Only the Electron side is a
 * stand-in that records what the page asks main for (window.__calls) and
 * answers from window.__answers. Prints one line per check; exits 1 if any
 * failed. Screenshots go to outDir (default: a temp folder).
 */

/* global window, document */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-admin-activity-'));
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

/* ── What the server answers (server/companyActivity.js), for a month of a 30-seat company ── */

// The same sample the preview draws (scripts/fixtures/activity-sample.js).
const { sampleActivity } = require('./fixtures/activity-sample');
const now = new Date();
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const SAMPLE = sampleActivity(now);
const { ids } = SAMPLE;
const OVERVIEW = SAMPLE.overview('month');
const { perDay } = OVERVIEW;
const PEOPLE = SAMPLE.people;
const REQUESTS = SAMPLE.requests;
const CHANGES = SAMPLE.changes;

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
    const view = document.getElementById('adminActivityView');
    const walker = document.createTreeWalker(view, 4);
    for (let t = walker.nextNode(); t; t = walker.nextNode()) if (RE.test(t.nodeValue)) out.push(t.nodeValue.trim().slice(0, 80));
    for (const el of view.querySelectorAll('*')) for (const a of ['title', 'placeholder', 'aria-label', 'alt']) { const v = el.getAttribute(a); if (v && RE.test(v)) out.push(`${a}: ${v}`); }
    return out;
  });
}

async function overflow(page) {
  return page.evaluate(() => {
    const scroller = document.querySelector('#adminActivityView .view-scroll');
    const body = document.getElementById('qmAdminActivity');
    const limit = scroller.getBoundingClientRect().right + 1;
    const tooWide = [];
    for (const el of body.querySelectorAll('*')) {
      if (el.closest('.qm-act-tablewrap') || el.closest('.qm-act-chart__x')) continue;   // the tables scroll in their own frame; tick labels may overhang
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
    entMe: { ok: true, role: 'admin', email: 'dana@acme.com', seats: { total: 30, members: 26, invited: 1 } },
    entActivity: OVERVIEW, entActivityPeople: PEOPLE, entActivityRequests: REQUESTS, entActivityChanges: CHANGES,
    entActivityExport: { ok: true, name: `activity-requests-month-${ymd(now)}.csv` },
    getAuthUser: { email: 'dana@acme.com', name: 'Dana Ruiz' },
    companyPolicyGet: { active: true, screenContext: { on: false, locked: false }, magicDot: { on: false, locked: false }, runningApps: { on: true, locked: false } },
    listIntegrations: [], listMcpServers: [],
  };
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1560 }, deviceScaleFactor: 2 });
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    await page.addInitScript(initScript({ brand, answers }));
    await page.goto(`${base}/overlay.html`);
    await page.waitForTimeout(1200);

    // ── The Admin group, Activity first ─────────────────────────────────────
    const nav = await page.evaluate(() => [...document.querySelectorAll('#navAdminLabel ~ .nav-btn[id^="navAdmin"]')].filter((b) => !b.hidden).map((b) => b.textContent.trim()));
    check('Activity is the Admin group\'s first page', nav[0] === 'Activity' && nav.length === 5, JSON.stringify(nav));
    await page.evaluate(() => document.getElementById('navAdminActivity').click());
    await page.waitForTimeout(700);

    // ── Overview ────────────────────────────────────────────────────────────
    const ov = await page.evaluate(() => ({
      head: document.querySelector('#adminActivityView .qm-settings__head').innerText,
      tiles: [...document.querySelectorAll('#qmAdminActivity .qm-act-tile')].map((t) => t.innerText.replace(/\s+/g, ' ')),
      bars: document.querySelectorAll('#qmAdminActivity .qm-act-bar').length,
      attention: [...document.querySelectorAll('#qmAdminActivity .qm-act-attn__t')].map((t) => t.textContent),
      asked: window.__calls.filter((c) => c[0] === 'entActivity').map((c) => c[1]),
    }));
    check('the page says what it holds, and what it never does', /Activity/.test(ov.head) && /Details of requests, never what anyone asked, dictated or recorded\./.test(ov.head));
    check('it asked for this month, in the admin\'s time zone', ov.asked.length === 1 && ov.asked[0].range === 'month' && typeof ov.asked[0].tz === 'string' && ov.asked[0].tz.length > 1, JSON.stringify(ov.asked));
    check('six totals', ov.tiles.length === 6 && ov.tiles[1] === 'Requests 4,442 +12% on last month so far' && ov.tiles[3] === 'Spend on your keys $412.30 41% of the $1,000 budget', JSON.stringify(ov.tiles));
    check('a bar per day so far', ov.bars === perDay.length, String(ov.bars));
    check('what needs attention, worst first', JSON.stringify(ov.attention) === JSON.stringify(OVERVIEW.attention.map((a) => a.title)), JSON.stringify(ov.attention));
    const box = await page.locator('#qmAdminActivity .qm-act-bar').nth(Math.min(9, perDay.length - 2)).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height - 4);
    await page.waitForTimeout(150);
    const tip = await page.evaluate(() => { const t = document.getElementById('qmActTip'); return { shown: t && !t.hidden, text: t && t.innerText.replace(/\s+/g, ' ') }; });
    check('pointing at a bar says its day, requests and errors', tip.shown && /requests? \d+ errors?/.test(tip.text), tip.text);
    let leaks = await brandLeaks(page);
    check('nothing on the Overview says QuickMind', !leaks.length, leaks.slice(0, 4).join(' | '));
    await page.screenshot({ path: path.join(OUT, '1-overview.png') });

    // ── By person ───────────────────────────────────────────────────────────
    await page.evaluate(() => document.querySelector('#qmAdminActivity [data-act="tab"][data-tab="people"]').click());
    await page.waitForTimeout(300);
    await page.evaluate((id) => document.querySelector(`#qmAdminActivity [data-act="pick-person"][data-id="${id}"]`).click(), ids.sarah);
    await page.waitForTimeout(150);
    const pp = await page.evaluate(() => ({
      rows: [...document.querySelectorAll('#qmAdminActivity .qm-act-table--people tbody tr')].map((r) => r.querySelector('b').textContent),
      count: document.querySelector('#qmAdminActivity .qm-act-count').textContent,
      aside: document.querySelector('#qmAdminActivity .qm-act-aside').innerText.replace(/\s+/g, ' '),
    }));
    check('everyone, with the invitation last', pp.rows.length === 8 && pp.rows[7] === 'tom@acme.com' && pp.count === '8 of 8 people', `${pp.count} ${JSON.stringify(pp.rows)}`);
    check('a person whose app can\'t update says what to do', /Sarah Kim/.test(pp.aside) && /1\.0\.15 keeps failing to install\. Send them the installer link/.test(pp.aside) && /See Sarah’s requests/.test(pp.aside), pp.aside.slice(0, 160));
    await page.screenshot({ path: path.join(OUT, '2-by-person.png') });
    await page.selectOption('#qmActApp', 'cant_update');
    await page.waitForTimeout(100);
    const stuck = await page.evaluate(() => [...document.querySelectorAll('#qmAdminActivity .qm-act-table--people tbody tr b')].map((b) => b.textContent));
    check('"Can\'t update" lists exactly those people', JSON.stringify(stuck) === JSON.stringify(['Sarah Kim', 'Omar Haddad']), JSON.stringify(stuck));
    await page.selectOption('#qmActApp', 'all');
    await page.evaluate((id) => document.querySelector(`#qmAdminActivity [data-act="pick-person"][data-id="${id}"]`).click(), ids.sarah);
    await page.evaluate(() => document.querySelector('#qmAdminActivity [data-act="person-requests"]').click());
    await page.waitForTimeout(300);
    const filtered = await page.evaluate((id) => ({
      chip: (document.querySelector('#qmAdminActivity .qm-act-chip') || {}).innerText || '',
      asked: window.__calls.filter((c) => c[0] === 'entActivityRequests').map((c) => c[1]).pop(),
      id,
    }), ids.sarah);
    check('See Sarah\'s requests opens the log filtered to her', /Sarah Kim/.test(filtered.chip) && filtered.asked && filtered.asked.userId === ids.sarah, JSON.stringify(filtered.asked));
    await page.evaluate(() => document.querySelector('#qmAdminActivity [data-act="clear-person"]').click());
    await page.waitForTimeout(250);

    // ── Request log ─────────────────────────────────────────────────────────
    const warnId = REQUESTS.requests[2].id;
    await page.evaluate((id) => document.querySelector(`#qmAdminActivity [data-act="pick-request"][data-id="${id}"]`).click(), warnId);
    await page.waitForTimeout(150);
    const lg = await page.evaluate(() => ({
      rows: document.querySelectorAll('#qmAdminActivity .qm-act-table--log tbody tr').length,
      results: [...document.querySelectorAll('#qmAdminActivity .qm-act-table--log tbody tr td:last-child')].map((td) => [...td.children].map((c) => c.textContent).join(': ')),
      aside: document.querySelector('#qmAdminActivity .qm-act-aside').innerText.replace(/\s+/g, ' '),
    }));
    check('the log: every request, how each ended', lg.rows === 10 && lg.results.includes('Warning: data source failed') && lg.results.includes('Error: out of credit') && lg.results.includes('Stopped'), JSON.stringify(lg.results));
    check('a request\'s details: the key it ran on, what went wrong, and the privacy line', /Paid by Your Anthropic key/.test(lg.aside) && /The Compass data source failed \(find\): HTTP 403 Forbidden\./.test(lg.aside)
      && /What Dana asked and what came back are not kept in the log, and no admin can open them\./.test(lg.aside), lg.aside.slice(0, 220));
    leaks = await brandLeaks(page);
    check('nothing on the log says QuickMind', !leaks.length, leaks.slice(0, 4).join(' | '));
    await page.screenshot({ path: path.join(OUT, '3-request-log.png') });
    await page.evaluate(() => document.querySelector('#qmAdminActivity [data-act="range"][data-range="today"]').click());
    await page.waitForTimeout(250);
    const live = await page.evaluate(() => (document.querySelector('#qmAdminActivity .qm-act-live') || {}).textContent || '');
    check('Live while the log shows today', live === 'Live · today', live);
    await page.evaluate(() => document.querySelector('#qmAdminActivity [data-act="range"][data-range="month"]').click());
    await page.waitForTimeout(250);

    // ── Export CSV ──────────────────────────────────────────────────────────
    await page.evaluate(() => document.querySelector('#qmAdminActivity [data-act="export"]').click());
    await page.waitForTimeout(250);
    const ex = await page.evaluate(() => ({
      asked: window.__calls.filter((c) => c[0] === 'entActivityExport').map((c) => c[1]),
      msg: document.querySelector('#qmAdminActivity .qm-act-export__msg').textContent,
    }));
    check('Export CSV saves the log for this range through main', ex.asked.length === 1 && ex.asked[0].kind === 'requests' && ex.asked[0].range === 'month' && /^Saved activity-requests-month-/.test(ex.msg), `${ex.msg} ${JSON.stringify(ex.asked)}`);

    // ── Admin changes ───────────────────────────────────────────────────────
    await page.evaluate(() => document.querySelector('#qmAdminActivity [data-act="tab"][data-tab="changes"]').click());
    await page.waitForTimeout(300);
    const ch = await page.evaluate(() => ({
      rows: [...document.querySelectorAll('#qmAdminActivity .qm-act-table--changes tbody tr')].map((r) => r.innerText.replace(/\s+/g, ' ')),
      exportShown: !!document.querySelector('#qmAdminActivity [data-act="export"]'),
    }));
    check('admin changes: who changed what, newest first', ch.rows.length === 5 && /Dana Ruiz/.test(ch.rows[0]) && /A former admin/.test(ch.rows[4]) && !ch.exportShown, JSON.stringify(ch.rows.slice(0, 2)));
    await page.screenshot({ path: path.join(OUT, '4-admin-changes.png') });

    // ── A narrow window, and the narrowest the app allows ──────────────────
    for (const width of [900, 720]) {
      await page.setViewportSize({ width, height: 1500 });
      for (const tab of ['overview', 'people', 'log']) {
        await page.evaluate((t) => document.querySelector(`#qmAdminActivity [data-act="tab"][data-tab="${t}"]`).click(), tab);
        await page.waitForTimeout(300);
        const o = await overflow(page);
        check(`${width}px window: nothing on ${tab} runs off the side`, !o.sideways && !o.tooWide.length, JSON.stringify(o));
        if (tab !== 'overview') {
          // The table fits its frame: How it ended (or the app) is in view, not scrolled off.
          const fit = await page.evaluate(() => { const w = document.querySelector('#qmAdminActivity .qm-act-split .qm-act-tablewrap'); return { scroll: w.scrollWidth, client: w.clientWidth, last: w.querySelector('thead th:last-child').textContent }; });
          check(`${width}px window: the ${tab} table needs no sideways scroll`, fit.scroll <= fit.client + 1, JSON.stringify(fit));
        }
        if (tab === 'log' && width === 900) await page.screenshot({ path: path.join(OUT, '5-narrow-log.png') });
      }
    }
    check('no errors on the page', !errs.length, errs.slice(0, 3).join(' | '));
  } finally {
    await browser.close();
    srv.close();
  }
  console.log(`\nScreenshots: ${OUT}`);
  console.log(failed ? `${failed} check(s) failed` : 'All checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
