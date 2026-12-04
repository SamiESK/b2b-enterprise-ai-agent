import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const S = require_('../sandboxClient');

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('chart')]);

const good = {
  ok: true, exit_code: 0, timed_out: false, stopped: null, duration_ms: 812,
  stdout: 'north 6\nsouth 7\n', stdout_truncated: false, stderr: '',
  charts: [{ name: 'by_region.png', base64: PNG.toString('base64') }],
  tables: [{ name: 'totals.csv', csv: 'region,total\nnorth,6\n', truncated: false }],
  dropped: { charts: 0, tables: 0 },
};

let dir;
let server;
let handler = null;
let sock;
const seen = [];

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-'));
  sock = path.join(dir, 'runner.sock');
  server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', (c) => parts.push(c));
    req.on('end', () => { seen.push({ method: req.method, url: req.url, body: Buffer.concat(parts).toString() }); handler(req, res); });
  });
  await new Promise((r) => server.listen(sock, r));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

const ENV = () => ({ SANDBOX_URL: `unix:${sock}` });
const reply = (status, obj, headers = {}) => (req, res) => {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(body);
};
const run = (opts = {}) => S.runPython({ code: 'x' }, { env: ENV(), limiter: new S.Limiter(), ...opts });

describe('where the sandbox is', () => {
  it('a unix socket (on-prem) or an http(s) address; anything else is not configured', () => {
    expect(S.configured({})).toBe(false);
    expect(S.configured({ SANDBOX_URL: '' })).toBe(false);
    expect(S.configured({ SANDBOX_URL: 'not a url' })).toBe(false);
    expect(S.configured({ SANDBOX_URL: 'file:///etc/passwd' })).toBe(false);
    expect(S.configured({ SANDBOX_URL: 'unix:relative.sock' })).toBe(false);
    expect(S.sandboxTarget({ SANDBOX_URL: 'unix:/run/sandbox/runner.sock' })).toEqual({ socketPath: '/run/sandbox/runner.sock' });
    expect(S.sandboxTarget({ SANDBOX_URL: 'unix:///run/sandbox/runner.sock' })).toEqual({ socketPath: '/run/sandbox/runner.sock' });
    expect(S.sandboxTarget({ SANDBOX_URL: 'http://sandbox:8080/anything' })).toEqual({ origin: 'http://sandbox:8080' });
  });

  it('without it, nothing is sent', async () => {
    const before = seen.length;
    await expect(S.runPython({ code: 'print(1)' }, { env: {} })).rejects.toMatchObject({ code: 'not_configured' });
    expect(seen.length).toBe(before);
  });
});

