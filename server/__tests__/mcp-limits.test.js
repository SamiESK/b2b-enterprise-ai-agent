import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { fork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';


const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const MB = 1024 * 1024;

const saved = {};
const fresh = ['companyMcp', 'integrations/mcpClient', 'integrations/mcpLimits', 'integrations/mcpAuth', 'agent/stepLoop'];
const pulled = { toolCalls: [] };
let child, json, M, runSteps, LIM, row, rowJson;

function startFake(args = []) {
  return new Promise((resolve, reject) => {
    const p = fork(path.join(HERE, 'fixtures/fakeBigMcp.js'), args, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    p.once('message', (m) => resolve({ p, url: `http://127.0.0.1:${m.port}/mcp` }));
    p.once('error', reject);
  });
}

function countingFetch(u, init = {}) {
  return fetch(u, init).then((res) => {
    if (!res.body || !(typeof init.body === 'string' && init.body.includes('"tools/call"'))) return res;
    const seen = { bytes: 0 };
    pulled.toolCalls.push(seen);
    const body = res.body.pipeThrough(new TransformStream({ transform(c, ctl) { seen.bytes += c.byteLength; ctl.enqueue(c); } }));
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  });
}

function fakePool() {
  return {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ');
      if (/FROM company_mcp_servers WHERE id = \$1/.test(s)) return { rows: [params[0] === SERVER_ID ? row : rowJson] };
      if (/FROM company_members/.test(s)) return { rows: [{ ok: 1 }] };
      return { rows: [], rowCount: 0 };
    },
    async connect() { return { query: async () => ({ rows: [] }), release() {} }; },
    on() {},
  };
}

beforeAll(async () => {
  process.env.INTEGRATION_ENCRYPTION_KEY = 'ab'.repeat(32);
  const [a, b] = await Promise.all([startFake(), startFake(['--json'])]);
  child = a; json = b;
  row = { id: SERVER_ID, company_id: 'c1', name: 'Records', server_url: child.url, enabled_tools: ['find_records', 'stats'], sign_in: 'shared', status: 'connected', access_token: null };
  rowJson = { ...row, id: 'json-source', server_url: json.url };
  const stub = (rel, exports) => {
    const p = require.resolve(path.join(SERVER, rel));
    saved[p] = require.cache[p];
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  stub('db', { pool: fakePool(), query: (...a) => fakePool().query(...a) });
  stub('safeFetch', { safeFetch: countingFetch, checkUrl: (u) => new URL(u) });
  for (const rel of fresh) { try { delete require.cache[require.resolve(path.join(SERVER, rel))]; } catch { } }
  M = require(path.join(SERVER, 'companyMcp'));
  ({ runSteps } = require(path.join(SERVER, 'agent/stepLoop')));
  try { LIM = require(path.join(SERVER, 'integrations/mcpLimits')); } catch { LIM = null; }
}, 30000);

afterAll(() => {
  for (const [p, m] of Object.entries(saved)) { if (m) require.cache[p] = m; else delete require.cache[p]; }
  for (const rel of fresh) { try { delete require.cache[require.resolve(path.join(SERVER, rel))]; } catch { } }
  child && child.p.kill();
  json && json.p.kill();
});

afterEach(() => {
  delete process.env.MCP_CALL_TIMEOUT_MS;
  delete process.env.MCP_MAX_PARALLEL;
  delete process.env.MCP_MAX_PARALLEL_COMPANY;
  delete process.env.MCP_MAX_PARALLEL_SOURCE;
  delete process.env.MCP_RESULT_MAX_CHARS;
  delete process.env.MCP_TURN_MAX_CHARS;
  pulled.toolCalls.length = 0;
});

const sources = () => [{ id: SERVER_ID, name: 'Records', description: 'Customer orders', ready: true, guide: null,
  tools: [{ name: 'find_records', description: 'Find customer order records', inputSchema: { type: 'object', properties: { bytes: { type: 'number' }, mode: { type: 'string' } } } }] }];

const scripted = (rounds) => {
  let i = 0;
  const seen = [];
  const complete = async (messages) => {
    seen.push(messages.map((m) => ({ ...m })));
    const calls = rounds[i++] || [];
    return { choices: [{ message: { content: calls.length ? '' : 'DONE', tool_calls: calls.map((c, j) => ({ id: `t${i}${j}`, type: 'function', function: { name: c[0], arguments: JSON.stringify(c[1] || {}) } })) } }] };
  };
  return { complete, seen };
};
const svc = { listMeetings: async () => ({ meetings: [] }), getMeeting: async () => null, listNotes: async () => ({ notes: [] }), getNote: async () => null, searchMemory: async () => ({ results: [] }) };

describe('a data source result is capped while it is read', () => {
  it('50 MB from a source: only the first 200,000 characters are kept, the rest is never read, memory stays bounded', async () => {
    const base = process.memoryUsage().rss;
    let peak = base;
    const iv = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
    let r;
    try {
      r = await M.callTool(SERVER_ID, USER, 'find_records', { bytes: 50 * MB });
    } finally { clearInterval(iv); }
    peak = Math.max(peak, process.memoryUsage().rss);
    expect(r.cut).toBe(true);
    expect(r.text.length).toBe(200000);
    expect(r.text.startsWith('[\n{"id":"REC-00000000"')).toBe(true);
    expect(r.text).toContain('"note":"Order \\"1\\" shipped');
    expect(pulled.toolCalls.length).toBe(1);
    expect(pulled.toolCalls[0].bytes).toBeLessThan(2 * MB);
    expect((peak - base) / MB).toBeLessThan(80);
  }, 60000);

  it('the same cap on a source that answers plain JSON, and the size is set by MCP_RESULT_MAX_CHARS', async () => {
    process.env.MCP_RESULT_MAX_CHARS = '5000';
    const extra = M.stepTools([{ ...sources()[0], id: 'json-source' }], USER);
    const r = await extra.run(extra.tools[0].function.name, { bytes: 3 * MB });
    expect(r.cut).toBe(true);
    expect(r.text.length).toBe(5000);
    expect(pulled.toolCalls[0].bytes).toBeLessThan(MB);
    expect(r.cutNote).toMatch(/^Records returned (\d\.\d MB|more than \d+ KB); only the first 5,000 characters were used\. Ask for a narrower search\.$/);
  }, 30000);

  it('a small result is untouched', async () => {
    const r = await M.callTool(SERVER_ID, USER, 'find_records', { bytes: 3000 });
    expect(r).toMatchObject({ cut: false, chars: 3000, isError: false });
  }, 30000);
});

describe('a cut result is reported to the step model and to the answer', () => {
  it('the step model is told it was cut and how to narrow or page; the answer and the user are told only part was read', async () => {
    const extra = M.stepTools(sources(), USER);
    const fn = extra.tools[0].function.name;
    const s = scripted([[[fn, { bytes: MB }]], []]);
    const steps = [];
    const r = await runSteps({ userId: USER, command: 'list all orders', lookup: 'Records: all orders', orgTools: extra, meetings: false,
      deps: { token: null, msToken: null, svc, complete: s.complete }, onStep: (st) => steps.push(st) });
    const tool = s.seen[1].find((m) => m.role === 'tool');
    expect(tool.content).toMatch(/"cut":true/);
    expect(tool.content).toMatch(/only the first 200,000 characters were used/);
    expect(tool.content).toMatch(/next page \(offset, page or cursor\)/);
    const text = r.lines.join('\n');
    expect(text).toMatch(/Only part of this answer was read: Records returned [^;]+; only the first 200,000 characters were used/);
    expect(steps.find((x) => x.state === 'done').result).toBe('found, only the first part read');
  }, 30000);
});

describe('a source that never answers', () => {
  it('fails within our own timeout, and the answer is told it did not answer in time', async () => {
    process.env.MCP_CALL_TIMEOUT_MS = '1500';
    const extra = M.stepTools(sources(), USER);
    const fn = extra.tools[0].function.name;
    const s = scripted([[[fn, { mode: 'never' }]], []]);
    const steps = [];
    const t0 = Date.now();
    const r = await runSteps({ userId: USER, command: 'list all orders', lookup: 'Records: all orders', orgTools: extra, meetings: false,
      deps: { token: null, msToken: null, svc, complete: s.complete }, onStep: (st) => steps.push(st) });
    expect(Date.now() - t0).toBeLessThan(6000);
    const text = r.lines.join('\n');
    expect(text).toMatch(/From Records \(the organization's own system\) \(mode: never\): it did not answer in time \(gave up after 2 s\)/);
    expect(text).toMatch(/do not answer as if it had nothing that matched/);
    expect(s.seen[1].find((m) => m.role === 'tool').content).toMatch(/did not answer in time/);
    expect(steps.find((x) => x.state === 'fail').result).toBe('didn’t answer in time');
  }, 15000);

  it('a running call keeps its own timeout, not what is left of the step loop', async () => {
    process.env.MCP_CALL_TIMEOUT_MS = '2500';
    const extra = M.stepTools(sources(), USER);
    const fn = extra.tools[0].function.name;
    const slow = await extra.run(fn, { bytes: 100, waitMs: 1500 }, { deadline: Date.now() + 300 });
    expect(slow.text.length).toBe(100);
    const t0 = Date.now();
    await expect(extra.run(fn, { mode: 'never' }, { deadline: Date.now() + 300 })).rejects.toMatchObject({ code: 'timeout', message: 'did not answer in time (gave up after 3 s)' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2400);
    expect(Date.now() - t0).toBeLessThan(6000);
  }, 15000);

  it('the default timeout is 45 s', () => {
    expect(LIM.callTimeoutMs()).toBe(45000);
  });
});

describe('calls to data sources are limited', () => {
  it('no more than MCP_MAX_PARALLEL run at once; the others wait their turn', async () => {
    process.env.MCP_MAX_PARALLEL = '2';
    await M.callTool(SERVER_ID, USER, 'stats', {});
    const all = await Promise.all(Array.from({ length: 6 }, () => M.callTool(SERVER_ID, USER, 'find_records', { bytes: 100, waitMs: 300 })));
    expect(all.every((x) => x.text.length === 100)).toBe(true);
    const st = JSON.parse((await M.callTool(SERVER_ID, USER, 'stats', {})).text);
    expect(st.calls).toBe(6);
    expect(st.most).toBeLessThanOrEqual(2);
  }, 30000);

  it('a full queue answers "busy" at once instead of piling up', async () => {
    process.env.MCP_MAX_PARALLEL = '1';
    const held = [];
    const key = { company: 'c1', source: 's1' };
    for (let i = 0; i < 6; i++) held.push(LIM.acquire(key));
    await expect(LIM.acquire(key)).rejects.toMatchObject({ code: 'busy' });
    (await held[0])();
    for (let i = 1; i < 6; i++) (await held[i])();
    expect(LIM.inFlight()).toMatchObject({ busy: 0, waiting: 0 });
  });

  it('one company\'s busy source does not hold up another company, or its own other source', async () => {
    process.env.MCP_MAX_PARALLEL_SOURCE = '2';
    process.env.MCP_MAX_PARALLEL_COMPANY = '3';
    const slow = [];
    for (let i = 0; i < 2; i++) slow.push(await LIM.acquire({ company: 'modhs', source: 'compass' }));
    let third = null;
    const waiting = LIM.acquire({ company: 'modhs', source: 'compass' }).then((r) => { third = r; });
    const other = await Promise.race([LIM.acquire({ company: 'gofsco', source: 'erp' }), new Promise((r) => setTimeout(() => r(null), 200))]);
    expect(other).toBeTypeOf('function');
    const sameCompanyOtherSource = await Promise.race([LIM.acquire({ company: 'modhs', source: 'hr' }), new Promise((r) => setTimeout(() => r(null), 200))]);
    expect(sameCompanyOtherSource).toBeTypeOf('function');
    expect(third).toBe(null);
    slow[0]();
    await waiting;
    expect(third).toBeTypeOf('function');
    for (const r of [slow[1], third, other, sameCompanyOtherSource]) r();
    expect(LIM.inFlight()).toMatchObject({ busy: 0, waiting: 0 });
  });

  it('the global backstop still holds across companies', async () => {
    process.env.MCP_MAX_PARALLEL = '2';
    const a = await LIM.acquire({ company: 'a', source: 'x' });
    const b = await LIM.acquire({ company: 'b', source: 'y' });
    const cp = LIM.acquire({ company: 'c', source: 'z' });
    const c = await Promise.race([cp, new Promise((r) => setTimeout(() => r(null), 200))]);
    expect(c).toBe(null);
    a(); b();
    expect(LIM.inFlight()).toMatchObject({ busy: 1, waiting: 0 });
    (await cp)();
    expect(LIM.inFlight()).toMatchObject({ busy: 0, waiting: 0 });
  });

  it('one turn reads at most MCP_TURN_MAX_CHARS from data sources: later calls get the room left, then none', async () => {
    process.env.MCP_TURN_MAX_CHARS = '6000';
    const asked = [];
    const extra = M.stepTools(sources(), USER, { call: async (sid, uid, tool, args, opts) => { asked.push(opts.maxChars); return { text: 'x'.repeat(5000), isError: false, cut: false, chars: 5000 }; } });
    const fn = extra.tools[0].function.name;
    expect((await extra.run(fn, {})).cut).toBe(false);
    const second = await extra.run(fn, {});
    expect(second.text.length).toBe(1000);
    expect(second.cut).toBe(true);
    await expect(extra.run(fn, {})).rejects.toMatchObject({ code: 'turn_full' });
    expect(asked).toEqual([6000, 1000]);
  });
});

describe('the size in the cut note', () => {
  const big = () => new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(65536).fill(120)); } });
  const call = { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} }) };
  it('a compressed answer: content-length is the compressed size, so it is not used; the note says "more than" what was read', async () => {
    const seen = {};
    const f = LIM.cappedFetch(async () => new Response(big(), { headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '40000' } }), { maxBytes: 100000, seen });
    await f('http://x/mcp', call);
    expect(seen.cut.totalBytes).toBe(0);
    expect(seen.cut.readBytes).toBe(100000);
    expect(LIM.cutNote('Compass', { text: 'x'.repeat(10), ...seen.cut })).toMatch(/^Compass returned more than 98 KB;/);
  });
  it('an uncompressed answer: content-length is the real size', async () => {
    const seen = {};
    const f = LIM.cappedFetch(async () => new Response(big(), { headers: { 'content-type': 'application/json', 'content-length': String(52 * MB) } }), { maxBytes: 100000, seen });
    await f('http://x/mcp', call);
    expect(LIM.cutNote('Compass', { text: 'x', ...seen.cut })).toMatch(/^Compass returned 52 MB;/);
  });
});

