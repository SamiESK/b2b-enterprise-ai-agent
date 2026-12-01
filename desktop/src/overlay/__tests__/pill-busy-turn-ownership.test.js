import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const PILL  = read('ipc/pill.js');
const FLOAT = read('floating-btn.js');
const STRIP = read('ipc/strip.js');
const SHORT = read('lib/shortcuts.js');

/**
 * "IT JUST ALWAYS DOES THINKING."
 *
 * Reported from the field: the pill enters its narrating (BUSY) state and never
 * leaves. Reproduced by firing commands back to back while one is still
 * streaming. The captured log shows the collapsed glass shaped to the `busy`
 * rung at 03:23:34 and still there 52 seconds later, sized to a phase label the
 * window no longer fits ("busy rung is 415px wide in a 300px window").
 *
 * TWO INDEPENDENT LATCHES, both single globals shared by concurrent turns:
 *
 *   1. main — `state._deferStripExpand`. `_endPillBusy()` bailed on it being
 *      false, so it decided BOTH "should I expand the strip" and "should I
 *      release the pill". But floating-btn.js puts the renderer into S.BUSY on
 *      EVERY hand-off, whether or not main chose to narrate there. A turn that
 *      opened the strip immediately (strip already expanded — i.e. exactly the
 *      back-to-back case) therefore set the flag false and never sent
 *      `pill-busy-end` at all. The renderer had no other way out.
 *
 *   2. renderer — `_lastPhase`, never cleared. `surface-state.js` replays it
 *      through `onRepaint` whenever a turn is active and the surface changes
 *      rung, and reroutes every collapse to `busy` while `turnActive`. So each
 *      time the strip closed, a finished turn's narration came back.
 *
 * Source assertions: this needs a live Electron main process, a real strip
 * window and a real server stream.
 */

