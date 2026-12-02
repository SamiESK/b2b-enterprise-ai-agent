'use strict';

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
    try { fs.chmodSync(_file, 0o600); } catch { }
  } catch (e) {
    console.warn('[ai-apps] could not write bridge file:', e.message);
    try { fs.unlinkSync(tmp); } catch { }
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
    return { text: data && typeof data.text === 'string' ? data.text : formatResult(name, data) };
  } catch (e) {
    return { text: errorText(e), isError: true };
  }
}

function _handle(req, res) {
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
    console.log(`[ai-apps] ${name} → ${r.isError ? 'error' : 'ok'} (${Date.now() - t0}ms)`);
    _reply(res, 200, r);
  });
}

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

function refresh() { _writeFile(); }

function stop() {
  if (_file) {
    try {
      const cur = JSON.parse(fs.readFileSync(_file, 'utf8'));
      if (cur && cur.token === _token) fs.unlinkSync(_file);
    } catch { }
  }
  if (_server) { try { _server.close(); } catch { } }
  _server = null; _port = 0; _token = '';
}

function isRunning() { return !!_server; }
function bridgeFilePath(userDataDir) { return path.join(userDataDir, BRIDGE_FILENAME); }

module.exports = { start, stop, refresh, isRunning, runTool, normalizeCategories, bridgeFilePath, BRIDGE_FILENAME };
