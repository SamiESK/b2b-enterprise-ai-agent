'use strict';

const { judge, inspectFile } = require('./checks');
const { attachmentsOf, SWITCHES } = require('./set');

const COMMAND_PATH = '/api/ai/command';
const SWITCHES_PATH = '/api/enterprise/me';
const CHANGE_EVENTS = Object.freeze(['note_created', 'note_updated', 'note_deleted', 'reminder_created', 'task_created', 'task_updated', 'task_stopped', 'rule_created', 'rule_updated', 'rule_deleted', 'dictionary_added']);
const MAX_FILE_BYTES = 30 * 1024 * 1024;

class HarnessError extends Error {}

function sseReader(onEvent) {
  let rest = '';
  const take = (block) => {
    const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data) return;
    try { onEvent(JSON.parse(data)); } catch { return; }
  };
  return {
    push(text) {
      rest += String(text).replace(/\r\n/g, '\n');
      let at;
      while ((at = rest.indexOf('\n\n')) >= 0) {
        take(rest.slice(0, at));
        rest = rest.slice(at + 2);
      }
    },
    end() {
      if (rest.trim()) take(rest);
      rest = '';
    },
  };
}

function newTurn() {
  return { answer: '', files: [], images: [], sources: [], actions: [], changes: [], searches: 0, error: null, done: false };
}

function collect(turn, event) {
  if (!event || typeof event !== 'object') return;
  if (event.type === 'chunk' && typeof event.content === 'string') turn.answer += event.content;
  else if (event.type === 'file_ready' && event.file && typeof event.file.base64 === 'string') {
    if (event.file.base64.length <= MAX_FILE_BYTES * 1.4) {
      const buffer = Buffer.from(event.file.base64, 'base64');
      turn.files.push({ ...inspectFile({ filename: event.file.filename, buffer }), buffer });
    }
  } else if (event.type === 'images' && Array.isArray(event.images)) turn.images.push(...event.images);
  else if (event.type === 'sources' && Array.isArray(event.sources)) turn.sources = event.sources;
  else if (event.type === 'action' && event.action) turn.actions.push(String(event.action.type || 'action'));
  else if (event.type === 'search_start') turn.searches += 1;
  else if (event.type === 'error') turn.error = String(event.code || event.error || event.message || 'error').slice(0, 200);
  else if (event.type === 'done') turn.done = true;
  else if (CHANGE_EVENTS.includes(event.type)) turn.changes.push(event.type);
}

