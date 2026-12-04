'use strict';


const DEFAULTS = Object.freeze({
  resultMaxChars: 200000,
  callTimeoutMs: 25000,
  maxParallel: 4,
  turnMaxChars: 400000,
});
const WAITING_PER_SLOT = 5;
const NULL_BODY = new Set([101, 204, 205, 304]);

const _int = (name, dflt, min, max) => {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= min ? Math.min(n, max) : dflt;
};
const resultMaxChars = () => _int('MCP_RESULT_MAX_CHARS', DEFAULTS.resultMaxChars, 1000, 5000000);
const callTimeoutMs = () => _int('MCP_CALL_TIMEOUT_MS', DEFAULTS.callTimeoutMs, 1000, 600000);
const maxParallel = () => _int('MCP_MAX_PARALLEL', DEFAULTS.maxParallel, 1, 64);
const turnMaxChars = () => _int('MCP_TURN_MAX_CHARS', DEFAULTS.turnMaxChars, 1000, 10000000);
const readMaxBytes = (maxChars) => Math.max(1, Math.floor(maxChars)) * 2 + 65536;

function sizeText(n) {
  if (n >= 1048576) return `${(n / 1048576).toFixed(n >= 10485760 ? 0 : 1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024).toLocaleString('en-US')} KB`;
  return `${n} bytes`;
}

function limitError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

const timeoutError = (ms) => limitError('timeout', `did not answer in time (gave up after ${Math.round(ms / 1000)} s)`);

function cutNote(source, r) {
  const kept = String(r && r.text || '').length;
  const size = r && r.totalBytes ? sizeText(r.totalBytes)
    : r && r.readBytes ? `more than ${sizeText(r.readBytes)}`
      : `${Number(r && r.chars || 0).toLocaleString('en-US')} characters`;
  return `${source} returned ${size}; only the first ${kept.toLocaleString('en-US')} characters were used. Ask for a narrower search.`;
}

async function readCapped(body, maxBytes) {
  const reader = body.getReader();
  const chunks = [];
  let read = 0;
  let over = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = maxBytes - read;
    if (value.byteLength > room) {
      if (room > 0) chunks.push(Buffer.from(value.buffer, value.byteOffset, room));
      read += Math.max(0, room);
      over = true;
      break;
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    read += value.byteLength;
  }
  if (over) reader.cancel().catch(() => {});
  else { try { reader.releaseLock(); } catch { } }
  return { buf: Buffer.concat(chunks, read), over };
}

function _jsonString(s, start) {
  let i = start;
  let end = -1;
  let safe = start;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 34) { end = i; break; }
    if (c === 92) {
      const step = s[i + 1] === 'u' ? 6 : 2;
      if (i + step > s.length) break;
      i += step;
    } else i++;
    safe = i;
  }
  const raw = s.slice(start, end >= 0 ? end : safe);
  try { return { text: JSON.parse(`"${raw}"`), end }; } catch { return { text: raw, end }; }
}

function salvageText(prefix) {
  const s = String(prefix || '').replace(/�+$/, '');
  const key = /"text"\s*:\s*"/g;
  const at = s.indexOf('"content"');
  key.lastIndex = at >= 0 ? at : 0;
  const texts = [];
  for (let m = key.exec(s); m; m = key.exec(s)) {
    const { text, end } = _jsonString(s, m.index + m[0].length);
    texts.push(text);
    if (end < 0) break;
    key.lastIndex = end + 1;
  }
  if (texts.length) return texts.join('\n');
  return s.replace(/^(?:(?:event|id|retry):[^\n]*\n)*data:\s?/, '');
}

function _toolCallId(init) {
  if (!init || String(init.method || '').toUpperCase() !== 'POST' || typeof init.body !== 'string') return null;
  try {
    const m = JSON.parse(init.body);
    return m && m.method === 'tools/call' && m.id !== undefined ? m.id : null;
  } catch { return null; }
}

function cappedFetch(base, { maxBytes, signal = null, seen = {} } = {}) {
  return async (input, init = {}) => {
    const sig = signal && init.signal ? AbortSignal.any([init.signal, signal]) : (signal || init.signal);
    const id = _toolCallId(init);
    const res = await base(input, sig ? { ...init, signal: sig } : init);
    if (id === null || !res.body || NULL_BODY.has(res.status)) return res;
    const { buf, over } = await readCapped(res.body, maxBytes);
    if (!over) return new Response(buf, { status: res.status, statusText: res.statusText, headers: res.headers });
    seen.cut = { readBytes: buf.length, totalBytes: Number(res.headers.get('content-length')) || 0 };
    const text = salvageText(buf.toString('utf8'));
    if (!res.ok) return new Response(text, { status: res.status, statusText: res.statusText, headers: { 'content-type': 'text/plain' } });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

const _slots = { busy: 0, waiting: [] };

function _release() {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    _slots.busy--;
    const next = _slots.waiting.shift();
    if (next) next.go();
  };
}

const _busy = () => limitError('busy', 'it was not asked: too many data source questions were running at once');

function acquire(signal = null) {
  const max = maxParallel();
  if (signal && signal.aborted) return Promise.reject(_busy());
  if (_slots.busy < max) { _slots.busy++; return Promise.resolve(_release()); }
  if (_slots.waiting.length >= max * WAITING_PER_SLOT) return Promise.reject(_busy());
  return new Promise((resolve, reject) => {
    const w = {};
    const onAbort = () => {
      const i = _slots.waiting.indexOf(w);
      if (i >= 0) _slots.waiting.splice(i, 1);
      reject(_busy());
    };
    w.go = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
      _slots.busy++;
      resolve(_release());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    _slots.waiting.push(w);
  });
}

const inFlight = () => ({ busy: _slots.busy, waiting: _slots.waiting.length });

module.exports = {
  DEFAULTS, resultMaxChars, callTimeoutMs, maxParallel, turnMaxChars, readMaxBytes,
  sizeText, limitError, timeoutError, cutNote, readCapped, salvageText, cappedFetch, acquire, inFlight,
};
