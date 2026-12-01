#!/usr/bin/env node
'use strict';

/**
 * strip-cut-probe.js — an answer that reached its length limit, on the real
 * strip page (2026-11-09: "say when one was cut, with a way to continue it").
 *
 *   npm run build:renderer && node scripts/strip-cut-probe.js [outDir]
 *
 * The real strip page (mini-strip.html, its CSS and the built bundle) served
 * from desktop/; Electron is a stand-in that records what the page pastes and
 * when it asks for the rest (stripAPI.continueAnswer), and plays main's side:
 * the stream's chunks, done with `cut` / `continued`, an error.
 *
 * Checks:
 *   1. A cut answer meant to be pasted is not pasted: a card under it says it
 *      stopped at the length limit and pastes once finished, with Continue.
 *   2. Continue asks main once, and the rest streams into the SAME bubble (no
 *      new exchange); the card goes while it writes.
 *   3. Done: one answer, a list that spans the cut renders as ONE list, the
 *      word cut in half reads whole, no card, and the whole answer is pasted
 *      once.
 *   4. A continuation cut again gets its card again.
 *   5. A continuation that fails puts the answer back as it was (none of the
 *      failed rest), and its card says why, with Continue.
 *   6. Cut inside something it was making: the card says so, no Continue.
 *   7. A new question takes the Continue away from the answer above it.
 *   8. A card the first half made (a reminder) is not drawn twice.
 * Prints one line per check; exits 1 if any failed. Screenshots go to outDir.
 */

/* global window, document */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-strip-cut-'));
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

const FIRST = 'Here is the plan for the quarter.\n\n1. Hire two engineers in March.\n2. Ship the billing rewrite by May.\n3. Move the sup';
const REST = 'port team to the new tool.\n4. Review everything in June.';
const WHOLE = FIRST + REST;

