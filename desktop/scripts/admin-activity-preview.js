#!/usr/bin/env node
'use strict';

/**
 * admin-activity-preview.js — a company app's main window, opened at Admin ›
 * Activity, in a browser, with sample data (scripts/fixtures/activity-sample.js:
 * a made-up company, "Acme"). To look at and click through the page without a
 * server, an account or a company build. Nothing leaves this computer.
 *
 *   cd desktop
 *   npm run preview:activity                       (builds the page, then serves it)
 *   node scripts/admin-activity-preview.js --port 5200
 *
 * then open the address it prints. The page is the real HTML, CSS and
 * scripts, with brand-preload.js as a company's app runs it. Only the
 * Electron side is a stand-in, and it asks this script, which answers from
 * the sample the way the server would (server/companyActivity.js): the range
 * changes the numbers, the log's filters filter, a new request arrives every
 * 15 seconds (so "Live · today" moves), and Export CSV downloads the sample
 * with the server's columns. Ctrl+C stops it.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { sampleActivity, BRAND, ME } = require('./fixtures/activity-sample');

const ROOT = path.join(__dirname, '..');
const BUILT = path.join(ROOT, 'dist-renderer', 'overlay', 'index.js');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'application/javascript', '.mjs': 'application/javascript', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.json': 'application/json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.map': 'application/json' };

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const PORT = Number(arg('--port') || 5199);
const LIVE_MS = 15000;
const STARTED = Date.now();

if (!fs.existsSync(BUILT)) {
  console.error('The page is not built yet. In desktop/, run:  npm run build:renderer');
  process.exit(1);
}

/* ── What the server would answer ───────────────────────────────────────── */

// A request every 15 seconds since this script started (the newest 50 are kept).
function live(s, now) {
  const n = Math.floor((now - STARTED) / LIVE_MS);
  const who = [
    { userId: s.ids.priya, name: 'Priya Nair', email: 'priya@acme.com', feature: 'command', featureLabel: 'Commands', model: 'anthropic/claude-sonnet-5.5', modelLabel: 'Claude Sonnet 5.5', platform: 'windows' },
    { userId: s.ids.mike, name: 'Mike Chen', email: 'mike@acme.com', feature: 'quickdot', featureLabel: 'Note transforms', model: 'anthropic/claude-haiku-5.5', modelLabel: 'Claude Haiku 5.5', platform: 'windows' },
    { userId: s.ids.john, name: 'John Park', email: 'john@acme.com', feature: 'chat', featureLabel: 'Chat', model: 'anthropic/claude-sonnet-5.5', modelLabel: 'Claude Sonnet 5.5', platform: 'mac' },
  ];
  const rows = [];
  for (let i = n; i >= Math.max(1, n - 49); i--) {
    rows.push({
      id: `0f1e2d3c-4b5a-4968-8776-${String(i).padStart(12, '0')}`, at: new Date(STARTED + i * LIVE_MS).toISOString(), ...who[i % who.length],
      provider: 'anthropic', paidBy: 'company', inputTokens: 900 + (i % 9) * 310, outputTokens: 120 + (i % 7) * 45, companyUsd: 0.004 + (i % 5) * 0.003,
      durationMs: 1200 + (i % 4) * 400, firstMs: 400 + (i % 3) * 150, status: 'ok', errorCode: null, errorText: null, appVersion: '1.0.15', sources: [],
    });
  }
  return { n, rows };
}

function overview(s, q, now) {
  const o = s.overview(q.range || 'month');
  const { n } = live(s, now);
  const bump = (list) => list.map((x, i) => (i === list.length - 1 ? { ...x, requests: x.requests + n } : x));
  return { ...o, requests: { ...o.requests, count: o.requests.count + n }, perDay: bump(o.perDay || []), perHour: bump(o.perHour || []) };
}

