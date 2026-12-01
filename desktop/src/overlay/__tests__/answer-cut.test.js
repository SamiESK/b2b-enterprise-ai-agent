import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildCutNotice, cutNoticeCopy, placeCutNotice, retireCutNotices } from '../../shared/cut-notice.js';

// An answer at its length limit, 2026-11-09: "say when one was cut, with a way
// to continue it". The server marks its done `cut` (server/answerContinue.js);
// the strip and the main window put this card under it, and Continue streams
// the rest into the same answer. The real pages are driven by
// scripts/strip-cut-probe.js and scripts/chat-cut-probe.js; this holds the
// card itself and the wiring around it.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

describe('the card', () => {
  it('says what happened; Continue only when going on can finish it', () => {
    expect(cutNoticeCopy({ continuable: true })).toEqual({ title: 'Stopped at the length limit for one answer', detail: 'Continue writes the rest here.' });
    expect(cutNoticeCopy({ continuable: true, pastePending: true }).detail).toBe('Continue writes the rest here, then pastes the whole answer.');
    expect(cutNoticeCopy({ continuable: false }).detail).toMatch(/still making something/);
    const go = vi.fn();
    expect(buildCutNotice({ continuable: true, onContinue: go }).querySelectorAll('.qm-cut-continue')).toHaveLength(1);
    expect(buildCutNotice({ continuable: false, onContinue: go }).querySelectorAll('.qm-cut-continue')).toHaveLength(0);
    expect(buildCutNotice({ continuable: true }).querySelectorAll('.qm-cut-continue')).toHaveLength(0);
  });

  it('Continue asks once, waits while it writes, and offers itself again after a failure, saying why', () => {
    const go = vi.fn();
    const card = buildCutNotice({ continuable: true, onContinue: go });
    const btn = card.querySelector('.qm-cut-continue');
    btn.click();
    btn.click();
    expect(go).toHaveBeenCalledTimes(1);
    expect([btn.disabled, btn.textContent]).toEqual([true, 'Continuing…']);
    card.qmCutFailed("You've reached today's limit for AI requests.");
    expect(card.querySelector('.qmac-csub').textContent).toBe("You've reached today's limit for AI requests.");
    expect([btn.disabled, btn.textContent]).toEqual([false, 'Continue']);
  });

  it('one card per answer; only the latest answer keeps a Continue', () => {
    const thread = document.createElement('div');
    const a = document.createElement('div');
    const b = document.createElement('div');
    thread.append(a, b);
    placeCutNotice(a, buildCutNotice({ onContinue() {} }), thread);
    placeCutNotice(a, buildCutNotice({ onContinue() {} }), thread);
    expect(a.querySelectorAll('.qm-cut-notice')).toHaveLength(1);
    placeCutNotice(b, buildCutNotice({ onContinue() {} }), thread);
    expect(a.querySelectorAll('.qm-cut-continue')).toHaveLength(0);
    expect(b.querySelectorAll('.qm-cut-continue')).toHaveLength(1);
    retireCutNotices(thread);
    expect(thread.querySelectorAll('.qm-cut-continue')).toHaveLength(0);
    expect(thread.querySelectorAll('.qm-cut-notice')).toHaveLength(2);   // what happened stays said
  });

  it('wraps its sentence inside the card (card subtitles are one line elsewhere)', () => {
    expect(read('css/action-cards.css')).toContain('.qmac-card.qm-cut-notice .qmac-csub { white-space: normal; }');
  });
});

