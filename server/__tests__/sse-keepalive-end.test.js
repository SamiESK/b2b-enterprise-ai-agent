import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const { keepAlive } = require_(path.resolve(SERVER, 'sseKeepAlive.js'));
const AI = readFileSync(path.resolve(SERVER, 'routes/ai.js'), 'utf8');

function fakeRes() {
  const res = new EventEmitter();
  res.writableEnded = false;
  res.destroyed = false;
  res.written = [];
  res.write = vi.fn((chunk) => {
    if (res.writableEnded) {
      const err = Object.assign(new Error('write after end'), { code: 'ERR_STREAM_WRITE_AFTER_END' });
      process.nextTick(() => res.emit('error', err));
      return false;
    }
    res.written.push(chunk);
    return true;
  });
  res.end = () => { res.writableEnded = true; };
  return res;
}

describe('the keep-alive never writes to a response that has ended', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('writes a comment every 15 s while the response is open', () => {
    const res = fakeRes();
    const t = keepAlive(res);
    vi.advanceTimersByTime(45000);
    expect(res.written).toEqual([':hb\n\n', ':hb\n\n', ':hb\n\n']);
    clearInterval(t);
  });

  it('an ended response that is still flushing gets no write, and the timer stops', () => {
    const res = fakeRes();
    keepAlive(res);
    vi.advanceTimersByTime(15000);
    res.end();
    vi.advanceTimersByTime(60000);
    expect(res.write).toHaveBeenCalledTimes(1);
  });

  it('stops on finish and on close', () => {
    for (const ev of ['finish', 'close']) {
      const res = fakeRes();
      keepAlive(res);
      res.emit(ev);
      vi.advanceTimersByTime(60000);
      expect(res.write, ev).not.toHaveBeenCalled();
    }
  });

  it('a late error on the response is handled, not thrown', () => {
    const res = fakeRes();
    keepAlive(res);
    expect(res.listenerCount('error')).toBeGreaterThan(0);
    expect(() => res.emit('error', Object.assign(new Error('write after end'), { code: 'ERR_STREAM_WRITE_AFTER_END' }))).not.toThrow();
  });

  it('a destroyed response gets no write', () => {
    const res = fakeRes();
    keepAlive(res);
    res.destroyed = true;
    vi.advanceTimersByTime(30000);
    expect(res.write).not.toHaveBeenCalled();
  });
});

describe('the streaming routes use it and stop it before they end', () => {
  it('both streaming routes start the keep-alive through the helper', () => {
    expect(AI.match(/const _heartbeat = keepAlive\(res\);/g)).toHaveLength(2);
    expect(AI).not.toMatch(/setInterval\(\(\) => \{ try \{ res\.write\(':hb/);
  });

  it('every res.end() in a streaming route follows a stopped timer', () => {
    const lines = AI.split('\n');
    const starts = lines.map((l, i) => (l.includes('const _heartbeat = keepAlive(res);') ? i : -1)).filter((i) => i >= 0);
    expect(starts).toHaveLength(2);
    const routeEnd = (from) => {
      const next = lines.findIndex((l, i) => i > from && /^router\.(post|get|put|delete)\(/.test(l));
      return next === -1 ? lines.length : next;
    };
    for (const start of starts) {
      const stop = routeEnd(start);
      for (let i = start; i < stop; i++) {
        if (!/res\.end\(\)/.test(lines[i])) continue;
        const near = lines.slice(Math.max(start, i - 2), i + 1).join('\n');
        expect(near, `line ${i + 1}`).toMatch(/clearInterval\(_heartbeat\)/);
      }
    }
  });
});
