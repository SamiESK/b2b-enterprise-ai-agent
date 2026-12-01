#!/usr/bin/env node
'use strict';

/**
 * strip-stall-probe.js — the strip's stall timer on the real strip page
 * (2026-11-09: "do 1": count the server's keep-alive, keep what was written).
 *
 *   npm run build:renderer && node scripts/strip-stall-probe.js [outDir]
 *
 * The real strip page (mini-strip.html, its CSS and the built bundle) served
 * from desktop/, with Playwright's clock in place of the page's own, so minutes
 * of silence take milliseconds. Electron is a stand-in that records what the
 * page pastes and when it gives up on a stream (stripAPI.cancelStream), and
 * plays main's side: the stream's chunks, status lines, done, and the server's
 * keep-alive (onStreamAlive, every 15 s while the server works).
 *
 * Checks:
 *   1. Text, then three minutes of only keep-alives (a long file's next parts):
 *      still streaming, no error, nothing cancelled; the rest then arrives and
 *      the answer finishes whole.
 *   2. A status line, then two minutes of only keep-alives before the first
 *      word (a model thinking, a slow lookup): still waiting, then answers.
 *   3. Text, then real silence (no keep-alive) for 45 s: the written text
 *      stays, a card under it says it stopped before the end (no Continue),
 *      the stream is cancelled once, and an answer meant to be pasted is not.
 *   4. Real silence before any text: the bubble says QuickMind stopped
 *      responding.
 *   5. A keep-alive after the answer finished arms nothing.
 * Prints one line per check; exits 1 if any failed. Screenshots go to outDir.
 */

/* global window, document */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-strip-stall-'));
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