// The log's filters, as server/companyActivity.js applies them.
function requestRows(s, q, now) {
  let rows = live(s, now).rows.concat(s.requests.requests);
  if (q.status === 'error') rows = rows.filter((r) => r.status === 'error');
  if (q.status === 'problems') rows = rows.filter((r) => r.status === 'warn' || r.status === 'error');
  if (q.feature) rows = rows.filter((r) => r.feature === q.feature);
  if (q.model) rows = rows.filter((r) => r.model === q.model);
  if (q.userId) rows = rows.filter((r) => r.userId === q.userId);
  if (q.q) {
    const t = String(q.q).toLowerCase();
    rows = rows.filter((r) => /^[0-9a-f-]{6,36}$/.test(t) ? r.id.startsWith(t) : `${r.name} ${r.email}`.toLowerCase().includes(t));
  }
  return rows;
}

// The CSV, with the columns of server/companyActivity.js requestsCsv / peopleCsv.
const PROVIDER_LABEL = { anthropic: 'Anthropic', openai: 'OpenAI', openrouter: 'OpenRouter' };
const PLATFORM_LABEL = { mac: 'Mac', windows: 'Windows', linux: 'Linux' };
const RESULT_LABEL = { ok: 'OK', warn: 'Warning', error: 'Error', stopped: 'Stopped' };
const APP_STATUS_LABEL = { up_to_date: 'Up to date', behind: 'Behind', update_ready: 'Update ready', cant_update: "Can't update", unknown: '' };
function csvCell(v) {
  if (v == null) return '';
  let t = String(v);
  if (/^[=+\-@\t\r]/.test(t)) t = `'${t}`;
  return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}
const csv = (rows) => '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

function exportCsv(s, q, now) {
  if (q.kind === 'people') {
    const p = s.people;
    return csv([['Person', 'Email', 'Role', 'Joined', 'Last active', 'Requests', 'Spend on your keys (USD)', 'Errors', 'Median response (ms)', 'App version', 'Platform', 'App status'],
      ...p.people.map((r) => [r.name, r.email, r.role === 'admin' ? 'Admin' : 'Member', r.joinedAt, r.lastSeenAt, r.requests, r.companyUsd.toFixed(2), r.errors, r.medianMs,
        r.app.version, PLATFORM_LABEL[r.app.platform] || r.app.platform, APP_STATUS_LABEL[r.app.status] || '']),
      ...(p.invites || []).map((i) => [null, i.email, i.role === 'admin' ? 'Admin' : 'Member', null, null, 0, '0.00', 0, null, null, null, 'Invited, not signed in yet'])]);
  }
  return csv([['Time (UTC)', 'Person', 'Email', 'Feature', 'Model', 'Key', 'Tokens in', 'Tokens out', 'Spend on your keys (USD)', 'Took (ms)', 'First words (ms)', 'Result', 'Error', 'App version', 'Platform', 'Data sources', 'Request id'],
    ...requestRows(s, q, now).map((r) => [
      r.at, r.name, r.email, r.featureLabel, r.modelLabel || 'No model call', r.paidBy === 'company' ? (PROVIDER_LABEL[r.provider] || 'Your key') : 'Included',
      r.inputTokens, r.outputTokens, Number(r.companyUsd).toFixed(6), r.durationMs, r.firstMs, RESULT_LABEL[r.status] || r.status,
      r.errorCode ? `${r.errorCode}${r.errorText ? `: ${r.errorText}` : ''}` : '', r.appVersion, PLATFORM_LABEL[r.platform] || r.platform,
      (r.sources || []).map((x) => `${x.name} › ${x.tool} (${x.ms} ms, ${x.ok ? 'OK' : 'failed'})`).join('; '), r.id,
    ])]);
}

/* ── The stand-in for Electron's main process, loaded first in the page ──── */