describe('a run', () => {
  it('posts the code and files over the socket and returns a clean result', async () => {
    handler = reply(200, good);
    const r = await S.runPython({ code: 'print(1)', files: [{ name: 'a.csv', text: 'x' }, { name: 'b.xlsx', data: Buffer.from('PK') }] },
      { env: ENV(), limiter: new S.Limiter() });
    const last = seen[seen.length - 1];
    expect(last.method).toBe('POST');
    expect(last.url).toBe('/run');
    expect(JSON.parse(last.body)).toEqual({ code: 'print(1)', files: [{ name: 'a.csv', text: 'x' }, { name: 'b.xlsx', base64: Buffer.from('PK').toString('base64') }] });
    expect(r.ok).toBe(true);
    expect(r.stdout).toBe('north 6\nsouth 7\n');
    expect(r.charts).toHaveLength(1);
    expect(r.charts[0].name).toBe('by_region.png');
    expect(r.charts[0].buffer.equals(PNG)).toBe(true);
    expect(r.tables).toEqual([{ name: 'totals.csv', csv: 'region,total\nnorth,6\n', truncated: false }]);
  });

  it('a sandbox that does not answer in time is a timeout, within the time given', async () => {
    handler = () => {};
    const t = Date.now();
    await expect(run({ timeoutMs: 100 })).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('when the API gives up it hangs up, so the sandbox stops the job, and says the run was cancelled', async () => {
    let closed = null;
    handler = (req) => { closed = new Promise((r) => req.socket.on('close', r)); };
    await expect(run({ timeoutMs: 100 })).rejects.toMatchObject({ code: 'timeout', cancelled: true });
    await closed;
  });

  it('waiting for a free slot has its own limit and is never cancelled as a run', async () => {
    const L = new S.Limiter(1, 5);
    let release;
    const held = L.run(() => new Promise((r) => { release = r; }));
    const t = Date.now();
    handler = reply(200, good);
    await expect(run({ waitMs: 100, limiter: L })).rejects.toMatchObject({ code: 'busy', neverSent: true });
    expect(Date.now() - t).toBeLessThan(2000);
    release();
    await held;
  });

  it('the run\'s time starts when the job is sent, not while it waits for a slot', async () => {
    const L = new S.Limiter(1, 5);
    let release;
    const held = L.run(() => new Promise((r) => { release = r; }));
    handler = (req, res) => setTimeout(() => reply(200, good)(req, res), 300);
    const p = run({ timeoutMs: 500, waitMs: 5000, limiter: L });
    await new Promise((r) => setTimeout(r, 400));
    release();
    await held;
    await expect(p).resolves.toMatchObject({ ok: true });
  });

  it('a turn deadline still bounds the wait and the run', async () => {
    const L = new S.Limiter(1, 5);
    let release;
    const held = L.run(() => new Promise((r) => { release = r; }));
    handler = reply(200, good);
    const t = Date.now();
    await expect(run({ waitMs: 5000, deadlineAt: Date.now() + 150, limiter: L })).rejects.toMatchObject({ code: 'busy' });
    expect(Date.now() - t).toBeLessThan(2000);
    release();
    await held;
  });

  it('a timeout while a finished result is still arriving is not a cancelled run', async () => {
    handler = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100000' });
      res.write('{"ok": true, "stdout": "');
    };
    await expect(run({ timeoutMs: 200 })).rejects.toMatchObject({ code: 'timeout', cancelled: false });
  });

  it('maps the sandbox\'s answers to plain errors', async () => {
    handler = reply(503, { error: 'busy' });
    await expect(run()).rejects.toMatchObject({ code: 'busy' });
    handler = reply(400, { error: 'bad file name' });
    await expect(run()).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('bad file name') });
    handler = reply(413, { error: 'the job is too large' });
    await expect(run()).rejects.toMatchObject({ code: 'rejected' });
    handler = reply(500, { error: 'x' });
    await expect(run()).rejects.toMatchObject({ code: 'unreachable' });
    handler = reply(200, 'not json');
    await expect(run()).rejects.toMatchObject({ code: 'bad_response' });
    handler = reply(200, '[1,2]');
    await expect(run()).rejects.toMatchObject({ code: 'bad_response' });
    await expect(S.runPython({ code: 'x' }, { env: { SANDBOX_URL: `unix:${path.join(dir, 'none.sock')}` }, limiter: new S.Limiter() }))
      .rejects.toMatchObject({ code: 'unreachable', neverSent: true });
  });

  it('says whether the job provably never reached the sandbox', async () => {
    handler = reply(503, { error: 'busy' });
    await expect(run()).rejects.toMatchObject({ code: 'busy', neverSent: true });
    handler = reply(400, { error: 'bad file name' });
    await expect(run()).rejects.toMatchObject({ code: 'rejected', neverSent: true });
    handler = reply(500, { error: 'x' });
    await expect(run()).rejects.toMatchObject({ code: 'unreachable', neverSent: false });
    handler = (req, res) => { req.socket.destroy(); };
    await expect(run()).rejects.toMatchObject({ code: 'unreachable', neverSent: false });
    await expect(S.runPython({ code: 'x' }, { env: {} })).rejects.toMatchObject({ code: 'not_configured', neverSent: true });
  });
});

