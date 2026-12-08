'use strict';


const http = require('http');
const https = require('https');

const RUN_TIMEOUT_MS = 75_000;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const MAX_IN_FLIGHT = 2;
const MAX_WAITING = 10;
const WAIT_MS = 60_000;
const STDOUT_MAX = 20_000;
const STDERR_MAX = 8_000;
const MAX_CHARTS = 4;
const CHART_MAX_BYTES = 2 * 1024 * 1024;
const MAX_TABLES = 5;
const TABLE_MAX = 50_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const MESSAGES = {
  not_configured: 'The calculation service is not set up on this server.',
  busy: 'The calculation service is busy. Try again in a minute.',
  timeout: 'The calculation service did not answer in time.',
  too_large: 'The calculation sent back more than QuickMind accepts.',
  unreachable: 'The calculation service could not be reached.',
  bad_response: 'The calculation service sent back something unreadable.',
  rejected: 'The calculation service refused the job.',
  cancelled: 'The calculation was stopped.',
};

class SandboxError extends Error {
  constructor(code, detail, { neverSent = false, cancelled = false } = {}) {
    super(detail ? `${MESSAGES[code]} (${detail})` : MESSAGES[code]);
    this.name = 'SandboxError';
    this.code = code;
    this.neverSent = neverSent;
    this.cancelled = cancelled;
  }
}

function sandboxTarget(env = process.env) {
  const raw = String((env && env.SANDBOX_URL) || '').trim();
  if (!raw) return null;
  const unix = /^unix:(?:\/\/)?(\/[^\0]+)$/.exec(raw);
  if (unix) return { socketPath: unix[1] };
  try {
    const u = new URL(raw);
    return /^https?:$/.test(u.protocol) ? { origin: u.origin } : null;
  } catch { return null; }
}

const configured = (env) => !!sandboxTarget(env);

class Limiter {
  constructor(max = MAX_IN_FLIGHT, waitingMax = MAX_WAITING) {
    this.max = max;
    this.waitingMax = waitingMax;
    this.running = 0;
    this.queue = [];
  }

  async run(fn, waitMs = WAIT_MS) {
    if (this.running >= this.max) {
      if (this.queue.length >= this.waitingMax) throw new SandboxError('busy', null, { neverSent: true });
      await new Promise((resolve, reject) => {
        const entry = { resolve, timer: null };
        entry.timer = setTimeout(() => {
          const i = this.queue.indexOf(entry);
          if (i >= 0) this.queue.splice(i, 1);
          reject(new SandboxError('busy', null, { neverSent: true }));
        }, waitMs);
        this.queue.push(entry);
      });
    } else {
      this.running++;
    }
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) { clearTimeout(next.timer); next.resolve(); } else this.running--;
    }
  }
}

const shared = new Limiter();

function post(target, path, body, { timeoutMs, maxBytes = MAX_RESPONSE_BYTES, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    let opts;
    let lib = http;
    if (target.socketPath) opts = { socketPath: target.socketPath, path };
    else {
      const u = new URL(path, target.origin);
      opts = { protocol: u.protocol, hostname: u.hostname, port: u.port, path: u.pathname };
      if (u.protocol === 'https:') lib = https;
    }
    opts.method = 'POST';
    opts.headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    let done = false;
    let req = null;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(v);
    };
    let connected = false;
    let answered = false;
    const fail = (code) => { finish(reject, new SandboxError(code, null, { neverSent: code === 'unreachable' && !connected, cancelled: (code === 'timeout' || code === 'cancelled') && !answered })); if (req) req.destroy(); };
    const onAbort = () => fail('cancelled');
    const timer = setTimeout(() => fail('timeout'), Math.max(1, timeoutMs));
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req = lib.request(opts, (res) => {
      answered = true;
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxBytes) return fail('too_large');
      const parts = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) return fail('too_large');
        parts.push(c);
      });
      res.on('end', () => finish(resolve, { status: res.statusCode, buffer: Buffer.concat(parts) }));
      res.on('error', () => fail('unreachable'));
    });
    req.on('socket', (sock) => {
      if (!sock.connecting) connected = true;
      else sock.once('connect', () => { connected = true; });
    });
    req.on('error', () => fail('unreachable'));
    req.end(body);
  });
}

