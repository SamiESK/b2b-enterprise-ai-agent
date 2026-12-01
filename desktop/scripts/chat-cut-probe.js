#!/usr/bin/env node
'use strict';

/**
 * chat-cut-probe.js — an answer that reached its length limit, in the main
 * window's chat on the real overlay page (2026-11-09: "say when one was cut,
 * with a way to continue it").
 *
 *   npm run build:renderer && node scripts/chat-cut-probe.js [outDir]
 *
 * The real overlay (overlay.html, its CSS and the built bundle) served from
 * desktop/; Electron is a stand-in that records the sends and the Continue
 * (electronAPI.overlayChatContinue) and plays main's side: chunks, done with
 * `cut` / `continued`, an error.
 *
 * Checks:
 *   1. A cut answer gets a card under it, with Continue.
 *   2. Continue asks main once and reopens the same answer, its card gone.
 *   3. Done: one answer, the list across the cut is one list, the half word
 *      whole, no card.
 *   4. A continuation that fails puts the answer back as it was, and its card
 *      says why, with Continue.
 *   5. Cut inside something it was making: the card says so, no Continue.
 *   6. A new question takes the Continue away from the answer above it.
 *   7. A card the first half made (a reminder) is not drawn twice.
 * Prints one line per check; exits 1 if any failed. Screenshots go to outDir.
 */

/* global window, document */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-chat-cut-'));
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

const FIRST = 'Here is the plan for the quarter.\n\n1. Hire two engineers in March.\n2. Ship the billing rewrite by May.\n3. Move the sup';
const REST = 'port team to the new tool.\n4. Review everything in June.';

