#!/usr/bin/env node
'use strict';


/* global window, document, requestAnimationFrame */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-strip-scroll-'));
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

const para = (n, w) => Array.from({ length: n }, (_, i) => `${w} sentence ${i + 1} goes on for a while so that the line wraps across the strip at least once or twice.`).join(' ');
const MESSAGES = [];
for (let i = 1; i <= 7; i++) {
  MESSAGES.push({ role: 'user', content: `Question number ${i}: tell me about topic ${i}`, ts: Date.now() - (10 - i) * 60000 });
  MESSAGES.push({ role: 'assistant', content: `Answer ${i}.\n\n${para(3, `Part A of answer ${i}`)}\n\n${para(3, `Part B of answer ${i}`)}`, ts: Date.now() - (10 - i) * 60000 + 5000 });
}

function initScript() {
  return `
(() => {
  const answers = ${JSON.stringify({
    getConvActive: { conversationId: 'qm_probe', messages: MESSAGES },
    getViewMode: 'expanded',
    getSettings: { vadSilenceMs: 1800 },
    getStripSettings: {},
    getGlass: false,
  })};
  window.__qm = {};
  window.__qmAnswers = answers;   // the probe changes what the server answers
  window.__qmCalls = [];          // what the page sent main, by name
  const api = new Proxy({}, { get: (_t, n) => {
    if (typeof n !== 'string') return undefined;
    if (n === 'platform') return 'darwin';
    if (Object.prototype.hasOwnProperty.call(answers, n)) return async () => answers[n];
    if (n.startsWith('on')) return (cb) => { window.__qm[n] = cb; return () => {}; };
    return async () => { window.__qmCalls.push(n); return undefined; };
  } });
  window.electronAPI = api; window.floatAPI = api; window.stripAPI = api;
})();`;
}

