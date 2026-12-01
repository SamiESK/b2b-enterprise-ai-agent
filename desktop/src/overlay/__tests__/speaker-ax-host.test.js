import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * axHost.js — the main side of the Mac meeting reader's own thread. The walk
 * runs there so it never holds the main process's thread (every window, the
 * input hook). Its promises never reject and never hang: null is "nothing
 * read". A thread that stops answering is replaced; one that cannot start at
 * all means walking here, the old way, so the names still come.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const { createAxHost, REQUEST_TIMEOUT_MS, IDLE_STOP_MS } = req(path.join(D, 'lib/speakerDrivers/axHost.js'));

function fakeWorker(answer) {
  const w = new EventEmitter();
  w.sent = [];
  w.terminated = false;
  w.postMessage = (msg) => {
    w.sent.push(msg);
    const r = answer(msg);
    if (r !== undefined) setTimeout(() => w.emit('message', { id: msg.id, ...r }), 5);
  };
  w.terminate = () => { w.terminated = true; setTimeout(() => w.emit('exit', 1), 0); };
  w.unref = () => {};
  return w;
}
const quiet = { log: () => {}, warn: () => {} };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('requests go to the thread and come back', () => {
  it('one thread, started on first use; each answer finds its own request', async () => {
    const workers = [];
    const host = createAxHost({
      workerPath: 'w.js', workerData: { version: '1' }, log: quiet,
      spawn: (file, data) => { const w = fakeWorker((m) => ({ ok: true, result: { op: m.op, pid: m.pid, target: m.target } })); w.file = file; w.data = data; workers.push(w); return w; },
      runInProcess: () => { throw new Error('not here'); },
    });
    const a = host.probe(1, { maxNodes: 5 }, { sample: true }, 'meet_mac');
    const b = host.scan(2, {});
    await vi.advanceTimersByTimeAsync(10);
    expect(await a).toEqual({ op: 'probe', pid: 1, target: 'meet_mac' });
    expect(await b).toEqual({ op: 'scan', pid: 2, target: undefined });
    expect(workers.length).toBe(1);
    expect(workers[0].file).toBe('w.js');
    expect(workers[0].data).toEqual({ version: '1' });
    expect(workers[0].sent[0]).toMatchObject({ op: 'probe', pid: 1, cfg: { maxNodes: 5 }, opts: { sample: true }, target: 'meet_mac' });
  });

  it('a failed request is null, not a rejection', async () => {
    const host = createAxHost({ workerPath: 'w.js', log: quiet, spawn: () => fakeWorker(() => ({ ok: false, error: 'boom' })), runInProcess: () => null });
    const p = host.probe(1, {}, {}, 'zoom_mac');
    await vi.advanceTimersByTimeAsync(10);
    expect(await p).toBeNull();
  });
});

describe('a thread that stops answering is replaced, never waited on forever', () => {
  it('no answer in time → null, the thread terminated, the next request starts a new one', async () => {
    const workers = [];
    let answer = false;
    const host = createAxHost({
      workerPath: 'w.js', log: quiet,
      spawn: () => { const w = fakeWorker(() => (answer ? { ok: true, result: 'fresh' } : undefined)); workers.push(w); return w; },
      runInProcess: () => null,
    });
    const p = host.probe(1, {}, {}, 'meet_mac');
    await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 10);
    expect(await p).toBeNull();
    expect(workers[0].terminated).toBe(true);
    answer = true;
    const q = host.probe(1, {}, {}, 'meet_mac');
    await vi.advanceTimersByTimeAsync(10);
    expect(await q).toBe('fresh');
    expect(workers.length).toBe(2);
  });

  it('a thread that exits answers everything it held with null', async () => {
    let w;
    const host = createAxHost({ workerPath: 'w.js', log: quiet, spawn: () => (w = fakeWorker(() => undefined)), runInProcess: () => null });
    const p = host.probe(1, {}, {}, 'meet_mac');
    w.emit('exit', 1);
    expect(await p).toBeNull();
  });

  it('stopped after a quiet spell, started again when needed', async () => {
    const workers = [];
    const host = createAxHost({ workerPath: 'w.js', log: quiet, spawn: () => { const w = fakeWorker(() => ({ ok: true, result: 1 })); workers.push(w); return w; }, runInProcess: () => null });
    const p = host.probe(1, {}, {}, 'meet_mac');
    await vi.advanceTimersByTimeAsync(10);
    await p;
    await vi.advanceTimersByTimeAsync(IDLE_STOP_MS + 10);
    expect(workers[0].terminated).toBe(true);
    const q = host.probe(1, {}, {}, 'meet_mac');
    await vi.advanceTimersByTimeAsync(10);
    expect(await q).toBe(1);
    expect(workers.length).toBe(2);
  });
});

describe('when no thread can be started, the walk runs here, the old way', () => {
  it('falls back for good, and still never rejects', async () => {
    const ran = [];
    const host = createAxHost({
      workerPath: 'w.js', log: quiet,
      spawn: () => { throw new Error('no worker_threads'); },
      runInProcess: (op, args) => { ran.push([op, args.pid]); if (args.pid === 3) throw new Error('walk threw'); return 'here'; },
    });
    expect(await host.probe(1, {}, {}, 'meet_mac')).toBe('here');
    expect(await host.scan(2, {})).toBe('here');
    expect(await host.probe(3, {}, {}, 'meet_mac')).toBeNull();
    expect(ran).toEqual([['probe', 1], ['scan', 2], ['probe', 3]]);
    expect(host._state().inProcess).toBe(true);
  });
});
