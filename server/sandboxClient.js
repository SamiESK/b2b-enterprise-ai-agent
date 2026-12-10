'use strict';


const http = require('http');
const https = require('https');
const { contentCheck, csvSafe } = require('./fileChecks');

const RUN_TIMEOUT_MS = 75_000;
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const MAX_IN_FLIGHT = 2;
const MAX_WAITING = 10;
const COMPANY_IN_FLIGHT = 1;
const WAIT_MS = 60_000;
const STDOUT_MAX = 20_000;
const STDERR_MAX = 8_000;
const MAX_CHARTS = 4;
const CHART_MAX_BYTES = 2 * 1024 * 1024;
const MAX_TABLES = 5;
const TABLE_MAX = 50_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_OUT_FILES = 5;
const OUT_FILE_MAX_BYTES = 5_000_000;
const OUT_TOTAL_MAX_BYTES = 8_000_000;
const REFUSED_MAX = 20;
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const FILE_TYPES = Object.freeze({
  png: { ext: '.png', mime: 'image/png', magic: [...PNG_MAGIC] },
  jpeg: { ext: '.jpg', mime: 'image/jpeg', magic: [0xff, 0xd8, 0xff] },
  svg: { ext: '.svg', mime: 'image/svg+xml', text: true },
  pdf: { ext: '.pdf', mime: 'application/pdf', magic: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  docx: { ext: '.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', magic: ZIP_MAGIC },
  xlsx: { ext: '.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', magic: ZIP_MAGIC },
  pptx: { ext: '.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', magic: ZIP_MAGIC },
  csv: { ext: '.csv', mime: 'text/csv', text: true },
  txt: { ext: '.txt', mime: 'text/plain', text: true },
});
const REFUSAL_REASONS = Object.freeze({
  not_a_file: 'it is a folder or a link, not a file',
  empty: 'it is empty',
  too_large: 'it is larger than the size limit for one file',
  too_many: 'the program made more files than the limit for one run',
  job_too_large: 'the files of this run together are larger than the limit',
  type: 'its content is not one of the allowed types (PNG, JPEG, SVG, PDF, Word, Excel, PowerPoint, CSV, plain text)',
  macro: 'it carries macros, and macro files are not allowed',
  svg_active: 'the SVG has a script or points outside the file',
  pdf_active: 'the PDF has a link, an action or an attached file. Links are not allowed in made PDF files: write the address as plain text',
  office_external: 'the Office file reaches outside itself (a web link, a remote template, an outside file or data source)',
  office_active: 'the Office file carries an embedded object, an ActiveX control, or a field or formula that starts another program',
  csv_formula: 'a cell starts with =, +, - or @, would run as a formula in a spreadsheet, and could not be turned into plain text',
  unchecked: 'it is packed or locked in a way QuickMind cannot check, such as an encrypted PDF, or a PDF with compressed object streams or without a plain cross-reference table at its end',
  unreadable: 'QuickMind could not read it',
});
const INPUT_REASONS = Object.freeze({
  empty: 'it is empty',
  too_large: 'it is larger than the size limit for one input file',
  too_many: 'more files were attached than one run takes',
  job_too_large: 'the attached files together are larger than the limit for one run',
  type: 'its content is not one of the types a program can be given (PNG, JPEG, GIF, WebP, PDF, Word, Excel, PowerPoint, CSV, TSV, JSON, plain text)',
  macro: 'it carries macros, and macro files are not allowed',
  name: 'its name cannot be used for a file',
  unreadable: 'QuickMind could not read it',
});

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

function _setting(env, name, fallback, max) {
  const n = Number.parseInt(String((env && env[name]) || ''), 10);
  return Math.max(1, Math.min(max, Number.isFinite(n) && n > 0 ? n : fallback));
}

const companyRuns = (env = process.env, max = MAX_IN_FLIGHT) => _setting(env, 'SANDBOX_COMPANY_RUNS', COMPANY_IN_FLIGHT, max);
const companyWaiting = (env = process.env, waitingMax = MAX_WAITING) => _setting(env, 'SANDBOX_COMPANY_WAITING', Math.ceil(waitingMax / 2), waitingMax);

class Limiter {
  constructor(max = MAX_IN_FLIGHT, waitingMax = MAX_WAITING, perCompany = companyRuns(process.env, max), perCompanyWaiting = companyWaiting(process.env, waitingMax)) {
    this.max = max;
    this.waitingMax = waitingMax;
    this.perCompany = Math.max(1, Math.min(max, perCompany));
    this.perCompanyWaiting = Math.max(1, Math.min(waitingMax, perCompanyWaiting));
    this.running = 0;
    this.queue = [];
    this.byCompany = new Map();
  }

  _under(company) {
    return company == null || (this.byCompany.get(company) || 0) < this.perCompany;
  }

  _othersWait(company) {
    return this.queue.some((e) => e.company !== company);
  }

  fits(company = null) {
    return this.running < this.max && (this._under(company) || !this._othersWait(company));
  }

  _take(company) {
    this.running++;
    if (company != null) this.byCompany.set(company, (this.byCompany.get(company) || 0) + 1);
  }

  _give(company) {
    this.running--;
    if (company == null) return;
    const left = (this.byCompany.get(company) || 0) - 1;
    if (left > 0) this.byCompany.set(company, left); else this.byCompany.delete(company);
  }

  _pick() {
    const under = this.queue.findIndex((e) => this._under(e.company));
    if (under >= 0) return under;
    const first = this.queue[0];
    return first && this.queue.every((e) => e.company === first.company) ? 0 : -1;
  }

  _next() {
    while (this.running < this.max && this.queue.length) {
      const i = this._pick();
      if (i < 0) return;
      const [entry] = this.queue.splice(i, 1);
      clearTimeout(entry.timer);
      this._take(entry.company);
      entry.resolve();
    }
  }

  async run(fn, waitMs = WAIT_MS, company = null) {
    const key = company == null || company === '' ? null : String(company);
    if (this.fits(key)) this._take(key);
    else {
      if (this.queue.length >= this.waitingMax) throw new SandboxError('busy', null, { neverSent: true });
      if (key != null && this.queue.filter((e) => e.company === key).length >= this.perCompanyWaiting) throw new SandboxError('busy', null, { neverSent: true });
      await new Promise((resolve, reject) => {
        const entry = { resolve, timer: null, company: key };
        entry.timer = setTimeout(() => {
          const i = this.queue.indexOf(entry);
          if (i >= 0) this.queue.splice(i, 1);
          reject(new SandboxError('busy', null, { neverSent: true }));
          this._next();
        }, waitMs);
        this.queue.push(entry);
      });
    }
    try {
      return await fn();
    } finally {
      this._give(key);
      this._next();
    }
  }
}

const shared = new Limiter();

function post(target, path, body, opts) {
  return request(target, 'POST', path, body, opts);
}

function request(target, method, path, body, { timeoutMs, maxBytes = MAX_RESPONSE_BYTES, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    let opts;
    let lib = http;
    if (target.socketPath) opts = { socketPath: target.socketPath, path };
    else {
      const u = new URL(path, target.origin);
      opts = { protocol: u.protocol, hostname: u.hostname, port: u.port, path: u.pathname };
      if (u.protocol === 'https:') lib = https;
    }
    opts.method = method;
    opts.headers = method === 'POST' ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {};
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
    if (method === 'POST') req.end(body); else req.end();
  });
}

