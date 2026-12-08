
function _applyGlassFlag(on, how) {
  document.body.classList.toggle('qm-glass', !!on);
  try {
    const el = document.querySelector('.surface > .strip.layer');
    const bg = el ? getComputedStyle(el).backgroundColor : '(no panel)';
    console.warn(`[glass] ${how}: qm-glass=${!!on} — panel paints ${bg}`);
  } catch { }
}

import {
  S, CFG, cur, isProc, setIsProc, streamText, setStreamText, appendStreamText,
  conversation, setConversation, originalScreenContext, setOriginalScreenContext,
  activeImportedId, setActiveImportedId, setActiveImportedTitle, setActiveImportedSource,
  activeConversationId, setActiveConversationId, applySettings, setFadingNow,
  setResolvedModel, setStatusLabel, clearStatusLabel
} from './state.js';
import {
  strip, transcriptInput, cmdInput, resultSection, convThread,
  intentChip, resultTime, _streamingBubbleEl, setStreamingBubbleEl,
  _streamingThinkRowEl, _hideThinking, thinkingIndicator, thinkingLabel
} from './elements.js';
import { pasteTextFor } from '../shared/markers.js';
import { hasDraft } from '../shared/drafts.js';
import { doneWithText } from '../shared/empty-answer.js';
import { cardFor } from '../shared/file-cards.js';
import { draftPasteResult, expectDraftPaste, draftTarget } from '../shared/draft-card.js';
import { adjustHeight, clearFadeTimer, closeStrip, STRIP_MODE as FM_STRIP_MODE, _stripMode, setStripMode, applyStripMode, _closeAllPanels } from './fade.js';
import { applyStripTheme } from './theme.js';
import {
  _appendCompletedExchange, beginStreamingBubble, updateStreamingBubble,
  finalizeStreamingBubble, renderConvThread, _scrollThread,
  repinCurrentExchange, abortStreaming, buildFileCard, upgradeFileCard, isStreaming, showConversationEnd,
  onStreamStep, setStepTail, attachConfirmRow, placeLateFile, resumeStreamingBubble, placeStripPictures
} from './conv-renderer.js';
import { buildCutNotice, placeCutNotice, retireCutNotices } from '../shared/cut-notice.js';
import { buildImageGrid } from '../shared/image-lightbox.js';
import { renderCitations } from '../shared/citations.js';
import { coversFile } from '../shared/inline-pictures.js';
import { updateActiveConvoBar } from './conversation-viewer.js';
import { updateThreadIndicator, loadHistoryList } from './history.js';
import { startNewChat } from './actions.js';
import { closeMeetingNotesView } from './app-context.js';
import { _hideListeningPill } from './mic.js';
import { clearFileBadge, flushMessageQueue, _clearPasteLatch, runCommand } from './run-command.js';
import { renderAppContext, setHighlightedText, openAppPicker, closeAppPicker } from './app-context.js';
import { setGlyph } from '../shared/status-line.js';
import { isPlanLimitCode, buildPlanLimitCard } from '../shared/plan-limit.js';
import { isOwnKeyCode, buildOwnKeyCard } from '../shared/own-key-card.js';
import { appendAssistantNote } from '../shared/assistant-note.js';
import { noteOnScreenAtCommand } from './notes-panel.js';
import { assistant } from './assistant.js';

try {
  window.stripAPI.onScreenContext(text => {
    if (!text?.trim()) return;
    transcriptInput.value = text.trim();
    transcriptInput.style.display = 'block';
    setHighlightedText(text.trim());
    if (cur === S.IDLE) {
      if (typeof window._qm_setState === 'function') window._qm_setState(S.TRANSCRIBED);
    }
  });
} catch {}

try {
  window.stripAPI.onUserMessage(({ transcript, run }) => {
    if (!transcript) return;
    window._qm_cmdStartTime = Date.now();
    try { _hideListeningPill(); } catch {}
    try { closeMeetingNotesView(); } catch {}
    try { noteOnScreenAtCommand(); } catch { }
    _closeAllPanels();
    if (run) { runCommand(transcript); return; }
    if (!_streamingBubbleEl) {
      const messageChips = typeof window._qm_getMessageChips === 'function'
        ? window._qm_getMessageChips()
        : [];
      beginStreamingBubble(transcript, messageChips);
    }
    if (typeof window._qm_setState === 'function') window._qm_setState(S.THINKING);
    clearFadeTimer();
    _scrollThread(true);
  });
} catch {}

let stripMode = 'command';
try {
  window.stripAPI.onStripMode(mode => {
    stripMode = mode || 'command';
    if (mode === 'command') {
      if (cur === S.IDLE) {
        if (typeof window._qm_setState === 'function') window._qm_setState(S.TRANSCRIBED);
      }
      cmdInput.dataset.placeholder = 'Ask anything';
    }
  });
} catch {}

[cmdInput, transcriptInput].forEach(el => {
  el.addEventListener('focus', () => {
    clearFadeTimer();
  });
  el.addEventListener('blur', () => {
    if (!isProc) {
      try { window.stripAPI.releaseFocus(); } catch {}
    }
  });
});

try {
  window.stripAPI.onPrefilledResult(({ result, intent, paste, transcript, screenContext, conversationLength, conversationHistory }) => {
    if (!result) return;
    setIsProc(false);

    if (Array.isArray(conversationHistory)) {
      setConversation(conversationHistory);
      setOriginalScreenContext(screenContext || '');
      updateThreadIndicator();
    }

    const _pasteText = paste ? pasteTextFor(result) : null;
    if (_pasteText) {
      if (hasDraft(result)) expectDraftPaste(_pasteText, draftTarget());
      window.stripAPI.replaceSelection(_pasteText, { fromAnswer: true });
      setStreamText(result);
      _appendCompletedExchange(transcript || '', result, intent, Date.now(), undefined, undefined, true);
      intentChip.textContent = (intent || 'general').replace(/_/g, ' ').toUpperCase();
      resultTime.textContent = '✓ Pasted';
      if (typeof window._qm_setState === 'function') window._qm_setState(S.DONE);
      return;
    }

    if (screenContext) {
      transcriptInput.value = screenContext;
      transcriptInput.style.display = 'block';
    }

    setStreamText(result);
    _appendCompletedExchange(transcript || '', result, intent, Date.now(), undefined, undefined, true);
    intentChip.textContent = (intent || 'general').replace(/_/g, ' ').toUpperCase();
    resultTime.textContent = '';
    if (typeof window._qm_setState === 'function') window._qm_setState(S.DONE);
  });
} catch {}

