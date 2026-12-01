#!/usr/bin/env node
'use strict';

/**
 * strip-draft-probe.js — a reply with a draft (ADR 0039) on the real strip
 * page: the message is its own card, the automatic paste sends the message
 * alone, and the card says what happened. No card has a Paste of its own.
 *
 *   npx vite build && node scripts/strip-draft-probe.js [outDir]
 *
 * 2026-11-04, from the user: "I want to copy that email. I don't want to copy
 * everything … including the AI's part about how about we update it", and
 * "it should have just pasted that email". The card is the one they put
 * together from the designs ("a combination of 2, 3 and 5"); its own "Paste
 * into Gmail" was taken out the same day, after it offered "Paste into
 * Claude": "remove that paste to claude button and logic. its gonna cause
 * issues". The real strip page (mini-strip.html, its CSS and the built bundle)
 * served from desktop/; Electron is a stand-in that records what the page
 * asks to copy and to paste, plays main's answer to a paste, and says Gmail
 * (then Claude) is the app behind the strip.
 *
 * Checks:
 *   1. While it streams, the email is already one card, with nothing to copy
 *      yet.
 *   2. Done: "To ReelHunter", the email and Copy; no Paste, and no app named
 *      though Gmail is behind; the conversation outside the card.
 *   3. The email is spaced as an email.
 *   4. No "[DRAFT]" marker is ever shown.
 *   5. The automatic paste at the end sends the email alone, marked as an
 *      answer.
 *   6. When main says it landed, the foot turns green: "Pasted into Gmail ·
 *      just now".
 *   7. The green foot's Copy copies the email alone; nothing else is there.
 *   8. Two versions: one card, a Formal / Friendly switch, no Paste, nothing
 *      pasted.
 *   9. Friendly, then Copy: the friendly one is copied, nothing pasted.
 *  10. With Claude behind the strip (the user's report), the card names no
 *      app and offers no Paste: Copy alone.
 *  11. A NEW email (its draft starts "Subject: …"; the user's own request,
 *      2026-11-04): the subject as a field, the message without it, Copy and
 *      "Send via Gmail" with its ▾, and no Paste.
 *  12. Send via Gmail opens Gmail's compose page with the subject and the
 *      message filled in and To left empty.
 *  13. The ▾ opens "Send via Gmail" and "Open in Mail" under it, inside the
 *      window, and the strip takes clicks there (it is click-through
 *      everywhere it does not count as the strip).
 *  14. Open in Mail starts a new message in the computer's mail app (mailto:),
 *      subject and message filled in, no address.
 *  15. The same email written without its [DRAFT] block (the model did that
 *      in the first live run) is still its card, while it streams and once
 *      done.
 * Prints one line per check; exits 1 if any failed. Screenshots go to outDir.
 */

/* global window, document, getComputedStyle */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-strip-draft-'));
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

const EMAIL = 'Hi ReelHunter,\n\nThis login was indeed authorized, and no further action is required.\n\nRegards,\nSami Eskirjeh';
const CHAT = 'Got it. I changed your rule so every email ends with "Regards, Sami Eskirjeh".';
const REPLY = `${CHAT}\n\n[DRAFT]\n${EMAIL}\n[/DRAFT]`;
const FORMAL = 'Hi Dana,\n\nThursday at 3 suits me well.\n\nRegards,\nSami Eskirjeh';
const FRIENDLY = 'Hey Dana,\n\nThursday at 3 works great!\n\nRegards,\nSami Eskirjeh';
const TWO = `Two ways to say it.\n\nFormal:\n\n[DRAFT]\n${FORMAL}\n[/DRAFT]\n\nFriendly:\n\n[DRAFT]\n${FRIENDLY}\n[/DRAFT]`;
const GMAIL_TAB = { id: 'mac:browser:Google Chrome', name: 'Google Chrome', displayName: 'Inbox (3) - sami@example.com - Gmail' };
const SUBJECT = 'Request to Switch to Monthly Payroll – January 2027';
const MAIL_BODY = 'Hi Irene,\n\nI would like to switch from a biweekly to a monthly payroll schedule starting in January 2027.\n\nCould you let me know if this is possible and whether you need anything from me to make the change?\n\nThank you,\nSami Eskirjeh';
const NEW_MAIL = `Here is the email to Irene.\n\n[DRAFT]\nSubject: ${SUBJECT}\n\n${MAIL_BODY}\n[/DRAFT]\n\nIt asks Irene to confirm the change is possible, since some payroll setups allow only one pay schedule.`;
// The same email as the model sometimes wrote it in the 2026-11-04 live run: the
// whole reply, Subject line first, with no [DRAFT] block.
const BARE_MAIL = `Subject: ${SUBJECT}\n\n${MAIL_BODY}`;