const _hasMagic = (buffer, magic) => magic.every((b, i) => buffer[i] === b);

function _isText(buffer) {
  if (buffer.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(buffer); return true; } catch { return false; }
}

const _shownName = (n) => String(n == null ? '' : n).split(/[\\/]/).pop().replace(/[^\p{L}\p{N}._ -]+/gu, '_').slice(0, 80) || 'file';

function cleanFiles(raw) {
  const files = [];
  const refused = [];
  let total = 0;
  const refuse = (name, reason) => refused.push({ name: _shownName(name), reason: REFUSAL_REASONS[reason] ? reason : 'unreadable' });
  for (const f of Array.isArray(raw.files) ? raw.files : []) {
    const name = f && f.name;
    const type = f && typeof f.type === 'string' && Object.prototype.hasOwnProperty.call(FILE_TYPES, f.type) ? FILE_TYPES[f.type] : null;
    if (!f || typeof f.base64 !== 'string') { refuse(name, 'unreadable'); continue; }
    if (!type) { refuse(name, 'type'); continue; }
    if (files.length >= MAX_OUT_FILES) { refuse(name, 'too_many'); continue; }
    const given = Buffer.from(f.base64, 'base64');
    if (!given.length) { refuse(name, 'empty'); continue; }
    if (given.length > OUT_FILE_MAX_BYTES) { refuse(name, 'too_large'); continue; }
    if (type.magic ? !_hasMagic(given, type.magic) : !_isText(given)) { refuse(name, 'type'); continue; }
    const buffer = f.type === 'csv' ? csvSafe(given) : given;
    if (!buffer) { refuse(name, 'csv_formula'); continue; }
    if (buffer.length > OUT_FILE_MAX_BYTES) { refuse(name, 'too_large'); continue; }
    const unsafe = contentCheck(f.type, buffer);
    if (unsafe) { refuse(name, unsafe); continue; }
    if (total + buffer.length > OUT_TOTAL_MAX_BYTES) { refuse(name, 'job_too_large'); continue; }
    total += buffer.length;
    files.push({ name: _safeName(String(name || '').replace(/\.[A-Za-z0-9]{1,5}$/, ''), type.ext), type: f.type, mime: type.mime, buffer });
  }
  for (const r of Array.isArray(raw.refused) ? raw.refused : []) {
    if (r && typeof r === 'object') refuse(r.name, typeof r.reason === 'string' ? r.reason : 'unreadable');
  }
  const more = Math.max(0, refused.length - REFUSED_MAX) + (Number.isInteger(raw.refused_more) && raw.refused_more > 0 ? raw.refused_more : 0);
  return { files, refused: refused.slice(0, REFUSED_MAX), refusedMore: more };
}