try {
  let _streamHeightTimer = null;
  let _firstChunkDone = false;
  let _turnPasteTo = '';

  window.stripAPI.onStreamIntent(({ intent, transcript, screenContext, conversationHistory }) => {
    _firstChunkDone = false;
    _turnPasteTo = draftTarget();
    retireCutNotices(convThread);
    try { closeMeetingNotesView(); } catch {}
    try { noteOnScreenAtCommand({ streamStart: true }); } catch { }
    _closeAllPanels();
    if (_stripMode === FM_STRIP_MODE.MINIMIZED) {
      setStripMode(FM_STRIP_MODE.OPEN);
      applyStripMode();
    }
    setIsProc(false);
    setStreamText('');
    const _mb = document.getElementById('memoryBadge');
    if (_mb) _mb.style.display = 'none';

    if (Array.isArray(conversationHistory) && conversationHistory.length > 0) {
      setConversation(conversationHistory);
      setOriginalScreenContext(screenContext || '');
      updateThreadIndicator();
      const priorMsgs = conversationHistory.slice(0, -1);
      const streamExchange = _streamingBubbleEl ? _streamingBubbleEl.closest('.conv-exchange') : null;
      const renderedPrior = convThread.querySelectorAll('.conv-exchange').length - (streamExchange ? 1 : 0);
      let expectedPrior = 0;
      for (let j = 0; j < priorMsgs.length - 1; j++) {
        if (priorMsgs[j].role === 'user' && priorMsgs[j + 1]?.role === 'assistant') { expectedPrior++; j++; }
      }
      if (expectedPrior > 0 && renderedPrior < expectedPrior) {
        if (streamExchange) streamExchange.remove();
        for (let i = 0; i < priorMsgs.length; i++) {
          if (priorMsgs[i].role === 'user' && priorMsgs[i + 1]?.role === 'assistant') {
            _appendCompletedExchange(priorMsgs[i].content, priorMsgs[i + 1].content, null, priorMsgs[i + 1].ts, i / 2, priorMsgs[i].image, false, priorMsgs[i], priorMsgs[i + 1].images, priorMsgs[i + 1].sources, priorMsgs[i + 1].pictures);
            i++;
          }
        }
        if (streamExchange) {
          convThread.appendChild(streamExchange);
          repinCurrentExchange();
        }
      }
    }

    if (screenContext) {
      transcriptInput.value = screenContext;
      transcriptInput.style.display = 'block';
    }

    intentChip.textContent = (intent || 'general').replace(/_/g, ' ').toUpperCase();
    resultTime.textContent = window._qm_cmdStartTime ? '…' : '';
    if (!_streamingBubbleEl) {
      beginStreamingBubble(transcript || cmdInput.textContent);
    }
    if (typeof window._qm_setState === 'function') window._qm_setState(S.THINKING);
  });

  const STALL_MS = 45000;
  const STALL_MESSAGE = 'QuickMind stopped responding. Try again.';
  let _stallTimer = null;
  function _clearStall() { if (_stallTimer) { clearTimeout(_stallTimer); _stallTimer = null; } }
  function _kickStall() {
    _clearStall();
    _stallTimer = setTimeout(() => {
      _stallTimer = null;
      if (!isStreaming()) return;
      console.warn('[stall] nothing from QuickMind for ' + STALL_MS + 'ms, not even its keep-alive — giving up on this answer');
      try { window.stripAPI.cancelStream(); } catch {}
      try { if (window._qmClearStatusQueue) window._qmClearStatusQueue(); } catch { }
      const el = _streamingBubbleEl;
      const written = String(streamText || '');
      if (el && written.trim()) {
        setStreamText(written);
        finalizeStreamingBubble(el._qmIntent || null, () => {
          if (typeof window._qm_setState === 'function') window._qm_setState(S.DONE);
        });
        el._qmResumed = false; el._qmPrior = null;
        el._qmPasteWhenWhole = false;
        try { placeCutNotice(el, buildCutNotice({ stopped: true }), convThread); } catch { }
        try { adjustHeight(); } catch { }
      } else {
        if (el) {
          el.classList.remove('streaming');
          el.classList.add('error');
          el.textContent = STALL_MESSAGE;
          setStreamingBubbleEl(null);
        }
        try { abortStreaming(); } catch {}
        if (typeof window._qm_setState === 'function') window._qm_setState(S.ERROR);
      }
      setIsProc(false);
      try { flushMessageQueue(); } catch {}
    }, STALL_MS);
  }
  window._qm_kickStall = _kickStall;
  window._qm_clearStall = _clearStall;
  try { window.stripAPI.onStreamAlive?.(() => { if (isStreaming()) _kickStall(); }); } catch { }

  window.stripAPI.onStreamChunk(({ chunk }) => {
    try { _hideListeningPill(); } catch {}
    if (!isStreaming()) return;
    _kickStall();
    if (!_firstChunkDone && window._qm_cmdStartTime) {
      _firstChunkDone = true;
      const ttft = Date.now() - window._qm_cmdStartTime;
      resultTime.textContent = `${ttft}ms`;
    }
    appendStreamText(chunk);
    _hideThinking();
    updateStreamingBubble(streamText);
    if (!_streamHeightTimer) {
      _streamHeightTimer = setTimeout(() => {
        _streamHeightTimer = null;
        adjustHeight();
      }, 300);
    }
  });

  window.stripAPI.onStreamDone(({ result, intent, paste, conversationHistory, cut, continuable, continued }) => {
    try { _hideListeningPill(); } catch {}
    _clearStall();
    if (!isStreaming()) return;
    const _shown = doneWithText({ result, paste, continued });
    if (_shown.empty) console.warn('[strip] the answer came back with no text: showing a message in its place');
    result = _shown.result;
    paste = _shown.paste;
    const _answerEl = _streamingBubbleEl;
    if (_shown.empty && _answerEl) _answerEl.classList.add('empty-answer');
    if (continued && _answerEl && !intent) intent = _answerEl._qmIntent || null;
    if (_answerEl) _answerEl._qmIntent = intent;
    setStreamText(result);
    if (_streamHeightTimer) { clearTimeout(_streamHeightTimer); _streamHeightTimer = null; }
    if (window._qmClearStatusQueue) window._qmClearStatusQueue();
    finalizeStreamingBubble(intent, () => {
      if (typeof window._qm_setState === 'function') window._qm_setState(S.DONE);
    });
    if (_answerEl) { _answerEl._qmResumed = false; _answerEl._qmPrior = null; }
    intentChip.textContent = (intent || 'general').replace(/_/g, ' ').toUpperCase();
    adjustHeight();

    if (Array.isArray(conversationHistory)) {
      setConversation(conversationHistory);
      updateThreadIndicator();
    }

    const _setTimingLabel = () => {
      if (!window._qm_cmdStartTime) return;
      const total = Date.now() - window._qm_cmdStartTime;
      const ttft = _firstChunkDone ? resultTime.textContent : '';
      resultTime.textContent = ttft ? `${ttft} · ${(total / 1000).toFixed(1)}s total` : `${(total / 1000).toFixed(1)}s`;
    };
    const _wantsPaste = continued ? !!(_answerEl && _answerEl._qmPasteWhenWhole) : !!paste;
    if (cut && _answerEl) {
      _answerEl._qmPasteWhenWhole = _wantsPaste;
      placeCutNotice(_answerEl, buildCutNotice({
        continuable: continuable !== false,
        pastePending: _wantsPaste && !!pasteTextFor(result),
        onContinue: () => { if (!_continueAnswer(_answerEl)) _answerEl.querySelector('.qm-cut-notice')?.qmCutFailed?.('Only the latest answer can be continued.'); },
      }), convThread);
    }
    const _pasteText = (_wantsPaste && !cut) ? pasteTextFor(result) : null;
    if (_answerEl && !cut) _answerEl._qmPasteWhenWhole = false;
    if (_pasteText) {
      if (hasDraft(result)) expectDraftPaste(_pasteText, _turnPasteTo);
      window.stripAPI.replaceSelection(_pasteText, { fromAnswer: true });
    } else {
      _setTimingLabel();
    }
    window._qm_setPasteLabel = (pasted) => { if (pasted) resultTime.textContent = '✓ Pasted'; else _setTimingLabel(); };

    cmdInput.innerHTML = '';

    try { flushMessageQueue(); } catch {}
  });

  function _continueAnswer(answerEl) {
    if (isStreaming() || !answerEl || !answerEl.isConnected) return false;
    const bubbles = convThread.querySelectorAll('.conv-msg-ai');
    if (bubbles[bubbles.length - 1] !== answerEl) return false;
    const last = conversation[conversation.length - 1];
    if (!last || last.role !== 'assistant' || !String(last.content || '').trim()) return false;
    const prior = String(last.content);
    setStreamText(prior);
    if (!resumeStreamingBubble(answerEl, prior, { sources: last.sources })) return false;
    _firstChunkDone = true;
    window._qm_cmdStartTime = Date.now();
    try { resultTime.textContent = 'Continuing…'; } catch {}
    if (typeof window._qm_setState === 'function') window._qm_setState(S.THINKING);
    _kickStall();
    window.stripAPI.continueAnswer();
    return true;
  }

  window.stripAPI.onPasteResult?.((res) => {
    try { draftPasteResult(res || {}); } catch {}
    try { window._qm_setPasteLabel?.((res || {}).pasted); } catch {}
  });

  window.stripAPI.onStreamError(({ message, code, transcript } = {}) => {
    _clearStall();
    try { _hideListeningPill(); } catch {}
    if (_streamingBubbleEl && _streamingBubbleEl._qmResumed) {
      const el = _streamingBubbleEl;
      const prior = el._qmPrior || '';
      setStreamText(prior);
      finalizeStreamingBubble(el._qmIntent || null, () => {
        if (typeof window._qm_setState === 'function') window._qm_setState(S.DONE);
      });
      el._qmResumed = false; el._qmPrior = null;
      const card = placeCutNotice(el, buildCutNotice({
        continuable: true,
        pastePending: !!el._qmPasteWhenWhole && !!pasteTextFor(prior),
        onContinue: () => { if (!_continueAnswer(el)) el.querySelector('.qm-cut-notice')?.qmCutFailed?.('Only the latest answer can be continued.'); },
      }), convThread);
      try { card?.qmCutFailed?.(message || "That didn't finish. Try again."); } catch {}
      setIsProc(false);
      try { flushMessageQueue(); } catch {}
      return;
    }
    const planLimit = isPlanLimitCode(code);
    const ownKey = isOwnKeyCode(code);
    if ((planLimit || ownKey) && !_streamingBubbleEl) {
      try {
        const chips = transcript && typeof window._qm_getMessageChips === 'function' ? window._qm_getMessageChips() : [];
        beginStreamingBubble(transcript || '', chips);
      } catch {}
    }
    if (_streamingBubbleEl) {
      _streamingBubbleEl.classList.remove('streaming');
      if (ownKey) {
        _streamingBubbleEl.classList.add('plan-limit');
        const exchange = _streamingBubbleEl.closest('.conv-exchange');
        const failed = window._qm_lastCommand || transcript || '';
        _streamingBubbleEl.replaceChildren(buildOwnKeyCard({
          code, message,
          onSettings: () => { try { window.stripAPI.openOverlayView('aimodel'); } catch {} },
          onRetry: failed ? () => {
            try { exchange?.remove(); } catch {}
            const input = document.getElementById('cmdInput');
            if (input) input.textContent = failed;
            if (typeof window._qm_runCommand === 'function') window._qm_runCommand();
          } : undefined,
        }));
      } else if (planLimit) {
        _streamingBubbleEl.classList.add('plan-limit');
        _streamingBubbleEl.replaceChildren(buildPlanLimitCard({
          code, message,
          onUpgrade: () => { try { window.stripAPI.openOverlayView('subscription'); } catch {} },
        }));
      } else {
        _streamingBubbleEl.classList.add('error');
        _streamingBubbleEl.textContent = message || 'Something went wrong';
      }
      setStreamingBubbleEl(null);
    }
    try { abortStreaming(); } catch {}
    setIsProc(false);
    if (typeof window._qm_setState === 'function') window._qm_setState(S.ERROR);
    try { flushMessageQueue(); } catch {}
  });

  window.stripAPI.onStreamReconnecting(() => {
    try { if (resultTime) resultTime.textContent = 'Reconnecting…'; } catch {}
  });

  window.stripAPI.onConversationSaved(({ conversationId }) => {
    if (conversationId) {
      setActiveConversationId(conversationId);
      try { window.stripAPI.setConvActive(conversationId); } catch {}
    }
  });

  window.stripAPI.onMemoriesUsed(({ count }) => {
    const badge = document.getElementById('memoryBadge');
    if (badge && count > 0) {
      badge.textContent = `✦ ${count} MEMOR${count === 1 ? 'Y' : 'IES'}`;
      badge.style.display = 'inline-block';
    }
  });

  try {
    window.stripAPI.onFileReady((file) => {
      if (!file) return;
      window._qm_lastFileReady = file;
      window._qm_filesReady = [...(window._qm_filesReady || []), file];

      const bubbles = convThread.querySelectorAll('.conv-msg-ai');
      const lastBubble = bubbles[bubbles.length - 1];
      if (_fileShownAsPictures(file, lastBubble)) { window._qm_lastFileReady = null; return; }
      if (lastBubble && !lastBubble.classList.contains('streaming')) {
        try {
          const existing = cardFor(lastBubble.querySelectorAll('[data-file-card]'), file);
          if (existing) upgradeFileCard(existing, file);
          else if (!placeLateFile(file)) lastBubble.appendChild(buildFileCard(file));
          window._qm_lastFileReady = null;
          window._qm_filesReady = null;
          adjustHeight();
        } catch {}
      }
    });
  } catch {}

  const STATUS_MIN_MS = 650;
  const _applyStatus = ({ phase, label, model }) => {
    try { if (thinkingLabel) thinkingLabel.textContent = label; } catch {}
    let row = null;
    try {
      if (_streamingThinkRowEl) row = _streamingThinkRowEl;
      else {
        const _ex = convThread.querySelectorAll('.conv-exchange');
        row = _ex.length ? _ex[_ex.length - 1].querySelector('.conv-think-row') : null;
      }
    } catch {}
    if (!row) return;
    const l = row.querySelector('.conv-think-label');
    if (l) l.textContent = label;
    if (phase) { try { setGlyph(row.querySelector('.qms-glyph'), { phase, model }); } catch {} }
  };
  const _pumpStatus = () => {
    if (window._qmStatusTimer) return;
    const next = (window._qmStatusQueue && window._qmStatusQueue.shift());
    if (next === undefined) return;
    setStatusLabel(next.label);
    _applyStatus(next);
    window._qmStatusTimer = setTimeout(() => { window._qmStatusTimer = null; _pumpStatus(); }, STATUS_MIN_MS);
  };
  const _enqueueStatus = (entry) => {
    const e = (typeof entry === 'string') ? { label: entry } : entry;
    if (!e || !e.label) return;
    if (!window._qmStatusQueue) window._qmStatusQueue = [];
    const last = window._qmStatusQueue[window._qmStatusQueue.length - 1];
    if (!last || last.label !== e.label) window._qmStatusQueue.push(e);
    _pumpStatus();
  };
  window._qmClearStatusQueue = () => {
    window._qmStatusQueue = [];
    if (window._qmStatusTimer) { clearTimeout(window._qmStatusTimer); window._qmStatusTimer = null; }
  };
  try {
    window.stripAPI.onStatus(({ phase, label }) => { console.log('[status] ' + label); try { window._qm_kickStall?.(); } catch {} _enqueueStatus({ phase, label }); try { setStepTail(label); } catch {} });
  } catch {}

  try {
    window.stripAPI.onPremiumExhausted?.((data) => { window._qm_premiumExhausted = data || {}; });
  } catch {}

  try {
    window.stripAPI.onStep?.((step) => {
      try { window._qm_kickStall?.(); } catch {}
      onStreamStep(step, (label) => _enqueueStatus({ phase: 'search', label }));
    });
  } catch {}


  try {
    window.stripAPI.onModelUsed(({ model }) => {
      console.log('[status] model_used ' + model);
      setResolvedModel(model);
      if (/web\s*search/i.test(model)) _enqueueStatus({ phase: 'search', label: 'Searching the web\u2026' });
      else _enqueueStatus({ phase: 'model', label: `Using ${model}\u2026`, model });
      try { setStepTail(`Using ${model}\u2026`); } catch {}
    });
  } catch {}

  window.stripAPI.onSearchStart(({ query }) => {
    window._qmClearStatusQueue && window._qmClearStatusQueue();
    const lbl = `Searching for "${query}"\u2026`;
    setStatusLabel(lbl);
    _applyStatus({ phase: 'search', label: lbl });
  });

  const _fileShownAsPictures = (file, bubble) => {
    const ids = file && Array.isArray(file.pictureIds) ? file.pictureIds : [];
    if (!ids.length) return false;
    const waiting = new Set((Array.isArray(window._qm_lastPictures) ? window._qm_lastPictures : []).map((p) => p.id));
    return ids.every((id) => waiting.has(id)) || coversFile(bubble, file);
  };

  window.stripAPI.onPicture?.(({ picture }) => {
    if (!picture || !picture.id) return;
    const bubbles = convThread.querySelectorAll('.conv-msg-ai');
    const last = bubbles[bubbles.length - 1];
    if (!last || last.classList.contains('streaming')) {
      const waiting = Array.isArray(window._qm_lastPictures) ? window._qm_lastPictures : [];
      if (!waiting.some((p) => p.id === picture.id)) waiting.push(picture);
      window._qm_lastPictures = waiting;
      return;
    }
    placeStripPictures(last, [picture]);
    try {
      const reply = conversation[conversation.length - 1];
      if (reply && reply.role === 'assistant') {
        const have = Array.isArray(reply.pictures) ? reply.pictures : [];
        if (!have.some((p) => p.id === picture.id)) reply.pictures = [...have, picture];
      }
    } catch {}
    adjustHeight();
    _scrollThread(true);
  });

  window.stripAPI.onSearchImages(({ images }) => {
    console.log('[strip] onSearchImages received', images && images.length);
    if (!images || images.length === 0) return;
    const tryInsert = (attempt) => {
      const aBubbles = convThread.querySelectorAll('.conv-msg-ai');
      const aBubble = aBubbles[aBubbles.length - 1];
      if (!aBubble) {
        if (attempt < 12) { setTimeout(() => tryInsert(attempt + 1), 100); return; }
        console.log('[strip] onSearchImages: no .conv-msg-ai found — grid not shown');
        return;
      }
      if (aBubble.querySelector('.search-images-grid')) return;
      aBubble.insertBefore(buildImageGrid(images), aBubble.firstChild);
      try {
        for (let i = conversation.length - 1; i >= 0; i--) {
          if (conversation[i].role === 'assistant') { conversation[i].images = images; break; }
        }
      } catch {}
      console.log('[strip] onSearchImages: grid inserted', images.length);
      adjustHeight();
      _scrollThread(true);
    };
    tryInsert(0);
  });

  window.stripAPI.onSources(({ sources }) => {
    if (!sources || !sources.length) return;
    window._qm_lastSources = sources;
    try {
      for (let i = conversation.length - 1; i >= 0; i--) {
        if (conversation[i].role === 'assistant') { conversation[i].sources = sources; break; }
      }
    } catch {}
    const aBubbles = convThread.querySelectorAll('.conv-msg-ai');
    const aBubble = aBubbles[aBubbles.length - 1];
    if (aBubble && !aBubble.classList.contains('streaming')) {
      try { renderCitations(aBubble, sources); } catch { }
      window._qm_lastSources = null;
      adjustHeight();
    }
  });

  let _pendingAction = null;
  const actionCard      = document.getElementById('actionConfirmCard');
  const actionIcon      = document.getElementById('actionConfirmIcon');
  const actionTitle     = document.getElementById('actionConfirmTitle');
  const actionDetail    = document.getElementById('actionConfirmDetail');
  const actionSend      = document.getElementById('actionConfirmSend');
  const actionCancel    = document.getElementById('actionConfirmCancel');
  const actionEditBtn   = document.getElementById('actionEditBtn');
  const actionEmailFields    = document.getElementById('actionEmailFields');
  const actionEmailEditMode  = document.getElementById('actionEmailEditMode');
  const aefTo      = document.getElementById('aefTo');
  const aefCc      = document.getElementById('aefCc');
  const aefCcRow   = document.getElementById('aefCcRow');
  const aefSubject = document.getElementById('aefSubject');
  const aefBody    = document.getElementById('aefBody');
  const editEmailTo      = document.getElementById('editEmailTo');
  const editEmailCc      = document.getElementById('editEmailCc');
  const editEmailSubject = document.getElementById('editEmailSubject');
  const editEmailBody    = document.getElementById('editEmailBody');

  let _emailEditMode = false;

  const ACTION_META = {
    send_email:            { icon: '✉',  title: 'Send Email?' },
    reply_email:           { icon: '↩',  title: 'Send Reply?' },
    create_calendar_event: { icon: '📅', title: 'Create Calendar Event?' },
    update_calendar_event: { icon: '✏️', title: 'Update Calendar Event?' },
    delete_calendar_event: { icon: '🗑', title: 'Delete Calendar Event?' },
    save_to_drive:         { icon: '📁', title: 'Save to Google Drive?' },
    save_to_onedrive:      { icon: '📁', title: 'Save to OneDrive?' },
    mcp_tool_call:          { icon: '🔌', title: 'Run tool?' },
  };

  const ACTION_DONE_LABEL = {
    send_email:            'Email sent',
    reply_email:           'Reply sent',
    create_calendar_event: 'Added to your Google Calendar',
    update_calendar_event: 'Calendar event updated',
    delete_calendar_event: 'Calendar event deleted',
    save_to_drive:         'Saved to your Google Drive',
    save_to_onedrive:      'Saved to your OneDrive',
    mcp_tool_call:         'Tool ran',
  };
  const actionDoneLabel = (a) => (a && a.type === 'create_calendar_event' && a.provider === 'microsoft')
    ? 'Added to your Outlook calendar'
    : (ACTION_DONE_LABEL[a && a.type] || 'Done');

  function formatCalTime(iso) {
    if (!iso) return '';
    const m = iso.match(/T(\d{2}):(\d{2})/);
    if (!m) return iso;
    const h = parseInt(m[1], 10), mm = m[2];
    const ampm = h >= 12 ? 'PM' : 'AM';
    return `${(h % 12) || 12}:${mm} ${ampm}`;
  }

  function showActionCard(action) {
    _pendingAction = action;
    _emailEditMode = false;
    const meta = ACTION_META[action.type] || { icon: '⚡', title: 'Confirm Action?' };
    actionIcon.textContent  = meta.icon;
    actionTitle.textContent = meta.title;

    if (action.type === 'send_email' || action.type === 'reply_email') {
      actionDetail.style.display  = 'none';
      actionEmailFields.style.display    = 'block';
      actionEmailEditMode.style.display  = 'none';
      actionEditBtn.style.display = action.type === 'reply_email' ? 'none' : 'inline-flex';
      actionEditBtn.textContent   = 'Edit';
      aefTo.textContent      = action.to || '';
      aefSubject.textContent = action.subject || '';
      aefBody.textContent    = action.body || '';
      if (action.cc) {
        aefCc.textContent      = action.cc;
        aefCcRow.style.display = 'flex';
      } else {
        aefCcRow.style.display = 'none';
      }
      const attRow = document.getElementById('aefAttRow'), warnEl = document.getElementById('aefWarn');
      if (attRow) { attRow.style.display = action.attachment ? 'flex' : 'none'; document.getElementById('aefAtt').textContent = action.attachment || ''; }
      if (warnEl) { warnEl.style.display = action.warning ? 'block' : 'none'; warnEl.textContent = action.warning || ''; }
    } else {
      actionEmailFields.style.display    = 'none';
      actionEmailEditMode.style.display  = 'none';
      actionEditBtn.style.display = 'none';
      actionDetail.style.display  = 'block';

      if (action.type === 'create_calendar_event') {
        const t = formatCalTime(action.start);
        actionDetail.textContent = `${action.title || ''}${t ? `  •  ${t}` : ''}`;
      } else if (action.type === 'update_calendar_event') {
        const parts = [action.title].filter(Boolean);
        if (action.start) parts.push(formatCalTime(action.start));
        actionDetail.textContent = parts.join('  •  ') || `Event: ${action.eventId || ''}`;
      } else if (action.type === 'delete_calendar_event') {
        actionDetail.textContent = action.title || `Event: ${action.eventId || ''}`;
      } else if (action.type === 'save_to_drive' || action.type === 'save_to_onedrive') {
        actionDetail.textContent = action.filename || (action.spec && action.spec.filename) || 'Your file';
      } else if (action.type === 'mcp_tool_call') {
        actionDetail.textContent = `${action.toolName || ''}${action.serverName ? ' on ' + action.serverName : ''}`;
      } else {
        const { type: _t, provider: _p, ...rest } = action;
        actionDetail.textContent = JSON.stringify(rest).slice(0, 80);
      }
    }

    actionCard.style.display = 'block';
    adjustHeight();
  }

  function hideActionCard() {
    _pendingAction   = null;
    _emailEditMode   = false;
    actionCard.style.display = 'none';
    adjustHeight();
  }

  actionEditBtn.addEventListener('click', () => {
    if (!_pendingAction) return;
    _emailEditMode = !_emailEditMode;
    if (_emailEditMode) {
      editEmailTo.value      = _pendingAction.to      || '';
      editEmailCc.value      = _pendingAction.cc      || '';
      editEmailSubject.value = _pendingAction.subject || '';
      editEmailBody.value    = _pendingAction.body    || '';
      actionEmailFields.style.display   = 'none';
      actionEmailEditMode.style.display = 'block';
      actionEditBtn.textContent = 'Done';
    } else {
      _pendingAction.to      = editEmailTo.value.trim();
      _pendingAction.cc      = editEmailCc.value.trim() || undefined;
      _pendingAction.subject = editEmailSubject.value.trim();
      _pendingAction.body    = editEmailBody.value;
      aefTo.textContent      = _pendingAction.to;
      aefSubject.textContent = _pendingAction.subject;
      aefBody.textContent    = _pendingAction.body;
      if (_pendingAction.cc) {
        aefCc.textContent      = _pendingAction.cc;
        aefCcRow.style.display = 'flex';
      } else {
        aefCcRow.style.display = 'none';
      }
      actionEmailEditMode.style.display = 'none';
      actionEmailFields.style.display   = 'block';
      actionEditBtn.textContent = 'Edit';
    }
    adjustHeight();
  });

  const _executeAction = (a) => (a.type === 'mcp_tool_call')
    ? window.stripAPI.executeMcpToolCall(a.mcpServerId, a.toolName, a.arguments || {})
    : window.stripAPI.executeAction(a.provider, a.type, (({ type: _t, provider: _p, ...rest }) => rest)(a));
  window.stripAPI.onActionPending(({ action }) => {
    if (!attachConfirmRow(action, _executeAction)) showActionCard(action);
  });
  if (window.stripAPI.onAssistantResult) {
    window.stripAPI.onAssistantResult((result) => {
      const hadCard = !!(result && result.status !== 'refused' && assistant.takeShown());
      if (!hadCard) appendAssistantNote(convThread, '.conv-msg-ai', result);
    });
  }

  actionSend.addEventListener('click', async () => {
    if (!_pendingAction) return;
    if (_emailEditMode) {
      _pendingAction.to      = editEmailTo.value.trim();
      _pendingAction.cc      = editEmailCc.value.trim() || undefined;
      _pendingAction.subject = editEmailSubject.value.trim();
      _pendingAction.body    = editEmailBody.value;
    }
    const a = _pendingAction;
    hideActionCard();
    actionSend.disabled = true;
    try {
      const result = (a.type === 'mcp_tool_call')
        ? await window.stripAPI.executeMcpToolCall(a.mcpServerId, a.toolName, a.arguments || {})
        : await window.stripAPI.executeAction(a.provider, a.type, (({ type: _t, provider: _p, ...rest }) => rest)(a));
      const bubbles = convThread.querySelectorAll('.conv-msg-ai');
      const lastBubble = bubbles.length ? bubbles[bubbles.length - 1] : null;
      const note = document.createElement('div');
      if (result && result.ok) {
        note.style.cssText = 'font-size:12px;color:#22c55e;margin-top:8px;font-weight:600;';
        note.textContent = '✓ ' + actionDoneLabel(a);
      } else {
        note.style.cssText = 'font-size:12px;color:#f87171;margin-top:8px;font-weight:600;';
        note.textContent = '✕ ' + ((result && result.error) || 'Couldn’t complete that');
        console.error('[Action] Failed:', result?.error);
      }
      if (lastBubble) lastBubble.appendChild(note);
      else convThread.appendChild(note);
      try { note.scrollIntoView({ block: 'nearest' }); } catch {}
    } catch (e) {
      console.error('[Action] Error:', e.message);
      const _bubbles = convThread.querySelectorAll('.conv-msg-ai');
      const lastBubble = _bubbles.length ? _bubbles[_bubbles.length - 1] : null;
      const note = document.createElement('div');
      note.style.cssText = 'font-size:12px;color:#f87171;margin-top:8px;font-weight:600;';
      note.textContent = '✕ Couldn’t complete that';
      if (lastBubble) lastBubble.appendChild(note); else convThread.appendChild(note);
      try { note.scrollIntoView({ block: 'nearest' }); } catch {}
    } finally {
      actionSend.disabled = false;
    }
  });

  actionCancel.addEventListener('click', hideActionCard);
} catch {}