describe('one turn owns the pill', () => {
  it('mints a turn id per command and can tell a stale handler from the live one', () => {
    expect(PILL).toMatch(/const myTurn = \+\+state\.pillTurnSeq;/);
    expect(PILL).toMatch(/const _isCurrentTurn = \(\) => state\.pillTurnSeq === myTurn;/);
  });

  it('claims the pill on EVERY hand-off, not only when main narrates', () => {
    // The renderer goes busy unconditionally (floating-btn.js, below), so the
    // debt is unconditional too. Tying it to _pillCanNarrate is the bug.
    const claim = PILL.slice(PILL.indexOf('state._deferStripExpand = !!_pillCanNarrate;'));
    const upToBranch = claim.slice(0, claim.indexOf('if (!_pillCanNarrate) {'));
    expect(upToBranch).toMatch(/state\._pillBusyTurn = myTurn;/);
  });

  it('releases the pill unconditionally — the expand flag only gates the expand', () => {
    const fn = PILL.slice(PILL.indexOf('const _endPillBusy = () => {'));
    const body = fn.slice(0, fn.indexOf('\n    };'));
    // The release is guarded by OWNERSHIP…
    expect(body).toMatch(/if \(state\._pillBusyTurn === myTurn\) \{/);
    expect(body).toMatch(/sendToStrip\('pill-busy-end'\);/);
    // …and the send must come BEFORE any _deferStripExpand bail, or the
    // already-expanded turn never releases (this is the reported bug).
    expect(body.indexOf("sendToStrip('pill-busy-end')"))
      .toBeLessThan(body.indexOf('state._deferStripExpand'));
  });

  it('lets only the owning turn paint the pill', () => {
    // A stale turn's status/model events must not caption a pill a newer turn
    // is narrating into.
    const statusRelays = PILL.match(/state\._pillBusyTurn === myTurn && state\._deferStripExpand/g) || [];
    expect(statusRelays.length, 'both the status and model_used relays').toBe(2);
  });

  it('stops a superseded turn rendering into a thread it no longer owns', () => {
    // Two live streams appending to the same bubble interleave character by
    // character — the garbled output behind "it freaks out".
    const stream = PILL.slice(PILL.indexOf('const startStreaming = async () =>'));
    const loop = stream.slice(stream.indexOf('for await (const event of stream) {'));
    expect(loop.slice(0, 2200)).toMatch(/if \(!_isCurrentTurn\(\)\) \{[\s\S]*?break;/);
  });

  it('pays the pill back on the superseded exit too', () => {
    // The streaming turn's own finally, not the first one in the file (the
    // media pause has one too, far above).
    const at = PILL.indexOf('} finally {', PILL.indexOf('const startStreaming = async () =>'));
    const fin = PILL.slice(at, at + 1200);
    expect(fin).toMatch(/if \(_cancelled\(\) \|\| !_isCurrentTurn\(\)\) _endPillBusy\(\);/);
  });

  it('releases when the strip window is gone and startStreaming never runs', () => {
    const branch = PILL.slice(PILL.indexOf('miniStripWindow not available'));
    expect(branch.slice(0, 400)).toMatch(/state\._pillBusyTurn = 0;/);
  });
});

describe('cancellation survives the next command', () => {
  it('no longer resets the shared abort flag at the top of a stream', () => {
    // `state.activeAiStreamAborted = false` here meant firing a second command
    // silently un-cancelled the first — the stopped answer resumed rendering
    // and kept typing into the user's app.
    expect(PILL).not.toMatch(/state\.activeAiStreamAborted = false/);
  });

  it('is monotonic instead: a turn is cancelled iff the stop was aimed at it or later', () => {
    expect(PILL).toMatch(
      /const _cancelled = \(\) => state\.activeAiStreamAborted && state\.aiStreamAbortedTurn >= myTurn;/
    );
  });

  it('both stop paths record which turn they meant', () => {
    expect(STRIP, "the strip's stop button").toMatch(/state\.aiStreamAbortedTurn = state\.pillTurnSeq;/);
    expect(SHORT, 'Escape').toMatch(/state\.aiStreamAbortedTurn = state\.pillTurnSeq;/);
  });

  it('keeps the request handle per turn so a stop cannot miss an older socket', () => {
    expect(PILL).toMatch(/let _myReq = null;/);
    const drop = PILL.slice(PILL.indexOf('const _dropMyReq = () => {'), PILL.indexOf('const _dropMyReq = () => {') + 320);
    // Clear the shared pointer BEFORE nulling the local, or the comparison
    // reads null against null and the global keeps a destroyed request.
    expect(drop.indexOf('state.activeAiStreamReq = null')).toBeLessThan(drop.indexOf('_myReq = null;'));
  });

  it('declares them where `finally` can see them', () => {
    // They were originally inside the try block, which is a ReferenceError the
    // moment the finally runs.
    expect(PILL.indexOf('const _cancelled = ()')).toBeLessThan(PILL.indexOf('const startStreaming = async () =>'));
    expect(PILL.indexOf('const _dropMyReq = ()')).toBeLessThan(PILL.indexOf('const startStreaming = async () =>'));
  });
});

describe('a finished turn cannot be resurrected by a repaint', () => {
  it('clears the last phase when the turn ends', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function returnToIdle() {'), FLOAT.indexOf('cancelBtn.addEventListener'));
    expect(fn).toMatch(/_lastPhase = null;/);
    expect(fn).toMatch(/_lastPhaseSig = '';/);
  });

  it('still replays the live turn mid-flight — that hook is why the field exists', () => {
    expect(FLOAT).toMatch(/onRepaint\(\(\) => \{ if \(_lastPhase\) setPillStatus\(_lastPhase\); \}\)/);
  });
});

describe('the renderer refuses to be stranded, whatever main does', () => {
  it('caps how long BUSY may live without a new phase', () => {
    const m = FLOAT.match(/const BUSY_STALL_MS = ([\d_]+);/);
    expect(m, 'named, not a magic number').toBeTruthy();
    const ms = Number(m[1].replace(/_/g, ''));
    // Long enough that a slow file-generation turn narrating every few seconds
    // is never interrupted; short enough that a dead pill is not the user's
    // problem for the rest of the session.
    expect(ms).toBeGreaterThanOrEqual(30_000);
    expect(ms).toBeLessThanOrEqual(180_000);
  });

  it('arms on entry to BUSY, before any phase has landed', () => {
    // The hand-off enters BUSY with a placeholder; if the server never sends a
    // status at all, setPillStatus is never called again.
    const setState = FLOAT.slice(FLOAT.indexOf('function setState(state, opts = {}) {'));
    const body = setState.slice(0, setState.indexOf('\nfunction ', 1));   // to the next function
    expect(body).toMatch(/\} else if \(_prev !== S\.BUSY\) \{[\s\S]*?_armBusyStall\(\);/);
  });

  it('re-arms only when the phase actually changes', () => {
    // Re-arming on every setPillStatus would let the repaint hook keep a dead
    // turn's watchdog alive indefinitely — the exact thing it exists to catch.
    const fn = FLOAT.slice(FLOAT.indexOf('function setPillStatus('), FLOAT.indexOf('function setPillStatus(') + 500);
    expect(fn).toMatch(/if \(_sig !== _lastPhaseSig\) \{ _lastPhaseSig = _sig; _armBusyStall\(\); \}/);
  });

  it('disarms on every exit from BUSY', () => {
    const setState = FLOAT.slice(FLOAT.indexOf('function setState(state, opts = {}) {'));
    const body = setState.slice(0, setState.indexOf('\nfunction ', 1));   // to the next function
    expect(body).toMatch(/if \(state !== S\.BUSY\) \{[\s\S]*?_clearBusyStall\(\);/);
  });

  it('says so in the console when it fires, because it firing means a real bug', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function _armBusyStall()'), FLOAT.indexOf('function _clearBusyStall()'));
    expect(fn).toMatch(/console\.warn/);
    // And it must not yank a surface that has already moved on.
    expect(fn).toMatch(/if \(cur !== S\.BUSY\) return;/);
  });
});
