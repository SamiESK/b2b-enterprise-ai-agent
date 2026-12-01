'use strict';
/**
 * aiAppsBridge — the running app's side of QuickMind in other AI apps (ADR 0014).
 *
 * The MCP process Claude launches (mcp/quickmind-mcp.js) has no session and no
 * data. It POSTs each tool call here, on loopback; this answers through the
 * user's signed-in API session (server/routes/aiApps.js), after checking the
 * user still has that category switched on.
 *
 * ── HOW THE TWO FIND EACH OTHER ─────────────────────────────────────────────
 * A file in userData — `ai-apps-bridge.json`, { port, token, categories } —
 * written 0600 on start and removed on stop. Its path is baked into the MCP
 * entry we write into Claude's config, so there is nothing to discover. Port
 * and token are fresh every launch; the MCP process re-reads the file per call.
 *
 * ── WHO MAY CALL ────────────────────────────────────────────────────────────
 *   · 127.0.0.1 only — never a routable interface.
 *   · A bearer token, compared in constant time. Only something that can read
 *     this user's userData has it — which could equally read the app's own
 *     session, so the token adds no new reach, it only keeps everyone else out.
 *   · No browser: a request with an `Origin` is refused, and the Host must be
 *     our own loopback address (DNS rebinding). No CORS headers are ever sent,
 *     so a web page cannot even complete a preflight.
 *   · POST /tool only, a small body, and only the tools in mcp/server-core.js.
 */

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { categoryOf, toolPath, formatResult, errorText } = require('./aiAppsTools');
const { CATEGORIES } = require('../mcp/server-core');

const BRIDGE_FILENAME = 'ai-apps-bridge.json';
const MAX_BODY = 16 * 1024;

let _server = null;
let _port = 0;
let _token = '';
let _file = '';
let _getCategories = () => CATEGORIES.slice();
let _apiGet = null;

/** Only the known categories, in their canonical order. Unset → all on. */
function normalizeCategories(v) {
  if (!Array.isArray(v)) return CATEGORIES.slice();
  const on = new Set(v);
  return CATEGORIES.filter((c) => on.has(c));
}

function _writeFile() {
  if (!_file || !_server) return;
  const data = JSON.stringify({ version: 1, port: _port, token: _token, pid: process.pid, categories: _getCategories() });
  const tmp = `${_file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, _file);
    try { fs.chmodSync(_file, 0o600); } catch { /* Windows: ACLs, not modes */ }
  } catch (e) {
    console.warn('[ai-apps] could not write bridge file:', e.message);
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function _tokenOk(header) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(String(header || ''));
  if (!m || !_token) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(_token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function _reply(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

/**
 * Run one tool call. Exported for tests: the checks are the part that matters.
 * @returns {Promise<{text: string, isError?: boolean}>}
 */
async function runTool(name, args, { categories, apiGet }) {
  const cat = categoryOf(name);
  if (!cat) return { text: `Unknown tool: ${name}`, isError: true };
  if (!categories.includes(cat)) {
    const label = { memory: 'Memory', meetings: 'Meeting notes', notes: 'Notes', commands: 'Commands' }[cat];
    return { text: `The user has turned off sharing ${label} with AI apps in QuickMind → Settings → Connect.`, isError: true };
  }
  const p = toolPath(name, args || {});
  if (!p) return { text: `Unknown tool: ${name}`, isError: true };
  try {
    const data = await apiGet(p);
    // The server sends the finished words (server/aiAppsFormat.js), so both
    // Claude Desktop and the hosted connector read identical text; formatting
    // here is only for a server older than that field.
    return { text: data && typeof data.text === 'string' ? data.text : formatResult(name, data) };
  } catch (e) {
    return { text: errorText(e), isError: true };
  }
}

function _handle(req, res) {
  // Browsers always send Origin on a cross-origin POST; the MCP process never does.
  if (req.headers.origin) return _reply(res, 403, { text: 'Forbidden', isError: true });
  const host = String(req.headers.host || '');
  if (host !== `127.0.0.1:${_port}` && host !== `localhost:${_port}`) return _reply(res, 403, { text: 'Forbidden', isError: true });
  if (req.method !== 'POST' || req.url !== '/tool') return _reply(res, 404, { text: 'Not found', isError: true });
  if (!_tokenOk(req.headers.authorization)) return _reply(res, 401, { text: 'Unauthorized', isError: true });

  let size = 0;
  const chunks = [];
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) { _reply(res, 413, { text: 'Request too large', isError: true }); req.destroy(); return; }
    chunks.push(c);
  });
  req.on('end', async () => {
    if (res.writableEnded) return;
    let msg;
    try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return _reply(res, 400, { text: 'Bad request', isError: true }); }
    const name = msg && typeof msg.name === 'string' ? msg.name : '';
    const args = msg && msg.arguments && typeof msg.arguments === 'object' ? msg.arguments : {};
    const t0 = Date.now();
    const r = await runTool(name, args, { categories: _getCategories(), apiGet: _apiGet });
    // The tool name and outcome only — never the query or the answer, which
    // are the user's content and do not belong in quickmind.log.
    console.log(`[ai-apps] ${name} → ${r.isError ? 'error' : 'ok'} (${Date.now() - t0}ms)`);
    _reply(res, 200, r);
  });
}

/**
 * Start listening (idempotent) and publish the bridge file.
 * @param {object} o
 * @param {string} o.userDataDir
 * @param {() => string[]} o.getCategories  the user's current switches
 * @param {(path: string) => Promise<object>} o.apiGet
 */
function start({ userDataDir, getCategories, apiGet }) {
  if (typeof getCategories === 'function') _getCategories = () => normalizeCategories(getCategories());
  if (typeof apiGet === 'function') _apiGet = apiGet;
  _file = path.join(userDataDir, BRIDGE_FILENAME);
  if (_server) { _writeFile(); return Promise.resolve(_port); }
  _token = crypto.randomBytes(32).toString('hex');
  return new Promise((resolve, reject) => {
    const srv = http.createServer(_handle);
    srv.on('error', (e) => { console.warn('[ai-apps] bridge failed:', e.message); reject(e); });
    srv.listen(0, '127.0.0.1', () => {
      _server = srv;
      _port = srv.address().port;
      _writeFile();
      console.log(`[ai-apps] bridge listening on 127.0.0.1:${_port}`);
      resolve(_port);
    });
  });
}

/** The switches changed — republish them so the next tools/list reflects it. */
function refresh() { _writeFile(); }

function stop() {
  // Only OUR file. A dev run and the installed app share this folder on macOS
  // (userData `quickmind` vs `QuickMind`, and the disk ignores case), so the
  // other one may have written it since — deleting it would cut Claude off
  // from the copy that is still running.
  if (_file) {
    try {
      const cur = JSON.parse(fs.readFileSync(_file, 'utf8'));
      if (cur && cur.token === _token) fs.unlinkSync(_file);
    } catch { /* already gone, or not ours */ }
  }
  if (_server) { try { _server.close(); } catch { /* ignore */ } }
  _server = null; _port = 0; _token = '';
}

function isRunning() { return !!_server; }
function bridgeFilePath(userDataDir) { return path.join(userDataDir, BRIDGE_FILENAME); }

module.exports = { start, stop, refresh, isRunning, runTool, normalizeCategories, bridgeFilePath, BRIDGE_FILENAME };
