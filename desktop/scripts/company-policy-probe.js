#!/usr/bin/env node
'use strict';

/**
 * company-policy-probe.js — what a company's admins decide, as a person in the
 * company sees it (lib/companyPolicy.js, ADR 0037 addendum 2026-11-06), on
 * the real pages:
 *
 *   - the screen-context chip in the main window's composer and in the strip
 *     is not there while screen context is off (2026-11-07); on, it opens a
 *     menu with Turn off; locked, it says who set it and offers nothing to
 *     press; with the real mouse, the strip keeps taking it over that menu (it
 *     went click-through there, and the menu read as frozen);
 *   - the pill's middle button is only "open the strip" while screen context
 *     is off, and its command button is the company's logo with no blue
 *     behind it;
 *   - the + menu with open apps and tabs turned off shows one row in their
 *     place (Turn on, or "turned off by your admin"), and asks for no list;
 *   - QuickMind's own app keeps the chip's one-click toggle and opens no menu.
 *
 *   npm run build:renderer && node scripts/company-policy-probe.js [outDir]
 *
 * Each page is the real HTML, CSS and scripts, served from desktop/. Only the
 * Electron side is a stand-in that records what the page asks main for.
 * Prints one line per check; exits 1 if any failed.
 */

/* global window, document */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-policy-'));
const PRELOAD = fs.readFileSync(path.join(ROOT, 'brand-preload.js'), 'utf8');
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' };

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

const ACME = { enterprise: true, name: 'Acme', companyId: '11111111-1111-4111-8111-111111111111', logoDataUrl: null };
const QM = { enterprise: false, name: 'QuickMind' };
const snap = (sc, md, ra) => ({ active: true, screenContext: sc, magicDot: md, runningApps: ra });
const OFF = { on: false, locked: false };
const OFF_LOCKED = { on: false, locked: true };
const ON = { on: true, locked: false };

// The Electron side: every call is recorded in window.__calls, every on*()
// keeps its callback in window.__on, and answers can be changed mid-run
// through window.__answers.
function initScript({ brand, answers }) {
  return `(() => {
  const brand = ${JSON.stringify(brand)};
  const fakeElectron = {
    ipcRenderer: { sendSync: () => brand, on: () => {}, invoke: async () => null, send: () => {} },
    contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } },
  };
  const require = (m) => (m === 'electron' ? fakeElectron : null);
  ${brand.enterprise ? `(function (require) { ${PRELOAD} })(require);` : ''}
  window.__calls = []; window.__on = {};
  window.__answers = ${JSON.stringify(answers)};
  const api = new Proxy({}, { get: (_t, n) => {
    if (typeof n !== 'string') return undefined;
    if (n === 'platform') return 'darwin';
    // Every listener is kept: the strip and the pill share one page and both
    // listen to the same events (onAppContext, onScreenContextChanged).
    if (n.startsWith('on')) return (cb) => {
      const cbs = (window.__cbs = window.__cbs || {});
      const all = cbs[n] = (cbs[n] || []).concat(cb);
      window.__on[n] = (...a) => all.forEach((f) => f(...a));
      return () => {};
    };
    return (...args) => { window.__calls.push([n, ...args]); return Promise.resolve(Object.prototype.hasOwnProperty.call(window.__answers, n) ? window.__answers[n] : undefined); };
  } });
  window.electronAPI = api; window.stripAPI = api; window.floatAPI = api; window.ctxAPI = api;
})();`;
}

const called = (page, name) => page.evaluate((n) => window.__calls.filter((c) => c[0] === n), name);
const shot = (page, name) => page.screenshot({ path: path.join(OUT, name) });