try {
  window.stripAPI.onConversationLoaded(({ id, title, source, conversationHistory }) => {
    if (Array.isArray(conversationHistory) && conversationHistory.length > 0) {
      setConversation(conversationHistory);
      setActiveImportedId(id    || null);
      setActiveImportedTitle(title || '');
      setActiveImportedSource(source || '');
      setActiveConversationId(null);
      updateActiveConvoBar();
      updateThreadIndicator();
      if (convThread.children.length === 0) renderConvThread();
      if (typeof window._qm_setState === 'function') window._qm_setState(S.TRANSCRIBED);
      cmdInput.dataset.placeholder = 'Ask anything';
    } else if (!id) {
      if (activeImportedId) {
        setConversation([]);
        setActiveImportedId(null);
        setActiveImportedTitle('');
        setActiveImportedSource('');
        updateActiveConvoBar();
        updateThreadIndicator();
      }
    }
  });
} catch {}

try {
  window.stripAPI.onClearFile?.(() => { try { clearFileBadge(); } catch {} });
} catch {}

try {
  window.stripAPI.onStripClosed?.(() => {
    clearFadeTimer();
    clearStatusLabel();
    if (window._qmClearStatusQueue) window._qmClearStatusQueue();
    try { _clearPasteLatch(); } catch {}
    try { clearFileBadge(); } catch {}
  });
} catch {}

