import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { _coalescedSlider } from '../../shared/coalesced-slider.js';

// ── Why this file exists ─────────────────────────────────────────────────────
//
// Both strip-scale sliders answered "input fires faster than the round trip"
// with `if (inFlight) return`, which does not defer a value — it destroys it.
// During a fast drag most ticks were thrown away and the window resized only
// when a round trip happened to be free, so the panel arrived in bursts
// instead of tracking the thumb.
//
// This is a plain ES module with no DOM beyond requestAnimationFrame, so the
// rule it encodes — KEEP THE NEWEST, SEND WHEN FREE — is tested by running it.

/** Run every queued frame callback until none are left. */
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

/** A send that resolves only when the test says so. */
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
    expect(calls).toHaveLength(0);   // nothing synchronous
    await flush(1);
    expect(calls.map(c => c.args[0])).toEqual([1.0]);
  });

  it('collapses a burst inside one frame to the newest value', async () => {
    // The intermediate values are superseded; sending them would move the
    // window backwards through positions the user has already left.
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send);
    push(1.0); push(1.1); push(1.2); push(1.35);
    await flush(1);
    expect(calls.map(c => c.args[0])).toEqual([1.35]);
  });

  it('does not drop what arrives while a send is out', async () => {
    // THE WHOLE BUG. The old code returned early here and the value was gone.
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send);
    push(1.0);
    await flush(1);
    expect(calls).toHaveLength(1);

    push(1.1); push(1.2);            // both arrive mid-flight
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
    // The old code needed a `change` handler to re-send precisely because the
    // value the user stopped on was usually one of the discarded ones.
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
    // The overlay's copy carries a `preview` flag alongside the value.
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send);
    push(1.2, true);
    await flush(1);
    expect(calls[0].args).toEqual([1.2, true]);
  });

  it('reports what was actually applied, not what was asked', async () => {
    // Main clamps; the label must show the clamped value.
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
    // A dropped frame, not a broken drag.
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
    // No standing rAF loop burning a frame callback forever.
    const { send, calls } = deferredSend();
    const push = _coalescedSlider(send);
    push(1.0);
    await flush(1);
    calls[0].resolve(1.0);
    await flush(4);
    expect(frames).toHaveLength(0);
  });
});