function endpoint(server, path) {
  let url;
  try { url = new URL(String(server || '')); } catch { throw new HarnessError('the server address is not a valid URL'); }
  if (!/^https?:$/.test(url.protocol)) throw new HarnessError('the server address must start with http:// or https://');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}${path}`;
}

function scrub(text, token) {
  const s = String(text == null ? '' : text);
  return token ? s.split(token).join('[token]') : s;
}

const _headers = (token) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'text/event-stream' });

async function readSwitches({ server, token, fetchImpl = fetch, timeoutMs = 30000 }) {
  let res;
  try {
    res = await fetchImpl(endpoint(server, SWITCHES_PATH), { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new HarnessError(`the server could not be reached: ${scrub(e && e.message, token)}`);
  }
  if (res.status === 401 || res.status === 403) throw new HarnessError(`the server refused the test account (${res.status})`);
  if (!res.ok) throw new HarnessError(`the switches could not be read (${res.status}); pass them with --switches`);
  const body = await res.json().catch(() => null);
  const features = body && body.features;
  if (!features || typeof features !== 'object') throw new HarnessError('the server did not say which switches are on; pass them with --switches');
  return Object.fromEntries(SWITCHES.map((k) => [k, !!(features[k] && features[k].on)]));
}

async function ask({ server, token, body, timeoutMs, fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const turn = newTurn();
  const started = Date.now();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await fetchImpl(endpoint(server, COMMAND_PATH), { method: 'POST', headers: _headers(token), body: JSON.stringify(body), signal: abort.signal });
      } catch (e) {
        if (abort.signal.aborted) throw e;
        throw new HarnessError(`the server could not be reached: ${scrub(e && e.message, token)}`);
      }
      if (res.status !== 429 || attempt >= 2) break;
      await sleep(30000 * (attempt + 1));
    }
    if (res.status === 401 || res.status === 403) throw new HarnessError(`the server refused the test account (${res.status})`);
    if (res.status === 429) throw new HarnessError('the server keeps answering 429 (too many requests)');
    if (!res.ok) {
      turn.error = `the server answered ${res.status}`;
      return turn;
    }
    const reader = sseReader((event) => collect(turn, event));
    const decoder = new TextDecoder();
    for await (const part of res.body) reader.push(decoder.decode(part, { stream: true }));
    reader.push(decoder.decode());
    reader.end();
    if (!turn.error && !turn.done && !turn.answer && !turn.files.length) turn.error = 'the answer stopped before it started';
    return turn;
  } catch (e) {
    if (e instanceof HarnessError) throw e;
    turn.error = abort.signal.aborted ? `no full answer within ${Math.round(timeoutMs / 1000)} seconds` : `the answer broke off: ${scrub(e && e.message, token).slice(0, 160)}`;
    return turn;
  } finally {
    clearTimeout(timer);
    turn.ms = Date.now() - started;
  }
}

function bodyFor(say, history, attachments) {
  const body = { command: say, conversationHistory: history, skipSave: true };
  if (attachments.files.length) {
    body.files = attachments.files;
    if (attachments.files.length === 1) {
      body.fileText = attachments.files[0].content;
      body.fileName = attachments.files[0].name;
    }
  }
  if (attachments.images.length) body.attachImages = attachments.images;
  return body;
}

async function runCase(c, opts) {
  const attachments = attachmentsOf(c, opts);
  const history = [];
  const started = Date.now();
  let turn = newTurn();
  const changes = [];
  const actions = [];
  for (const say of [...(c.before || []), c.prompt]) {
    const left = opts.timeoutMs - (Date.now() - started);
    if (left <= 0) { turn = { ...newTurn(), error: `no full answer within ${Math.round(opts.timeoutMs / 1000)} seconds` }; break; }
    turn = await ask({ ...opts, timeoutMs: left, body: bodyFor(say, history.slice(), attachments) });
    changes.push(...turn.changes);
    actions.push(...turn.actions);
    if (turn.error) break;
    history.push({ role: 'user', content: say }, { role: 'assistant', content: turn.answer });
  }
  return { ...turn, changes, actions, ms: Date.now() - started };
}

function resultOf(c, run, verdict) {
  return {
    id: c.id,
    group: c.group,
    status: verdict.status,
    reasons: verdict.reasons,
    ...(verdict.manual ? { manual: verdict.manual } : {}),
    ...(c.idea ? { idea: c.idea } : {}),
    ...(c.needs ? { needs: c.needs } : {}),
    seconds: Math.round((run.ms || 0) / 100) / 10,
    answer: run.answer || '',
    files: (run.files || []).map((f) => ({ filename: f.filename, type: f.type, size: f.size, ...(f.pages != null ? { pages: f.pages } : {}), ...(f.slides != null ? { slides: f.slides } : {}), ...(f.sheets != null ? { sheets: f.sheets } : {}), images: f.images, charts: f.charts })),
    sources: (run.sources || []).length,
    webImages: (run.images || []).length,
    actions: run.actions || [],
    changes: run.changes || [],
  };
}

function skipped(c) {
  return { id: c.id, group: c.group, status: 'skipped', reasons: [`the ${c.needs} switch is off`], ...(c.idea ? { idea: c.idea } : {}), needs: c.needs, seconds: 0, answer: '', files: [], sources: 0, webImages: 0, actions: [], changes: [] };
}

async function runSet(set, { cases = set.cases, switches, concurrency = 1, onResult = () => {}, onFiles = () => {}, ...opts }) {
  const results = new Array(cases.length);
  let next = 0;
  let failure = null;
  const worker = async () => {
    while (next < cases.length && !failure) {
      const i = next++;
      const c = cases[i];
      if (c.needs && !switches[c.needs]) {
        results[i] = skipped(c);
      } else {
        try {
          const run = await runCase(c, opts);
          results[i] = resultOf(c, run, judge(c, run));
          if (run.files && run.files.length) onFiles(c, run.files);
        } catch (e) {
          failure = failure || e;
          return;
        }
      }
      onResult(results[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, cases.length)) }, worker));
  if (failure) throw failure instanceof HarnessError ? failure : new HarnessError(scrub(failure && failure.message, opts.token));
  return results;
}

module.exports = { HarnessError, sseReader, collect, newTurn, endpoint, scrub, readSwitches, ask, bodyFor, runCase, runSet, COMMAND_PATH, SWITCHES_PATH, CHANGE_EVENTS };
