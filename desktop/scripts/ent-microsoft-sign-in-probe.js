#!/usr/bin/env node
'use strict';

/**
 * ent-microsoft-sign-in-probe.js — "Continue with Microsoft" on a company's
 * real sign-in screen (ADR 0043, addendum 2026-11-08).
 *
 *   node scripts/ent-microsoft-sign-in-probe.js [outDir]
 *
 * The real onboarding.html, its CSS and scripts, served from desktop/, with
 * brand-preload.js running as main registers it for a test company ("Acme").
 * Only the main process is a stand-in, and it records what the page asks.
 * Checks: the button shows only when the server says it can, under the code's
 * way in; it hands the typed email to the sign-in; a success moves on; a
 * refusal is said under the field and the button comes back; nothing says
 * QuickMind. Screenshots go to outDir. Exits 1 if any check failed.
 */

/* global window, document, getComputedStyle, goToStep */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const OUT = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'qm-ms-signin-'));
const PRELOAD = fs.readFileSync(path.join(ROOT, 'brand-preload.js'), 'utf8');
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };
const COMPANY_ID = '2b6f1c3e-8a4d-4f1e-9c2b-7d5e6f8a9b0c';
const BRAND = { enterprise: true, companyId: COMPANY_ID, name: 'Acme', dotName: 'MagicDot', logoDataUrl: null, needsActivation: false };