describe('the strip', () => {
  const STRIP = read('ipc/strip.js');
  const PILL = read('ipc/pill.js');
  const H = read('src/strip/ipc-handlers.js');
  const R = read('src/strip/conv-renderer.js');

  it('typed and spoken answers carry the cut to the page', () => {
    for (const src of [STRIP, PILL]) {
      expect(src).toContain('cut: !!event.cut,');
      expect(src).toContain('continuable: event.continuable !== false,');
    }
  });

  it('a cut answer is not pasted; the whole one is, once a continuation finishes it', () => {
    expect(H).toContain('const _wantsPaste = continued ? !!(_answerEl && _answerEl._qmPasteWhenWhole) : !!paste;');
    expect(H).toContain('const _pasteText = (_wantsPaste && !cut) ? pasteTextFor(result) : null;');
  });

  it('Continue reopens the same bubble and asks main; a new question retires it', () => {
    expect(H).toContain('if (!resumeStreamingBubble(answerEl, prior, { sources: last.sources })) return false;');
    expect(H).toContain('window.stripAPI.continueAnswer();');
    expect(H).toContain('retireCutNotices(convThread);');
    expect(read('preload-strip.js')).toContain('continueAnswer: () => ipcRenderer.send("strip-continue-answer"),');
  });

  it('a failed continuation restores the answer and says why on its card, never replacing it', () => {
    const err = H.slice(H.indexOf('window.stripAPI.onStreamError('), H.indexOf('window.stripAPI.onStreamReconnecting'));
    expect(err.indexOf('_streamingBubbleEl._qmResumed')).toBeGreaterThan(-1);
    expect(err.indexOf('_streamingBubbleEl._qmResumed')).toBeLessThan(err.indexOf('buildPlanLimitCard'));
    expect(err).toContain("card?.qmCutFailed?.(message || \"That didn't finish. Try again.\");");
  });

  it('the first half\'s cards are kept, and only the rest draws new ones', () => {
    expect(R).toContain('bubbleEl._qmCardsFrom = normalizeControlMarkers(prior).length;');
    expect(R).toContain('const _cardsSrc = _cardsFrom ? _raw.slice(_cardsFrom) : _raw;');
    expect(R).toContain('for (const el of _keptCards) _streamingBubbleEl.appendChild(el);');
  });

  it('main sends the server the thread, and keeps its copy of the answer whole', () => {
    const h = STRIP.slice(STRIP.indexOf('ipcMain.on("strip-continue-answer"'), STRIP.indexOf('// Open a URL in the system'));
    expect(h).toContain('continueAnswer: true,');
    expect(h).toContain('conversationHistory: conv.map((m) => ({ role: m.role, content: m.content })),');
    expect(h).toContain('_replaceAnswer(prior, whole);');
    expect(h).toContain('continued: true,');
  });

  it('what the rest of an answer makes is forwarded as the main loop forwards it', () => {
    const loop = STRIP.slice(STRIP.indexOf('ipcMain.on("strip-text-command"'), STRIP.indexOf('ipcMain.on("strip-continue-answer"'));
    const fwd = STRIP.slice(STRIP.indexOf('function _forwardAnswerWork'), STRIP.indexOf('function _replaceAnswer'));
    for (const channel of ['strip-file-ready', 'strip-reminder-action', 'strip-task-action', 'strip-note-action', 'strip-rule-action', 'strip-action-pending', 'strip-premium-exhausted']) {
      expect(loop, channel).toContain(`"${channel}"`);
      expect(fwd, channel).toContain(`'${channel}'`);
    }
    expect(fwd).toContain("require('./notes').broadcastNoteAction(event);");
    expect(fwd).toContain('state.applyDictionaryServerAdd(event.entry)');
  });
});

describe('the main window', () => {
  const CONV = read('ipc/conversations.js');
  const H = read('src/overlay/ipc-handlers.js');

  it('done carries the cut; the preload passes it on (it used to drop done\'s data)', () => {
    expect(CONV).toContain("state.sendToWindow(win, 'overlay-chat:done', { cut: !!event.cut, continuable: event.continuable !== false });");
    expect(read('preload.js')).toContain("onOverlayChatDone: (cb)   => ipcRenderer.on('overlay-chat:done',  (_, d) => cb(d || {})),");
    expect(read('preload.js')).toContain("overlayChatContinue: ()   => ipcRenderer.send('overlay-chat:continue'),");
  });

  it('Continue reopens the latest answer; its cards come only from the rest; a failure restores it', () => {
    expect(H).toContain('window.electronAPI.overlayChatContinue();');
    expect(H).toContain('const cards = _cardsFrom ? full.slice(_cardsFrom) : full;');
    expect(H).toContain('if (continued && _currentAiBubble && _currentAiBubble._qmResumed) {');
    expect(H).toContain('retireCutNotices(msgList);');
  });

  it('main continues the thread\'s last answer, and keeps its copy whole', () => {
    const h = CONV.slice(CONV.indexOf("ipcMain.on('overlay-chat:continue'"), CONV.indexOf("ipcMain.on('overlay-chat:cancel'"));
    expect(h).toContain('continueAnswer: true,');
    expect(h).toContain('last.content = prior + rest;');
    expect(h).toContain("state.sendToWindow(win, 'overlay-chat:done', { continued: true, cut: !!event.cut, continuable: event.continuable !== false });");
  });
});