describe('what comes back is capped', () => {
  it('a declared body over the cap is refused', async () => {
    handler = (req, res) => { res.writeHead(200, { 'Content-Length': String(5000) }); res.write('x'.repeat(100)); };
    await expect(run({ maxBytes: 4096 })).rejects.toMatchObject({ code: 'too_large' });
  });

  it('a streamed body is cut off as soon as it passes the cap', async () => {
    let sent = 0;
    handler = (req, res) => {
      res.writeHead(200);
      const timer = setInterval(() => {
        if (res.destroyed || sent > 200) { clearInterval(timer); if (!res.destroyed) res.end(); return; }
        sent++;
        res.write(Buffer.alloc(1024));
      }, 1);
    };
    await expect(run({ maxBytes: 4096 })).rejects.toMatchObject({ code: 'too_large' });
    expect(sent).toBeLessThan(200);
  });

  it('text, charts and tables are held to their limits, and a chart must be a PNG', () => {
    const raw = {
      ...good,
      stdout: 'x'.repeat(S.LIMITS.STDOUT_MAX + 10),
      stderr: 'e'.repeat(S.LIMITS.STDERR_MAX + 10),
      charts: [
        ...Array.from({ length: 6 }, (_, i) => ({ name: `c${i}.png`, base64: PNG.toString('base64') })),
        { name: 'fake.png', base64: Buffer.from('GIF89a').toString('base64') },
      ],
      tables: Array.from({ length: 8 }, (_, i) => ({ name: `t${i}.csv`, csv: 'y'.repeat(S.LIMITS.TABLE_MAX + 5) })),
    };
    const r = S.cleanResult(raw);
    expect(r.stdout).toHaveLength(S.LIMITS.STDOUT_MAX);
    expect(r.stdoutTruncated).toBe(true);
    expect(r.stderr).toHaveLength(S.LIMITS.STDERR_MAX);
    expect(r.charts).toHaveLength(S.LIMITS.MAX_CHARTS);
    expect(r.chartsDropped).toBe(3);
    expect(r.tables).toHaveLength(S.LIMITS.MAX_TABLES);
    expect(r.tables[0].csv).toHaveLength(S.LIMITS.TABLE_MAX);
    expect(r.tables[0].truncated).toBe(true);
  });

  it('a chart that is too large is dropped, and names are made safe', () => {
    const big = Buffer.concat([PNG, Buffer.alloc(S.LIMITS.CHART_MAX_BYTES)]);
    const r = S.cleanResult({ ok: true, charts: [{ name: '../../etc/x.png', base64: PNG.toString('base64') }, { name: 'big.png', base64: big.toString('base64') }], tables: [{ name: 'a/b', csv: '1' }] });
    expect(r.charts.map((c) => c.name)).toEqual(['x.png']);
    expect(r.chartsDropped).toBe(1);
    expect(r.tables[0].name).toBe('b.csv');
  });
});

describe('at most two runs at once', () => {
  it('the third waits for a free slot, and a full queue is busy', async () => {
    const L = new S.Limiter(2, 1);
    const gates = [];
    const job = () => new Promise((resolve) => gates.push(resolve));
    const a = L.run(job);
    const b = L.run(job);
    const c = L.run(job);
    await new Promise((r) => setTimeout(r, 5));
    expect(gates).toHaveLength(2);
    expect(L.running).toBe(2);
    expect(L.queue).toHaveLength(1);
    await expect(L.run(job)).rejects.toMatchObject({ code: 'busy' });
    gates[0]('a');
    await expect(a).resolves.toBe('a');
    await new Promise((r) => setTimeout(r, 5));
    expect(gates).toHaveLength(3);
    gates[1]('b'); gates[2]('c');
    await expect(Promise.all([b, c])).resolves.toEqual(['b', 'c']);
    expect(L.running).toBe(0);
  });

  it('a run that waits too long is busy, and leaves the queue', async () => {
    const L = new S.Limiter(1, 5);
    let release;
    const first = L.run(() => new Promise((r) => { release = r; }));
    await expect(L.run(async () => 'late', 20)).rejects.toMatchObject({ code: 'busy' });
    expect(L.queue).toHaveLength(0);
    release('done');
    await first;
    expect(L.running).toBe(0);
  });

  it('a slot is given back when a run fails', async () => {
    const L = new S.Limiter(1, 1);
    await expect(L.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(L.running).toBe(0);
    await expect(L.run(async () => 'ok')).resolves.toBe('ok');
  });
});
