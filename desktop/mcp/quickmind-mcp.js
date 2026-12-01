'use strict';
/**
 * QuickMind's MCP server for other AI apps (ADR 0014) — the process Claude
 * Desktop / Cursor launch. It holds no data and no credentials of its own:
 * every tool call is forwarded to the RUNNING QuickMind app over a loopback
 * bridge (desktop/lib/aiAppsBridge.js), which answers through the user's
 * signed-in session. No QuickMind running → a tool result that says so.
 *
 * Launched as `<QuickMind binary> <this file>` with ELECTRON_RUN_AS_NODE=1, so
 * it runs on the Node inside our own bundle and needs nothing installed.
 *
 * STDOUT IS THE PROTOCOL. Anything else written there corrupts the stream the
 * client is parsing — diagnostics go to stderr only.
 */

const fs = require('fs');
const http = require('http');
const readline = require('readline');
const core = require('./server-core');

const BRIDGE_FILE = process.env.QM_BRIDGE_FILE || '';
const CALL_TIMEOUT_MS = 30000;

const log = (...a) => { try { process.stderr.write('[quickmind-mcp] ' + a.join(' ') + '\n'); } catch { /* ignore */ } };

/** Is the process that wrote the bridge file still alive? A crash or a force
 *  quit leaves the file behind, and its port can since belong to anything. */
function _alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;   // older file: cannot tell, try it
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Re-read every time: QuickMind picks a fresh port and token each launch. */
function readBridge() {
  if (!BRIDGE_FILE) return null;
  try {
    const b = JSON.parse(fs.readFileSync(BRIDGE_FILE, 'utf8'));
    if (!b || !Number.isInteger(b.port) || typeof b.token !== 'string') return null;
    if (!_alive(b.pid)) { log(`bridge file is stale (pid ${b.pid} is gone)`); return null; }
    return b;
  } catch { return null; }
}

const NOT_RUNNING = 'QuickMind isn’t running. Open QuickMind on this computer, then try again.';

function callTool(name, args) {
  const b = readBridge();
  if (!b) return Promise.resolve({ text: NOT_RUNNING, isError: true });
  const body = JSON.stringify({ name, arguments: args });
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port: b.port, path: '/tool', method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Authorization: `Bearer ${b.token}`,
      },
      timeout: CALL_TIMEOUT_MS,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(data); } catch { /* reported below */ }
        if (j && typeof j === 'object' && typeof j.text === 'string') {
          resolve({ text: j.text, isError: !!j.isError || res.statusCode >= 400 });
          return;
        }
        // Not our bridge's shape. Say exactly what came back — "unreadable"
        // alone was undiagnosable from inside the other app.
        const peek = String(data || '').replace(/\s+/g, ' ').slice(0, 120);
        log(`bad bridge reply: HTTP ${res.statusCode} ${peek}`);
        resolve({ text: `QuickMind\u2019s local connection answered with something unexpected (HTTP ${res.statusCode}: ${peek || 'empty'}). Quit and reopen QuickMind, then try again.`, isError: true });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ text: 'QuickMind took too long to answer. Try again.', isError: true }); });
    // ECONNREFUSED: the file outlived the app (a crash) — same answer as no file.
    req.on('error', (e) => { log(`bridge unreachable: ${e && e.code}`); resolve({ text: NOT_RUNNING, isError: true }); });
    req.end(body);
  });
}

function enabledCategories() {
  const b = readBridge();
  return b && Array.isArray(b.categories) ? b.categories : null;
}

/** QuickMind's app icon, shipped beside this file, as data: URIs — the client
 *  has no other way to reach a file inside our bundle. Missing files are fine:
 *  the server simply has no icon. */
const ICONS = [64, 128].map((px) => {
  try {
    const b64 = fs.readFileSync(require('path').join(__dirname, `icon-${px}.png`)).toString('base64');
    return { src: `data:image/png;base64,${b64}`, mimeType: 'image/png', sizes: [`${px}x${px}`] };
  } catch { return null; }
}).filter(Boolean);

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
  core.handleMessage(msg, { enabledCategories, callTool, icons: ICONS })
    .then((r) => { if (r) send(r); })
    .catch((e) => log('handler failed:', e && e.message));
});
rl.on('close', () => process.exit(0));
log(`started (bridge ${BRIDGE_FILE ? 'configured' : 'NOT configured'})`);