const _str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const _safeName = (n, ext) => {
  const base = String(n || '').split(/[\\/]/).pop().replace(/[^\p{L}\p{N}._ -]+/gu, '_').replace(/^[^\p{L}\p{N}]+/u, '').slice(0, 80);
  if (!base) return `result${ext}`;
  return base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`;
};

function cleanResult(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SandboxError('bad_response');
  const charts = [];
  let dropped = 0;
  for (const c of Array.isArray(raw.charts) ? raw.charts : []) {
    if (charts.length >= MAX_CHARTS || !c || typeof c.base64 !== 'string') { dropped++; continue; }
    const buffer = Buffer.from(c.base64, 'base64');
    if (!buffer.length || buffer.length > CHART_MAX_BYTES || !buffer.subarray(0, 8).equals(PNG_MAGIC)) { dropped++; continue; }
    charts.push({ name: _safeName(c.name, '.png'), buffer });
  }
  const tables = (Array.isArray(raw.tables) ? raw.tables : []).slice(0, MAX_TABLES)
    .filter((t) => t && typeof t.csv === 'string')
    .map((t) => ({ name: _safeName(t.name, '.csv'), csv: t.csv.slice(0, TABLE_MAX), truncated: !!t.truncated || t.csv.length > TABLE_MAX }));
  return {
    ok: raw.ok === true,
    exitCode: Number.isInteger(raw.exit_code) ? raw.exit_code : null,
    timedOut: raw.timed_out === true,
    stopped: typeof raw.stopped === 'string' ? raw.stopped.slice(0, 40) : null,
    durationMs: Number.isFinite(raw.duration_ms) ? raw.duration_ms : null,
    stdout: _str(raw.stdout, STDOUT_MAX),
    stdoutTruncated: raw.stdout_truncated === true || (typeof raw.stdout === 'string' && raw.stdout.length > STDOUT_MAX),
    stderr: _str(raw.stderr, STDERR_MAX),
    charts,
    tables,
    chartsDropped: dropped + ((raw.dropped && Number(raw.dropped.charts)) || 0),
  };
}

function _jobFiles(files) {
  return (Array.isArray(files) ? files : []).map((f) => (Buffer.isBuffer(f.data)
    ? { name: f.name, base64: f.data.toString('base64') }
    : { name: f.name, text: String(f.text == null ? '' : f.text) }));
}

async function runPython({ code, files = [] } = {}, { env = process.env, timeoutMs = RUN_TIMEOUT_MS, waitMs = WAIT_MS, deadlineAt = Infinity, limiter = shared, maxBytes = MAX_RESPONSE_BYTES, signal = null } = {}) {
  const target = sandboxTarget(env);
  if (!target) throw new SandboxError('not_configured', null, { neverSent: true });
  const body = JSON.stringify({ code: String(code || ''), files: _jobFiles(files) });
  return limiter.run(async () => {
    const left = Math.min(timeoutMs, deadlineAt - Date.now());
    if (left <= 0) throw new SandboxError('timeout', null, { neverSent: true });
    if (signal && signal.aborted) throw new SandboxError('cancelled', null, { neverSent: true });
    const res = await post(target, '/run', body, { timeoutMs: left, maxBytes, signal });
    if (res.status === 503) throw new SandboxError('busy', null, { neverSent: true });
    if (res.status === 400 || res.status === 413) {
      let why = '';
      try { why = String(JSON.parse(res.buffer.toString('utf8')).error || '').slice(0, 120); } catch { }
      throw new SandboxError('rejected', why, { neverSent: true });
    }
    if (res.status < 200 || res.status > 299) throw new SandboxError('unreachable', `status ${res.status}`);
    let raw;
    try { raw = JSON.parse(res.buffer.toString('utf8')); } catch { throw new SandboxError('bad_response'); }
    return cleanResult(raw);
  }, Math.max(0, Math.min(waitMs, deadlineAt - Date.now())));
}

module.exports = {
  runPython, configured, sandboxTarget, cleanResult, post, Limiter, SandboxError, MESSAGES, shared,
  LIMITS: { RUN_TIMEOUT_MS, MAX_RESPONSE_BYTES, MAX_IN_FLIGHT, MAX_WAITING, WAIT_MS, STDOUT_MAX, STDERR_MAX, MAX_CHARTS, CHART_MAX_BYTES, MAX_TABLES, TABLE_MAX },
};
