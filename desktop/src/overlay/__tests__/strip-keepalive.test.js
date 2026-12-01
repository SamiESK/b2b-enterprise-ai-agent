import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildCutNotice, cutNoticeCopy } from '../../shared/cut-notice.js';

// The strip's stall timer, 2026-11-09 ("do 1"). It gave up on an answer after
// 45 s without text, a status line or a step, and the server's keep-alive
// (':hb' every 15 s, routes/ai.js) never reached it: a long file's next part,
// a model thinking, a slow lookup all read as silence, and the strip cancelled
// a working answer, replacing its text with "The model provider timed out".
// Now the keep-alive goes main → strip and counts, and a real timeout keeps
// what was written, with a card under it. scripts/strip-stall-probe.js runs
// the real page on a fake clock (6 of its 8 checks red on the old page);
// server/__tests__/stream-keepalive.test.js runs the real stream reader. This
// holds the card and the wiring between them.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

describe('the card for an answer that stopped partway', () => {
  it('says it stopped before the end, and why, not that it hit the length limit', () => {
    const c = cutNoticeCopy({ stopped: true });
    expect(c.title).toBe('Stopped before the end');
    expect(c.detail).toMatch(/QuickMind stopped responding/);
    expect(c.title).not.toMatch(/length limit/);
  });

  it('offers no Continue, even when asked to (the answer never reached the thread to go on from)', () => {
    const go = vi.fn();
    const card = buildCutNotice({ stopped: true, continuable: true, onContinue: go });
    expect(card.querySelectorAll('.qm-cut-continue')).toHaveLength(0);
    expect(card.querySelector('.qmac-ctitle').textContent).toBe('Stopped before the end');
  });
});

describe('the keep-alive, from the server to the strip', () => {
  it('the stream reader hands each SSE comment to onAlive, and yields nothing for it', () => {
    const src = read('../server/apiClient.js');
    expect(src).toMatch(/async function\* streamAICommand\(payload, endpoint = '\/api\/ai\/command', \{ onAlive \} = \{\}\)/);
    expect(src).toMatch(/line\.startsWith\(':'\) && typeof onAlive === 'function'/);
  });

  it('every stream the strip shows passes it on while it is the live one', () => {
    const strip = read('ipc/strip.js');
    const calls = strip.match(/streamAICommand\([^)]*\)/g) || [];
    expect(calls.length).toBe(3);   // the command, its reconnect, Continue
    for (const call of calls) expect(call).toMatch(/\{ onAlive: _alive \}/);
    const alive = strip.match(/const _alive = \(\) => \{[^\n]*\};/g) || [];
    expect(alive.length).toBe(2);
    for (const a of alive) {
      expect(a).toContain("sendToStrip('strip-stream-alive', {})");
      expect(a).toContain('_streamGen === _myGen');
      expect(a).toContain('!_activeStreamAborted');
    }
    // A voice command's answer shows in the strip too (ipc/pill.js).
    const pill = read('ipc/pill.js');
    expect(pill).toMatch(/streamAICommand\(aiPayload, undefined, \{\s*onAlive: \(\) => \{ if \(!_cancelled\(\) && _isCurrentTurn\(\)\) sendToStrip\('strip-stream-alive', \{\}\); \},\s*\}\)/);
  });

  it('the preload exposes it, and the strip counts it only while an answer is streaming', () => {
    expect(read('preload-strip.js')).toContain('onStreamAlive:  (cb) => ipcRenderer.on("strip-stream-alive",  (_, data) => cb(data)),');
    const page = read('src/strip/ipc-handlers.js');
    expect(page).toContain('window.stripAPI.onStreamAlive?.(() => { if (isStreaming()) _kickStall(); });');
  });

  it('a real timeout keeps the written text, with the card, and never pastes it', () => {
    const page = read('src/strip/ipc-handlers.js');
    const watchdog = page.slice(page.indexOf('function _kickStall()'), page.indexOf('window._qm_kickStall = _kickStall;'));
    expect(watchdog).toContain('const written = String(streamText || \'\');');
    expect(watchdog).toContain('finalizeStreamingBubble(');
    expect(watchdog).toContain('buildCutNotice({ stopped: true })');
    expect(watchdog).toContain('el._qmPasteWhenWhole = false;');
    expect(watchdog).not.toContain('replaceSelection');
    expect(watchdog).not.toContain('The model provider timed out');
  });
});