function cleanInputs(raw) {
  const inputs = [];
  for (const f of raw.inputs) {
    if (f && typeof f.name === 'string' && typeof f.type === 'string') inputs.push({ name: _shownName(f.name), type: f.type.slice(0, 20), bytes: Number.isFinite(f.bytes) ? f.bytes : 0 });
  }
  const refused = [];
  for (const r of Array.isArray(raw.inputs_refused) ? raw.inputs_refused : []) {
    if (r && typeof r === 'object') refused.push({ name: _shownName(r.name), reason: INPUT_REASONS[r.reason] ? r.reason : 'unreadable' });
  }
  const more = Math.max(0, refused.length - REFUSED_MAX) + (Number.isInteger(raw.inputs_refused_more) && raw.inputs_refused_more > 0 ? raw.inputs_refused_more : 0);
  return { inputs, inputsRefused: refused.slice(0, REFUSED_MAX), inputsRefusedMore: more };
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
    ...(Array.isArray(raw.files) ? cleanFiles(raw) : {}),
    ...(Array.isArray(raw.inputs) ? cleanInputs(raw) : {}),
  };
}

function _jobFiles(files) {
  return (Array.isArray(files) ? files : []).map((f) => (Buffer.isBuffer(f.data)
    ? { name: f.name, base64: f.data.toString('base64') }
    : { name: f.name, text: String(f.text == null ? '' : f.text) }));
}

async function runPython({ code, files = [], outputFiles = false, inputFiles = false } = {}, { env = process.env, timeoutMs = RUN_TIMEOUT_MS, waitMs = WAIT_MS, deadlineAt = Infinity, limiter = shared, maxBytes = MAX_RESPONSE_BYTES, signal = null, companyId = null } = {}) {
  const target = sandboxTarget(env);
  if (!target) throw new SandboxError('not_configured', null, { neverSent: true });
  const body = JSON.stringify({ code: String(code || ''), files: _jobFiles(files), ...(outputFiles === true ? { output_files: true } : {}), ...(inputFiles === true ? { input_files: true } : {}) });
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
  }, Math.max(0, Math.min(waitMs, deadlineAt - Date.now())), companyId);
}

const CAPS_TTL_MS = 60_000;
const CAPS_TIMEOUT_MS = 3000;
const CAPS_MAX_BYTES = 64 * 1024;
let _caps = null;

async function capabilities({ env = process.env, now = Date.now() } = {}) {
  const target = sandboxTarget(env);
  if (!target) return [];
  const key = JSON.stringify(target);
  if (_caps && _caps.key === key && now - _caps.at < CAPS_TTL_MS) return _caps.list;
  let list = [];
  try {
    const res = await request(target, 'GET', '/health', '', { timeoutMs: CAPS_TIMEOUT_MS, maxBytes: CAPS_MAX_BYTES });
    const raw = JSON.parse(res.buffer.toString('utf8'));
    list = Array.isArray(raw && raw.capabilities) ? raw.capabilities.filter((c) => typeof c === 'string' && c.length <= 40).slice(0, 20) : [];
  } catch { list = []; }
  _caps = { key, at: now, list };
  return list;
}

const takesInputFiles = async (opts) => (await capabilities(opts)).includes('input_files');
const _resetCapabilities = () => { _caps = null; };

module.exports = {
  capabilities, takesInputFiles, _resetCapabilities,
  runPython, configured, sandboxTarget, cleanResult, cleanFiles, cleanInputs, post, Limiter, companyRuns, companyWaiting, SandboxError, MESSAGES, FILE_TYPES, REFUSAL_REASONS, INPUT_REASONS, shared,
  LIMITS: { RUN_TIMEOUT_MS, MAX_RESPONSE_BYTES, MAX_IN_FLIGHT, MAX_WAITING, COMPANY_IN_FLIGHT, WAIT_MS, STDOUT_MAX, STDERR_MAX, MAX_CHARTS, CHART_MAX_BYTES, MAX_TABLES, TABLE_MAX, MAX_OUT_FILES, OUT_FILE_MAX_BYTES, OUT_TOTAL_MAX_BYTES, REFUSED_MAX },
};
