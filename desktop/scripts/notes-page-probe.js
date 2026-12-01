#!/usr/bin/env node
'use strict';

/**
 * notes-page-probe.js — the Notes page as redesigned on 2026-11-05 ("if we
 * first click on notes, its just the list, and if they click on the note it
 * becomes a side by side? and what if they want to expand? and can we add
 * transforms? like custom ones?"), on the REAL overlay in Chromium:
 *
 *   the list → a note beside it → expanded → a narrow window → the
 *   Transforms menu (in the real transforms-window.html) → a transform of the
 *   user's own on a selection → New transform → Free's cap in the dialog.
 *
 *   npm run build:renderer && node scripts/notes-page-probe.js [outDir]
 *
 * The page is the real HTML, CSS and bundle, served from desktop/. Only
 * Electron is a stand-in: window.electronAPI answers with six notes and the
 * user's QuickDot prompts, and a transform upper-cases what it is given, so
 * what changed is plain to see. Screenshots go to outDir (default: a temp
 * folder). One line per check; exits 1 if any failed.
 */

/* global window, document, getComputedStyle, localStorage, innerWidth, innerHeight */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-notes-'));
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
function check(name, ok, detail) {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const ago = (days, h, m) => { const d = new Date(); d.setDate(d.getDate() - days); d.setHours(h, m, 0, 0); return d.toISOString(); };
const NOTES = [
  { id: 'A', title: 'Q4 planning — open questions', body: '## Hiring\n\n- Two engineers: start interviews next week\n- Budget sign-off by Friday\n\n## Pricing page\n\n- Revisit the copy for the Pro plan\n- Ask for a simpler comparison table', updated_at: ago(0, 14, 14) },
  { id: 'B', title: 'Call notes — vendor onboarding', body: 'They need SSO before rollout. Send the security questionnaire by Tuesday.', updated_at: ago(0, 11, 2) },
  { id: 'C', title: 'Launch email ideas', body: 'Lead with the time saved each week. Short subject line. One screenshot, not three.', updated_at: ago(1, 18, 5) },
  { id: 'D', title: 'Groceries', body: 'Eggs, oat milk, spinach, coffee beans, lemons.', updated_at: ago(1, 9, 41) },
  { id: 'E', title: 'Book club — chapter 7', body: 'Why did she leave the letter unopened? Bring up the ending.', updated_at: ago(3, 20, 0) },
  { id: 'F', title: 'Apartment search', body: 'Two bedrooms near the park, under budget. Ask about parking and pets.', updated_at: ago(10, 8, 0) },
];
const PROMPTS = [
  { id: 'polish', name: 'Polish', prompt: 'p', isBuiltin: true, kind: 'replace' },
  { id: 'shorten', name: 'Shorten', prompt: 's', isBuiltin: true, kind: 'replace' },
  { id: 'explain', name: 'Explain', prompt: 'e', isBuiltin: true, kind: 'read' },
  { id: 'p-1', name: 'Translate to Spanish', description: '', prompt: 'Translate this into Spanish. Keep names, numbers and the layout as they are.', isBuiltin: false, kind: 'replace' },
  { id: 'p-2', name: 'Action items', description: 'A checklist of next steps, one per line.', prompt: 'Turn this into a checklist.', isBuiltin: false, kind: 'replace' },
  { id: 'p-3', name: 'Meeting recap', description: '', prompt: 'Write a recap: decisions, owners and dates.', isBuiltin: false, kind: 'replace' },
];

function initScript() {
  return `
(() => {
  const NOTES = ${JSON.stringify(NOTES)};
  const PROMPTS = ${JSON.stringify(PROMPTS)};
  window.__calls = [];
  const fns = {
    getNotes: async () => NOTES,
    getQuickDotPrompts: async () => PROMPTS,
    transformsMenuOpen: (p) => { window.__menu = p && p.html; window.__calls.push(['menu']); },
    transformsMenuClose: () => { window.__calls.push(['menu-close']); },
    notesTransform: async (instruction, text) => { window.__calls.push(['transform', instruction, text]); return { ok: true, result: String(text).toUpperCase() }; },
    saveQuickDotPromptChecked: async () => ({ ok: false, prompts: PROMPTS, error: 'Free plan is limited to 5 QuickDot prompts. Upgrade to Pro for unlimited.', code: 'plan_limit_quickdot' }),
    updateNote: async (id, title, body) => ({ ok: true, note: { id, title, body, updated_at: new Date().toISOString() } }),
    createNote: async (title, body) => ({ ok: true, note: { id: 'N1', title, body, updated_at: new Date().toISOString() } }),
    onTransformsAction: (cb) => { window.__xformAction = cb; },
  };
  const api = new Proxy({}, { get: (_t, n) => {
    if (typeof n !== 'string') return undefined;
    if (n === 'platform') return 'darwin';
    if (Object.prototype.hasOwnProperty.call(fns, n)) return fns[n];
    if (n.startsWith('on')) return () => {};
    return async () => undefined;
  } });
  window.electronAPI = api; window.floatAPI = api; window.stripAPI = api;
})();`;
}

(async () => {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();
  const shot = async (page, name) => { await page.screenshot({ path: path.join(OUT, name) }); };
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(initScript());
    await page.goto(`${base}/overlay.html`);
    await page.waitForTimeout(1500);
    await page.evaluate(() => window._qm_switchView('notesView'));
    await page.waitForTimeout(700);

    // ── 1. The list ──────────────────────────────────────────────────────
    const list = await page.evaluate(() => {
      const r = (sel) => { const e = document.querySelector(sel); if (!e) return null; const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height, shown: getComputedStyle(e).display !== 'none' && b.width > 0 }; };
      return {
        mode: document.getElementById('ntShell').dataset.mode,
        title: r('.nt-head-title'), search: r('.nt-search-wrap'), add: r('#ntNewBtn'),
        open: r('#ntPanelEditor'), jot: !!document.querySelector('#ntComposeInput, .qm-jot'),
        count: document.getElementById('ntCount').textContent,
        groups: [...document.querySelectorAll('.nt-date-label')].map((g) => g.textContent),
        rows: document.querySelectorAll('.nt-note-row').length,
      };
    });
    check('opening Notes shows the list', list.mode === 'list' && list.rows === 6, `${list.mode}, ${list.rows} rows`);
    check('no box to type into at the bottom', !list.jot);
    check('search and New note sit top right, beside the title', list.search.l > list.title.r && list.add.l > list.search.r && Math.abs(list.add.t - list.search.t) < 12,
      `title right ${Math.round(list.title.r)}, search ${Math.round(list.search.l)}–${Math.round(list.search.r)}, add ${Math.round(list.add.l)}`);
    check('no note pane on the list', !list.open.shown);
    check('the count and the days', /^6 notes · newest first$/.test(list.count) && list.groups[0] === 'Today' && list.groups[1] === 'Yesterday', `${list.count} | ${list.groups.join(', ')}`);
    await shot(page, '1-list.png');

    // ── 2. A note beside the list ───────────────────────────────────────
    await page.click('.nt-note-row .nt-note-body');
    await page.waitForTimeout(400);
    const split = await page.evaluate(() => {
      const b = (sel) => document.querySelector(sel).getBoundingClientRect();
      return {
        mode: document.getElementById('ntShell').dataset.mode,
        browse: b('#ntPanelList').width, open: b('#ntPanelEditor').width,
        marked: (document.querySelector('.nt-note-row.is-open .nt-note-title') || {}).textContent,
        meta: document.getElementById('ntMeta').textContent,
        back: getComputedStyle(document.getElementById('ntBackBtn')).display,
        plusOnly: getComputedStyle(document.querySelector('.nt-new-label')).display,
        searchBelow: b('.nt-search-wrap').top > b('.nt-head-title').bottom,
      };
    });
    check('a note opens beside the list', split.mode === 'split' && Math.round(split.browse) === 300 && split.open > 500, `list ${Math.round(split.browse)}px, note ${Math.round(split.open)}px`);
    check('its row is marked in the list', split.marked === 'Q4 planning — open questions');
    check('when it was edited, under the title', /^Edited today at \d/.test(split.meta), split.meta);
    check('the column header goes compact: + alone, search under the title', split.plusOnly === 'none' && split.searchBelow);
    check('no "All notes" while the list is beside it', split.back === 'none');
    await shot(page, '2-beside-the-list.png');

    // ── 3. Expanded ──────────────────────────────────────────────────────
    await page.click('#ntExpandBtn');
    await page.waitForTimeout(300);
    const exp = await page.evaluate(() => {
      const art = document.querySelector('.nt-article').getBoundingClientRect();
      const area = document.getElementById('ntEditorArea').getBoundingClientRect();
      return {
        mode: document.getElementById('ntShell').dataset.mode,
        list: getComputedStyle(document.getElementById('ntPanelList')).display,
        back: getComputedStyle(document.getElementById('ntBackBtn')).display,
        close: getComputedStyle(document.getElementById('ntCloseBtn')).display,
        left: Math.round(art.left - area.left), right: Math.round(area.right - art.right),
        remembered: localStorage.getItem('qm_notes_expanded'),
      };
    });
    check('expanded: the note on its own, "All notes" to go back', exp.mode === 'expanded' && exp.list === 'none' && exp.back !== 'none' && exp.close === 'none');
    check('expanded: the page is centred', Math.abs(exp.left - exp.right) <= 12, `${exp.left}px | ${exp.right}px`);
    check('expanded is remembered', exp.remembered === '1');
    await shot(page, '3-expanded.png');
    await page.click('#ntExpandBtn');   // the list back beside it
    await page.waitForTimeout(200);

    // ── 4. A narrow window ───────────────────────────────────────────────
    await page.setViewportSize({ width: 860, height: 760 });
    await page.waitForTimeout(400);
    const narrow = await page.evaluate(() => ({
      mode: document.getElementById('ntShell').dataset.mode,
      shell: Math.round(document.getElementById('ntShell').getBoundingClientRect().width),
      list: getComputedStyle(document.getElementById('ntPanelList')).display,
      back: getComputedStyle(document.getElementById('ntBackBtn')).display,
      toolbarH: Math.round(document.querySelector('.nt-toolbar').getBoundingClientRect().height),
    }));
    check('a page too narrow for both: the note alone, with All notes', narrow.mode === 'split' && narrow.list === 'none' && narrow.back !== 'none', `page ${narrow.shell}px`);
    await shot(page, '4-narrow-window.png');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(300);

    // ── 5. The Transforms menu, with a paragraph selected ───────────────
    await page.evaluate(() => {
      const ul = document.querySelectorAll('#ntBodyEditor ul')[1] || document.querySelector('#ntBodyEditor ul');
      const r = document.createRange(); r.selectNodeContents(ul);
      const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
    });
    const btn = await page.$('#ntTransformsBtn');
    const bb = await btn.boundingBox();
    await page.mouse.click(bb.x + bb.width / 2, bb.y + bb.height / 2);
    await page.waitForTimeout(400);
    const menuHtml = await page.evaluate(() => window.__menu);
    check('the Transforms menu was sent', typeof menuHtml === 'string' && menuHtml.includes('data-mine="p-1"'));
    const still = await page.evaluate(() => window.getSelection().toString());
    check('pressing Transforms leaves the selection drawn', /Revisit the copy/.test(still), JSON.stringify(still.slice(0, 40)));

    const menu = await browser.newPage({ viewport: { width: 320, height: 560 }, deviceScaleFactor: 2 });
    await menu.addInitScript(`window.transformsAPI = { onRender: (cb) => { window.__render = cb; }, action: (p) => { window.__picked = p; }, setHeight: (h) => { window.__h = h; }, dismiss: () => {} };`);
    await menu.goto(`${base}/transforms-window.html`);
    await menu.addStyleTag({ content: 'html, body { background: #17181c !important; }' });
    await menu.evaluate((html) => window.__render({ html }), menuHtml);
    await menu.waitForTimeout(300);
    const m = await menu.evaluate(() => ({
      hint: document.querySelector('.xf-hint').textContent,
      built: [...document.querySelectorAll('[data-transform]')].map((b) => b.querySelector('.nt-transform-name').textContent),
      mine: [...document.querySelectorAll('[data-mine]')].map((b) => b.querySelector('.nt-transform-name').textContent),
      h: window.__h, scrollH: document.getElementById('xformRoot').scrollHeight,
    }));
    check('menu: says it changes the selection', m.hint === 'Changes the text you’ve selected.', m.hint);
    check('menu: Built in, then Yours (QuickDot\'s own and read actions left out)', m.built.join('|') === 'Polish|More professional|More concise' && m.mine.join('|') === 'Translate to Spanish|Action items|Meeting recap', `${m.built.join(', ')} / ${m.mine.join(', ')}`);
    check('menu: the window is sized to the menu', m.h === Math.min(520, m.scrollH), `${m.h} for ${m.scrollH}`);
    await menu.click('[data-edit="p-2"]');
    check('menu: the pencil asks to edit that one', JSON.stringify(await menu.evaluate(() => window.__picked)) === '{"action":"edit","id":"p-2"}');
    await menu.screenshot({ path: path.join(OUT, '5-transforms-menu.png') });
    await menu.close();

    // ── 6. A transform of the user's own, on the selection ──────────────
    await page.evaluate(() => window.__xformAction({ action: 'mine', id: 'p-1' }));
    await page.waitForTimeout(3200);
    const after = await page.evaluate(() => ({
      sent: window.__calls.filter((c) => c[0] === 'transform').pop(),
      lists: [...document.querySelectorAll('#ntBodyEditor ul')].map((u) => u.innerText),
      h2: [...document.querySelectorAll('#ntBodyEditor h2')].map((x) => x.textContent),
    }));
    check('only the selected text went to the model', after.sent && after.sent[1] === 'Translate this into Spanish. Keep names, numbers and the layout as they are.' && /^- Revisit the copy/.test(after.sent[2]) && !/Hiring/.test(after.sent[2]), after.sent && JSON.stringify(after.sent[2]).slice(0, 80));
    check('only it changed', /^Two engineers/.test(after.lists[0]) && /^REVISIT THE COPY/.test(after.lists[1]) && after.h2.join('|') === 'Hiring|Pricing page', after.lists.map((l) => l.slice(0, 24)).join(' | '));
    await shot(page, '6-after-a-transform.png');

    // ── 7. New transform, and Free's cap ────────────────────────────────
    await page.evaluate(() => window.__xformAction({ action: 'new' }));
    await page.waitForTimeout(400);
    const dlg = await page.evaluate(() => {
      const d = document.querySelector('.nt-xf-dlg').getBoundingClientRect();
      return { t: d.top, b: d.bottom, l: d.left, r: d.right, vw: innerWidth, vh: innerHeight, focus: document.activeElement && document.activeElement.id };
    });
    check('New transform: the dialog, fully on screen, the caret in Name', dlg.t >= 0 && dlg.b <= dlg.vh && dlg.l >= 0 && dlg.r <= dlg.vw && dlg.focus === 'ntXfName', JSON.stringify(dlg));
    await page.click('[data-idea="0"]');
    await shot(page, '7-new-transform.png');
    await page.click('.nt-xf-dlg [data-act="save"]');
    await page.waitForTimeout(300);
    const cap = await page.evaluate(() => ({ err: document.getElementById('ntXfError').innerText, open: !!document.querySelector('.nt-xf-dlg') }));
    check('Free\'s cap: the reason in the dialog, which stays open, with See plans', cap.open && /Free plan is limited to 5 QuickDot prompts/.test(cap.err) && /See plans/.test(cap.err), cap.err);
    await shot(page, '8-free-cap.png');

    check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    await page.close();
  } finally {
    await browser.close();
    srv.close();
  }
  console.log(`\nScreenshots: ${OUT}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