function serve() {
  const srv = http.createServer((req, res) => {
    const p = path.join(ROOT, decodeURIComponent(req.url.split('?')[0]));
    if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
    fs.createReadStream(p).pipe(res);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

function initScript(answers) {
  return `
(() => {
  const brand = ${JSON.stringify(BRAND)};
  const fakeElectron = {
    ipcRenderer: { sendSync: () => brand, on: () => {}, invoke: async () => null, send: () => {} },
    contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } },
  };
  const require = (m) => (m === 'electron' ? fakeElectron : null);
  (function (require) { ${PRELOAD} })(require);
  const answers = ${JSON.stringify(answers)};
  window.__calls = [];
  const api = new Proxy({}, { get: (_t, n) => {
    if (typeof n !== 'string') return undefined;
    if (n === 'platform') return 'darwin';
    if (Object.prototype.hasOwnProperty.call(answers, n)) return async (...a) => { window.__calls.push([n, ...a]); await new Promise((r) => setTimeout(r, 150)); return answers[n]; };
    if (n.startsWith('on')) return () => {};
    return async () => undefined;
  } });
  window.electronAPI = api; window.floatAPI = api; window.stripAPI = api;
})();`;
}

async function leaks(page) {
  return page.evaluate(() => {
    const out = [];
    const RE = /quick\s?(mind|dot)/i;
    const shown = (el) => { for (let e = el; e && e.nodeType === 1; e = e.parentElement) { const s = getComputedStyle(e); if (s.display === 'none' || s.visibility === 'hidden' || e.hidden) return false; } return true; };
    const w = document.createTreeWalker(document.body, 4);
    for (let t = w.nextNode(); t; t = w.nextNode()) if (RE.test(t.nodeValue) && t.parentElement && shown(t.parentElement) && !t.parentElement.closest('script,style')) out.push(t.nodeValue.trim().slice(0, 80));
    return out;
  });
}

async function main() {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}`;
  const browser = await chromium.launch();
  let failed = 0;
  const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
  const COMMON = { getAuthUser: null, getOnboardingStatus: { onboarded: false }, getSettings: { shortcut: 'Alt+Z', dictationShortcut: 'Alt+Space' }, checkPermissions: { mic: 'granted', screen: 'granted', accessibility: true } };
  const open = async (answers) => {
    const page = await browser.newPage({ viewport: { width: 1320, height: 920 }, deviceScaleFactor: 1 });
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    await page.addInitScript(initScript({ ...COMMON, ...answers }));
    await page.goto(`${base}/onboarding.html`);
    await page.waitForFunction(() => typeof goToStep === 'function' && document.querySelector('.auth'), null, { timeout: 8000 });
    await page.waitForTimeout(500);
    return { page, errs };
  };
  const msButton = (page) => page.$('xpath=//button[contains(., "Continue with Microsoft")]');

  {
    const { page, errs } = await open({ entSignInOptions: { microsoft: false } });
    check('no Microsoft button when the server cannot sign in with it', !(await msButton(page)));
    check('…and no "or" line either', !(await page.$('.auth__or')));
    check('no page errors (off)', !errs.length, errs.join(' | '));
    await page.close();
  }

  {
    const { page, errs } = await open({
      entSignInOptions: { microsoft: true },
      entSignInMicrosoft: { success: true, user: { email: 'jordan@acme.com', name: 'Jordan' }, role: 'member', firstTime: true },
    });
    const b = await msButton(page);
    check('the Microsoft button shows when the server says so', !!b);
    const order = await page.evaluate(() => {
      const inner = document.querySelector('.auth__form-inner') || document.body;
      const txt = inner.innerText;
      return { code: txt.indexOf('Continue\n') >= 0 ? txt.indexOf('Continue\n') : txt.indexOf('Continue'), or: txt.indexOf('\nor\n'), ms: txt.indexOf('Continue with Microsoft') };
    });
    check('under the code’s way in, after an "or"', order.or > order.code && order.ms > order.or, JSON.stringify(order));
    const box = b && await b.boundingBox();
    const field = await (await page.$('#entEmail')).boundingBox();
    check('as wide as the email field', !!box && Math.abs(box.width - field.width) <= 2, box ? `${box.width} vs ${field.width}` : 'no box');
    const l = await leaks(page);
    check('nothing says QuickMind', !l.length, l.join(' | '));
    await page.screenshot({ path: path.join(OUT, '1-sign-in-with-microsoft.png') });
    await page.fill('#entEmail', ' jordan@acme.com ');
    await b.click();
    await page.waitForTimeout(60);
    check('the button says it is opening Microsoft and waits', /Opening Microsoft/.test(await b.innerText()) && await b.isDisabled());
    await page.waitForTimeout(700);
    const calls = await page.evaluate(() => window.__calls);
    check('the typed email goes to the sign-in, trimmed', calls.some((c) => c[0] === 'entSignInMicrosoft' && c[1] === 'jordan@acme.com'), JSON.stringify(calls.filter((c) => c[0] === 'entSignInMicrosoft')));
    const left = await page.evaluate(() => !document.querySelector('#entEmail'));
    check('a success moves on from the sign-in screen', left);
    check('no page errors (success)', !errs.length, errs.join(' | '));
    await page.screenshot({ path: path.join(OUT, '2-after-sign-in.png') });
    await page.close();
  }

  {
    const msg = 'mallory@acme.com isn’t invited. Use the email your invitation went to, or ask your admin to invite mallory@acme.com.';
    const { page, errs } = await open({ entSignInOptions: { microsoft: true }, entSignInMicrosoft: { success: false, error: msg, code: 'not_invited' } });
    const b = await msButton(page);
    await b.click();
    await page.waitForTimeout(600);
    const err = await page.evaluate(() => (document.querySelector('.ob-err') || {}).textContent || '');
    check('a refusal is said under the field', err === msg, err);
    check('…and the button comes back', (await b.innerText()).includes('Continue with Microsoft') && !(await b.isDisabled()));
    check('…on the same screen', !!(await page.$('#entEmail')));
    check('no page errors (refused)', !errs.length, errs.join(' | '));
    await page.screenshot({ path: path.join(OUT, '3-refused.png') });
    await page.close();
  }

  {
    const { page } = await open({ entSignInOptions: { microsoft: true }, entSignInMicrosoft: { success: false, cancelled: true } });
    const b = await msButton(page);
    await b.click();
    await page.waitForTimeout(600);
    const err = await page.evaluate(() => (document.querySelector('.ob-err') || {}).textContent || '');
    check('a sign-in given up for a newer one says nothing', err === '', err);
    await page.close();
  }

  await browser.close();
  srv.close();
  console.log(`\n${failed ? `${failed} check(s) failed` : 'All checks passed'} · screenshots in ${OUT}`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