function initScript() {
  return `
(() => {
  const answers = ${JSON.stringify({ getViewMode: 'expanded', getSettings: { vadSilenceMs: 1800 }, getStripSettings: {}, getGlass: false, getConvActive: null })};
  window.__qm = {};
  window.__calls = { paste: [], cont: 0 };
  const record = {
    replaceSelection: (t, o) => { window.__calls.paste.push({ text: t, opts: o || null }); },
    continueAnswer: () => { window.__calls.cont += 1; },
  };
  const api = new Proxy({}, { get: (_t, n) => {
    if (typeof n !== 'string') return undefined;
    if (n === 'platform') return 'darwin';
    if (record[n]) return record[n];
    if (Object.prototype.hasOwnProperty.call(answers, n)) return async () => answers[n];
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
  const page = await browser.newPage({ viewport: { width: 420, height: 680 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(initScript());
  await page.goto(`${base}/mini-strip.html`);
  await sleep(1200);

  const results = [];
  const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
  const fire = (name, arg) => page.evaluate(([n, a]) => window.__qm[n] && window.__qm[n](a), [name, arg]);
  const read = () => page.evaluate(() => {
    const t = document.getElementById('convThread');
    const ex = [...t.querySelectorAll('.conv-exchange')];
    const last = ex[ex.length - 1];
    const ai = last ? [...last.querySelectorAll('.conv-msg-ai')] : [];
    const bubble = ai[ai.length - 1];
    const card = bubble ? bubble.querySelector('.qm-cut-notice') : null;
    return {
      exchanges: ex.length,
      aiInLast: ai.length,
      streaming: !!(bubble && bubble.classList.contains('streaming')),
      text: bubble ? bubble.innerText : '',
      lists: bubble ? bubble.querySelectorAll('ol').length : 0,
      items: bubble ? bubble.querySelectorAll('ol > li').length : 0,
      card: card ? card.innerText : '',
      cont: card ? card.querySelectorAll('.qm-cut-continue').length : 0,
      allCont: t.querySelectorAll('.qm-cut-notice .qm-cut-continue').length,
      reminders: last ? last.querySelectorAll('.qmac-tile.qmac-rem').length : 0,
    };
  });
  const calls = () => page.evaluate(() => ({ paste: window.__calls.paste.slice(), cont: window.__calls.cont }));
  const clearCalls = () => page.evaluate(() => { window.__calls.paste.length = 0; window.__calls.cont = 0; });
  const stream = async (text) => { for (const piece of text.match(/[\s\S]{1,12}/g)) { await fire('onStreamChunk', { chunk: piece }); await sleep(15); } };
  const turn = async (ask, text, done) => {
    await fire('onUserMessage', { transcript: ask });
    await fire('onStreamIntent', { intent: 'general', paste: !!done.paste, transcript: ask, conversationHistory: [] });
    await stream(text);
    await sleep(400);
    await fire('onStreamDone', { result: text, intent: 'general', conversationHistory: [{ role: 'user', content: ask }, { role: 'assistant', content: text }], ...done });
    await sleep(700);
  };
  const clickContinue = () => page.locator('.conv-exchange').last().locator('.qm-cut-continue').click();

  // ── 1. A cut answer, meant to be pasted ────────────────────────────────────
  await turn('write the quarter plan into my doc', FIRST, { paste: true, cut: true, continuable: true });
  const cut1 = await read();
  let c = await calls();
  await page.screenshot({ path: path.join(OUT, '1-cut.png') });
  check('a cut answer meant to be pasted is not pasted; its card says so, with Continue',
    c.paste.length === 0 && /Stopped at the length limit for one answer/.test(cut1.card) && /pastes the whole answer/.test(cut1.card) && cut1.cont === 1,
    `${c.paste.length} paste(s), card "${cut1.card.replace(/\s+/g, ' ').slice(0, 90)}", ${cut1.cont} Continue`);

  // ── 2. Continue: the rest into the same bubble ─────────────────────────────
  await clickContinue();
  await sleep(150);
  const going = await read();
  c = await calls();
  check('Continue asks main once; the answer reopens in place, its card gone',
    c.cont === 1 && going.streaming && going.exchanges === cut1.exchanges && going.aiInLast === 1 && !going.card && going.text.includes('Ship the billing rewrite'),
    `${c.cont} ask(s), streaming=${going.streaming}, ${going.exchanges} exchange(s), card "${going.card}"`);
  await stream(REST);
  await sleep(400);
  await fire('onStreamDone', { result: WHOLE, intent: null, paste: false, continued: true, cut: false, continuable: true,
    conversationHistory: [{ role: 'user', content: 'write the quarter plan into my doc' }, { role: 'assistant', content: WHOLE }] });
  await sleep(900);
  const whole = await read();
  c = await calls();
  await page.screenshot({ path: path.join(OUT, '2-continued.png') });
  check('done: one answer, the list across the cut is one list, the half word whole, no card',
    whole.exchanges === cut1.exchanges && whole.aiInLast === 1 && whole.lists === 1 && whole.items === 4
      && whole.text.includes('Move the support team to the new tool.') && whole.text.includes('Review everything in June') && !whole.card,
    `${whole.lists} list(s), ${whole.items} item(s), card "${whole.card}"`);
  check('the whole answer is pasted, once, as an answer',
    c.paste.length === 1 && c.paste[0].text === WHOLE && c.paste[0].opts && c.paste[0].opts.fromAnswer === true,
    c.paste.length ? `"${c.paste[0].text.slice(-30)}"` : 'nothing pasted');

  // ── 4. Cut again ───────────────────────────────────────────────────────────
  await clearCalls();
  await turn('now a longer one', FIRST, { paste: false, cut: true, continuable: true });
  await clickContinue();
  await sleep(100);
  await stream('port team to the new tool.\n4. Review ever');
  await fire('onStreamDone', { result: `${FIRST}port team to the new tool.\n4. Review ever`, intent: null, paste: false, continued: true, cut: true, continuable: true,
    conversationHistory: [{ role: 'user', content: 'x' }, { role: 'assistant', content: `${FIRST}port team to the new tool.\n4. Review ever` }] });
  await sleep(800);
  const again = await read();
  c = await calls();
  check('a continuation cut again gets its card again, and nothing is pasted',
    again.cont === 1 && /Stopped at the length limit/.test(again.card) && c.paste.length === 0 && again.text.includes('Review ever'),
    `${again.cont} Continue, ${c.paste.length} paste(s)`);

  // ── 5. A continuation that fails ───────────────────────────────────────────
  await turn('one more', FIRST, { paste: false, cut: true, continuable: true });
  await clickContinue();
  await sleep(100);
  await stream('port tea');
  await fire('onStreamError', { message: "You've reached today's limit for AI requests." });
  await sleep(700);
  const failed = await read();
  await page.screenshot({ path: path.join(OUT, '3-failed.png') });
  check('a failed continuation: the answer as it was, none of the failed rest, and the card says why, with Continue',
    !failed.streaming && failed.text.includes('Move the sup') && !failed.text.includes('port tea') && /today's limit/.test(failed.card) && failed.cont === 1 && failed.aiInLast === 1,
    `card "${failed.card.replace(/\s+/g, ' ').slice(0, 80)}", ${failed.cont} Continue`);

  // ── 6. Cut inside something it was making ──────────────────────────────────
  await turn('save this as a note', 'Saving it.', { paste: false, cut: true, continuable: false });
  const block = await read();
  check('cut inside something it was making: the card says so, no Continue',
    /still making something/.test(block.card) && block.cont === 0, `card "${block.card.replace(/\s+/g, ' ').slice(0, 70)}", ${block.cont} Continue`);

  // ── 7. A new question retires the Continue above it ────────────────────────
  await turn('cut one', FIRST, { paste: false, cut: true, continuable: true });
  const before = await read();
  await fire('onUserMessage', { transcript: 'something else' });
  await fire('onStreamIntent', { intent: 'general', paste: false, transcript: 'something else', conversationHistory: [] });
  await sleep(150);
  const after = await read();
  check('a new question takes the Continue away from the answer above it',
    before.allCont === 1 && after.allCont === 0, `${before.allCont} → ${after.allCont}`);
  await stream('Sure.');
  await fire('onStreamDone', { result: 'Sure.', intent: 'general', paste: false, conversationHistory: [] });
  await sleep(500);

  // ── 8. A first-half card is not drawn twice ────────────────────────────────
  const REM = 'Done.\n[REMINDER]{"title":"Call Dana","remind_at":"2026-11-10T15:00:00Z"}[/REMINDER]\n\nAnd the list:\n\n1. One\n2. Tw';
  await turn('remind me to call Dana and list three things', REM, { paste: false, cut: true, continuable: true });
  const remBefore = await read();
  await clickContinue();
  await sleep(100);
  await stream('o\n3. Three');
  await fire('onStreamDone', { result: `${REM}o\n3. Three`, intent: null, paste: false, continued: true, cut: false, continuable: true,
    conversationHistory: [{ role: 'user', content: 'x' }, { role: 'assistant', content: `${REM}o\n3. Three` }] });
  await sleep(900);
  const remAfter = await read();
  await page.screenshot({ path: path.join(OUT, '4-first-half-card.png') });
  check('a card the first half made is not drawn twice',
    remBefore.reminders === 1 && remAfter.reminders === 1 && remAfter.items === 3 && remAfter.text.includes('Two'),
    `${remBefore.reminders} → ${remAfter.reminders} reminder card(s), ${remAfter.items} item(s)`);

  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close();
  srv.close();
  console.log(`screenshots: ${OUT}`);
  process.exit(results.every(Boolean) ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
