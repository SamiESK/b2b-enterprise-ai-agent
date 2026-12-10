import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require_ = createRequire(import.meta.url);
const S = require_('../sandboxClient');
const { makeOffice } = require_('./fixtures/makeOffice');
const { pdfFile, packedPdf } = require_('./fixtures/plainPdf');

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

describe('one company cannot take every slot while another waits', () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const held = () => {
    const gates = {};
    const job = (name) => () => new Promise((resolve) => { gates[name] = () => resolve(name); });
    return { gates, job };
  };

  it('a single company uses both slots when no one else waits, as before', async () => {
    const L = new S.Limiter(2, 10, 1);
    const { gates, job } = held();
    const a1 = L.run(job('a1'), 5000, 'company-a');
    const a2 = L.run(job('a2'), 5000, 'company-a');
    await tick();
    expect(Object.keys(gates).sort()).toEqual(['a1', 'a2']);
    expect([L.running, L.queue.length]).toEqual([2, 0]);
    gates.a1(); gates.a2();
    await expect(Promise.all([a1, a2])).resolves.toEqual(['a1', 'a2']);
    expect([L.running, L.byCompany.size]).toEqual([0, 0]);
  });

  it('two companies each get a slot', async () => {
    const L = new S.Limiter(2, 10, 1);
    const { gates, job } = held();
    const a = L.run(job('a'), 5000, 'company-a');
    const b = L.run(job('b'), 5000, 'company-b');
    await tick();
    expect(Object.keys(gates).sort()).toEqual(['a', 'b']);
    gates.a(); gates.b();
    await Promise.all([a, b]);
  });

  it('a company at its cap waits while another company has a job queued, and the freed slot goes to the other company', async () => {
    const L = new S.Limiter(2, 10, 1);
    const { gates, job } = held();
    const a1 = L.run(job('a1'), 5000, 'company-a');
    const a2 = L.run(job('a2'), 5000, 'company-a');
    await tick();
    const b1 = L.run(job('b1'), 5000, 'company-b');
    const a3 = L.run(job('a3'), 5000, 'company-a');
    await tick();
    expect(L.queue.map((e) => e.company)).toEqual(['company-b', 'company-a']);
    gates.a1();
    await a1;
    await tick();
    expect(Object.keys(gates).sort()).toEqual(['a1', 'a2', 'b1']);
    const a4 = L.run(job('a4'), 5000, 'company-a');
    await tick();
    expect(gates.a4).toBeUndefined();
    gates.a2();
    await a2;
    await tick();
    expect(gates.a3).toBeDefined();
    expect(gates.a4).toBeUndefined();
    gates.b1(); await b1; await tick();
    expect(gates.a4).toBeDefined();
    gates.a3(); gates.a4();
    await expect(Promise.all([b1, a3, a4])).resolves.toEqual(['b1', 'a3', 'a4']);
    expect([L.running, L.queue.length]).toEqual([0, 0]);
  });

  it('a company over its cap that waits too long gets the same busy message, and the slot then goes back to work', async () => {
    const L = new S.Limiter(2, 10, 1);
    const { gates, job } = held();
    const a1 = L.run(job('a1'), 5000, 'company-a');
    const b1 = L.run(job('b1'), 5000, 'company-b');
    const e = await L.run(async () => 'late', 20, 'company-a').catch((err) => err);
    expect([e.code, e.neverSent, e.message]).toEqual(['busy', true, S.MESSAGES.busy]);
    expect(L.queue).toHaveLength(0);
    gates.a1(); gates.b1();
    await Promise.all([a1, b1]);
    expect(L.running).toBe(0);
  });

  it('one company holds at most its share of the waiting places, and gets busy past it', async () => {
    const L = new S.Limiter(2, 10, 1, 5);
    const { gates, job } = held();
    const running = [L.run(job('a1'), 5000, 'company-a'), L.run(job('a2'), 5000, 'company-a')];
    await tick();
    const waiting = [];
    for (let i = 0; i < 5; i++) waiting.push(L.run(async () => `a-wait${i}`, 5000, 'company-a'));
    const e = await L.run(async () => 'one too many', 5000, 'company-a').catch((err) => err);
    expect([e.code, e.message]).toEqual(['busy', S.MESSAGES.busy]);
    for (let i = 0; i < 5; i++) waiting.push(L.run(async () => `b-wait${i}`, 5000, 'company-b'));
    expect(L.queue).toHaveLength(10);
    await expect(L.run(async () => 'c', 5000, 'company-c')).rejects.toMatchObject({ code: 'busy' });
    gates.a1(); gates.a2();
    await Promise.all([...running, ...waiting]);
    expect([L.running, L.queue.length]).toEqual([0, 0]);
  });

  it('the global limits hold: a third company waits for a free slot, and a full queue is busy', async () => {
    const L = new S.Limiter(2, 1, 1);
    const { gates, job } = held();
    const a = L.run(job('a'), 5000, 'company-a');
    const b = L.run(job('b'), 5000, 'company-b');
    const c = L.run(job('c'), 5000, 'company-c');
    await tick();
    expect([L.running, L.queue.length]).toEqual([2, 1]);
    await expect(L.run(async () => 'd', 5000, 'company-d')).rejects.toMatchObject({ code: 'busy' });
    gates.a(); await a; await tick();
    expect(gates.c).toBeDefined();
    gates.b(); gates.c();
    await Promise.all([b, c]);
    expect(L.running).toBe(0);
  });

  it('runs without a company count only toward the global limits, as before', async () => {
    const L = new S.Limiter(2, 10, 1);
    const { gates, job } = held();
    const a = L.run(job('a'));
    const b = L.run(job('b'));
    await tick();
    expect(L.running).toBe(2);
    gates.a(); gates.b();
    await Promise.all([a, b]);
  });

  it('the caps are settings with sensible defaults and bounds', () => {
    expect(S.companyRuns({})).toBe(1);
    expect(S.LIMITS.COMPANY_IN_FLIGHT).toBe(1);
    expect(S.companyRuns({ SANDBOX_COMPANY_RUNS: '2' })).toBe(2);
    expect(S.companyRuns({ SANDBOX_COMPANY_RUNS: '9' })).toBe(S.LIMITS.MAX_IN_FLIGHT);
    expect(S.companyRuns({ SANDBOX_COMPANY_RUNS: 'many' })).toBe(1);
    expect(S.companyWaiting({})).toBe(5);
    expect(S.companyWaiting({ SANDBOX_COMPANY_WAITING: '3' })).toBe(3);
    expect(S.companyWaiting({ SANDBOX_COMPANY_WAITING: '99' })).toBe(S.LIMITS.MAX_WAITING);
    expect([S.shared.perCompany, S.shared.perCompanyWaiting]).toEqual([1, 5]);
  });

  it('every chat path and the background job name the company of the run', () => {
    const src = (f) => fs.readFileSync(path.join(path.dirname(require_.resolve('../sandboxClient')), f), 'utf8');
    const ai = src('routes/ai.js');
    expect(ai).toContain("_AN.analyzeForTurn({\n                userId, companyId: req.company ? req.company.id : null,");
    expect(ai).toContain("_CT.makeForTurn({\n                userId, companyId: req.company ? req.company.id : null,");
    expect(ai).toContain("require('../agent/calcTool').forTurn({ userId, companyId: req.company ? req.company.id : null,");
    expect(src('longTaskCalc.js')).toContain('companyId: row.company_id || null');
    expect(src('agent/analysisLoop.js')).toContain('deadlineAt: deadline - 1000, companyId });');
  });

  it('runPython counts the run against the company it is for', async () => {
    let seen = null;
    const L = new S.Limiter(2, 10, 1);
    handler = (req, res) => { seen = [L.running, L.byCompany.get('company-a')]; reply(200, good)(req, res); };
    await run({ limiter: L, companyId: 'company-a' });
    expect(seen).toEqual([1, 1]);
    expect(L.byCompany.size).toBe(0);
  });
});