try {
  window.stripAPI.onNewChat?.(() => {
    try { noteOnScreenAtCommand(); } catch { }
    try { startNewChat({ fromMain: true }); } catch {}
  });
} catch {}

try {
  window.stripAPI.onTypeMode(({ screenContext, mode }) => {
    clearFadeTimer();
    stripMode = mode || 'command';
    if (screenContext) {
      setOriginalScreenContext(screenContext);
      transcriptInput.value = screenContext;
      transcriptInput.style.display = 'block';
    }
    cmdInput.innerHTML = '';
    cmdInput.dataset.placeholder = 'Ask anything';
    if (typeof window._qm_setState === 'function') window._qm_setState(S.TRANSCRIBED);
  });
} catch {}

try {
  window.stripAPI.onSettingsUpdated(settings => {
    applySettings(settings);
  });
} catch {}

try {
  window.stripAPI.onThemeChange(theme => {
    applyStripTheme(theme);
    try { localStorage.setItem('qm_theme', theme); } catch {}
  });
} catch {}

function applyOpacityMode(mode) {
  const el = document.getElementById('strip');
  if (mode === 'solid') {
    el.style.backdropFilter = 'none';
    el.style.webkitBackdropFilter = 'none';
  } else {
    el.style.backdropFilter = '';
    el.style.webkitBackdropFilter = '';
  }
}
try {
  window.stripAPI.onOpacityMode(mode => applyOpacityMode(mode));
} catch {}

