'use strict';

const AFTER_MIN_S = 5;
const AFTER_MAX_S = 60;
const AFTER_DEFAULT_S = 20;
const TASK_TTL_MS = 60 * 60 * 1000;
const ID_MAX = 200;
const PROGRESS_MAX = 200;
const BACKGROUND_TIMEOUT_MS = 45_000;
const BACKGROUND_WAIT_MS = 2_000;
const TOOL_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const STATUSES = Object.freeze({ running: 'running', working: 'running', done: 'done', completed: 'done', failed: 'failed', cancelled: 'failed' });

const _obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

function _parsed(result) {
  const r = _obj(result) || {};
  const sc = _obj(r.structuredContent);
  if (sc) return sc;
  const parts = (Array.isArray(r.content) ? r.content : []).filter((c) => c && c.type === 'text' && typeof c.text === 'string');
  if (parts.length !== 1) return null;
  const t = parts[0].text.trim();
  if (!t.startsWith('{')) return null;
  try { return _obj(JSON.parse(t)); } catch { return null; }
}

function afterSeconds(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return AFTER_DEFAULT_S;
  return Math.max(AFTER_MIN_S, Math.min(AFTER_MAX_S, Math.round(n)));
}

function _tool(server, name) {
  const list = Array.isArray(server && server.tools_cache) ? server.tools_cache : [];
  return list.find((t) => t && t.name === name) || null;
}

function _enabled(server, name) {
  return Array.isArray(server && server.enabled_tools) && server.enabled_tools.includes(name);
}

function readOnly(tool) {
  return !!(tool && tool.annotations && tool.annotations.readOnlyHint === true);
}

function jobOf(result, server) {
  const r = _obj(result);
  if (!r || r.isError === true) return null;
  const p = _parsed(r);
  const j = p && _obj(p.job);
  if (!j) return null;
  const id = typeof j.id === 'number' && Number.isFinite(j.id) ? String(j.id) : j.id;
  if (typeof id !== 'string' || !id.trim() || id.length > ID_MAX) return null;
  if (typeof j.poll_tool !== 'string' || !TOOL_RE.test(j.poll_tool)) return null;
  if (!_enabled(server, j.poll_tool) || !readOnly(_tool(server, j.poll_tool))) return null;
  const cancel = typeof j.cancel_tool === 'string' && TOOL_RE.test(j.cancel_tool) && _enabled(server, j.cancel_tool) ? j.cancel_tool : null;
  return { kind: 'convention', id, pollTool: j.poll_tool, cancelTool: cancel, afterSeconds: afterSeconds(j.after_seconds) };
}

function taskSupport(server, name) {
  const t = _tool(server, name);
  const s = t && t.execution && t.execution.taskSupport;
  return s === 'optional' || s === 'required' ? s : null;
}

function serverTakesTasks(client) {
  try {
    const caps = client && typeof client.getServerCapabilities === 'function' ? client.getServerCapabilities() : null;
    return !!(caps && caps.tasks && caps.tasks.requests && caps.tasks.requests.tools && caps.tasks.requests.tools.call)
      && !!(client.experimental && client.experimental.tasks);
  } catch { return false; }
}

async function startTask(client, name, args, { ttlMs = TASK_TTL_MS, request = {} } = {}) {
  const stream = client.experimental.tasks.callToolStream({ name, arguments: args }, undefined, { ...request, task: { ttl: ttlMs } });
  for await (const m of stream) {
    if (m.type === 'taskCreated' && m.task && typeof m.task.taskId === 'string') {
      const every = Number.isFinite(m.task.pollInterval) ? m.task.pollInterval / 1000 : AFTER_DEFAULT_S;
      return { started: { kind: 'mcp_task', id: m.task.taskId.slice(0, ID_MAX), pollTool: null, cancelTool: null, afterSeconds: afterSeconds(every) } };
    }
    if (m.type === 'result') return { result: m.result };
    if (m.type === 'error') throw m.error || new Error('the data source refused the job');
  }
  throw new Error('the data source did not start the job');
}

async function taskOp(client, op, taskId, request = undefined) {
  if (!serverTakesTasks(client)) throw new Error('the data source no longer takes jobs');
  const T = client.experimental.tasks;
  if (op === 'get') return T.getTask(taskId, request);
  if (op === 'result') return T.getTaskResult(taskId, require('@modelcontextprotocol/sdk/types.js').CallToolResultSchema, request);
  if (op === 'cancel') return T.cancelTask(taskId, request);
  throw new Error(`unknown task call: ${op}`);
}

function _cleanProgress(v) {
  const s = typeof v === 'string' ? v : '';
  return s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, PROGRESS_MAX) || null;
}

function _resultText(v, fallback) {
  if (typeof v === 'string') return v;
  if (v != null) { try { return JSON.stringify(v); } catch { } }
  return fallback;
}