async function main() {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();

  // ── The main window's composer chip ──────────────────────────────────────
  // A company's app shows no Screen Context chip while screen context is off
  // (2026-11-07); turned on, the chip is back and opens the menu.
  {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(initScript({ brand: ACME, answers: {
      companyPolicyGet: snap(OFF, OFF, ON), getScreenContext: false,
      getRecentApps: [{ id: 'gm', name: 'Gmail', displayName: 'Gmail' }],
      getAuthUser: { email: 'sam@acme.com', name: 'Sam' }, entMe: { ok: true, role: 'member' },
    } }));
    await page.goto(`${base}/overlay.html`);
    await page.waitForTimeout(900);
    await page.evaluate(() => window._qm_switchView && window._qm_switchView('newChat'));
    await page.waitForTimeout(500);
    const label = () => page.evaluate(() => { const c = document.querySelector('.ctx-chip--screen'); return c ? (c.querySelector('.ctx-chip-label') || {}).textContent : null; });
    check('main window: screen context off, no Screen Context chip', (await label()) === null, String(await label()));
    await shot(page, '1-main-composer-off.png');

    // The person turns it on in Settings (the admins left it unlocked).
    await page.evaluate(() => { window.__on.onCompanyPolicyChanged({ active: true, screenContext: { on: true, locked: false }, magicDot: { on: false, locked: false }, runningApps: { on: true, locked: false } }); window.__on.onScreenContextChanged(true); });
    await page.waitForTimeout(150);
    check('main window: turned on, the chip is back and reads as it always has', (await label()) === 'Screen Context', String(await label()));
    await page.click('.ctx-chip--screen');
    await page.waitForTimeout(250);
    const menu = await page.evaluate(() => { const m = document.querySelector('.qm-scm'); return m ? { text: m.innerText, button: (m.querySelector('button') || {}).textContent } : null; });
    check('main window: a click opens the menu, with Turn off and the company\'s name',
      !!menu && /Screen context is on/.test(menu.text) && /Acme reads the window in front/.test(menu.text) && menu.button === 'Turn off', JSON.stringify(menu));
    check('main window: opening the menu changes nothing', (await called(page, 'setScreenContext')).length === 0);
    await shot(page, '2-main-chip-menu.png');
    await page.click('.qm-scm__btn');
    await page.waitForTimeout(200);
    const set = await called(page, 'setScreenContext');
    check('main window: Turn off asks main to turn it off, and the menu closes', set.length === 1 && set[0][1] === false && !(await page.$('.qm-scm')), JSON.stringify(set));
    await page.evaluate(() => window.__on.onScreenContextChanged(false));
    await page.waitForTimeout(150);
    check('main window: off again, the chip is gone again', (await label()) === null, String(await label()));

    // An admin locks it on.
    await page.evaluate(() => { window.__on.onCompanyPolicyChanged({ active: true, screenContext: { on: true, locked: true }, magicDot: { on: false, locked: false }, runningApps: { on: true, locked: false } }); window.__on.onScreenContextChanged(true); });
    await page.waitForTimeout(150);
    check('main window: locked on, the chip says who set it', (await label()) === 'Screen Context · Set by your admin', String(await label()));
    await page.click('.ctx-chip--screen');
    await page.waitForTimeout(250);
    const locked = await page.evaluate(() => { const m = document.querySelector('.qm-scm'); return m ? { text: m.innerText, buttons: m.querySelectorAll('button').length } : null; });
    check('main window: locked, the menu says "Set by your admin" and offers nothing to press', !!locked && /Set by your admin/.test(locked.text) && locked.buttons === 0, JSON.stringify(locked));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(100);
    check('main window: Escape closes the menu', !(await page.$('.qm-scm')));
    check('main window: no page errors', !errors.length, errors.join(' | '));
    await page.close();
  }

  // ── QuickMind's own app: the chip still flips in one click, and stays ──────
  {
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    await page.addInitScript(initScript({ brand: QM, answers: {
      companyPolicyGet: { active: false, screenContext: { on: true, locked: false }, magicDot: { on: true, locked: false }, runningApps: { on: true, locked: false } },
      getScreenContext: true, getRecentApps: [{ id: 'gm', name: 'Gmail', displayName: 'Gmail' }], getAuthUser: { email: 'me@example.com' },
    } }));
    await page.goto(`${base}/overlay.html`);
    await page.waitForTimeout(900);
    await page.evaluate(() => window._qm_switchView && window._qm_switchView('newChat'));
    await page.waitForTimeout(400);
    const lab = await page.evaluate(() => (document.querySelector('.ctx-chip--screen .ctx-chip-label') || {}).textContent);
    check('QuickMind\'s own app: the chip reads as it always has', lab === 'Screen Context', lab);
    await page.click('.ctx-chip--screen');
    await page.waitForTimeout(200);
    const set = await called(page, 'setScreenContext');
    check('QuickMind\'s own app: one click flips it, no menu', set.length === 1 && set[0][1] === false && !(await page.$('.qm-scm')), JSON.stringify(set));
    await page.evaluate(() => window.__on.onScreenContextChanged(false));
    await page.waitForTimeout(150);
    const dim = await page.evaluate(() => { const c = document.querySelector('.ctx-chip--screen'); return c ? c.classList.contains('ctx-chip--dim') : null; });
    check('QuickMind\'s own app: off, the chip stays, dimmed', dim === true, String(dim));
    const rows = await page.evaluate(() => ['qmRowScreenContext', 'qmRowRunningApps'].map((id) => document.getElementById(id).hidden));
    check('QuickMind\'s own app: no admin switches in Settings', rows.every(Boolean), JSON.stringify(rows));
    const adminNav = await page.evaluate(() => document.getElementById('navAdminLabel').hidden);
    check('QuickMind\'s own app: no Admin group', adminNav);
    await page.close();
  }

  // ── The strip's chip, with the real mouse ─────────────────────────────────
  {
    const page = await browser.newPage({ viewport: { width: 430, height: 470 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(initScript({ brand: ACME, answers: { companyPolicyGet: snap(OFF, OFF, ON), getScreenContext: false, getSettings: {} } }));
    await page.goto(`${base}/mini-strip.html`);
    await page.waitForTimeout(800);
    await page.evaluate(() => window.__on.onViewMode && window.__on.onViewMode('expanded'));
    await page.evaluate(() => window.__on.onAppContext && window.__on.onAppContext({ apps: [{ id: 'gm', name: 'Gmail', displayName: 'Gmail' }], currentFocusedExe: 'gm' }));
    await page.waitForTimeout(250);
    const chips = () => page.evaluate(() => [...document.querySelectorAll('#appContextScroll .app-chip')].map((c) => (c.querySelector('.app-chip-name') || {}).textContent));
    check('strip: screen context off, no Screen Context chip', (await chips()).length === 0, JSON.stringify(await chips()));
    await page.evaluate(() => { window.__on.onCompanyPolicyChanged({ active: true, screenContext: { on: true, locked: false }, magicDot: { on: false, locked: false }, runningApps: { on: true, locked: false } }); window.__on.onScreenContextChanged(true); });
    await page.waitForTimeout(200);
    check('strip: turned on, the chip is back', JSON.stringify(await chips()) === '["Screen Context"]', JSON.stringify(await chips()));
    // The real mouse: the strip is click-through wherever the page says the
    // mouse is not over it (strip-init.js). Over the menu it went
    // click-through, so the menu took no click and no scroll (2026-11-07).
    const at = (sel) => page.evaluate((q) => { const e = document.querySelector(q); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, sel);
    const chip = await at('#appContextScroll .app-chip');
    await page.mouse.move(chip.x, chip.y);
    await page.mouse.click(chip.x, chip.y);
    await page.waitForTimeout(250);
    const btn = await at('.qm-scm__btn');
    check('strip: a click opens the menu', !!btn);
    if (btn) {
      await page.evaluate(() => { window.__calls = window.__calls.filter((c) => c[0] !== 'setIgnoreMouse'); });
      await page.mouse.move(btn.x - 4, btn.y, { steps: 2 });
      await page.mouse.move(btn.x, btn.y, { steps: 2 });
      await page.waitForTimeout(100);
      const ign = await called(page, 'setIgnoreMouse');
      const last = ign[ign.length - 1] || null;
      check('strip: over the menu the window keeps the mouse (not click-through)', !!last && last[1] === false, JSON.stringify(last));
      await shot(page, '5-strip-menu.png');
      await page.mouse.click(btn.x, btn.y);
      await page.waitForTimeout(150);
      const set = await called(page, 'setScreenContext');
      check('strip: a real click on Turn off asks main to turn it off', set.length === 1 && set[0][1] === false, JSON.stringify(set));
    }
    check('strip: no page errors', !errors.length, errors.join(' | '));
    await page.close();
  }

  // ── The pill: its middle button and its command button ────────────────────
  const ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
  const QM_POLICY = { active: false, screenContext: { on: true, locked: false }, magicDot: { on: true, locked: false }, runningApps: { on: true, locked: false } };
  for (const run of [
    { name: 'company app, screen context off', brand: ACME, policy: snap(OFF, OFF, ON), screen: false, icon: false },
    { name: 'company app, screen context on', brand: ACME, policy: snap(ON, OFF, ON), screen: true, icon: true },
    { name: 'QuickMind\'s own app, screen context off', brand: QM, policy: QM_POLICY, screen: false, icon: true },
  ]) {
    const page = await browser.newPage({ viewport: { width: 300, height: 300 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(initScript({ brand: run.brand, answers: { companyPolicyGet: run.policy, getScreenContext: run.screen, getSettings: {} } }));
    await page.goto(`${base}/mini-strip.html`);
    await page.waitForTimeout(700);
    await page.evaluate((icon) => window.__on.onAppContext({ apps: [{ id: 'gm', name: 'Gmail', displayName: 'Gmail', iconDataUrl: icon }], currentFocusedExe: 'gm' }), ICON);
    await page.waitForTimeout(150);
    const middle = () => page.evaluate(() => {
      const img = document.getElementById('appIconImg'); const fb = document.getElementById('appIconFallback');
      return { app: window.getComputedStyle(img).display !== 'none' && /^data:/.test(img.getAttribute('src') || ''), glyph: window.getComputedStyle(fb).display !== 'none' };
    });
    const m = await middle();
    check(`pill, ${run.name}: the middle button ${run.icon ? 'wears the app in front' : 'is only "open the strip" (its own glyph)'}`,
      run.icon ? (m.app && !m.glyph) : (!m.app && m.glyph), JSON.stringify(m));
    const cmd = await page.evaluate(() => { const b = document.getElementById('btnCommand'); const cs = window.getComputedStyle(b); return { bg: cs.backgroundColor, shadow: cs.boxShadow }; });
    if (run.brand.enterprise) {
      check(`pill, ${run.name}: the command button is the company's logo alone, no blue behind it`, cmd.bg === 'rgba(0, 0, 0, 0)' && cmd.shadow === 'none', JSON.stringify(cmd));
    } else {
      check(`pill, ${run.name}: the command button keeps its blue`, cmd.bg === 'rgb(29, 78, 216)', JSON.stringify(cmd));
    }
    if (run.name === 'company app, screen context off') {
      // Opened for a screenshot, as main opens it under the cursor: the resting
      // sliver hides the three buttons.
      await page.evaluate(() => window.__on.onPillHover && window.__on.onPillHover(true));
      await page.waitForTimeout(600);
      await page.screenshot({ path: path.join(OUT, '6-pill-company-off.png'), clip: await page.evaluate(() => { const r = document.getElementById('pill').getBoundingClientRect(); return { x: Math.max(0, r.x - 10), y: Math.max(0, r.y - 10), width: r.width + 20, height: r.height + 20 }; }) });
      // The person turns screen context on: the app in front comes back.
      await page.evaluate(() => { window.__on.onCompanyPolicyChanged({ active: true, screenContext: { on: true, locked: false }, magicDot: { on: false, locked: false }, runningApps: { on: true, locked: false } }); window.__on.onScreenContextChanged(true); });
      await page.waitForTimeout(150);
      const back = await middle();
      check('pill: turned on in Settings, the middle button wears the app in front again', back.app && !back.glyph, JSON.stringify(back));
      // A meeting's Stop keeps its own look in a company's app too.
      await page.evaluate(() => document.getElementById('pill').classList.add('mtg-controls'));
      const stop = await page.evaluate(() => window.getComputedStyle(document.getElementById('btnCommand')).backgroundColor);
      check('pill: during a meeting the command button is still the red Stop', stop !== 'rgba(0, 0, 0, 0)', stop);
    }
    check(`pill, ${run.name}: no page errors`, !errors.length, errors.join(' | '));
    await page.close();
  }

  // ── The + menu with open apps and tabs off ────────────────────────────────
  for (const lockedRun of [true, false]) {
    const page = await browser.newPage({ viewport: { width: 340, height: 420 } });
    await page.addInitScript(initScript({ brand: ACME, answers: {
      companyPolicyGet: snap(OFF, OFF, lockedRun ? OFF_LOCKED : OFF),
      companyPolicySetMine: { ok: true, locked: false, on: true },
      getAllRunningApps: [{ id: 'gm', name: 'Gmail', appName: 'Gmail' }],
      getOpenApps: [{ id: 'gm', name: 'Gmail', appName: 'Gmail' }],
      getRecentApps: [], getDisplays: [],
    } }));
    await page.goto(`${base}/context-picker.html`);
    await page.waitForTimeout(400);
    await page.evaluate(() => window.__on.onInit({ selectedApps: [], selectedMeetings: [] }));
    await page.waitForTimeout(400);
    const st = await page.evaluate(() => {
      const row = document.querySelector('.ctx-apps-off');
      return { text: row ? row.innerText : null, button: row ? !!row.querySelector('button') : null, items: document.querySelectorAll('.ctx-item').length,
        upload: /Upload File/.test(document.body.innerText) };
    });
    const asked = (await called(page, 'getOpenApps')).length + (await called(page, 'getAllRunningApps')).length;
    if (lockedRun) {
      check('+ menu, locked off: one row says the admin turned them off, nothing to press', st.text === 'Open apps and tabs are turned off by your admin' && st.button === false && st.items === 0, JSON.stringify(st));
      check('+ menu, locked off: no list is asked for, Upload File stays', asked === 0 && st.upload, `asked=${asked}`);
      await shot(page, '3-plus-menu-locked.png');
    } else {
      check('+ menu, off: the row offers Turn on', /Open apps and tabs are turned off/.test(st.text || '') && st.button === true && st.items === 0, JSON.stringify(st));
      await shot(page, '4-plus-menu-off.png');
      await page.evaluate(() => { window.__answers.companyPolicyGet = { active: true, screenContext: { on: false, locked: false }, magicDot: { on: false, locked: false }, runningApps: { on: true, locked: false } }; });
      await page.click('.ctx-apps-off__on');
      await page.waitForTimeout(500);
      const set = await called(page, 'companyPolicySetMine');
      const items = await page.evaluate(() => document.querySelectorAll('.ctx-item').length);
      check('+ menu, off: Turn on asks main, and the list comes back', set.length === 1 && set[0][1] === 'runningApps' && set[0][2] === true && items > 0, JSON.stringify({ set, items }));
    }
    await page.close();
  }

  await browser.close();
  srv.close();
  console.log(`\nscreenshots: ${OUT}`);
  console.log(failed ? `${failed} check(s) FAILED` : 'all checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
