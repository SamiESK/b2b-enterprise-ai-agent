// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

// ── Hold to talk, double-tap for hands-free (lib/voiceGesture.js) ───────────
//
// "you can double tap the hotkey to make it hands free and it shows the x,
// waveform and checkmark. but if you hold it, its push to talk." The press
// decides, not a setting: held past 300 ms is push to talk; two taps within
// 350 ms is hands-free; one tap is nothing. The take starts at the first key
// down either way, so a hold keeps its first words and a double-tap keeps the
// take it already has.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const VG = require_(path.join(D, 'lib', 'voiceGesture.js'));

function harness(opts = {}) {
  let clock = 10_000;
  const timers = [];
  const log = [];
  let ids = 0;
  const g = VG.createVoiceGesture({
    now: () => clock,
    setTimer: (fn, ms) => { const t = { fn, at: clock + ms, done: false }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.done = true; },
    newTakeId: () => ++ids,
    onStart: ({ takeId, downAt }) => { log.push(['start', takeId, downAt]); return opts.refuse && opts.refuse() ? false : true; },
    onLock: ({ takeId, auto }) => log.push(['lock', takeId, auto]),
    onHoldEnd: ({ takeId, missed }) => log.push(['holdEnd', takeId, missed]),
    onTapAlone: ({ takeId }) => log.push(['tapAlone', takeId]),
    onStop: ({ takeId, reason }) => log.push(['stop', takeId, reason]),
    othersTake: () => !!(opts.others && opts.others()),
    canSeeRelease: () => !(opts.blind && opts.blind()),
  });
  const advance = (ms) => {
    const end = clock + ms;
    for (;;) {
      const due = timers.filter((t) => !t.done && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clock = due.at; due.done = true; due.fn();
    }
    clock = end;
  };
  return {
    g, log, advance,
    get clock() { return clock; },
    down: () => g.press(clock),
    up: () => g.release(clock),
    names: () => log.map((e) => e[0]),
  };
}

describe('hold: push to talk', () => {
  it('starts at the key-down and ends at the release', () => {
    const h = harness();
    const t0 = h.clock;
    h.down();
    expect(h.log).toEqual([['start', 1, t0]]);
    expect(h.g.phase).toBe('held');
    h.advance(1800);
    h.up();
    expect(h.log).toEqual([['start', 1, t0], ['holdEnd', 1, false]]);
    expect(h.g.phase).toBe('idle');
  });

  it('a press held 301 ms is a hold; 300 ms is still a tap', () => {
    const a = harness(); a.down(); a.advance(301); a.up();
    expect(a.names()).toEqual(['start', 'holdEnd']);
    const b = harness(); b.down(); b.advance(300); b.up();
    expect(b.names()).toEqual(['start']);
    expect(b.g.phase).toBe('tapped');
  });

  it("the key's own auto-repeat while held is not another press", () => {
    const h = harness();
    h.down();
    for (let i = 0; i < 30; i++) { h.advance(35); h.down(); }
    h.advance(500);
    h.up();
    expect(h.names()).toEqual(['start', 'holdEnd']);
  });
});

describe('double-tap: hands-free', () => {
  it('a second press within 350 ms of the release locks the same take', () => {
    const h = harness();
    h.down(); h.advance(110); h.up();
    h.advance(180); h.down();
    expect(h.log).toEqual([['start', 1, 10_000], ['lock', 1, false]]);
    expect(h.g.phase).toBe('locked');
    h.advance(90); h.up();
    expect(h.g.phase).toBe('locked');   // the lock press's release changes nothing
    expect(h.names()).toEqual(['start', 'lock']);
  });

  it('the next press finishes it, and that press release is nothing', () => {
    const h = harness();
    h.down(); h.advance(100); h.up(); h.advance(150); h.down(); h.advance(80); h.up();
    h.advance(6000);
    h.down();
    expect(h.log.at(-1)).toEqual(['stop', 1, 'press']);
    expect(h.g.phase).toBe('idle');
    h.advance(120); h.up();
    expect(h.names()).toEqual(['start', 'lock', 'stop']);
  });

  it('a third tap right on the heels of the lock is the double-tap bouncing, not stop', () => {
    const h = harness();
    h.down(); h.advance(90); h.up(); h.advance(100); h.down(); h.advance(40); h.up();
    h.advance(60); h.down();   // 100 ms after the lock
    expect(h.names()).toEqual(['start', 'lock']);
    h.advance(50); h.up();
    h.advance(400); h.down();
    expect(h.names()).toEqual(['start', 'lock', 'stop']);
  });

  it('349 ms after the release still locks; past 350 ms the first take is thrown away and a new one starts', () => {
    const a = harness();
    a.down(); a.advance(100); a.up(); a.advance(349); a.down();
    expect(a.names()).toEqual(['start', 'lock']);

    const b = harness();
    b.down(); b.advance(100); b.up(); b.advance(351); b.down();
    expect(b.log).toEqual([['start', 1, 10_000], ['tapAlone', 1], ['start', 2, 10_451]]);
    expect(b.g.phase).toBe('held');
  });
});

describe('one tap: nothing', () => {
  it('is thrown away 350 ms after the release', () => {
    const h = harness();
    h.down(); h.advance(120); h.up();
    h.advance(349);
    expect(h.names()).toEqual(['start']);
    h.advance(1);
    expect(h.log).toEqual([['start', 1, 10_000], ['tapAlone', 1]]);
    expect(h.g.phase).toBe('idle');
  });
});

describe('the other ways a press is spent', () => {
  it('while another take records (the pill button, the other hotkey) a press stops it and starts nothing', () => {
    let others = true;
    const h = harness({ others: () => others });
    h.down();
    expect(h.log).toEqual([['stop', 0, 'other']]);
    others = false;
    h.advance(400); h.up();
    expect(h.names()).toEqual(['stop']);   // its release is nothing
    h.advance(500); h.down();
    expect(h.names()).toEqual(['stop', 'start']);
  });

  it('a start the caller refuses (a busy pill, the press gate) leaves nothing behind', () => {
    let refuse = true;
    const h = harness({ refuse: () => refuse });
    h.down(); h.advance(500); h.up();
    expect(h.names()).toEqual(['start']);
    expect(h.g.phase).toBe('idle');
    refuse = false;
    h.advance(500); h.down(); h.advance(900); h.up();
    expect(h.names()).toEqual(['start', 'start', 'holdEnd']);
  });

  it('without releases to see, a take locks at once: press to start, press to stop', () => {
    const h = harness({ blind: () => true });
    h.down();
    expect(h.log).toEqual([['start', 1, 10_000], ['lock', 1, true]]);
    h.advance(3000); h.down();
    expect(h.log.at(-1)).toEqual(['stop', 1, 'press']);
  });

  it('a release that never came: the next press after a quiet spell ends the hold', () => {
    const h = harness();
    h.down();
    h.advance(4000);
    h.down();   // no repeats in between: the key went up unseen and down again
    expect(h.log.at(-1)).toEqual(['holdEnd', 1, true]);
    expect(h.g.phase).toBe('idle');
    h.advance(200); h.up();
    expect(h.names()).toEqual(['start', 'holdEnd']);
  });
});

describe('abandon(): the key was part of a shortcut after all', () => {
  // Dictation on Right Option, Command on ⌥Z pressed with the right Option key:
  // Option alone for 150 ms started a dictation, then Z arrived. The dictation
  // was never meant; it goes quietly and Command starts instead.
  function withAbandon() {
    const h = harness();
    const dropped = [];
    const g = VG.createVoiceGesture({
      now: () => h.clock,
      setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (t) => clearTimeout(t),
      newTakeId: () => 7,
      onStart: () => true,
      onAbandon: ({ takeId }) => dropped.push(takeId),
    });
    return { h, g, dropped };
  }

  it('drops a young take quietly, and its release is nothing', () => {
    const { h, g, dropped } = withAbandon();
    g.press(h.clock);
    h.advance(250);
    expect(g.abandon({ maxAgeMs: 800 })).toBe(true);
    expect(dropped).toEqual([7]);
    expect(g.phase).toBe('idle');
    h.advance(400);
    g.release(h.clock);
    expect(g.phase).toBe('idle');
  });

  it('never drops a take held longer than that: someone is talking', () => {
    const { h, g, dropped } = withAbandon();
    g.press(h.clock);
    h.advance(2500);
    expect(g.abandon({ maxAgeMs: 800 })).toBe(false);
    expect(dropped).toEqual([]);
    expect(g.phase).toBe('held');
  });

  it('nothing to drop when no take is running', () => {
    const { g, dropped } = withAbandon();
    expect(g.abandon({ maxAgeMs: 800 })).toBe(false);
    expect(dropped).toEqual([]);
  });
});

describe('ended(): the take finished some other way', () => {
  it('✓ / × / Esc while hands-free: the next press starts a new take', () => {
    const h = harness();
    h.down(); h.advance(100); h.up(); h.advance(100); h.down(); h.advance(60); h.up();
    expect(h.g.ended(1)).toBe(true);
    expect(h.g.phase).toBe('idle');
    h.advance(800); h.down();
    expect(h.log.at(-1)).toEqual(['start', 2, h.clock]);
  });

  it('Esc during a hold: the release that follows ends nothing', () => {
    const h = harness();
    h.down(); h.advance(700);
    h.g.ended(1);
    h.advance(300); h.up();
    expect(h.names()).toEqual(['start']);
  });

  it('Esc between the taps: the wait for a second tap is dropped', () => {
    const h = harness();
    h.down(); h.advance(100); h.up();
    h.g.ended(1);
    h.advance(1000);
    expect(h.names()).toEqual(['start']);
  });

  it('a late idle from the last take does not end the next one', () => {
    const h = harness();
    h.down(); h.advance(100); h.up(); h.advance(400);   // take 1 thrown away
    h.down();                                          // take 2, held
    expect(h.g.ended(1)).toBe(false);
    expect(h.g.phase).toBe('held');
    h.advance(900); h.up();
    expect(h.log.at(-1)).toEqual(['holdEnd', 2, false]);
  });
});