function initScript() {
  return `
(() => {
  window.__qm = {};
  window.__calls = { send: [], cont: 0 };
  const fns = {
    overlayChatSend: (text) => { window.__calls.send.push(text); },
    overlayChatContinue: () => { window.__calls.cont += 1; },
  };
  const api = new Proxy({}, { get: (_t, n) => {
    if (typeof n !== 'string') return undefined;
    if (n === 'platform') return 'darwin';
    if (Object.prototype.hasOwnProperty.call(fns, n)) return fns[n];
    if (n.startsWith('on')) return (cb) => { window.__qm[n] = cb; return () => {}; };
    return async () => undefined;
  } });
  window.electronAPI = api; window.floatAPI = api; window.stripAPI = api;
})();`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1180, height: 820 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(initScript());
  await page.goto(`${base}/overlay.html`);
  await sleep(1500);
  await page.evaluate(() => window._qm_switchView('historyView'));
  await sleep(500);

  const results = [];
  const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
  const fire = (name, arg) => page.evaluate(([n, a]) => window.__qm[n] && window.__qm[n](a), [name, arg]);
  const read = () => page.evaluate(() => {
    const list = document.getElementById('chatsMessages');
    const ais = [...list.querySelectorAll('.chat-msg-ai')].filter((x) => x.querySelector(':scope > .chat-msg-bubble'));
    const last = ais[ais.length - 1];
    const bubble = last ? last.querySelector(':scope > .chat-msg-bubble') : null;
    const card = last ? last.querySelector(':scope > .qm-cut-notice') : null;
    return {
      answers: ais.length,
      text: bubble ? bubble.innerText : '',
      lists: bubble ? bubble.querySelectorAll('ol').length : 0,
      items: bubble ? bubble.querySelectorAll('ol > li').length : 0,
      card: card ? card.innerText : '',
      cont: card ? card.querySelectorAll('.qm-cut-continue').length : 0,
      allCont: list.querySelectorAll('.qm-cut-notice .qm-cut-continue').length,
      reminders: list.querySelectorAll('.qmac-tile.qmac-rem').length,
    };
  });
  const ask = async (text) => {
    await page.fill('#chatsInputField', text);
    await page.press('#chatsInputField', 'Enter');
    await sleep(120);
  };
  const stream = async (text) => { for (const piece of text.match(/[\s\S]{1,12}/g)) { await fire('onOverlayChatChunk', { text: piece }); await sleep(12); } };
  const answer = async (q, text, done) => { await ask(q); await stream(text); await sleep(300); await fire('onOverlayChatDone', done); await sleep(500); };
  const clickContinue = () => page.locator('#chatsMessages .qm-cut-continue').last().click();
  const conts = () => page.evaluate(() => window.__calls.cont);

  // ── 1–3. Cut, Continue, whole ──────────────────────────────────────────────
  await answer('write the quarter plan', FIRST, { cut: true, continuable: true });
  const cut = await read();
  await page.screenshot({ path: path.join(OUT, '1-cut.png') });
  check('a cut answer gets a card under it, with Continue',
    /Stopped at the length limit for one answer/.test(cut.card) && cut.cont === 1, `card "${cut.card.replace(/\s+/g, ' ').slice(0, 70)}", ${cut.cont} Continue`);
  await clickContinue();
  await sleep(150);
  const going = await read();
  check('Continue asks main once and reopens the same answer, its card gone',
    (await conts()) === 1 && going.answers === cut.answers && !going.card && going.text.includes('Ship the billing rewrite'),
    `${await conts()} ask(s), ${going.answers} answer(s), card "${going.card}"`);
  await stream(REST);
  await sleep(300);
  await fire('onOverlayChatDone', { continued: true, cut: false, continuable: true });
  await sleep(600);
  const whole = await read();
  await page.screenshot({ path: path.join(OUT, '2-continued.png') });
  check('done: one answer, the list across the cut is one list, the half word whole, no card',
    whole.answers === cut.answers && whole.lists === 1 && whole.items === 4 && whole.text.includes('Move the support team to the new tool.') && !whole.card,
    `${whole.answers} answer(s), ${whole.lists} list(s), ${whole.items} item(s), card "${whole.card}"`);

  // ── 4. A continuation that fails ───────────────────────────────────────────
  await answer('one more', FIRST, { cut: true, continuable: true });
  await clickContinue();
  await sleep(120);
  await stream('port tea');
  await fire('onOverlayChatError', { error: "You've reached today's limit for AI requests.", continued: true });
  await sleep(600);
  const failed = await read();
  await page.screenshot({ path: path.join(OUT, '3-failed.png') });
  check('a failed continuation: the answer as it was, none of the failed rest, and the card says why, with Continue',
    failed.text.includes('Move the sup') && !failed.text.includes('port tea') && /today's limit/.test(failed.card) && failed.cont === 1,
    `card "${failed.card.replace(/\s+/g, ' ').slice(0, 70)}", ${failed.cont} Continue`);

  // ── 5. Cut inside something it was making ──────────────────────────────────
  await answer('save this as a note', 'Saving it.', { cut: true, continuable: false });
  const block = await read();
  check('cut inside something it was making: the card says so, no Continue',
    /still making something/.test(block.card) && block.cont === 0, `${block.cont} Continue`);

  // ── 6. A new question retires the Continue above it ────────────────────────
  await answer('cut one', FIRST, { cut: true, continuable: true });
  const before = await read();
  await ask('something else');
  const after = await read();
  check('a new question takes the Continue away from the answer above it', before.allCont === 1 && after.allCont === 0, `${before.allCont} → ${after.allCont}`);
  await stream('Sure.');
  await fire('onOverlayChatDone', {});
  await sleep(400);

  // ── 7. A first-half card is not drawn twice ────────────────────────────────
  const REM = 'Done.\n[REMINDER]{"title":"Call Dana","remind_at":"2026-11-10T15:00:00Z"}[/REMINDER]\n\nAnd the list:\n\n1. One\n2. Tw';
  const remStart = (await read()).reminders;
  await answer('remind me to call Dana and list three things', REM, { cut: true, continuable: true });
  const remCut = await read();
  await clickContinue();
  await sleep(120);
  await stream('o\n3. Three');
  await fire('onOverlayChatDone', { continued: true, cut: false, continuable: true });
  await sleep(600);
  const remDone = await read();
  await page.screenshot({ path: path.join(OUT, '4-first-half-card.png') });
  check('a card the first half made is not drawn twice',
    remCut.reminders === remStart + 1 && remDone.reminders === remStart + 1 && remDone.items === 3,
    `${remStart} → ${remCut.reminders} → ${remDone.reminders} reminder card(s), ${remDone.items} item(s)`);

  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close();
  srv.close();
  console.log(`screenshots: ${OUT}`);
  process.exit(results.every(Boolean) ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