describe('a job result is read with the same cap as a tool call', () => {
  it('tasks/result stops reading at the cap instead of holding the whole answer', async () => {
    const seen = {};
    let pulled = 0;
    const endless = () => new ReadableStream({ pull(c) { pulled += 65536; c.enqueue(new Uint8Array(65536).fill(120)); } });
    const f = LIM.cappedFetch(async () => new Response(endless(), { headers: { 'content-type': 'application/json' } }), { maxBytes: 100000, seen });
    const res = await f('http://x/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tasks/result', params: { taskId: 't1' } }) });
    expect(seen.cut.readBytes).toBe(100000);
    expect(pulled).toBeLessThan(400000);
    expect((await res.json()).id).toBe(9);
  });
  it('other requests, such as tasks/get, are passed through untouched', async () => {
    const seen = {};
    const f = LIM.cappedFetch(async () => new Response('{"jsonrpc":"2.0","id":3,"result":{}}', { headers: { 'content-type': 'application/json' } }), { maxBytes: 10, seen });
    const res = await f('http://x/mcp', { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tasks/get', params: {} }) });
    expect(await res.text()).toBe('{"jsonrpc":"2.0","id":3,"result":{}}');
    expect(seen.cut).toBeUndefined();
  });
});

describe('salvaging the start of a cut answer', () => {
  it('decodes the text of a cut JSON-RPC answer, SSE or plain, without a half escape at the end', () => {
    const msg = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'line "one"\nline é two' }] } });
    expect(LIM.salvageText(msg.slice(0, msg.indexOf('two') + 2))).toBe('line "one"\nline é tw');
    expect(LIM.salvageText(`event: message\ndata: ${msg.slice(0, msg.indexOf('one') + 3)}\\`)).toBe('line "one');
    const esc = JSON.stringify({ result: { content: [{ type: 'text', text: 'caf\u00e9!' }] } }).replace('\u00e9', '\\u00e9');
    expect(LIM.salvageText(esc.slice(0, esc.indexOf('\\u00e9') + 4))).toBe('caf');
  });
});