function initScript() {
  return `
(() => {
  const answers = ${JSON.stringify({ getViewMode: 'expanded', getSettings: { vadSilenceMs: 1800 }, getStripSettings: {}, getGlass: false, getConvActive: null })};
  window.__qm = {};
  window.__calls = { paste: [], cancel: 0 };
  const record = {
    replaceSelection: (t, o) => { window.__calls.paste.push({ text: t, opts: o || null }); },
    cancelStream: () => { window.__calls.cancel += 1; },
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

const PART_ONE = 'Here are the MODHS facilities, from Compass.\n\n1. Central Clinic, 12 Main St\n2. Southern Health Post, 4 Ridge Rd\n';
const PART_TWO = '3. Western Hospital, 88 Lake Ave\n4. Eastern Dispensary, 3 Hill St\n';

async function main() {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 420, height: 680 }, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.clock.install();
  await page.addInitScript(initScript());
  await page.goto(`${base}/mini-strip.html`);
  await page.clock.runFor(1500);
  await sleep(300);

  const results = [];
  const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
  const fire = (name, arg) => page.evaluate(([n, a]) => window.__qm[n] && window.__qm[n](a), [name, arg]);
  const run = async (ms) => { await page.clock.runFor(ms); await sleep(20); };
  const read = () => page.evaluate(() => {
    const t = document.getElementById('convThread');
    const ex = [...t.querySelectorAll('.conv-exchange')];
    const last = ex[ex.length - 1];
    const ai = last ? [...last.querySelectorAll('.conv-msg-ai')] : [];
    const bubble = ai[ai.length - 1];
    const card = bubble ? bubble.querySelector('.qm-cut-notice') : null;
    return {
      exchanges: ex.length,
      streaming: !!(bubble && bubble.classList.contains('streaming')),
      error: !!(bubble && bubble.classList.contains('error')),
      text: bubble ? bubble.innerText : '',
      card: card ? card.innerText : '',
      cont: card ? card.querySelectorAll('.qm-cut-continue').length : 0,
    };
  });
  const calls = () => page.evaluate(() => ({ paste: window.__calls.paste.slice(), cancel: window.__calls.cancel }));
  const clearCalls = () => page.evaluate(() => { window.__calls.paste.length = 0; window.__calls.cancel = 0; });
  const stream = async (text) => { for (const piece of text.match(/[\s\S]{1,16}/g)) { await fire('onStreamChunk', { chunk: piece }); await run(30); } };
  const start = async (ask, { paste = false } = {}) => {
    await fire('onUserMessage', { transcript: ask });
    await fire('onStreamIntent', { intent: 'general', paste, transcript: ask, conversationHistory: [] });
    await run(50);
  };
  // Keep-alives every 15 s for `ms`, as the server sends them while it works.
  const keepAlive = async (ms) => { for (let t = 0; t < ms; t += 15000) { await run(15000); await fire('onStreamAlive', {}); } };
  const finish = async (ask, text) => {
    await fire('onStreamDone', { result: text, intent: 'general', conversationHistory: [{ role: 'user', content: ask }, { role: 'assistant', content: text }] });
    await run(2000);
  };

  // ── 1. A long file's next parts: text, then only keep-alives ───────────────
  await start('list every MODHS facility as a markdown file');
  await stream(PART_ONE);
  await keepAlive(180000);
  const held = await read();
  let c = await calls();
  await page.screenshot({ path: path.join(OUT, '1-held.png') });
  check('three minutes of only keep-alives after text: still streaming, no error, nothing cancelled',
    held.streaming && !held.error && c.cancel === 0 && held.text.includes('Southern Health Post') && !/stopped|timed out/i.test(held.text),
    `streaming=${held.streaming}, error=${held.error}, ${c.cancel} cancel(s), text "${held.text.replace(/\s+/g, ' ').slice(-60)}"`);
  await stream(PART_TWO);
  await finish('list every MODHS facility as a markdown file', PART_ONE + PART_TWO);
  const whole = await read();
  check('then the rest arrives and the answer finishes whole, with no card',
    !whole.streaming && !whole.error && whole.text.includes('Central Clinic') && whole.text.includes('Eastern Dispensary') && !whole.card,
    `card "${whole.card}"`);

  // ── 2. Before the first word: a status line, then only keep-alives ─────────
  await clearCalls();
  await start('summarize the whole Compass export');
  await fire('onStatus', { phase: 'thinking', label: 'Thinking…' });
  await keepAlive(120000);
  const waiting = await read();
  c = await calls();
  check('two minutes of only keep-alives before the first word: still waiting, nothing cancelled',
    !waiting.error && c.cancel === 0 && !/stopped|timed out/i.test(waiting.text),
    `error=${waiting.error}, ${c.cancel} cancel(s), text "${waiting.text.replace(/\s+/g, ' ').slice(0, 60)}"`);
  await stream('The export lists 183 facilities across five clusters.');
  await finish('summarize the whole Compass export', 'The export lists 183 facilities across five clusters.');
  const answered = await read();
  check('then it answers', !answered.error && answered.text.includes('183 facilities'), `text "${answered.text.replace(/\s+/g, ' ').slice(0, 60)}"`);

  // ── 3. Real silence after text ──────────────────────────────────────────────
  await clearCalls();
  await start('write the reply to Dana', { paste: true });
  await stream(PART_ONE);
  await run(46000);
  const stopped = await read();
  c = await calls();
  await page.screenshot({ path: path.join(OUT, '3-stopped.png') });
  check('45 s of real silence after text: the written text stays, with a card saying it stopped before the end',
    !stopped.streaming && stopped.text.includes('Central Clinic') && stopped.text.includes('Southern Health Post')
      && /Stopped before the end/.test(stopped.card) && /stopped responding/.test(stopped.card) && stopped.cont === 0,
    `text "${stopped.text.replace(/\s+/g, ' ').slice(0, 50)}…", card "${stopped.card.replace(/\s+/g, ' ')}", ${stopped.cont} Continue`);
  check('the stream is cancelled once, and the half answer is not pasted',
    c.cancel === 1 && c.paste.length === 0, `${c.cancel} cancel(s), ${c.paste.length} paste(s)`);

  // ── 4. Real silence before any text ─────────────────────────────────────────
  await clearCalls();
  await start('what is on my calendar');
  await fire('onStatus', { phase: 'thinking', label: 'Thinking…' });
  await run(46000);
  const empty = await read();
  c = await calls();
  check('45 s of real silence before any text: the bubble says QuickMind stopped responding',
    empty.error && /QuickMind stopped responding/.test(empty.text) && c.cancel === 1,
    `error=${empty.error}, text "${empty.text.replace(/\s+/g, ' ')}", ${c.cancel} cancel(s)`);

  // ── 5. A keep-alive after the answer finished ───────────────────────────────
  await clearCalls();
  await start('one more');
  await stream('Done.');
  await finish('one more', 'Done.');
  await fire('onStreamAlive', {});
  await run(60000);
  const after = await read();
  c = await calls();
  check('a keep-alive after the answer finished arms nothing',
    !after.error && after.text.includes('Done.') && !after.card && c.cancel === 0,
    `error=${after.error}, card "${after.card}", ${c.cancel} cancel(s)`);

  if (errors.length) console.log(`page errors: ${errors.slice(0, 3).join(' | ')}`);
  console.log(`screenshots: ${OUT}`);
  await browser.close();
  srv.close();
  process.exit(results.every(Boolean) ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