try {
  window.stripAPI.onAnimateIn(async () => {
    strip.classList.remove('closing');

    if (conversation.length === 0) {
      try {
        const dbActive = await window.stripAPI.getConvActive();
        if (dbActive && dbActive.conversationId && Array.isArray(dbActive.messages) && dbActive.messages.length > 0) {
          setActiveConversationId(dbActive.conversationId);
          setConversation(dbActive.messages);
          updateThreadIndicator();

          const streamExchange = _streamingBubbleEl ? _streamingBubbleEl.closest('.conv-exchange') : null;
          if (streamExchange) streamExchange.remove();

          const msgs = dbActive.messages;
          for (let i = 0; i < msgs.length; i++) {
            if (msgs[i].role === 'user' && msgs[i + 1]?.role === 'assistant') {
              _appendCompletedExchange(msgs[i].content, msgs[i + 1].content, null, msgs[i + 1].ts, i / 2, msgs[i].image, false, msgs[i], msgs[i + 1].images, msgs[i + 1].sources, msgs[i + 1].pictures);
              i++;
            }
          }

          try { window._qm_reattachAssistantRun && window._qm_reattachAssistantRun(); } catch { }

          if (streamExchange) {
            convThread.appendChild(streamExchange);
            repinCurrentExchange();
          } else {
            if (typeof window._qm_setState === 'function') window._qm_setState(S.TRANSCRIBED);
          }
          cmdInput.dataset.placeholder = 'Ask anything';
        }
      } catch {}
    }
    applyStripMode();
    try { showConversationEnd(); } catch {}

  });
  window.stripAPI.onAnimateOut(() => {
    strip.classList.add('closing');
  });
} catch {}