function initScript() {
  return `
(() => {
  const answers = ${JSON.stringify({ getViewMode: 'expanded', getSettings: { vadSilenceMs: 1800 }, getStripSettings: {}, getGlass: false, getConvActive: null })};
  window.__qm = {};
  window.__calls = { copy: [], paste: [], open: [], ignore: [] };
  const record = {
    copyToClipboard: (t) => { window.__calls.copy.push(t); },
    replaceSelection: (t, o) => { window.__calls.paste.push({ text: t, opts: o || null }); },
    openExternalUrl: async (u) => { window.__calls.open.push(u); },
    setIgnoreMouse: (v) => { window.__calls.ignore.push(v); },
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
  const thread = () => page.evaluate(() => {
    const t = document.getElementById('convThread');
    const last = [...t.querySelectorAll('.conv-exchange')].pop();
    const card = last ? last.querySelector('.qm-draft') : null;
    const q = (s) => (card && card.querySelector(s) ? card.querySelector(s).textContent.trim() : '');
    const body = card ? card.querySelector('.qm-draft-body:not([hidden])') : null;
    return {
      cards: last ? last.querySelectorAll('.qm-draft').length : 0,
      to: q('.qm-draft-to'),
      head: q('.qm-draft-head'),
      // No Paste on a card, anywhere (2026-11-04: "remove that paste to claude
      // button and logic").
      pasteBtns: card ? card.querySelectorAll('.qm-draft-paste').length : 0,
      readyBtns: card ? [...card.querySelectorAll('.qm-draft-ready button')].map((b) => b.textContent.trim()) : [],
      cardText: card ? card.innerText : '',
      tabs: card ? [...card.querySelectorAll('.qm-draft-tab')].map((b) => b.textContent + (b.classList.contains('on') ? '*' : '')) : [],
      note: q('.qm-draft-note'),
      pasted: card ? card.classList.contains('is-pasted') : false,
      status: q('.qm-draft-status-text'),
      when: q('.qm-draft-when'),
      footOpacity: card && card.querySelector('.qm-draft-foot') ? getComputedStyle(card.querySelector('.qm-draft-foot')).opacity : '',
      paragraphs: body ? [...body.querySelectorAll(':scope > p')].map((p) => p.innerHTML) : [],
      bodyText: body ? body.innerText.trim() : '',
      outside: last ? [...last.querySelectorAll('.conv-msg-ai, .conv-md')].map((n) => {
        const c = n.cloneNode(true); c.querySelectorAll('.qm-draft').forEach((d) => d.remove()); return c.innerText;
      }).join(' ') : '',
      shown: t.innerText,
    };
  });
  const showReply = () => page.evaluate(() => {
    const t = document.getElementById('convThread');
    const ai = [...t.querySelectorAll('.conv-msg-ai')].pop();
    if (ai) t.scrollTop += ai.getBoundingClientRect().top - t.getBoundingClientRect().top - 14;
  });
  const lastCard = () => page.locator('.conv-exchange').last().locator('.qm-draft');
  const calls = () => page.evaluate(() => ({ copy: window.__calls.copy.slice(), paste: window.__calls.paste.slice(), open: window.__calls.open.slice() }));
  const clearCalls = () => page.evaluate(() => { window.__calls.copy.length = 0; window.__calls.paste.length = 0; window.__calls.open.length = 0; });

  // Gmail is the app behind the strip.
  await fire('onAppContext', { apps: [GMAIL_TAB], currentFocusedExe: GMAIL_TAB.id });
  await sleep(250);

  // ── One email, streamed in pieces ──────────────────────────────────────────
  await fire('onUserMessage', { transcript: 'always sign off my emails with Regards and my full name, and fix this one' });
  await fire('onStreamIntent', { intent: 'reply', paste: true, transcript: 'x', conversationHistory: [] });
  let markerShown = false;
  for (const piece of REPLY.match(/[\s\S]{1,14}/g)) {
    await fire('onStreamChunk', { chunk: piece });
    await sleep(25);
    if (/\[\/?DRAFT\]?/.test((await thread()).shown)) markerShown = true;
  }
  let mid = null;
  for (let t = 0; t < 40; t++) { mid = await thread(); if (mid.cards) break; await sleep(50); }
  await sleep(1500);
  const conv = [{ role: 'user', content: 'x' }, { role: 'assistant', content: REPLY }];
  await fire('onStreamDone', { result: REPLY, intent: 'reply', paste: true, conversationHistory: conv });
  await sleep(1500);
  const done = await thread();
  if (/\[\/?DRAFT\]/.test(done.shown)) markerShown = true;
  await showReply();
  await sleep(150);
  await page.screenshot({ path: path.join(OUT, '1-ready.png') });

  check('while it streams, the email is already one card, with nothing to copy yet',
    mid && mid.cards === 1 && mid.footOpacity === '0', mid ? `${mid.cards} card, foot opacity ${mid.footOpacity}` : 'no reading');
  check('done: "To ReelHunter", the email and Copy; no Paste and no app named, though Gmail is behind; the conversation outside',
    done.cards === 1 && done.to === 'To ReelHunter' && JSON.stringify(done.readyBtns) === '["Copy"]' && done.pasteBtns === 0 && !/Gmail/.test(done.head)
      && done.bodyText.includes('This login was indeed authorized') && !done.bodyText.includes('changed your rule') && done.outside.includes('changed your rule'),
    `"${done.to}" / ${JSON.stringify(done.readyBtns)} / ${done.pasteBtns} Paste button(s)`);
  check('spaced as an email: three paragraphs, "Regards," over the name',
    JSON.stringify(done.paragraphs) === JSON.stringify(['Hi ReelHunter,', 'This login was indeed authorized, and no further action is required.', 'Regards,<br>Sami Eskirjeh']),
    JSON.stringify(done.paragraphs));
  check('no [DRAFT] marker is ever shown', !markerShown);

  let c = await calls();
  check('the paste at the end sends the email alone, marked as an answer',
    c.paste.length === 1 && c.paste[0].text === EMAIL && c.paste[0].opts && c.paste[0].opts.fromAnswer === true,
    c.paste.length ? `"${String(c.paste[0].text).slice(0, 24)}…" ${JSON.stringify(c.paste[0].opts)}` : 'nothing pasted');

  // Main: it landed.
  await fire('onPasteResult', { pasted: true });
  await sleep(200);
  const green = await thread();
  await page.screenshot({ path: path.join(OUT, '2-pasted.png') });
  check('when main says it landed, the foot turns green: "Pasted into Gmail · just now"',
    green.pasted && green.status === 'Pasted into Gmail' && green.when === '· just now',
    `pasted=${green.pasted} "${green.status}" "${green.when}"`);

  // ── Copy from the green foot ───────────────────────────────────────────────
  await clearCalls();
  await lastCard().locator('.qm-draft-done .qm-draft-copy').click();
  await sleep(100);
  c = await calls();
  const footBtns = await page.evaluate(() => [...[...document.querySelectorAll('.conv-exchange')].pop().querySelectorAll('.qm-draft-done button')].map((b) => b.getAttribute('aria-label')));
  check('the green foot\'s Copy copies the email alone; the foot has nothing else, and nothing pastes',
    c.copy.length === 1 && c.copy[0] === EMAIL && c.paste.length === 0 && JSON.stringify(footBtns) === '["Copy"]',
    `${c.copy.length} copy, ${c.paste.length} paste, foot ${JSON.stringify(footBtns)}`);
  await sleep(1700);

  // ── Two versions ───────────────────────────────────────────────────────────
  await clearCalls();
  await fire('onUserMessage', { transcript: 'reply to this, give me a formal one and a friendly one' });
  await fire('onStreamIntent', { intent: 'reply', paste: true, transcript: 'y', conversationHistory: [] });
  await fire('onStreamChunk', { chunk: TWO });
  await sleep(1200);
  const conv2 = [...conv, { role: 'user', content: 'y' }, { role: 'assistant', content: TWO }];
  await fire('onStreamDone', { result: TWO, intent: 'reply', paste: true, conversationHistory: conv2 });
  await sleep(1300);
  const two = await thread();
  c = await calls();
  await showReply();
  await sleep(150);
  await page.screenshot({ path: path.join(OUT, '3-versions.png') });
  check('two versions: one card, a Formal / Friendly switch, no Paste, nothing pasted',
    two.cards === 1 && JSON.stringify(two.tabs) === JSON.stringify(['Formal*', 'Friendly']) && two.note === '2 versions'
      && two.bodyText.startsWith('Hi Dana') && two.pasteBtns === 0 && c.paste.length === 0 && !/Formal:|Friendly:/.test(two.shown),
    `${two.cards} card, tabs ${JSON.stringify(two.tabs)}, "${two.note}", ${two.pasteBtns} Paste button(s), ${c.paste.length} paste(s)`);

  await lastCard().locator('.qm-draft-tab', { hasText: 'Friendly' }).click();
  await lastCard().locator('.qm-draft-ready .qm-draft-copy').click();
  await sleep(100);
  c = await calls();
  const picked = await thread();
  await page.screenshot({ path: path.join(OUT, '4-versions-friendly.png') });
  check('Friendly, then Copy: it copies the version showing, and nothing pastes',
    c.copy.length === 1 && c.copy[0] === FRIENDLY && c.paste.length === 0 && picked.bodyText.startsWith('Hey Dana')
      && JSON.stringify(picked.tabs) === JSON.stringify(['Formal', 'Friendly*']),
    `copied "${c.copy.length ? c.copy[0].slice(0, 18) : ''}…", ${c.paste.length} paste(s), tabs ${JSON.stringify(picked.tabs)}`);

  // ── Claude behind the strip (the user's report: "Paste into Claude") ───────
  await sleep(1700);
  await clearCalls();
  const CLAUDE_APP = { id: 'mac:Claude', name: 'Claude', displayName: 'Claude' };
  await fire('onAppContext', { apps: [CLAUDE_APP], currentFocusedExe: CLAUDE_APP.id });
  await sleep(250);
  const DANA = 'Hi Dana,\n\nThursday at 3 works for me.\n\nRegards,\nSami Eskirjeh';
  const DANA_REPLY = `Here it is.\n\n[DRAFT]\n${DANA}\n[/DRAFT]`;
  await fire('onUserMessage', { transcript: 'tell dana thursday at 3 works for me' });
  await fire('onStreamIntent', { intent: 'reply', paste: false, transcript: 'v', conversationHistory: [] });
  await fire('onStreamChunk', { chunk: DANA_REPLY });
  await sleep(1200);
  await fire('onStreamDone', { result: DANA_REPLY, intent: 'reply', paste: false, conversationHistory: [...conv2, { role: 'user', content: 'v' }, { role: 'assistant', content: DANA_REPLY }] });
  await sleep(1300);
  await showReply();
  await sleep(150);
  const cl = await thread();
  c = await calls();
  await page.screenshot({ path: path.join(OUT, '4b-claude-behind.png') });
  check('with Claude behind the strip, the card names no app and offers no Paste: Copy alone, and nothing pastes',
    cl.cards === 1 && cl.to === 'To Dana' && cl.pasteBtns === 0 && JSON.stringify(cl.readyBtns) === '["Copy"]' && !/Claude|Paste/.test(cl.cardText) && c.paste.length === 0,
    `${cl.pasteBtns} Paste button(s), ${JSON.stringify(cl.readyBtns)}, "Claude" on the card: ${/Claude/.test(cl.cardText)}`);

  // ── A new email: its subject, Send via Gmail, Open in Mail ─────────────────
  // A taller strip, so the whole card (subject to buttons) is on screen at once.
  await sleep(1700);
  await page.setViewportSize({ width: 420, height: 960 });
  await clearCalls();
  await fire('onUserMessage', { transcript: 'help me write an email to Irene Soto in HR that I would like to switch to a monthly payroll starting January 2027 instead of a biweekly schedule' });
  await fire('onStreamIntent', { intent: 'email', paste: false, transcript: 'z', conversationHistory: [] });
  for (const piece of NEW_MAIL.match(/[\s\S]{1,40}/g)) { await fire('onStreamChunk', { chunk: piece }); await sleep(15); }
  await sleep(1200);
  const conv3 = [...conv2, { role: 'user', content: 'z' }, { role: 'assistant', content: NEW_MAIL }];
  await fire('onStreamDone', { result: NEW_MAIL, intent: 'email', paste: false, conversationHistory: conv3 });
  await sleep(1300);
  // At the end of the thread, as a reply is read: no jump-to-latest arrow over the card.
  await page.evaluate(() => { const t = document.getElementById('convThread'); t.scrollTop = t.scrollHeight; });
  await sleep(400);
  const mail = await page.evaluate(() => {
    const card = [...document.querySelectorAll('.conv-exchange')].pop().querySelector('.qm-draft');
    const q = (s) => (card.querySelector(s) ? card.querySelector(s).textContent.trim() : null);
    return {
      email: card.classList.contains('is-email'),
      subjectK: q('.qm-draft-subject-k'), subject: q('.qm-draft-subject-v'),
      body: card.querySelector('.qm-draft-body:not([hidden])').innerText.trim(),
      copy: q('.qm-draft-ready .qm-draft-copy'), send: q('.qm-draft-gmail'), more: !!card.querySelector('.qm-draft-more'),
      paste: q('.qm-draft-paste'), to: q('.qm-draft-to'),
    };
  });
  await page.screenshot({ path: path.join(OUT, '5-new-email.png') });
  check('a new email: its subject as a field, the message without it, Copy and Send via Gmail ▾, no Paste though Gmail is behind',
    mail.email && mail.subjectK === 'Subject:' && mail.subject === SUBJECT && mail.body.startsWith('Hi Irene') && !/Subject:/.test(mail.body)
      && mail.copy === 'Copy' && mail.send === 'Send via Gmail' && mail.more && mail.paste === null && mail.to === 'To Irene',
    `"${mail.subject}" / "${mail.copy}" / "${mail.send}" / paste ${mail.paste === null ? 'none' : `"${mail.paste}"`}`);
  const pastedNew = (await calls()).paste.length;

  await lastCard().locator('.qm-draft-gmail').click();
  await sleep(100);
  c = await calls();
  const gm = c.open[0] ? new URL(c.open[0]) : null;
  check('Send via Gmail opens Gmail\'s compose page, subject and message filled in, To left empty',
    c.open.length === 1 && gm && gm.origin + gm.pathname === 'https://mail.google.com/mail/' && gm.searchParams.get('view') === 'cm'
      && gm.searchParams.get('su') === SUBJECT && gm.searchParams.get('body') === MAIL_BODY && !gm.searchParams.has('to') && pastedNew === 0,
    c.open[0] ? `${c.open[0].slice(0, 96)}…` : 'nothing opened');

  await sleep(1900);
  await clearCalls();
  await lastCard().locator('.qm-draft-more').click();
  await sleep(150);
  const menu = await page.evaluate(() => {
    const m = document.querySelector('.qm-draft-menu');
    if (!m) return null;
    const r = m.getBoundingClientRect();
    const more = [...document.querySelectorAll('.conv-exchange')].pop().querySelector('.qm-draft-more').getBoundingClientRect();
    return {
      items: [...m.querySelectorAll('.qm-draft-menu-item')].map((b) => b.textContent.trim()),
      inside: r.left >= 0 && r.right <= window.innerWidth && r.top >= 0 && r.bottom <= window.innerHeight,
      aligned: Math.abs(r.right - more.right) <= 1,
      x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 12),
    };
  });
  await page.screenshot({ path: path.join(OUT, '6-send-menu.png') });
  if (menu) { await page.mouse.move(menu.x, menu.y); await sleep(80); }
  const ignore = await page.evaluate(() => window.__calls.ignore.slice(-1)[0]);
  check('the ▾ opens Send via Gmail and Open in Mail under it, inside the window, and the strip takes clicks there',
    !!menu && JSON.stringify(menu.items) === JSON.stringify(['Send via Gmail', 'Open in Mail']) && menu.inside && menu.aligned && ignore === false,
    menu ? `${JSON.stringify(menu.items)}, inside=${menu.inside}, under the ▾=${menu.aligned}, click-through=${ignore}` : 'no menu');

  await page.locator('.qm-draft-menu-item', { hasText: 'Open in Mail' }).click();
  await sleep(100);
  c = await calls();
  const mt = c.open[0] || '';
  const mq = new URLSearchParams(mt.replace(/^mailto:\?/, ''));
  const menuGone = !(await page.$('.qm-draft-menu'));
  check('Open in Mail starts a new message in the computer\'s mail app, subject and message filled in, no address',
    c.open.length === 1 && mt.startsWith('mailto:?') && mq.get('subject') === SUBJECT && mq.get('body') === MAIL_BODY.replace(/\n/g, '\r\n') && menuGone,
    `${mt.slice(0, 80)}…`);

  // ── The same email written without its block ───────────────────────────────
  await sleep(1900);
  await clearCalls();
  await fire('onUserMessage', { transcript: 'write the payroll email to Irene again' });
  await fire('onStreamIntent', { intent: 'email', paste: false, transcript: 'w', conversationHistory: [] });
  const bareLook = () => page.evaluate(() => {
    const last = [...document.querySelectorAll('.conv-exchange')].pop();
    const card = last.querySelector('.qm-draft');
    const loose = last.cloneNode(true);
    loose.querySelectorAll('.qm-draft').forEach((d) => d.remove());
    return {
      cards: last.querySelectorAll('.qm-draft').length,
      artifact: !!last.querySelector('.conv-artifact-hdr'),
      subject: card && card.querySelector('.qm-draft-subject-v') ? card.querySelector('.qm-draft-subject-v').textContent.trim() : null,
      loose: /Subject:|Hi Irene/.test(loose.innerText),
    };
  });
  let bareMid = null;
  for (const piece of BARE_MAIL.match(/[\s\S]{1,40}/g)) {
    await fire('onStreamChunk', { chunk: piece });
    await sleep(15);
  }
  for (let t = 0; t < 40; t++) { bareMid = await bareLook(); if (bareMid.cards && bareMid.subject === SUBJECT) break; await sleep(50); }
  await sleep(1200);
  const conv4 = [...conv3, { role: 'user', content: 'w' }, { role: 'assistant', content: BARE_MAIL }];
  await fire('onStreamDone', { result: BARE_MAIL, intent: 'email', paste: false, conversationHistory: conv4 });
  await sleep(1300);
  await page.evaluate(() => { const t = document.getElementById('convThread'); t.scrollTop = t.scrollHeight; });
  await sleep(400);
  const bare = await bareLook();
  await page.screenshot({ path: path.join(OUT, '7-new-email-no-block.png') });
  if (bare.cards) { await lastCard().locator('.qm-draft-gmail').click(); await sleep(100); }
  c = await calls();
  const bg = c.open[0] ? new URL(c.open[0]) : null;
  check('written without its block, the email is still its card while it streams and once done: subject, Send via Gmail, no "Email" box, nothing loose',
    bareMid && bareMid.cards === 1 && !bareMid.loose && bare.cards === 1 && bare.subject === SUBJECT && !bare.artifact && !bare.loose
      && bg && bg.searchParams.get('su') === SUBJECT && bg.searchParams.get('body') === MAIL_BODY && c.paste.length === 0,
    `streaming ${bareMid ? bareMid.cards : '?'} card, done ${bare.cards} card "${bare.subject}", Email box ${bare.artifact}, loose ${bare.loose}`);

  if (errors.length) console.log(`(page errors: ${[...new Set(errors)].slice(0, 3).join(' | ')})`);
  console.log(`screenshots: ${OUT}`);
  await browser.close();
  srv.close();
  process.exit(results.every(Boolean) ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
