#!/usr/bin/env node
'use strict';

/**
 * nav-sections-probe.js — the main window's sidebar (2026-11-08), on the real
 * page with the real mouse and keyboard:
 *
 *   - the collapse arrow is white like the pages under it, not the gray it was;
 *   - a click on a section's name folds it, and the open page stays in view;
 *   - dragging a name moves its section; the others make room; the click that
 *     ends a drag folds nothing; Escape mid-drag puts it back;
 *   - Alt+↑ / Alt+↓ and Enter on a focused name do the same from the keyboard;
 *   - the order and the folds come back after a reload;
 *   - the collapsed rail shows every page of a folded section;
 *   - a company's admin sees ADMIN first, also over an order saved before
 *     they were one, and can move it (and that is remembered).
 *
 *   npm run build:renderer && node scripts/nav-sections-probe.js [outDir]
 *
 * The page is the real HTML, CSS and scripts, served from desktop/; only the
 * Electron side is a stand-in. Prints one line per check; exits 1 if any
 * failed. Screenshots go to outDir (default: a temp folder).
 */

/* global document, localStorage, getComputedStyle */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-nav-sections-'));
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

const ACME = { enterprise: true, name: 'Acme', companyId: '11111111-1111-4111-8111-111111111111', logoDataUrl: null, needsActivation: false, off: ['meetings', 'quickDot'] };
const QM = { enterprise: false, name: 'QuickMind' };

function initScript({ brand, answers }) {
  return `(() => {
  const brand = ${JSON.stringify(brand)};
  const fakeElectron = {
    ipcRenderer: { sendSync: () => brand, on: () => {}, invoke: async () => null, send: () => {} },
    contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } },
  };
  const require = (m) => (m === 'electron' ? fakeElectron : null);
  ${brand.enterprise ? `(function (require) { ${PRELOAD} })(require);` : ''}
  window.__answers = ${JSON.stringify(answers)};
  const api = new Proxy({}, { get: (_t, n) => {
    if (typeof n !== 'string') return undefined;
    if (n === 'platform') return 'win32';
    if (n.startsWith('on')) return () => () => {};
    return async () => (Object.prototype.hasOwnProperty.call(window.__answers, n) ? window.__answers[n] : undefined);
  } });
  window.electronAPI = api; window.floatAPI = api; window.stripAPI = api;
})();`;
}

/* ── What the page shows ─────────────────────────────────────────────────── */

const order = (page) => page.evaluate(() => [...document.querySelectorAll('#navSections > .nav-section')]
  .filter((s) => getComputedStyle(s).display !== 'none').map((s) => s.dataset.section));
const shownPages = (page, id) => page.evaluate((sid) => [...document.querySelectorAll(`.nav-section[data-section="${sid}"] > .nav-btn`)]
  .filter((b) => getComputedStyle(b).display !== 'none').map((b) => b.querySelector('.nav-text').textContent.trim()), id);
const folded = (page, id) => page.evaluate((sid) => document.querySelector(`.nav-section[data-section="${sid}"]`).classList.contains('is-folded'), id);
const saved = (page) => page.evaluate(() => ({ order: localStorage.getItem('qm-nav-order'), folded: localStorage.getItem('qm-nav-folded') }));
const labelBox = (page, id) => page.evaluate((sid) => {
  const r = document.querySelector(`.nav-section[data-section="${sid}"] > .nav-section-label`).getBoundingClientRect();
  return { x: r.left + r.width / 3, y: r.top + r.height / 2, top: r.top, bottom: r.bottom };
}, id);
const sectionBox = (page, id) => page.evaluate((sid) => {
  const r = document.querySelector(`.nav-section[data-section="${sid}"]`).getBoundingClientRect();
  return { top: r.top, bottom: r.bottom, height: r.height };
}, id);
const settle = (page) => page.waitForTimeout(320);