function _cutJob(text) {
  const s = String(text || '');
  let i = 0;
  const ws = () => { while (i < s.length && ' \t\r\n'.includes(s[i])) i++; };
  const str = () => {
    const start = ++i;
    while (i < s.length) {
      if (s[i] === '\\') i += 2;
      else if (s[i] === '"') return s.slice(start, i++);
      else i++;
    }
    return null;
  };
  const skip = () => {
    ws();
    if (i >= s.length) return false;
    if (s[i] === '"') return str() !== null;
    if (s[i] === '{' || s[i] === '[') {
      let depth = 0;
      while (i < s.length) {
        const c = s[i];
        if (c === '"') { if (str() === null) return false; continue; }
        if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') depth--;
        i++;
        if (depth === 0) return true;
      }
      return false;
    }
    while (i < s.length && !',}] \t\r\n'.includes(s[i])) i++;
    return i < s.length;
  };
  const object = (each) => {
    ws();
    if (s[i] !== '{') return false;
    i++;
    for (;;) {
      ws();
      if (i >= s.length) return false;
      if (s[i] === '}') { i++; return true; }
      if (s[i] === ',') { i++; continue; }
      if (s[i] !== '"') return false;
      const key = str();
      if (key === null) return false;
      ws();
      if (s[i] !== ':') return false;
      i++;
      if (!each(key)) return false;
    }
  };
  const out = { status: null, result: null };
  object((key) => (key !== 'job' ? skip() : object((k) => {
    ws();
    if (k === 'status' && s[i] === '"') {
      const v = str();
      if (v === null) return false;
      out.status = v;
      return true;
    }
    if (k === 'result' && out.result === null) out.result = i;
    return skip();
  })));
  return out;
}

function _cutResult(text, at) {
  const s = String(text || '');
  if (s[at] !== '"') return s.slice(at);
  return require('./integrations/mcpLimits').jsonString(s, at + 1).text;
}

function readPoll(result, text, { cut = false, chars = null } = {}) {
  const parsed = _parsed(result);
  const p = parsed || {};
  const j = _obj(p.job) || {};
  let status = STATUSES[String(j.status || '').toLowerCase()];
  if (_obj(result) && result.isError === true) return { status: 'failed', progress: null, error: _cleanProgress(text) || 'the data source answered with an error' };
  if (!parsed && cut) {
    const found = _cutJob(text);
    status = found.status != null ? STATUSES[found.status.toLowerCase()] : (found.result != null ? 'done' : null);
    if (status === 'done') {
      const body = found.result != null ? _cutResult(text, found.result) : String(text || '');
      return { status, progress: null, text: body, chars: Math.max(Number(chars) || 0, String(text || '').length), cut: true };
    }
  }
  if (!status) return { status: 'failed', progress: null, error: 'the data source sent an answer that is not a job status' };
  if (status === 'running') return { status, progress: _cleanProgress(j.progress) };
  if (status === 'failed') return { status, progress: null, error: _cleanProgress(j.error) || 'the data source said the job failed' };
  return { status, progress: null, text: _resultText(j.result !== undefined ? j.result : p.result, text) };
}

function background(env = process.env) {
  const n = (k, d) => { const v = parseInt(env[k], 10); return Number.isFinite(v) && v >= 1000 ? v : d; };
  return {
    timeoutMs: n('LONG_TASK_POLL_TIMEOUT_MS', BACKGROUND_TIMEOUT_MS),
    waitMs: n('LONG_TASK_POLL_WAIT_MS', BACKGROUND_WAIT_MS),
    maxChars: require('./longTaskDataJob').RESULT_MAX,
  };
}

function create({ callTool, taskCall, resultText }) {
  async function poll(serverId, userId, job, opts = background()) {
    if (job.kind === 'mcp_task') {
      const t = await taskCall(serverId, userId, 'get', job.id, opts);
      const status = STATUSES[String((t && t.status) || '').toLowerCase()];
      if (t && t.status === 'input_required') return { status: 'failed', progress: null, error: 'the data source asked for input the server cannot give' };
      if (status === 'running' || !status) return { status: 'running', progress: _cleanProgress(t && t.statusMessage) };
      if (status === 'failed') return { status: 'failed', progress: null, error: _cleanProgress(t && t.statusMessage) || `the data source says the job ${t.status}` };
      const r = await taskCall(serverId, userId, 'result', job.id, opts);
      const out = resultText(r, { maxChars: opts.maxChars });
      if (out.isError) return { status: 'failed', progress: null, error: _cleanProgress(out.text) || 'the data source answered with an error' };
      return { status: 'done', progress: null, text: out.text, chars: out.chars, cut: !!out.cut };
    }
    const r = await callTool(serverId, userId, job.pollTool, { job_id: job.id }, { ...opts, raw: true });
    const out = readPoll(r.raw, r.text, { cut: !!r.cut, chars: r.chars });
    if (out.status !== 'done') return out;
    const text = String(out.text || '');
    const max = Number(opts.maxChars) || Infinity;
    const chars = Math.max(text.length, Number(out.chars) || 0, r.cut ? Number(r.chars) || 0 : 0);
    if (text.length <= max && !r.cut && !out.cut) return out;
    return { ...out, text: text.slice(0, max), chars, cut: true };
  }

  async function cancel(serverId, userId, job, opts = background()) {
    if (job.kind === 'mcp_task') { await taskCall(serverId, userId, 'cancel', job.id, opts); return true; }
    if (!job.cancelTool) return false;
    await callTool(serverId, userId, job.cancelTool, { job_id: job.id }, opts);
    return true;
  }

  return { poll, cancel };
}

module.exports = {
  background, jobOf, taskSupport, serverTakesTasks, startTask, taskOp, readPoll, afterSeconds, readOnly, create,
  AFTER_MIN_S, AFTER_MAX_S, AFTER_DEFAULT_S, TASK_TTL_MS,
};
