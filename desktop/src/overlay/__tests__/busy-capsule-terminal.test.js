import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const PILL = read('ipc/pill.js');
const MIC  = read('src/strip/mic.js');
const IPCH = read('src/strip/ipc-handlers.js');

/**
 * "PROCESSING…" FOREVER, WITH NO WAY OUT BUT RESTARTING THE APP.
 *
 * The strip's listening/processing capsule was SHOWN by an explicit push from
 * main (`strip-show-processing`) and HIDDEN by nothing of the kind. It came down
 * only as a side effect of the `strip-user-message` bubble — which main queues
 * only when there is a transcript, and windowManager delivers only when it
 * expands the strip. Three subsystems had to agree, in order, for a spinner to
 * stop turning.
 *
 * Every gap in that chain stranded it permanently:
 *   - a silent recording (no transcript → nothing queued → nothing delivered)
 *   - a stream that errored before its terminal reveal
 *   - a turn the user cancelled (the abort branch skipped the reveal entirely)
 *   - the strip window still loading when did-finish-load never came
 *
 * And the one IPC actually NAMED `strip-hide-listening` was unreachable:
 * `pill-start-stream` sets `stripRelayMode = false` one line BEFORE it shows the
 * capsule, while both senders guard on that flag being true.
 *
 * Source assertions: this needs a live Electron main process, a real strip
 * window and a real server stream.
 */

describe('the hide is as explicit as the show', () => {
  it('main has one unconditional way to take the capsule down', () => {
    expect(PILL).toMatch(/function _clearStripBusyCapsule\(\)/);
    const fn = PILL.slice(PILL.indexOf('function _clearStripBusyCapsule()'), PILL.indexOf('function _clearStripBusyCapsule()') + 400);
    expect(fn).toMatch(/send\('strip-hide-listening'\)/);
    // No stripRelayMode in it — that flag is the reason the old senders were dead.
    expect(fn).not.toMatch(/stripRelayMode/);
  });

  it('no longer gates the hide on a flag that is always false by then', () => {
    // pill-start-stream: `state.stripRelayMode = false` … then show-processing.
    // Any hide guarded on stripRelayMode after that point can never fire.
    const idle = PILL.slice(PILL.indexOf('ipcMain.on("floating-pill-idle"'), PILL.indexOf('ipcMain.on("paste-snippet"'));
    expect(idle).toMatch(/_clearStripBusyCapsule\(\);/);
    // The call must sit OUTSIDE the stripRelayMode block.
    const guardEnd = idle.indexOf('}', idle.indexOf('if (state.stripRelayMode)'));
    expect(idle.indexOf('_clearStripBusyCapsule()')).toBeGreaterThan(guardEnd);
  });
});

describe('every exit clears it', () => {
  it('clears on a silent recording, where no bubble is ever queued', () => {
    const q = PILL.slice(PILL.indexOf('// Queue user message BEFORE showing strip'));
    expect(q.slice(0, 700)).toMatch(/} else \{[\s\S]*_clearStripBusyCapsule\(\);/);
  });

  it('clears before the deferred-expand bail, not after it', () => {
    // _endPillBusy() returns false whenever the expand was NOT deferred. Putting
    // the clear behind it means the already-expanded case never clears.
    const fn = PILL.slice(PILL.indexOf('const _revealStripForAnswer ='), PILL.indexOf('const _revealStripForAnswer =') + 700);
    expect(fn.indexOf('_clearStripBusyCapsule()')).toBeLessThan(fn.indexOf('if (!_endPillBusy()) return;'));
  });

  it('clears on a cancelled turn — the one exit that reaches no reveal at all', () => {
    // The streaming turn's own finally, not the first one in the file (the
    // media pause has one too, far above).
    const at = PILL.indexOf('} finally {', PILL.indexOf('const startStreaming = async () =>'));
    const fin = PILL.slice(at, at + 1200);
    expect(fin.indexOf('_clearStripBusyCapsule()')).toBeLessThan(fin.indexOf('if (_cancelled()'));
  });

  it('clears when the strip window is gone before the stream starts', () => {
    const branch = PILL.slice(PILL.indexOf('miniStripWindow not available'));
    expect(branch.slice(0, 300)).toMatch(/_clearStripBusyCapsule\(\)/);
  });
});

describe('the renderer does not wait on main to be right', () => {
  it('clears on the first answer chunk', () => {
    const h = IPCH.slice(IPCH.indexOf('onStreamChunk('), IPCH.indexOf('onStreamChunk(') + 400);
    expect(h).toMatch(/_hideListeningPill\(\)/);
  });

  it('clears when the stream finishes', () => {
    const h = IPCH.slice(IPCH.indexOf('onStreamDone('), IPCH.indexOf('onStreamDone(') + 400);
    expect(h).toMatch(/_hideListeningPill\(\)/);
  });

  it('clears when the stream errors — the likeliest way to strand it', () => {
    // An error is exactly the case where neither a transcript bubble nor an
    // answer chunk ever arrives.
    const h = IPCH.slice(IPCH.indexOf('onStreamError('), IPCH.indexOf('onStreamError(') + 900);
    expect(h).toMatch(/_hideListeningPill\(\)/);
  });
});

describe('the watchdog is the part that makes this class of bug non-fatal', () => {
  it('caps how long the capsule may live', () => {
    const m = MIC.match(/const PROCESSING_MAX_MS = ([\d_]+);/);
    expect(m, 'named, not a magic number').toBeTruthy();
    const ms = Number(m[1].replace(/_/g, ''));
    // Long enough never to interrupt a real command, short enough that a user
    // is not staring at a dead spinner.
    expect(ms).toBeGreaterThanOrEqual(30_000);
    expect(ms).toBeLessThanOrEqual(180_000);
  });

  it('is armed by both capsule states, not just processing', () => {
    // A recording that never reports back strands the "Listening…" state the
    // same way the answer path stranded "Processing…".
    const listening  = MIC.slice(MIC.indexOf('export function _showListeningPill'), MIC.indexOf('/* THE SPINNER HAD NO OWNER.'));
    const processing = MIC.slice(MIC.indexOf('export function _showProcessingPill'), MIC.indexOf('export function _hideListeningPill'));
    expect(listening,  '"Listening…" arms it').toMatch(/_armProcessingWatchdog\(\);/);
    expect(processing, '"Processing…" arms it').toMatch(/_armProcessingWatchdog\(\);/);
  });

  it('is disarmed by the hide, so it cannot fire on a later request', () => {
    const hide = MIC.slice(MIC.indexOf('export function _hideListeningPill'), MIC.indexOf('export function _hideListeningPill') + 300);
    expect(hide).toMatch(/clearTimeout\(_processingWatchdog\)/);
  });

  it('says so in the console when it fires, because it firing means a real bug', () => {
    // It is a backstop, not the mechanism. Silence here would hide the next
    // path someone forgets to wire up.
    const fn = MIC.slice(MIC.indexOf('function _armProcessingWatchdog'), MIC.indexOf('export function _showProcessingPill'));
    expect(fn).toMatch(/console\.warn/);
  });

  it('does not tear down a capsule that is already hidden', () => {
    const fn = MIC.slice(MIC.indexOf('function _armProcessingWatchdog'), MIC.indexOf('export function _showProcessingPill'));
    expect(fn).toMatch(/style\.display === 'none'\) return;/);
  });
});