try {
  const _setViewMode = (mode, restRung) => { try { window._qm_setViewMode?.(mode, restRung); } catch {} };

  try {
    window.stripAPI.onViewMode((data) => {
      const mode = typeof data === 'string' ? data : data?.mode;
      const restRung = (data && typeof data === 'object') ? data.restRung : undefined;
      _setViewMode(mode, restRung);
    });
    try { window.stripAPI.onGlass?.((on) => _applyGlassFlag(on, 'push')); } catch {}
    try { window.stripAPI.onGlassLadderLive?.((on) => { try { window.QMSurface?.setLadderLive?.(on); } catch { } }); } catch { }

    try {
      window.stripAPI.onScaleGesture?.((d) => {
        const el = document.getElementById('strip');
        const b = document.body;
        if (!el) return;
        const phase = d && d.phase;

        if (phase === 'begin') {
          if (b.classList.contains('qm-morphing')) return;
          const w = d.w > 0 ? d.w : el.offsetWidth;
          const h = d.h > 0 ? d.h : el.offsetHeight;
          if (!(w > 0) || !(h > 0)) return;
          el.style.setProperty('width', w + 'px');
          el.style.setProperty('height', h + 'px');
          el.style.setProperty('--qm-vwb', w + 'px');
          el.style.setProperty('--qm-scale-kx', '1');
          el.style.setProperty('--qm-scale-ky', '1');
          b.classList.add('qm-scaling');
          return;
        }

        if (!b.classList.contains('qm-scaling')) return;

        if (phase === 'live') {
          el.style.setProperty('--qm-scale-kx', String(Number(d.kx) || 1));
          el.style.setProperty('--qm-scale-ky', String(Number(d.ky) || 1));
          return;
        }

        b.classList.remove('qm-scaling');
        el.style.removeProperty('width');
        el.style.removeProperty('height');
        el.style.removeProperty('--qm-vwb');
        el.style.removeProperty('--qm-scale-kx');
        el.style.removeProperty('--qm-scale-ky');
      });
    } catch {}
    let _morphSafety = null;
    let _snapSafety = null;
    let _mercShape = null;
    let _mercFade = null;
    const _surfaceEl = () => document.getElementById('pill');
    const _liveClip = () => {
      if (!document.body.classList.contains('qm-mercury')) return null;
      try {
        const el = _surfaceEl();
        const v = el ? getComputedStyle(el).clipPath : null;
        return v && v !== 'none' ? v : null;
      } catch { return null; }
    };
    const _liveOpacity = () => {
      if (!_mercFade) return null;
      try {
        const el = document.getElementById('strip');
        const v = el ? Number(getComputedStyle(el).opacity) : NaN;
        return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : null;
      } catch { return null; }
    };
    const _seedFade = (kfs, from) => {
      if (from == null || !kfs.length) return kfs;
      const end = kfs[kfs.length - 1].opacity;
      const up = end >= from;
      const floor = Math.min(from, end), ceil = Math.max(from, end);
      return kfs.map((kf, i) => (i === 0
        ? { ...kf, offset: 0, opacity: from }
        : { ...kf, opacity: up ? Math.max(kf.opacity, floor) : Math.min(kf.opacity, ceil) }));
    };
    const _mercStop = () => {
      for (const a of [_mercShape, _mercFade]) { try { if (a) a.cancel(); } catch {} }
      _mercShape = null;
      _mercFade = null;
    };
    const _mercRelease = () => {
      _mercStop();
      try { const el = _surfaceEl(); if (el) el.style.removeProperty('clip-path'); } catch {}
      document.body.classList.remove('qm-mercury');
      document.body.style.removeProperty('--qm-lift-x');
      document.body.style.removeProperty('--qm-lift-y');
    };
    const _inset = (f, sw, sh) =>
      `inset(${f.y}px ${sw - f.x - f.w}px ${sh - f.y - f.h}px ${f.x}px round ${f.radius}px)`;
    const _mercStart = (d, live, liveOpacity) => {
      const surface = _surfaceEl();
      const layer = document.getElementById('strip');
      if (!surface || !layer || typeof surface.animate !== 'function') return false;
      const frames = Array.isArray(d.frames) ? d.frames : null;
      const fade = Array.isArray(d.fade) ? d.fade : null;
      const sw = d.stage && d.stage.w, sh = d.stage && d.stage.h;
      const ms = d.ms;
      if (!frames || frames.length < 2 || !fade || fade.length < 2) return false;
      if (!(sw > 0) || !(sh > 0) || !(ms > 0)) return false;
      _mercStop();
      const clip = frames.map((f) => {
        const kf = { offset: f.at, clipPath: _inset(f, sw, sh) };
        const ease = f.easing || d.easing;
        if (ease) kf.easing = ease;
        return kf;
      });
      if (live) clip[0] = { ...clip[0], offset: 0, clipPath: live };
      const _lift = (d.lift && typeof d.lift === 'object') ? d.lift : { x: 0, y: -(d.lift || 0) };
      document.body.style.setProperty('--qm-lift-x', (_lift.x || 0) + 'px');
      document.body.style.setProperty('--qm-lift-y', (_lift.y || 0) + 'px');
      try {
        const _panelFrame = frames[frames.length - 1].w >= frames[0].w ? frames[frames.length - 1] : frames[0];
        surface.style.clipPath = live || _inset(_panelFrame, sw, sh);
        _mercShape = null;
        _mercFade = layer.animate(
          _seedFade(fade.map((f) => {
            const kf = { offset: f.at, opacity: f.opacity };
            if (f.easing) kf.easing = f.easing;
            return kf;
          }), liveOpacity),
          { duration: ms, easing: 'linear', fill: 'forwards' },
        );
      } catch { _mercStop(); return false; }
      return true;
    };
    const _PIN = ['width', 'height'];
    const _unpin = () => {
      const el = document.getElementById('strip');
      if (el) {
        for (const p of _PIN) el.style.removeProperty(p);
        el.style.removeProperty('--qm-vwb');
      }
      document.body.classList.remove('qm-morphing');
      _mercRelease();
    };
    const _pin = (w, h) => {
      const el = document.getElementById('strip');
      if (!el || !(w > 0) || !(h > 0)) return;
      el.style.setProperty('width', w + 'px');
      el.style.setProperty('height', h + 'px');
      el.style.setProperty('--qm-vwb', w + 'px');
      document.body.style.setProperty('--qm-panel-w', w + 'px');
      document.body.style.setProperty('--qm-panel-h', h + 'px');
    };
    try {
      window.stripAPI.onSurfaceMorph?.((d) => {
        const { phase, mode, w, h } = d || {};
        const b = document.body;
        if (phase === 'begin') {
          const live = _liveClip();
          const liveOpacity = _liveOpacity();
          const mercury = d.engine === 'mercury' && _mercStart(d, live, liveOpacity);
          b.classList.remove('qm-native');
          if (!mercury) _mercRelease();
          b.classList.toggle('qm-mercury', mercury);
          b.classList.toggle('qm-winmorph', !mercury);
          b.classList.add('qm-morphing');
          _pin(w, h);
          clearTimeout(_morphSafety);
          _morphSafety = setTimeout(_unpin, 1200);
          _setViewMode(mode === 'expand' ? 'expanded' : 'collapsed', d.restRung);
        } else if (phase === 'end') {
          clearTimeout(_morphSafety);
          b.classList.add('qm-nosnap');
          const _wasMercury = b.classList.contains('qm-mercury');
          b.classList.remove('qm-morphing');
          if (mode === 'collapse') {
            if (_wasMercury) _mercRelease();
            b.classList.remove('qm-winmorph');
            b.classList.remove('qm-native');
          } else {
            if (_wasMercury) b.classList.add('qm-native');
            _unpin();
          }
          void b.offsetWidth;
          const _unsnap = () => b.classList.remove('qm-nosnap');
          clearTimeout(_snapSafety);
          _snapSafety = setTimeout(_unsnap, 200);
          requestAnimationFrame(() => requestAnimationFrame(_unsnap));
        }
      });
    } catch {}
    try {
      window.stripAPI.getViewMode?.().then((mode) => {
        if (mode && mode !== 'collapsed') _setViewMode(mode);
      }).catch(() => {});
    } catch {}
    try {
      window.stripAPI.getGlass?.().then((on) => _applyGlassFlag(!!on, 'pull')).catch(() => {});
    } catch {}
  } catch {}
} catch {}
