import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { _coalescedSlider } from '../../shared/coalesced-slider.js';


let frames;
const flush = async (rounds = 12) => {
  for (let i = 0; i < rounds; i++) {
    const due = frames.splice(0, frames.length);
    due.forEach((fn) => fn());
    await Promise.resolve();
    await Promise.resolve();
  }
};

beforeEach(() => {
  frames = [];
  vi.stubGlobal('requestAnimationFrame', (fn) => { frames.push(fn); return frames.length; });
});

afterEach(() => { vi.unstubAllGlobals(); });

function deferredSend() {
  const calls = [];
  const send = (...args) => {
    let resolve;
    const p = new Promise((r) => { resolve = r; });
    calls.push({ args, resolve });
    return p;
  };
  return { send, calls };
}

describe('keep the newest, send when free', () => {
  it('sends the value once a frame comes round', async () => {
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send);
    push(1.0);
    expect(calls).toHaveLength(0);
    await flush(1);
    expect(calls.map(c => c.args[0])).toEqual([1.0]);
  });

  it('collapses a burst inside one frame to the newest value', async () => {
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send);
    push(1.0); push(1.1); push(1.2); push(1.35);
    await flush(1);
    expect(calls.map(c => c.args[0])).toEqual([1.35]);
  });

  it('does not drop what arrives while a send is out', async () => {
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send);
    push(1.0);
    await flush(1);
    expect(calls).toHaveLength(1);

    push(1.1); push(1.2);
    await flush(2);
    expect(calls, 'nothing may go out while the first is unresolved').toHaveLength(1);

    calls[0].resolve(1.0);
    await flush(2);
    expect(calls.map(c => c.args[0])).toEqual([1.0, 1.2]);
  });

  it('never has two sends in flight at once', async () => {
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send);
    for (let i = 0; i < 20; i++) { push(1 + i / 100); await flush(1); }
    expect(calls).toHaveLength(1);
  });

  it('always lands on the final value of a drag', async () => {
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send);
    push(1.0);
    await flush(1);
    for (let i = 0; i < 30; i++) push(1 + i / 100);
    calls[0].resolve(1.0);
    await flush(4);
    expect(calls[calls.length - 1].args[0]).toBeCloseTo(1.29);
  });

  it('passes the extra arguments through', async () => {
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send);
    push(1.2, true);
    await flush(1);
    expect(calls[0].args).toEqual([1.2, true]);
  });

  it('reports what was actually applied, not what was asked', async () => {
    const applied = [];
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send, (v) => applied.push(v));
    push(9.9);
    await flush(1);
    calls[0].resolve(1.4);
    await flush(2);
    expect(applied).toEqual([1.4]);
  });

  it('does not report a send that answered with nothing', async () => {
    const applied = [];
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send, (v) => applied.push(v));
    push(1.2);
    await flush(1);
    calls[0].resolve(undefined);
    await flush(2);
    expect(applied).toEqual([]);
  });

  it('keeps going after a failed send', async () => {
    const calls = [];
    const push = _coalescedSlider((v) => {
      calls.push(v);
      return calls.length === 1 ? Promise.reject(new Error('nope')) : Promise.resolve(v);
    });
    push(1.0);
    await flush(2);
    push(1.2);
    await flush(3);
    expect(calls).toEqual([1.0, 1.2]);
  });

  it('goes quiet when the drag stops', async () => {
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send);
    push(1.0);
    await flush(1);
    calls[0].resolve(1.0);
    await flush(4);
    expect(frames).toHaveLength(0);
  });
});