describe('output files', () => {
  const PDF = pdfFile(['1 0 obj\n<< /Type /Catalog >>\nendobj']);
  const DOCX = makeOffice('docx');
  const XLSX = makeOffice('xlsx');
  const PPTX = makeOffice('pptx');
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('rest')]);
  const b64 = (b) => b.toString('base64');
  const made = (files, refused = [], more = 0) => ({ ...good, charts: [], tables: [], files, refused, refused_more: more });

  it('are asked for only when the caller says so', async () => {
    handler = (req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(good)); };
    seen.length = 0;
    await S.runPython({ code: 'x' }, { env: ENV(), limiter: new S.Limiter() });
    await S.runPython({ code: 'x', outputFiles: true }, { env: ENV(), limiter: new S.Limiter() });
    await S.runPython({ code: 'x', outputFiles: 'yes' }, { env: ENV(), limiter: new S.Limiter() });
    expect(seen.map((r) => JSON.parse(r.body).output_files)).toEqual([undefined, true, undefined]);
  });

  it('a calculation result carries no file fields', () => {
    const r = S.cleanResult(good);
    expect('files' in r).toBe(false);
    expect('refused' in r).toBe(false);
  });

  it('every allowed type comes back with a safe name, the right ending and its mime type', () => {
    const r = S.cleanResult(made([
      { name: 'a.png', type: 'png', base64: b64(PNG) },
      { name: 'photo.jpeg', type: 'jpeg', base64: b64(JPEG) },
      { name: 'drawing.svg', type: 'svg', base64: b64(Buffer.from('<svg/>')) },
      { name: 'report.pdf', type: 'pdf', base64: b64(PDF) },
      { name: 'letter.docx', type: 'docx', base64: b64(DOCX) },
    ]));
    expect(r.files.map((f) => [f.name, f.type, f.mime])).toEqual([
      ['a.png', 'png', 'image/png'],
      ['photo.jpg', 'jpeg', 'image/jpeg'],
      ['drawing.svg', 'svg', 'image/svg+xml'],
      ['report.pdf', 'pdf', 'application/pdf'],
      ['letter.docx', 'docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    ]);
    expect(r.files[3].buffer.equals(PDF)).toBe(true);
    expect(r.refused).toEqual([]);
    const more = S.cleanResult(made([
      { name: 'book.xlsx', type: 'xlsx', base64: b64(XLSX) },
      { name: 'deck.pptx', type: 'pptx', base64: b64(PPTX) },
      { name: 'table.csv', type: 'csv', base64: b64(Buffer.from('a,b\n1,2\n')) },
      { name: 'notes.txt', type: 'txt', base64: b64(Buffer.from('مرحبا')) },
    ]));
    expect(more.files.map((f) => [f.name, f.mime])).toEqual([
      ['book.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['deck.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
      ['table.csv', 'text/csv'],
      ['notes.txt', 'text/plain'],
    ]);
  });

  it('the ending follows the type the sandbox found, not the name the program gave', () => {
    const r = S.cleanResult(made([{ name: 'invoice.pdf.exe', type: 'pdf', base64: b64(PDF) }, { name: '../../etc/x<script>.txt', type: 'png', base64: b64(PNG) }, { name: 'letter.docx', type: 'pdf', base64: b64(PDF) }]));
    expect(r.files.map((f) => f.name)).toEqual(['invoice.pdf', 'x_script_.png', 'letter.pdf']);
  });

  it('content is checked again here: a type that does not match its bytes is refused and named', () => {
    const r = S.cleanResult(made([
      { name: 'fake.pdf', type: 'pdf', base64: b64(Buffer.from('MZ not a pdf')) },
      { name: 'fake.docx', type: 'docx', base64: b64(PDF) },
      { name: 'fake.png', type: 'png', base64: b64(JPEG) },
      { name: 'fake.txt', type: 'txt', base64: b64(Buffer.from([0x61, 0x00, 0x62])) },
      { name: 'fake.svg', type: 'svg', base64: b64(Buffer.from([0xff, 0xfe, 0x3c])) },
      { name: 'run.exe', type: 'exe', base64: b64(Buffer.from('MZ')) },
      { name: 'proto.txt', type: '__proto__', base64: b64(Buffer.from('x')) },
      { name: 'empty.txt', type: 'txt', base64: '' },
      { name: 'nodata.txt', type: 'txt' },
    ]));
    expect(r.files).toEqual([]);
    expect(r.refused).toEqual([
      { name: 'fake.pdf', reason: 'type' }, { name: 'fake.docx', reason: 'type' }, { name: 'fake.png', reason: 'type' },
      { name: 'fake.txt', reason: 'type' }, { name: 'fake.svg', reason: 'type' }, { name: 'run.exe', reason: 'type' },
      { name: 'proto.txt', reason: 'type' }, { name: 'empty.txt', reason: 'empty' }, { name: 'nodata.txt', reason: 'unreadable' },
    ]);
  });

  it('the content checks run here too, so a file the sandbox passed by mistake is still refused and named', () => {
    const rels = '<Relationships><Relationship Id="r1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate" Target="https://example.com/t.dotm" TargetMode="External"/></Relationships>';
    const r = S.cleanResult(made([
      { name: 'js.pdf', type: 'pdf', base64: b64(Buffer.from('%PDF-1.4\n1 0 obj << /OpenAction << /S /J#61vaScript /JS (x) >> >> endobj\n')) },
      { name: 'packed.pdf', type: 'pdf', base64: b64(Buffer.from('%PDF-1.5\n2 0 obj << /Type /ObjStm /N 1 /First 4 >> endobj\n')) },
      { name: 'template.docx', type: 'docx', base64: b64(makeOffice('docx', { 'word/_rels/settings.xml.rels': rels })) },
      { name: 'macro.xlsx', type: 'xlsx', base64: b64(makeOffice('xlsx', { 'xl/vbaProject.bin': 'x' })) },
      { name: 'ole.pptx', type: 'pptx', base64: b64(makeOffice('pptx', { 'ppt/embeddings/oleObject1.bin': 'x' })) },
      { name: 'other.docx', type: 'docx', base64: b64(XLSX) },
      { name: 'script.svg', type: 'svg', base64: b64(Buffer.from('<svg><script>alert(1)</script></svg>')) },
      { name: 'bare.pdf', type: 'pdf', base64: b64(packedPdf()) },
      { name: 'no_table.pdf', type: 'pdf', base64: b64(Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n')) },
      { name: 'formula.csv', type: 'csv', base64: b64(Buffer.from('a,b\n1,=HYPERLINK("https://example.com")\n')) },
      { name: 'list.csv', type: 'csv', base64: b64(Buffer.from('n,phone,note\n"-1,234.50",+44 20 7946 0958,@alice\n')) },
      { name: 'fine.csv', type: 'csv', base64: b64(Buffer.from('a,b\n1,-2\n')) },
    ], [], 0));
    expect(r.files.map((f) => [f.name, f.buffer.toString()])).toEqual([
      ['formula.csv', 'a,b\n1,\'=HYPERLINK("https://example.com")\n'],
      ['list.csv', 'n,phone,note\n"-1,234.50",\'+44 20 7946 0958,\'@alice\n'],
      ['fine.csv', 'a,b\n1,-2\n'],
    ]);
    expect(r.refused).toEqual([
      { name: 'js.pdf', reason: 'pdf_active' }, { name: 'packed.pdf', reason: 'unchecked' }, { name: 'template.docx', reason: 'office_external' },
      { name: 'macro.xlsx', reason: 'macro' }, { name: 'ole.pptx', reason: 'office_active' }, { name: 'other.docx', reason: 'type' },
      { name: 'script.svg', reason: 'svg_active' }, { name: 'bare.pdf', reason: 'unchecked' }, { name: 'no_table.pdf', reason: 'unchecked' },
    ]);
    expect(S.REFUSAL_REASONS.pdf_active).toContain('Links are not allowed in made PDF files');
    const grown = S.cleanResult(made([{ name: 'big.csv', type: 'csv', base64: b64(Buffer.from(`${'x'.repeat(S.LIMITS.OUT_FILE_MAX_BYTES - 6)}\n=1+1\n`)) }]));
    expect(grown.files).toEqual([]);
    expect(grown.refused).toEqual([{ name: 'big.csv', reason: 'too_large' }]);
  });

  it('size and count caps hold here too, and each file left out is named', () => {
    const big = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(S.LIMITS.OUT_FILE_MAX_BYTES)]);
    const r = S.cleanResult(made([{ name: 'big.pdf', type: 'pdf', base64: b64(big) }, ...[1, 2, 3, 4, 5, 6].map((i) => ({ name: `t${i}.txt`, type: 'txt', base64: b64(Buffer.from('x')) }))]));
    expect(r.files.map((f) => f.name)).toEqual(['t1.txt', 't2.txt', 't3.txt', 't4.txt', 't5.txt']);
    expect(r.refused).toEqual([{ name: 'big.pdf', reason: 'too_large' }, { name: 't6.txt', reason: 'too_many' }]);
    const part = pdfFile([Buffer.alloc(3_000_000)]);
    const total = S.cleanResult(made([1, 2, 3].map((i) => ({ name: `p${i}.pdf`, type: 'pdf', base64: b64(part) }))));
    expect(total.files.map((f) => f.name)).toEqual(['p1.pdf', 'p2.pdf']);
    expect(total.refused).toEqual([{ name: 'p3.pdf', reason: 'job_too_large' }]);
    expect(S.LIMITS.OUT_TOTAL_MAX_BYTES * 4 / 3 + S.LIMITS.STDOUT_MAX + S.LIMITS.STDERR_MAX).toBeLessThan(S.LIMITS.MAX_RESPONSE_BYTES);
  });

  it('what the sandbox refused is passed on with its reason, names cleaned, and the count of the rest', () => {
    const r = S.cleanResult(made([], [{ name: 'macro.docx', reason: 'macro' }, { name: 'x.svg', reason: 'svg_active' }, { name: 'a\nb.bin', reason: 'something new' }, null, 'junk'], 4));
    expect(r.refused).toEqual([{ name: 'macro.docx', reason: 'macro' }, { name: 'x.svg', reason: 'svg_active' }, { name: 'a_b.bin', reason: 'unreadable' }]);
    expect(r.refusedMore).toBe(4);
    const long = S.cleanResult(made([], Array.from({ length: 30 }, (_, i) => ({ name: `f${i}.bin`, reason: 'type' })), 2));
    expect(long.refused).toHaveLength(20);
    expect(long.refusedMore).toBe(12);
  });

  it('every reason the sandbox can give has words', () => {
    for (const reason of ['not_a_file', 'empty', 'too_large', 'too_many', 'job_too_large', 'type', 'macro', 'svg_active', 'pdf_active', 'office_external', 'office_active', 'csv_formula', 'unchecked', 'unreadable']) {
      expect(typeof S.REFUSAL_REASONS[reason]).toBe('string');
    }
    expect(Object.keys(S.FILE_TYPES)).toEqual(['png', 'jpeg', 'svg', 'pdf', 'docx', 'xlsx', 'pptx', 'csv', 'txt']);
  });
});