function closeListener() {
  const wm = fs.readFileSync(path.join(ROOT, 'lib', 'windowManager.js'), 'utf8');
  const fn = wm.slice(wm.indexOf('function collapseStrip('), wm.indexOf('function isMainWindowVisible('));
  if (/send\('strip-closed'\)/.test(fn)) return 'onStripClosed';
  if (/send\('strip-reset'\)/.test(fn)) return 'onStripReset';
  throw new Error('collapseStrip sends neither strip-closed nor strip-reset');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function view(page) {
  return page.evaluate(() => {
    const t = document.getElementById('convThread');
    const ex = t.querySelectorAll('.conv-exchange');
    const tr = t.getBoundingClientRect();
    const last = ex[ex.length - 1];
    let first = null;
    for (let i = 0; i < ex.length; i++) { if (ex[i].getBoundingClientRect().bottom > tr.top + 4) { first = i + 1; break; } }
    return {
      top: Math.round(t.scrollTop), exchanges: ex.length, firstOnScreen: first,
      lastLineOnScreen: last ? last.getBoundingClientRect().bottom <= tr.bottom + 8 && last.getBoundingClientRect().bottom > tr.top : false,
    };
  });
}

async function main() {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 420, height: 520 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(initScript());
  await page.goto(`${base}/mini-strip.html`);
  await sleep(1500);

  const results = [];
  const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
  const fire = (name, arg) => page.evaluate(([n, a]) => window.__qm[n] && window.__qm[n](a), [name, arg]);
  const toTop = (v) => page.evaluate((x) => { document.getElementById('convThread').scrollTop = x; }, v);
  const CLOSED = closeListener();
  await page.evaluate(() => { window.__qmAnswers.getConvActive = { conversationId: null, messages: [] }; });

  await toTop(0);
  await sleep(200);
  const before = await view(page);
  await fire('onSurfaceMorph', { phase: 'begin', mode: 'collapse', w: 300, h: 300, restRung: 'bar' });
  await page.setViewportSize({ width: 300, height: 300 });
  await fire('onSurfaceMorph', { phase: 'end', mode: 'collapse', w: 300, h: 300 });
  await fire(CLOSED);
  await sleep(200);
  const closed = await view(page);
  await fire('onSurfaceMorph', { phase: 'begin', mode: 'expand', w: 420, h: 520 });
  await fire('onAnimateIn');
  await page.setViewportSize({ width: 420, height: 520 });
  await fire('onSurfaceMorph', { phase: 'end', mode: 'expand', w: 420, h: 520 });
  await sleep(900);
  const reopened = await view(page);
  await page.screenshot({ path: path.join(OUT, 'reopened.png') });
  check(`minimizing keeps the conversation (main sends ${CLOSED.replace(/^on/, '')})`, before.exchanges > 0 && closed.exchanges === before.exchanges,
    `${closed.exchanges} of ${before.exchanges} exchanges after the close`);
  check('reopening lands on the end: the last message\'s last line is on screen',
    reopened.exchanges === before.exchanges && reopened.lastLineOnScreen && reopened.firstOnScreen === reopened.exchanges,
    `exchange ${reopened.firstOnScreen} of ${reopened.exchanges} at the top of the view`);

  await fire(CLOSED);
  await sleep(100);
  await fire('onAnimateIn');
  await sleep(60);
  await page.mouse.move(200, 300);
  for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, -120); await sleep(16); }
  const scrolledTo = (await view(page)).top;
  await sleep(900);
  const settled = (await view(page)).top;
  check('scrolling during the reopen keeps where the person scrolled', Math.abs(settled - scrolledTo) <= 2, `${scrolledTo} → ${settled}`);

  await page.mouse.move(200, 300);
  for (let i = 0; i < 6; i++) { await page.mouse.wheel(0, -60); await sleep(16); }
  await sleep(600);
  await toTop(600);
  await sleep(200);
  const atBar = (await view(page)).top;
  await page.mouse.wheel(0, 4);
  await sleep(700);
  const afterTick = (await view(page)).top;
  check('one wheel tick after a scroll-bar move moves a few pixels from there', Math.abs(afterTick - atBar) <= 12, `${atBar} → ${afterTick}`);

  await toTop(0);
  await sleep(200);
  await page.evaluate(() => {
    window.__track = [];
    const t = document.getElementById('convThread');
    const tick = () => { window.__track.push(t.scrollTop); if (window.__track.length < 120) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  for (let i = 0; i < 30; i++) { await page.mouse.wheel(0, 8); await sleep(16); }
  await sleep(1200);
  const track = await page.evaluate(() => window.__track.map((v) => Math.round(v)));
  const steps = track.slice(1).map((v, i) => v - track[i]);
  const moved = track[track.length - 1] - track[0];
  check('the wheel moves the thread one to one, never jumping ahead', Math.abs(moved - 240) <= 4 && Math.max(...steps) <= 24 && !steps.some((s) => s < 0),
    `240 px sent, ${moved} moved, largest frame ${Math.max(...steps)} px`);

  const calls = () => page.evaluate(() => window.__qmCalls.slice());
  const sentBefore = (await calls()).length;
  await fire('onNewChat');
  await sleep(300);
  const fresh = await view(page);
  const sentByNewChat = (await calls()).slice(sentBefore);
  check('a new chat from main empties the thread and sends main nothing back',
    fresh.exchanges === 0 && !sentByNewChat.some((n) => n === 'saveConversation' || n === 'clearConv'),
    `${fresh.exchanges} exchanges left; sent ${sentByNewChat.join(', ') || 'nothing'}`);

  await page.evaluate((m) => { window.__qmAnswers.getConvActive = { conversationId: 'qm_probe', messages: m }; }, MESSAGES);
  await fire('onAnimateIn');
  await sleep(400);
  const refilled = (await view(page)).exchanges;
  const sentBeforePlus = (await calls()).length;
  await page.evaluate(() => document.getElementById('discardBtn').click());
  await sleep(300);
  const sentByPlus = (await calls()).slice(sentBeforePlus);
  const afterPlus = (await view(page)).exchanges;
  check('the + empties the thread and tells main to forget the session',
    refilled > 0 && afterPlus === 0 && sentByPlus.includes('saveConversation') && sentByPlus.includes('clearConv'),
    `${refilled} → ${afterPlus} exchanges; sent ${sentByPlus.join(', ') || 'nothing'}`);

  if (errors.length) console.log(`(page errors: ${[...new Set(errors)].slice(0, 3).join(' | ')})`);
  console.log(`screenshots: ${OUT}`);
  await browser.close();
  srv.close();
  process.exit(results.every(Boolean) ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