/** Drag a section by its name to `toY`, the real mouse, in steps. Leaves the button down if `hold`. */
async function drag(page, id, toY, { hold = false } = {}) {
  const at = await labelBox(page, id);
  await page.mouse.move(at.x, at.y);
  await page.mouse.down();
  await page.mouse.move(at.x, at.y + (toY > at.y ? 6 : -6), { steps: 2 });
  await page.mouse.move(at.x, toY, { steps: 14 });
  if (!hold) { await page.mouse.up(); await settle(page); }
  return at;
}

async function main() {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();
  const settings = { glassTint: 0.7 };
  try {
    // ── QuickMind's own app ──────────────────────────────────────────────────
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
      const errs = [];
      page.on('pageerror', (e) => errs.push(e.message));
      await page.addInitScript(initScript({ brand: QM, answers: { getSettings: settings } }));
      await page.goto(`${base}/overlay.html`);
      await page.waitForTimeout(900);
      await page.evaluate(() => { localStorage.removeItem('qm-nav-order'); localStorage.removeItem('qm-nav-folded'); });
      await page.reload();
      await page.waitForTimeout(900);

      check('own app: Workspace, then Personalize; no Admin', JSON.stringify(await order(page)) === '["workspace","personalize"]', JSON.stringify(await order(page)));

      // The arrow: the pages' white, not --t3's slate.
      const colors = await page.evaluate(() => ({
        arrow: getComputedStyle(document.getElementById('sidebarCollapseBtn')).color,
        page: getComputedStyle(document.querySelector('.nav-btn[data-view="historyView"]')).color,
      }));
      check('the collapse arrow is white like the pages', colors.arrow === colors.page && /255, 255, 255/.test(colors.arrow), JSON.stringify(colors));

      // 18px from Insights to the name's text, as before (1 gap + 12 margin + 6 padding... minus nothing).
      const gap = await page.evaluate(() => {
        const ins = document.querySelector('.nav-btn[data-view="insightsView"]').getBoundingClientRect();
        const lab = document.querySelector('.nav-section[data-section="workspace"] > .nav-section-label');
        const pad = parseFloat(getComputedStyle(lab).paddingTop);
        return Math.round(lab.getBoundingClientRect().top + pad - ins.bottom);
      });
      check('the name sits where it did: 19px under Insights (1 + 18)', gap === 19, String(gap));

      // Hover: the grip and the chevron come up.
      const w = await labelBox(page, 'workspace');
      await page.mouse.move(w.x, w.y);
      await page.waitForTimeout(220);
      const hover = await page.evaluate(() => {
        const lab = document.querySelector('.nav-section[data-section="workspace"] > .nav-section-label');
        return { grip: getComputedStyle(lab, '::before').opacity, chev: getComputedStyle(lab, '::after').opacity, cursor: getComputedStyle(lab).cursor };
      });
      check('hovering a name shows its grip and chevron', Number(hover.grip) > 0.5 && Number(hover.chev) > 0.5 && hover.cursor === 'pointer', JSON.stringify(hover));
      await page.screenshot({ path: path.join(OUT, '1-hover.png'), clip: { x: 0, y: 0, width: 300, height: 720 } });

      // Click: fold.
      await page.mouse.click(w.x, w.y);
      await settle(page);
      check('a click folds Workspace to its name', (await folded(page, 'workspace')) && (await shownPages(page, 'workspace')).length === 0, JSON.stringify(await shownPages(page, 'workspace')));
      check('…and says so (aria-expanded)', await page.evaluate(() => document.querySelector('.nav-section[data-section="workspace"] > .nav-section-label').getAttribute('aria-expanded') === 'false'));
      check('…and remembers it', (await saved(page)).folded === '["workspace"]', JSON.stringify(await saved(page)));
      await page.screenshot({ path: path.join(OUT, '2-folded.png'), clip: { x: 0, y: 0, width: 300, height: 720 } });

      // Unfold, open Notes, fold: Notes stays.
      await page.mouse.click(w.x, w.y);
      await settle(page);
      check('a second click unfolds it', !(await folded(page, 'workspace')) && (await shownPages(page, 'workspace')).length === 5, JSON.stringify(await shownPages(page, 'workspace')));
      await page.click('.nav-btn[data-view="notesView"]');
      await page.waitForTimeout(200);
      await page.mouse.click(w.x, w.y);
      await settle(page);
      check('folded with Notes open: Notes stays in view', JSON.stringify(await shownPages(page, 'workspace')) === '["Notes"]', JSON.stringify(await shownPages(page, 'workspace')));
      await page.screenshot({ path: path.join(OUT, '3-folded-open-page.png'), clip: { x: 0, y: 0, width: 300, height: 720 } });
      await page.mouse.click(w.x, w.y);
      await settle(page);

      // Drag Personalize above Workspace, and look at it mid-drag.
      const p0 = await sectionBox(page, 'personalize');
      const w0 = await sectionBox(page, 'workspace');
      await drag(page, 'personalize', w0.top + 4, { hold: true });
      await page.waitForTimeout(260);
      const mid = await page.evaluate(() => ({
        lifted: document.querySelector('.nav-section[data-section="personalize"]').classList.contains('is-dragging'),
        cursor: getComputedStyle(document.body).cursor,
      }));
      check('mid-drag: the section is lifted, the cursor grabs', mid.lifted && mid.cursor === 'grabbing', JSON.stringify(mid));
      check('mid-drag: Workspace has already made room under it', JSON.stringify(await order(page)) === '["personalize","workspace"]', JSON.stringify(await order(page)));
      await page.screenshot({ path: path.join(OUT, '4-dragging.png'), clip: { x: 0, y: 0, width: 300, height: 720 } });
      await page.mouse.up();
      await settle(page);
      check('dropped: Personalize first', JSON.stringify(await order(page)) === '["personalize","workspace"]', JSON.stringify(await order(page)));
      check('the drop folded nothing', !(await folded(page, 'personalize')) && !(await folded(page, 'workspace')));
      check('the order is remembered', (await saved(page)).order === '["personalize","workspace"]', JSON.stringify(await saved(page)));
      const p1 = await sectionBox(page, 'personalize');
      check('it settles flush, no shift left on it', await page.evaluate(() => !document.querySelector('.nav-section.is-dragging') && [...document.querySelectorAll('.nav-section')].every((s) => !s.style.transform)), `${p0.top} → ${p1.top}`);
      await page.screenshot({ path: path.join(OUT, '5-moved.png'), clip: { x: 0, y: 0, width: 300, height: 720 } });

      // Escape mid-drag puts it back, and the release folds nothing.
      const w1 = await sectionBox(page, 'workspace');
      const pp = await sectionBox(page, 'personalize');
      await drag(page, 'workspace', pp.top + 4, { hold: true });
      check('Escape test: mid-drag Workspace went up', JSON.stringify(await order(page)) === '["workspace","personalize"]', JSON.stringify(await order(page)));
      await page.keyboard.press('Escape');
      await page.waitForTimeout(60);
      await page.mouse.up();
      await settle(page);
      check('Escape puts it back, and the release folds nothing', JSON.stringify(await order(page)) === '["personalize","workspace"]' && !(await folded(page, 'workspace')), JSON.stringify(await order(page)));
      check('…and nothing new is saved', (await saved(page)).order === '["personalize","workspace"]', `${w1.top}`);

      // A small wobble is still a click.
      const pl = await labelBox(page, 'personalize');
      await page.mouse.move(pl.x, pl.y);
      await page.mouse.down();
      await page.mouse.move(pl.x + 1, pl.y + 2);
      await page.mouse.up();
      await settle(page);
      check('a press that moves under 4px is a click (folds)', await folded(page, 'personalize'));
      await page.mouse.click(pl.x, pl.y);
      await settle(page);

      // The keyboard.
      await page.focus('.nav-section[data-section="workspace"] > .nav-section-label');
      await page.keyboard.press('Alt+ArrowUp');
      await settle(page);
      check('Alt+↑ moves Workspace up', JSON.stringify(await order(page)) === '["workspace","personalize"]', JSON.stringify(await order(page)));
      check('…and keeps the focus on its name', await page.evaluate(() => document.activeElement && document.activeElement.textContent.trim() === 'WORKSPACE'));
      await page.keyboard.press('Alt+ArrowUp');
      await settle(page);
      check('Alt+↑ at the top stays put', JSON.stringify(await order(page)) === '["workspace","personalize"]');
      await page.keyboard.press('Enter');
      await settle(page);
      check('Enter folds it', await folded(page, 'workspace'));

      // A reload brings back the order and the folds.
      await page.reload();
      await page.waitForTimeout(900);
      check('after a reload: the same order', JSON.stringify(await order(page)) === '["workspace","personalize"]', JSON.stringify(await order(page)));
      check('after a reload: Workspace still folded', await folded(page, 'workspace'));

      // The rail shows every page of a folded section, and no names.
      await page.click('#sidebarCollapseBtn');
      await page.waitForTimeout(350);
      const rail = await page.evaluate(() => ({
        pages: [...document.querySelectorAll('.nav-section[data-section="workspace"] > .nav-btn')].filter((b) => getComputedStyle(b).display !== 'none').length,
        names: [...document.querySelectorAll('.nav-section-label')].filter((l) => getComputedStyle(l).display !== 'none').length,
      }));
      check('the rail shows all five Workspace pages and no names', rail.pages === 5 && rail.names === 0, JSON.stringify(rail));
      await page.screenshot({ path: path.join(OUT, '6-rail.png'), clip: { x: 0, y: 0, width: 120, height: 720 } });
      await page.click('#sidebarCollapseBtn');
      await page.waitForTimeout(350);
      check('no page errors', errs.length === 0, errs.join(' | '));
      await page.close();
    }

    // ── A company's admin ─────────────────────────────────────────────────────
    {
      const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
      const errs = [];
      page.on('pageerror', (e) => errs.push(e.message));
      await page.addInitScript(initScript({ brand: ACME, answers: {
        getSettings: settings,
        entMe: { ok: true, role: 'admin', email: 'dana@acme.com', seats: { total: 30, members: 26, invited: 1 } },
        getAuthUser: { email: 'dana@acme.com', name: 'Dana Ruiz' },
        companyPolicyGet: { active: true, screenContext: { on: false, locked: false }, runningApps: { on: true, locked: false } },
        listIntegrations: [], listMcpServers: [],
      } }));
      await page.goto(`${base}/overlay.html`);
      await page.waitForTimeout(900);
      await page.evaluate(() => { localStorage.removeItem('qm-nav-order'); localStorage.removeItem('qm-nav-folded'); });
      await page.reload();
      await page.waitForTimeout(1200);
      check('admin: ADMIN is first', JSON.stringify(await order(page)) === '["admin","workspace","personalize"]', JSON.stringify(await order(page)));
      await page.screenshot({ path: path.join(OUT, '7-admin-first.png'), clip: { x: 0, y: 0, width: 300, height: 760 } });

      // An order saved before they were an admin: ADMIN still on top.
      await page.evaluate(() => localStorage.setItem('qm-nav-order', JSON.stringify(['personalize', 'workspace'])));
      await page.reload();
      await page.waitForTimeout(1200);
      check('admin, over an order saved before: ADMIN on top of it', JSON.stringify(await order(page)) === '["admin","personalize","workspace"]', JSON.stringify(await order(page)));

      // They move it to the bottom: that is theirs.
      const last = await sectionBox(page, 'workspace');
      await drag(page, 'admin', last.bottom - 4);
      check('admin: ADMIN dragged to the bottom', JSON.stringify(await order(page)) === '["personalize","workspace","admin"]', JSON.stringify(await order(page)));
      await page.reload();
      await page.waitForTimeout(1200);
      check('admin: …and it stays there after a reload', JSON.stringify(await order(page)) === '["personalize","workspace","admin"]', JSON.stringify(await order(page)));
      await page.screenshot({ path: path.join(OUT, '8-admin-moved.png'), clip: { x: 0, y: 0, width: 300, height: 760 } });
      check('admin: no page errors', errs.length === 0, errs.join(' | '));
      await page.close();
    }
  } finally {
    await browser.close();
    srv.close();
  }
  console.log(`\nScreenshots: ${OUT}`);
  console.log(failed ? `${failed} check(s) FAILED` : 'All checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
