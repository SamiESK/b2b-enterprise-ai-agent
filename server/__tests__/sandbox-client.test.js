import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const S = require_('../sandboxClient');

const ENV = { SANDBOX_URL: 'http://sandbox:8080' };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('chart')]);

function jsonRes(status, obj, { length } = {}) {
  const body = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj));
  return new Response(body, { status, headers: { 'Content-Type': 'application/json', ...(length != null ? { 'Content-Length': String(length) } : {}) } });
}

const good = {
  ok: true, exit_code: 0, timed_out: false, stopped: null, duration_ms: 812,
  stdout: 'north 6\nsouth 7\n', stdout_truncated: false, stderr: '',
  charts: [{ name: 'by_region.png', base64: PNG.toString('base64') }],
  tables: [{ name: 'totals.csv', csv: 'region,total\nnorth,6\n', truncated: false }],
  dropped: { charts: 0, tables: 0 },
};

describe('where the sandbox is', () => {
  it('is configured only by a valid http(s) SANDBOX_URL', () => {
    expect(S.configured({})).toBe(false);
    expect(S.configured({ SANDBOX_URL: '' })).toBe(false);
    expect(S.configured({ SANDBOX_URL: 'not a url' })).toBe(false);
    expect(S.configured({ SANDBOX_URL: 'file:///etc/passwd' })).toBe(false);
    expect(S.sandboxUrl({ SANDBOX_URL: 'http://sandbox:8080/anything' })).toBe('http://sandbox:8080');
  });

  it('without it, nothing is sent', async () => {
    let called = false;
    await expect(S.runPython({ code: 'print(1)' }, { env: {}, fetchImpl: () => { called = true; } }))
      .rejects.toMatchObject({ code: 'not_configured' });
    expect(called).toBe(false);
  });
});

describe('a run', () => {
  it('posts the code and files and returns a clean result', async () => {
    let sent = null;
    const fetchImpl = async (url, init) => { sent = { url, init }; return jsonRes(200, good); };
    const r = await S.runPython({ code: 'print(1)', files: [{ name: 'a.csv', text: 'x' }, { name: 'b.xlsx', data: Buffer.from('PK') }] },
      { env: ENV, fetchImpl, limiter: new S.Limiter() });
    expect(sent.url).toBe('http://sandbox:8080/run');
    expect(sent.init.method).toBe('POST');
    expect(sent.init.redirect).toBe('error');
    expect(JSON.parse(sent.init.body)).toEqual({ code: 'print(1)', files: [{ name: 'a.csv', text: 'x' }, { name: 'b.xlsx', base64: Buffer.from('PK').toString('base64') }] });
    expect(r.ok).toBe(true);
    expect(r.stdout).toBe('north 6\nsouth 7\n');
    expect(r.charts).toHaveLength(1);
    expect(r.charts[0].name).toBe('by_region.png');
    expect(r.charts[0].buffer.equals(PNG)).toBe(true);
    expect(r.tables).toEqual([{ name: 'totals.csv', csv: 'region,total\nnorth,6\n', truncated: false }]);
  });

  it('a sandbox that does not answer in time is a timeout', async () => {
    const fetchImpl = (url, init) => new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
    const t = Date.now();
    await expect(S.runPython({ code: 'x' }, { env: ENV, fetchImpl, timeoutMs: 50, limiter: new S.Limiter() }))
      .rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('maps the sandbox\'s answers to plain errors', async () => {
    const run = (res) => S.runPython({ code: 'x' }, { env: ENV, fetchImpl: async () => res, limiter: new S.Limiter() });
    await expect(run(jsonRes(503, { error: 'busy' }))).rejects.toMatchObject({ code: 'busy' });
    await expect(run(jsonRes(400, { error: 'bad file name' }))).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('bad file name') });
    await expect(run(jsonRes(413, { error: 'the job is too large' }))).rejects.toMatchObject({ code: 'rejected' });
    await expect(run(jsonRes(500, { error: 'x' }))).rejects.toMatchObject({ code: 'unreachable' });
    await expect(run(jsonRes(200, 'not json'))).rejects.toMatchObject({ code: 'bad_response' });
    await expect(run(jsonRes(200, '[1,2]'))).rejects.toMatchObject({ code: 'bad_response' });
    await expect(S.runPython({ code: 'x' }, { env: ENV, fetchImpl: async () => { throw new TypeError('fetch failed'); }, limiter: new S.Limiter() }))
      .rejects.toMatchObject({ code: 'unreachable' });
  });
});

describe('what comes back is capped', () => {
  it('a declared body over the cap is refused before it is read', async () => {
    const res = jsonRes(200, good, { length: S.LIMITS.MAX_RESPONSE_BYTES + 1 });
    await expect(S.runPython({ code: 'x' }, { env: ENV, fetchImpl: async () => res, limiter: new S.Limiter() }))
      .rejects.toMatchObject({ code: 'too_large' });
  });

  it('a streamed body is cut off as soon as it passes the cap', async () => {
    let pulled = 0;
    const body = new ReadableStream({
      pull(c) { pulled++; c.enqueue(new Uint8Array(1024)); if (pulled > 50) c.close(); },
    });
    const res = new Response(body, { status: 200 });
    await expect(S.readCapped(res, 4096)).rejects.toMatchObject({ code: 'too_large' });
    expect(pulled).toBeLessThan(10);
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