// A file of its own, not an inline script: the page's Content-Security-Policy
// allows scripts from 'self' only.
function standIn() {
  const preload = fs.readFileSync(path.join(ROOT, 'brand-preload.js'), 'utf8');
  return `(() => {
  const brand = ${JSON.stringify(BRAND)};
  const me = ${JSON.stringify(ME)};
  const fakeElectron = {
    ipcRenderer: { sendSync: () => brand, on: () => {}, invoke: async () => null, send: () => {} },
    contextBridge: { exposeInMainWorld: (k, v) => { window[k] = v; } },
  };
  (function (require) {
${preload}
  })((m) => (m === 'electron' ? fakeElectron : null));

  const url = (what, q) => {
    const u = new URL('/__preview/' + what, location.origin);
    for (const [k, v] of Object.entries(q || {})) if (v != null && v !== '') u.searchParams.set(k, String(v));
    return u;
  };
  const ask = async (what, q) => (await fetch(url(what, q), { cache: 'no-store' })).json();
  const answers = {
    entMe: async () => me,
    getAuthUser: async () => ({ email: me.email, name: 'Dana Ruiz' }),
    companyPolicyGet: async () => ({ active: true, screenContext: { on: false, locked: false }, magicDot: { on: false, locked: false }, runningApps: { on: true, locked: false } }),
    listIntegrations: async () => [],
    listMcpServers: async () => [],
    entActivity: (q) => ask('activity', q),
    entActivityPeople: (q) => ask('people', q),
    entActivityRequests: (q) => ask('requests', q),
    entActivityChanges: (q) => ask('changes', q),
    entActivityExport: async (q) => {
      const d = new Date();
      const name = 'activity-' + q.kind + '-' + q.range + '-' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + '.csv';
      const a = document.createElement('a');
      a.href = url('export', { ...q, name });
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return { ok: true, name };
    },
  };
  const api = new Proxy({}, { get: (_t, n) => {
    if (typeof n !== 'string') return undefined;
    if (n === 'platform') return /Mac/.test(navigator.platform) ? 'darwin' : 'win32';
    if (n.startsWith('on')) return () => () => {};
    return answers[n] || (async () => undefined);
  } });
  window.electronAPI = api; window.floatAPI = api; window.stripAPI = api;

  // Open at Admin › Activity once the Admin group shows.
  document.addEventListener('DOMContentLoaded', () => {
    const until = Date.now() + 10000;
    (function go() {
      const b = document.getElementById('navAdminActivity');
      if (b && !b.hidden) return b.click();
      if (Date.now() < until) setTimeout(go, 100);
    })();
  });
})();
`;
}

/* ── The server ─────────────────────────────────────────────────────────── */

const ANSWERS = { activity: overview, people: (s) => s.people, requests: (s, q, now) => ({ ok: true, next: null, requests: requestRows(s, q, now) }), changes: (s) => s.changes };

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(u.pathname);
  if (p === '/' || p === '/index.html') { res.writeHead(302, { Location: '/overlay.html' }); return res.end(); }

  if (p === '/__preview/stand-in.js') {
    res.writeHead(200, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-store' });
    return res.end(standIn());
  }
  if (p.startsWith('/__preview/')) {
    const what = p.slice('/__preview/'.length);
    const q = Object.fromEntries(u.searchParams);
    const now = Date.now();
    const s = sampleActivity(new Date(now));
    if (what === 'export') {
      const name = String(q.name || 'activity.csv').replace(/[^\w.-]+/g, '_');
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
      return res.end(exportCsv(s, q, now));
    }
    if (!ANSWERS[what]) { res.writeHead(404); return res.end(); }
    // About as long as the real API takes, so the loading states show.
    return setTimeout(() => {
      res.writeHead(200, { 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(ANSWERS[what](s, q, now)));
    }, 200);
  }

  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  if (p === '/overlay.html') {
    // The stand-in first, and a dark ground for the desktop the app's glass
    // shows through (the page itself is see-through; over a browser's white
    // it reads washed out).
    const html = fs.readFileSync(file, 'utf8').replace(/<head>/i, '<head>\n  <script src="/__preview/stand-in.js"></script>\n  <style>html:root { background: #202125 !important; }</style>');
    res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-store' });
    return res.end(html);
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});

server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is taken. Use another:  node scripts/admin-activity-preview.js --port ${PORT + 1}` : e.message);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('');
  console.log('  Admin › Activity with sample data (a made-up company, "Acme"):');
  console.log('');
  console.log(`    http://localhost:${PORT}/`);
  console.log('');
  console.log('  Any browser; Chrome or Edge is closest to the app. Nothing leaves this computer.');
  console.log('  Changed the page? Run  npm run build:renderer  in another terminal and reload.');
  console.log('  Ctrl+C stops it.');
  console.log('');
});
