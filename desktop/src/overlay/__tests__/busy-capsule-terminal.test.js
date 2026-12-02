import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};
const cutFrom = (src, from) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  return src.slice(a);
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const PILL = read('ipc/pill.js');
const MIC  = read('src/strip/mic.js');
const IPCH = read('src/strip/ipc-handlers.js');


describe('the hide is as explicit as the show', () => {
  it('main has one unconditional way to take the capsule down', () => {
    expect(PILL).toMatch(/function _clearStripBusyCapsule\(\)/);
    const fn = PILL.slice(PILL.indexOf('function _clearStripBusyCapsule()'), PILL.indexOf('function _clearStripBusyCapsule()') + 400);
    expect(fn).toMatch(/send\('strip-hide-listening'\)/);
    expect(fn).not.toMatch(/stripRelayMode/);
  });

  it('no longer gates the hide on a flag that is always false by then', () => {
    const idle = PILL.slice(PILL.indexOf('ipcMain.on("floating-pill-idle"'), PILL.indexOf('ipcMain.on("paste-snippet"'));
    expect(idle).toMatch(/_clearStripBusyCapsule\(\);/);
    const guardEnd = idle.indexOf('}', idle.indexOf('if (state.stripRelayMode)'));
    expect(idle.indexOf('_clearStripBusyCapsule()')).toBeGreaterThan(guardEnd);
  });
});

describe('every exit clears it', () => {
  it('clears on a silent recording, where no bubble is ever queued', () => {
    const q = cutFrom(PILL, 'if (transcript) {\n      console.log(`[pill-start-stream] queuing');
    expect(q.slice(0, 700)).toMatch(/} else \{[\s\S]*_clearStripBusyCapsule\(\);/);
  });

  it('clears before the deferred-expand bail, not after it', () => {
    const fn = PILL.slice(PILL.indexOf('const _revealStripForAnswer ='), PILL.indexOf('const _revealStripForAnswer =') + 700);
    expect(fn.indexOf('_clearStripBusyCapsule()')).toBeLessThan(fn.indexOf('if (!_endPillBusy()) return;'));
  });

  it('clears on a cancelled turn — the one exit that reaches no reveal at all', () => {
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
    const h = IPCH.slice(IPCH.indexOf('onStreamError('), IPCH.indexOf('onStreamError(') + 900);
    expect(h).toMatch(/_hideListeningPill\(\)/);
  });
});

describe('the watchdog is the part that makes this class of bug non-fatal', () => {
  it('caps how long the capsule may live', () => {
    const m = MIC.match(/const PROCESSING_MAX_MS = ([\d_]+);/);
    expect(m, 'named, not a magic number').toBeTruthy();
    const ms = Number(m[1].replace(/_/g, ''));
    expect(ms).toBeGreaterThanOrEqual(30_000);
    expect(ms).toBeLessThanOrEqual(180_000);
  });

  it('is armed by both capsule states, not just processing', () => {
    const listening  = cutBetween(MIC, 'export function _showListeningPill', 'const PROCESSING_MAX_MS =');
    const processing = MIC.slice(MIC.indexOf('export function _showProcessingPill'), MIC.indexOf('export function _hideListeningPill'));
    expect(listening,  '"Listening…" arms it').toMatch(/_armProcessingWatchdog\(\);/);
    expect(processing, '"Processing…" arms it').toMatch(/_armProcessingWatchdog\(\);/);
  });

  it('is disarmed by the hide, so it cannot fire on a later request', () => {
    const hide = MIC.slice(MIC.indexOf('export function _hideListeningPill'), MIC.indexOf('export function _hideListeningPill') + 300);
    expect(hide).toMatch(/clearTimeout\(_processingWatchdog\)/);
  });

  it('says so in the console when it fires, because it firing means a real bug', () => {
    const fn = MIC.slice(MIC.indexOf('function _armProcessingWatchdog'), MIC.indexOf('export function _showProcessingPill'));
    expect(fn).toMatch(/console\.warn/);
  });

  it('does not tear down a capsule that is already hidden', () => {
    const fn = MIC.slice(MIC.indexOf('function _armProcessingWatchdog'), MIC.indexOf('export function _showProcessingPill'));
    expect(fn).toMatch(/style\.display === 'none'\) return;/);
  });
});
