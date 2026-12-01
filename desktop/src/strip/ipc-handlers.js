/* ══ STRIP IPC HANDLERS ══ */

/**
 * Apply the native-glass flag, and SAY WHAT IT PAINTED.
 *
 * `body.qm-glass` decides which of two backgrounds the panel wears —
 * `var(--bg)` at 0.3/0.52, or `var(--bg-solid)` at 0.88 (surface-morph.css).
 * That is a 3x difference in density, and it is the largest single term in
 * "the strip is darker than the main app", which has now been reported four
 * times. It has also never once been observed: main logs what it SENDS, and
 * nothing has ever logged what the renderer ended up with.
 *
 * Two ways in — a push from main and a pull at boot — so the report lives here
 * rather than at either call site, and names which one it came from. The
 * computed value is read AFTER the toggle, so it is what the panel is actually
 * painting, not what the rule says it should be.
 *
 * `console.warn` deliberately: windowManager forwards warnings and errors from
 * this window unconditionally, and info only for a tag list. A diagnostic that
 * needs someone to have added its tag first is a diagnostic that is not there
 * when it is needed.
 */
function _applyGlassFlag(on, how) {
  document.body.classList.toggle('qm-glass', !!on);
  try {
    const el = document.querySelector('.surface > .strip.layer');
    const bg = el ? getComputedStyle(el).backgroundColor : '(no panel)';
    console.warn(`[glass] ${how}: qm-glass=${!!on} — panel paints ${bg}`);
  } catch { /* the class is applied either way */ }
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
import { draftPasteResult, expectDraftPaste, draftTarget } from '../shared/draft-card.js';
import { adjustHeight, clearFadeTimer, closeStrip, STRIP_MODE as FM_STRIP_MODE, _stripMode, setStripMode, applyStripMode, _closeAllPanels } from './fade.js';
import { applyStripTheme } from './theme.js';
import {
  _appendCompletedExchange, beginStreamingBubble, updateStreamingBubble,
  finalizeStreamingBubble, renderConvThread, _scrollThread,
  repinCurrentExchange, abortStreaming, buildFileCard, upgradeFileCard, isStreaming, showConversationEnd,
  onStreamStep, setStepTail, attachConfirmRow, placeLateFile, resumeStreamingBubble
} from './conv-renderer.js';
import { buildCutNotice, placeCutNotice, retireCutNotices } from '../shared/cut-notice.js';
import { buildImageGrid } from '../shared/image-lightbox.js';
import { renderCitations } from '../shared/citations.js';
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

/* ── Screen context (highlighted/selected text) ── */
try {
  window.stripAPI.onScreenContext(text => {
    if (!text?.trim()) return;
    transcriptInput.value = text.trim();
    transcriptInput.style.display = 'block';
    // Show "Highlighted Text" chip in context bar
    setHighlightedText(text.trim());
    if (cur === S.IDLE) {
      if (typeof window._qm_setState === 'function') window._qm_setState(S.TRANSCRIBED);
    }
  });
} catch {}

/* ── User message — show transcript immediately before AI starts ── */
try {
  window.stripAPI.onUserMessage(({ transcript, run }) => {
    if (!transcript) return;
    window._qm_cmdStartTime = Date.now();
    // Hide listening/processing pill if strip-relay mode was active
    try { _hideListeningPill(); } catch {}
    try { closeMeetingNotesView(); } catch {}
    // A note open in the strip closes with the rest; if this command changes
    // it, it comes back writing the change out (notes-panel.js).
    try { noteOnScreenAtCommand(); } catch { /* the note just stays closed, as before */ }
    // Close any open panels (settings, history) so the conversation is visible
    _closeAllPanels();
    // `run`: main has a QUESTION for this strip, not a transcript whose answer
    // is already streaming — the right-click "Ask QuickMind" on highlighted
    // text (lib/windowManager.js attachContextMenu). Send it exactly as if the
    // user had typed it here: runCommand draws the bubble, carries the chips,
    // the thread and the model preference, and posts strip-text-command. Main
    // could have streamed it itself, but that would be a third copy of the
    // typed pipeline for what is, to the user, a typed question.
    if (run) { runCommand(transcript); return; }
    // Show the user bubble + thinking indicator right away.
    // Attach the strip's current context chips so a voice/command-hotkey question
    // displays the SAME warmed-up chips (Screen Context, pinned apps, meetings,
    // attachments) as a typed one. The chips are already used for the AI context
    // server-side (state.selectedAppSpecs); this makes them visible on the bubble
    // too, so voice and typed look identical.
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

/* ── Strip mode ── */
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

/* ── Input focus ── */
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

/* ── Prefilled result from pill ── */
try {
  window.stripAPI.onPrefilledResult(({ result, intent, paste, transcript, screenContext, conversationLength, conversationHistory }) => {
    if (!result) return;
    setIsProc(false);

    if (Array.isArray(conversationHistory)) {
      setConversation(conversationHistory);
      setOriginalScreenContext(screenContext || '');
      updateThreadIndicator();
    }

    // Only the draft is pasted (ADR 0039); several to choose from, none.
    // Its card turns green when main says the paste landed.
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
    // Don't put transcript in cmdInput — it's shown as a user bubble

    setStreamText(result);
    _appendCompletedExchange(transcript || '', result, intent, Date.now(), undefined, undefined, true);
    intentChip.textContent = (intent || 'general').replace(/_/g, ' ').toUpperCase();
    resultTime.textContent = '';
    if (typeof window._qm_setState === 'function') window._qm_setState(S.DONE);
  });
} catch {}

/* ── Streaming pipeline ── */
try {
  let _streamHeightTimer = null;
  let _firstChunkDone = false;
  // Where this command's answer is pasted, by name ("Gmail"): the app behind
  // the strip when it was asked. The draft card says it, once the paste lands.
  let _turnPasteTo = '';

  window.stripAPI.onStreamIntent(({ intent, transcript, screenContext, conversationHistory }) => {
    _firstChunkDone = false;
    _turnPasteTo = draftTarget();
    // A new question: the answer above it is no longer the one to continue.
    retireCutNotices(convThread);
    // Close any open panels and switch to conversation view
    try { closeMeetingNotesView(); } catch {}
    try { noteOnScreenAtCommand({ streamStart: true }); } catch { /* the note just stays closed, as before */ }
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
      // Render prior exchanges that aren't already in the DOM.
      // The current streaming exchange may already be appended by onUserMessage,
      // so detach it, render priors, then re-attach so order is correct.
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
            _appendCompletedExchange(priorMsgs[i].content, priorMsgs[i + 1].content, null, priorMsgs[i + 1].ts, i / 2, priorMsgs[i].image, false, priorMsgs[i], priorMsgs[i + 1].images, priorMsgs[i + 1].sources);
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
    // Don't put transcript in cmdInput — it's already shown as a user bubble.
    // Setting it here caused the spoken text to briefly flash in the input field.

    intentChip.textContent = (intent || 'general').replace(/_/g, ' ').toUpperCase();
    resultTime.textContent = window._qm_cmdStartTime ? '…' : '';
    if (!_streamingBubbleEl) {
      beginStreamingBubble(transcript || cmdInput.textContent);
    }
    if (typeof window._qm_setState === 'function') window._qm_setState(S.THINKING);
  });

  // ── Stall watchdog ────────────────────────────────────────────────────────
  // Every failure we can SEE arrives as strip-stream-error and clears the UI.
  // The one that hangs is silence: a stream that dies without an error frame,
  // or a server that stops answering — the skeleton bars then spin forever with
  // no way back (field report). Any stream signal kicks the timer, the server's
  // keep-alive included; if nothing arrives for STALL_MS, the answer is given up.
  //
  // THE KEEP-ALIVE COUNTS (2026-11-09). The server writes one every 15 s while
  // it works (routes/ai.js ':hb'), and main passes it here (onStreamAlive).
  // Before, only text, a status line or a step reset the timer, so real work
  // with nothing to show read as silence: each part of a file longer than one
  // answer (written whole, about a minute, with one status line at its start),
  // a model thinking a long while before its first word, a large request read
  // in, a slow lookup. 45 s of that and the strip cancelled a working answer
  // and said "The model provider timed out". Now 45 s means three keep-alives
  // missed: the server or the connection is gone.
  //
  // WHAT WAS WRITTEN STAYS. It used to be replaced by the error. An answer with
  // text keeps it, finalized as written, with a card under it saying it stopped
  // before the end (shared/cut-notice.js `stopped`); one with no text yet gets
  // the error in its bubble, as before.
  const STALL_MS = 45000;
  const STALL_MESSAGE = 'QuickMind stopped responding. Try again.';
  let _stallTimer = null;
  function _clearStall() { if (_stallTimer) { clearTimeout(_stallTimer); _stallTimer = null; } }
  function _kickStall() {
    _clearStall();
    _stallTimer = setTimeout(() => {
      _stallTimer = null;
      if (!isStreaming()) return; // already finished/aborted — nothing to rescue
      console.warn('[stall] nothing from QuickMind for ' + STALL_MS + 'ms, not even its keep-alive — giving up on this answer');
      try { window.stripAPI.cancelStream(); } catch {}
      try { if (window._qmClearStatusQueue) window._qmClearStatusQueue(); } catch { /* the status line is a nicety */ }
      const el = _streamingBubbleEl;
      const written = String(streamText || '');
      if (el && written.trim()) {
        setStreamText(written);
        finalizeStreamingBubble(el._qmIntent || null, () => {
          if (typeof window._qm_setState === 'function') window._qm_setState(S.DONE);
        });
        el._qmResumed = false; el._qmPrior = null;
        // Not pasted: half an answer in someone's draft is worse than none.
        el._qmPasteWhenWhole = false;
        try { placeCutNotice(el, buildCutNotice({ stopped: true }), convThread); } catch { /* the text stays either way */ }
        try { adjustHeight(); } catch { /* the window keeps its size */ }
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
  window._qm_kickStall = _kickStall;   // run-command arms it on dispatch
  window._qm_clearStall = _clearStall;
  // The keep-alive: the answer is still coming. Only while one is streaming, so
  // a late one from a finished or stopped answer arms nothing.
  try { window.stripAPI.onStreamAlive?.(() => { if (isStreaming()) _kickStall(); }); } catch { /* an older main: the timer runs as before */ }

  window.stripAPI.onStreamChunk(({ chunk }) => {
    // First answer text is proof the request is alive and being answered — the
    // capsule has nothing left to say from here.
    try { _hideListeningPill(); } catch {}
    // Ignore late in-flight chunks after the user pressed Stop (abortStreaming
    // cleared the streaming flag). Otherwise a buffered chunk still renders — the
    // "it leaked a response after I stopped it" bug.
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
    // Terminal. The capsule used to come down only as a side effect of the
    // transcript bubble (onUserMessage below), so a stream that finished
    // without one left the spinner up for good.
    try { _hideListeningPill(); } catch {}
    _clearStall();
    // A 'done' that lands after the user pressed Stop must not resurrect the
    // response (finalize a bubble / flip state). Cancel cleared the streaming flag.
    if (!isStreaming()) return;
    // The answer's own bubble: finalize lets go of it, and a cut answer's card
    // and a continuation's paste both need it after.
    const _answerEl = _streamingBubbleEl;
    // A continuation keeps the badge its answer had.
    if (continued && _answerEl && !intent) intent = _answerEl._qmIntent || null;
    if (_answerEl) _answerEl._qmIntent = intent;
    setStreamText(result);
    if (_streamHeightTimer) { clearTimeout(_streamHeightTimer); _streamHeightTimer = null; }
    // Keep the STOP button until the word-fade has fully drained (the response is
    // still visibly appearing after the server says "done"). Transition to DONE —
    // which flips the button back to Send — only once the fade completes.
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
    // AN ANSWER AT ITS LENGTH LIMIT (server/answerContinue.js, 2026-11-09). It
    // is not pasted while cut: half an email in someone's draft is worse than
    // none. A card under it says so, with Continue, and the whole answer pastes
    // once a continuation finishes it. A continuation pastes only if its answer
    // was meant to (the first half's paste, kept on the bubble).
    const _wantsPaste = continued ? !!(_answerEl && _answerEl._qmPasteWhenWhole) : !!paste;
    if (cut && _answerEl) {
      _answerEl._qmPasteWhenWhole = _wantsPaste;
      placeCutNotice(_answerEl, buildCutNotice({
        continuable: continuable !== false,
        pastePending: _wantsPaste && !!pasteTextFor(result),
        onContinue: () => { if (!_continueAnswer(_answerEl)) _answerEl.querySelector('.qm-cut-notice')?.qmCutFailed?.('Only the latest answer can be continued.'); },
      }), convThread);
    }
    // Only the draft is pasted, never the conversation around it (ADR 0039:
    // "I just want to copy that snippet"); a reply offering several drafts
    // pastes none. The main process decides where it lands (the app the
    // command came from, or the app behind the strip for a typed one) and
    // reports back via onPasteResult, so the label says what ACTUALLY happened.
    const _pasteText = (_wantsPaste && !cut) ? pasteTextFor(result) : null;
    if (_answerEl && !cut) _answerEl._qmPasteWhenWhole = false;
    if (_pasteText) {
      // A draft's card turns green ("Pasted into Gmail") when main says it landed.
      if (hasDraft(result)) expectDraftPaste(_pasteText, _turnPasteTo);
      window.stripAPI.replaceSelection(_pasteText, { fromAnswer: true });
    } else {
      _setTimingLabel();
    }
    window._qm_setPasteLabel = (pasted) => { if (pasted) resultTime.textContent = '✓ Pasted'; else _setTimingLabel(); };

    cmdInput.innerHTML = '';
    // Don't auto-focus the input — it steals focus from whatever app the user is working in.
    // The user can click the strip to focus it when they want to type a follow-up.

    // Send the next queued message, if any (it self-waits for the word-fade to
    // finish draining before kicking off the next stream).
    try { flushMessageQueue(); } catch {}
  });

  // CONTINUE: the rest of an answer at its length limit, into the same bubble
  // (conv-renderer resumeStreamingBubble). Only the latest answer: its text is
  // the thread's last message, which main sends the server to go on from
  // (ipc/strip.js "strip-continue-answer"). False when it cannot start.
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

  // Main process reports whether the auto-paste actually landed in an external app
  // (true) or was skipped because the strip had focus (false) — update the label.
  // A draft's card hears it first (shared/draft-card.js): a paste that landed
  // turns its card green. Every answer is the automatic paste's: no card has a
  // Paste of its own (2026-11-04).
  window.stripAPI.onPasteResult?.((res) => {
    try { draftPasteResult(res || {}); } catch {}
    try { window._qm_setPasteLabel?.((res || {}).pasted); } catch {}
  });

  window.stripAPI.onStreamError(({ message, code, transcript } = {}) => {
    _clearStall();
    // Terminal too. An error is exactly the case where no transcript bubble and
    // no answer chunk ever arrive, so this was the likeliest way to strand it.
    try { _hideListeningPill(); } catch {}
    // A CONTINUATION THAT FAILED (a plan cap, the network): the answer goes back
    // to what it was before Continue, never replaced by the error the way a new
    // answer's bubble is, and its card comes back saying why, with Continue.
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
    // A plan cap is not a failure of the app — it gets the designed card
    // (src/shared/plan-limit.js) instead of a line of red text. A refusal can
    // arrive before any intent, so there may be no bubble yet: make one. A
    // voice turn refused on the collapsed pill brings its own `transcript` —
    // main never delivered it (that happens on expand), so it is the user
    // bubble for this exchange. See ipc/pill.js `_refusedTranscript`.
    const planLimit = isPlanLimitCode(code);
    // The user's own AI key could not be used (ADR 0022): its own card, with
    // Retry once they have fixed it. Like a plan cap, it can arrive before any
    // bubble exists.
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
          // Retry: the failed exchange goes, and the same command runs again.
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
    // finalize never ran — hard-reset streaming state so the queue isn't wedged
    // and a stuck _serverStreaming doesn't trap the next Enter into queueing.
    // abortStreaming also retires this turn's thinking row + skeleton bars.
    try { abortStreaming(); } catch {}
    // The turn is over. isProc was set at dispatch and only a stream-intent
    // cleared it — a refusal sends none, so the send button stayed a Stop.
    setIsProc(false);
    if (typeof window._qm_setState === 'function') window._qm_setState(S.ERROR);
    // Keep going with queued follow-ups despite the error.
    try { flushMessageQueue(); } catch {}
  });

  window.stripAPI.onStreamReconnecting(() => {
    // Connection dropped mid-response. Keep the partial text on screen and show we're
    // resuming — the continuation streams into the same bubble once it reconnects.
    try { if (resultTime) resultTime.textContent = 'Reconnecting…'; } catch {}
  });

  window.stripAPI.onConversationSaved(({ conversationId }) => {
    if (conversationId) {
      setActiveConversationId(conversationId);
      // Persist to server so re-opening the strip restores this conversation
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

  /* ── File ready ── */
  try {
    window.stripAPI.onFileReady((file) => {
      if (!file) return;
      // The server delivered real file bytes. Stash them so finalizeStreamingBubble
      // renders the download card from THIS payload (reliable filename + instant
      // save) instead of re-parsing the model's [FILE] text. No silent auto-save —
      // the user downloads via the card's button (their explicit request).
      window._qm_lastFileReady = file;

      // strip-file-ready and strip-stream-done ride DIFFERENT IPC channels, whose
      // relative delivery order is NOT guaranteed. So handle both:
      //  - bubble still streaming → finalize will read _qm_lastFileReady (bytes).
      //  - bubble already finalized WITH a card → finalize drew a spec-only
      //    placeholder (bytes hadn't arrived); upgrade it so Download uses the
      //    real bytes instead of regenerating an image-less file.
      //  - bubble finalized with NO card → render one now.
      const bubbles = convThread.querySelectorAll('.conv-msg-ai');
      const lastBubble = bubbles[bubbles.length - 1];
      if (lastBubble && !lastBubble.classList.contains('streaming')) {
        try {
          // The run card holds the file row when this turn has one (ADR 0018).
          const existing = lastBubble.querySelector('[data-file-card]');
          if (existing) upgradeFileCard(existing, file);
          else if (!placeLateFile(file)) lastBubble.appendChild(buildFileCard(file));
          window._qm_lastFileReady = null;
          adjustHeight();
        } catch {}
      }
    });
  } catch {}

  /* ── Phase narration ── */
  // Server reports each step of the work ("Reading your file…", "Looking at your
  // screen…", "Gathering your context…", "Searching the web…", "Using <model>…").
  // The pre-response phases fire within a few hundred ms, so without pacing they'd
  // flash by unreadably. A min-display QUEUE shows each label for at least
  // STATUS_MIN_MS before advancing, so the user can actually read the sequence.
  // The latest label always wins eventually; the queue is cleared on reset/finish.
  const STATUS_MIN_MS = 650;
  // Each queue entry is { phase, label, model } — phase drives the glyph colour/
  // icon (see setGlyph), label is the shimmering text, model is set on the handoff.
  const _applyStatus = ({ phase, label, model }) => {
    // Update BOTH possible indicators so the status shows no matter which is live:
    // the standalone #thinkingLabel AND the streaming think-row. Prefer the live
    // _streamingThinkRowEl reference over a positional selector (a trailing spacer
    // can make `.conv-exchange:last-child` miss the real exchange).
    try { if (thinkingLabel) thinkingLabel.textContent = label; } catch {}
    let row = null;
    try {
      // The comment above is right, so don't leave the fallback positional:
      // take the last .conv-exchange in DOCUMENT ORDER rather than requiring
      // it to be the last child.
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
    // Accept a bare label string (legacy) or a { phase, label, model } object.
    const e = (typeof entry === 'string') ? { label: entry } : entry;
    if (!e || !e.label) return;
    if (!window._qmStatusQueue) window._qmStatusQueue = [];
    // Collapse consecutive duplicates so the same phase doesn't double-hold.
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

  // Out of premium credits on the model the user picked (shared/credits-out.js).
  // The answer still streams, on Auto; finalize (conv-renderer.js) puts the card
  // under it. Stashed like the file card, since finalize rebuilds the bubble.
  try {
    window.stripAPI.onPremiumExhausted?.((data) => { window._qm_premiumExhausted = data || {}; });
  } catch {}

  // A step of a multi-step answer (step trail, ADR 0017): one step rewords the
  // status line, two or more become the trail (conv-renderer.js onStreamStep).
  try {
    window.stripAPI.onStep?.((step) => {
      try { window._qm_kickStall?.(); } catch {}
      onStreamStep(step, (label) => _enqueueStatus({ phase: 'search', label }));
    });
  } catch {}

  /* ── Web search events ── */

  // The actual model \u2014 flows through the SAME paced queue as the phase statuses
  // so "Using <model>\u2026" appears in sequence after the phases instead of instantly
  // clobbering them. When the resolved model IS the web model, show "Searching the
  // web\u2026" instead of "Using Web Search\u2026" so the indicator reads naturally.
  try {
    window.stripAPI.onModelUsed(({ model }) => {
      console.log('[status] model_used ' + model);
      setResolvedModel(model);
      // Web model \u2192 a search phase (teal ring, globe). Any other model \u2192 the
      // handoff mark (provider logo) via the 'model' phase.
      if (/web\s*search/i.test(model)) _enqueueStatus({ phase: 'search', label: 'Searching the web\u2026' });
      else _enqueueStatus({ phase: 'model', label: `Using ${model}\u2026`, model });
      try { setStepTail(`Using ${model}\u2026`); } catch {}
    });
  } catch {}

  // Update think row label when Claude starts searching \u2014 jump the queue (this is
  // the live, most-relevant phase) and show the actual query.
  window.stripAPI.onSearchStart(({ query }) => {
    window._qmClearStatusQueue && window._qmClearStatusQueue();
    const lbl = `Searching for "${query}"\u2026`;
    setStatusLabel(lbl);
    _applyStatus({ phase: 'search', label: lbl });
  });

  // Photo grid — placed ABOVE the answer text (images first, then the text).
  // 3 thumbnails + a count badge; clicking opens the shared gallery lightbox.
  window.stripAPI.onSearchImages(({ images }) => {
    console.log('[strip] onSearchImages received', images && images.length);
    if (!images || images.length === 0) return;
    // The grid attaches to the last exchange's AI bubble. That bubble may not be
    // finalized in the DOM the instant the images event arrives (it's fetched
    // just after the stream), so retry briefly instead of silently giving up.
    const tryInsert = (attempt) => {
      // Grab the LAST AI bubble directly — NOT via `.conv-exchange:last-child`.
      // A `.conv-bottom-spacer` is appended after the exchanges, so the last
      // exchange is never `:last-child` and that selector matched nothing (which
      // is exactly why the strip showed no grid while the overlay did).
      const aBubbles = convThread.querySelectorAll('.conv-msg-ai');
      const aBubble = aBubbles[aBubbles.length - 1];
      if (!aBubble) {
        if (attempt < 12) { setTimeout(() => tryInsert(attempt + 1), 100); return; }
        console.log('[strip] onSearchImages: no .conv-msg-ai found — grid not shown');
        return;
      }
      if (aBubble.querySelector('.search-images-grid')) return;   // already added
      aBubble.insertBefore(buildImageGrid(images), aBubble.firstChild);   // images first
      // Attach to the in-memory conversation's last assistant message so a later
      // re-render (follow-up, reopen within this session) keeps the grid instead
      // of dropping it — the DOM insert alone doesn't survive a re-render.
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

  // Web-search sources — inline favicon chips at the end of the point each one
  // backs. No bottom list: the favicon IS the attribution.
  //
  // Timing: the server flushes sources at stream end, which normally arrives just
  // BEFORE strip-stream-done. The answer bubble is STILL streaming at that instant,
  // and finalizeStreamingBubble is about to do `innerHTML = ''` and re-render the
  // markdown — which would wipe anything we appended now. So we stash the sources
  // in window._qm_lastSources and let finalize render them after it rebuilds the
  // answer (same _qm_lastFileReady dual-channel pattern used for file cards).
  window.stripAPI.onSources(({ sources }) => {
    if (!sources || !sources.length) return;
    window._qm_lastSources = sources;
    // Persist onto the answer message so reopening the chat re-renders sources.
    try {
      for (let i = conversation.length - 1; i >= 0; i--) {
        if (conversation[i].role === 'assistant') { conversation[i].sources = sources; break; }
      }
    } catch {}
    // Fallback for the reverse ordering (sources land AFTER finalize — the two
    // IPC channels aren't order-guaranteed): if the bubble already finalized,
    // finalize won't run again, so place the chips directly now. `renderCitations`
    // is idempotent, so a race that runs both paths cannot double-chip.
    const aBubbles = convThread.querySelectorAll('.conv-msg-ai');
    const aBubble = aBubbles[aBubbles.length - 1];
    if (aBubble && !aBubble.classList.contains('streaming')) {
      try { renderCitations(aBubble, sources); } catch { /* the stash still covers it */ }
      window._qm_lastSources = null;
      adjustHeight();
    }
  });

  /* ── Action confirmation card ── */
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

  // What the user is told AFTER the action succeeds. Naming the thing that
  // happened beats a bare "Done": the whole complaint was not knowing whether
  // the calendar event had actually been created. Whose calendar: the
  // account the server routed it to (Microsoft 365, ADR 0043).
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
      // A reply goes where Outlook's thread says: nothing on it to edit here.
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
      // The file QuickMind made, attached by the server (send_email attach_file).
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

  // The confirmation is a row of the turn's run card (ADR 0018): Review opens
  // it in place, Send runs it. The old card docked over the conversation is
  // only the fallback for a thread with nothing to attach to.
  const _executeAction = (a) => (a.type === 'mcp_tool_call')
    ? window.stripAPI.executeMcpToolCall(a.mcpServerId, a.toolName, a.arguments || {})
    : window.stripAPI.executeAction(a.provider, a.type, (({ type: _t, provider: _p, ...rest }) => rest)(a));
  window.stripAPI.onActionPending(({ action }) => {
    if (!attachConfirmRow(action, _executeAction)) showActionCard(action);
  });
  // QuickMind Assistant (ADR 0025): a run shows as its own card under the
  // answer (./assistant.js), and ends on its outcome. A run refused before it
  // began (the Assistant off, busy) has no card: the thread gets one line.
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
      // ── THE CONFIRMATION HAD NEVER ONCE RENDERED ─────────────────────────
      // This looked for '.msg-bubble.assistant', a class that exists nowhere in
      // the app — strip bubbles are '.conv-msg-ai'. querySelector returned null,
      // the `if` swallowed it, and every successful action since has completed
      // in total silence: the calendar event really was created, and the user
      // was given no way to know short of opening Google Calendar.
      // NOT ':last-of-type'. That pseudo-class matches by TAG among siblings,
      // not by class, so '.conv-msg-ai:last-of-type' meant "an element with
      // this class that also happens to be the last <div> of its parent" — it
      // matched an assistant bubble from the TOP of the thread, and the
      // confirmation appeared hundreds of pixels above the message it belonged
      // to. Take the last match in document order instead.
      const bubbles = convThread.querySelectorAll('.conv-msg-ai');
      const lastBubble = bubbles.length ? bubbles[bubbles.length - 1] : null;
      const note = document.createElement('div');
      if (result && result.ok) {
        note.style.cssText = 'font-size:12px;color:#22c55e;margin-top:8px;font-weight:600;';
        note.textContent = '✓ ' + actionDoneLabel(a);
      } else {
        // A failure was only ever a console.error — invisible to the user, who
        // was left believing the thing they approved had happened.
        note.style.cssText = 'font-size:12px;color:#f87171;margin-top:8px;font-weight:600;';
        note.textContent = '✕ ' + ((result && result.error) || 'Couldn’t complete that');
        console.error('[Action] Failed:', result?.error);
      }
      if (lastBubble) lastBubble.appendChild(note);
      else convThread.appendChild(note);
      // The thread is usually scrolled to the bottom already, but the note adds
      // height AFTER that scroll — without this the confirmation can land just
      // below the fold, which reads as no confirmation at all.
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

/* ── Conversation loaded ── */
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

/* ── Attachment consumed by a command (e.g. command mode) — drop the chip ── */
try {
  window.stripAPI.onClearFile?.(() => { try { clearFileBadge(); } catch {} });
} catch {}

/* ── Strip closed (minimize, the hotkey): the chat stays ── */
// "if i minimized it from a conversation i was having, it should continue
// there but all the way down at the end" (2026-11-04, lib/stripChat.js).
// This was 'strip-reset', which emptied the thread, and the reopen could only
// rebuild it from the server's active conversation, which a strip chat never
// sets: the strip came back on an empty chat. Now a close drops only what
// belonged to that opening: the attached file (main drops its copy at the
// same close), the status line and the fade timer. The thread, its context,
// the meeting being read and an unsent draft stay; reopening lands at the end
// (onAnimateIn, showConversationEnd).
try {
  window.stripAPI.onStripClosed?.(() => {
    clearFadeTimer();
    clearStatusLabel();
    if (window._qmClearStatusQueue) window._qmClearStatusQueue();
    try { _clearPasteLatch(); } catch {}
    try { clearFileBadge(); } catch {}
  });
} catch {}

/* ── A new chat main decided on (lib/stripChat.js) ── */
// A spoken command that starts fresh, "Ask QuickMind" on a selection, a data
// wipe. Main has started its new session already, so this clears the strip
// as the + does and tells main nothing.
try {
  window.stripAPI.onNewChat?.(() => {
    // A spoken command starting fresh closes the panels HERE, before its
    // message arrives: the note in front is recorded first (notes-panel.js).
    try { noteOnScreenAtCommand(); } catch { /* the note just stays closed, as before */ }
    try { startNewChat({ fromMain: true }); } catch {}
  });
} catch {}

/* ── Type mode ── */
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

/* ── Settings updated ── */
try {
  window.stripAPI.onSettingsUpdated(settings => {
    applySettings(settings);
  });
} catch {}

/* ── Theme push ── */
try {
  window.stripAPI.onThemeChange(theme => {
    applyStripTheme(theme);
    try { localStorage.setItem('qm_theme', theme); } catch {}
  });
} catch {}

/* ── Opacity mode ── */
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

/* ── Animate in/out ── */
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

          // Detach streaming exchange if one was already created by onUserMessage
          const streamExchange = _streamingBubbleEl ? _streamingBubbleEl.closest('.conv-exchange') : null;
          if (streamExchange) streamExchange.remove();

          // Render all prior completed exchanges — with each reply's photos and
          // web sources, as renderConvThread does. Without them, a strip shown
          // again after a minimize turned every source chip into a bare number.
          const msgs = dbActive.messages;
          for (let i = 0; i < msgs.length; i++) {
            if (msgs[i].role === 'user' && msgs[i + 1]?.role === 'assistant') {
              _appendCompletedExchange(msgs[i].content, msgs[i + 1].content, null, msgs[i + 1].ts, i / 2, msgs[i].image, false, msgs[i], msgs[i + 1].images, msgs[i + 1].sources);
              i++;
            }
          }

          // A QuickMind Assistant run's card goes back under its request.
          try { window._qm_reattachAssistantRun && window._qm_reattachAssistantRun(); } catch { /* no run */ }

          // Re-attach streaming exchange at end and fix scroll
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
    // Every reopen lands at the end of the conversation, the last thing said.
    // The thread was just rebuilt from storage (a minimize resets it), and a
    // rebuilt thread starts at its top: the first question. A streaming answer
    // keeps its own pin and follow (showConversationEnd leaves it alone).
    try { showConversationEnd(); } catch {}

  });
  window.stripAPI.onAnimateOut(() => {
    strip.classList.add('closing');
  });
} catch {}

try {
  // Swap which top-level DOM section is showing, and give the collapsed
  // pill's own element a same-window squash/stretch reaction — the merged-
  // window replacement for the old cross-window 'pill-bubble' IPC round trip
  // (main used to tell a SEPARATE pill window to play this; now it's the same
  // document, so it's just a local class toggle via the window._qm_* bridge
  // floating-btn.js exposes, same pattern as window._qm_setState).
  const _setViewMode = (mode, restRung) => { try { window._qm_setViewMode?.(mode, restRung); } catch {} };

  // Fade path (first-ever reveal, or an explicit noMorph open — see
  // windowManager.js _fadeInStrip): no bounds tween, so no 'strip-morph'
  // messages at all — a dedicated signal drives the same DOM swap.
  try {
    window.stripAPI.onViewMode((data) => {
      // { mode, restRung } now; a bare string stays valid. The restRung is what
      // lets a collapse land — and STAY — on the dictation/command listening
      // pill instead of snapping back to the bar a beat later.
      const mode = typeof data === 'string' ? data : data?.mode;
      const restRung = (data && typeof data === 'object') ? data.restRung : undefined;
      _setViewMode(mode, restRung);
    });
    // Native glass is applied by main only once the surface fills the window;
    // until then the panel paints opaque (see surface-morph.css) so the switch
    // is a cross-fade, not a pop.
    try { window.stripAPI.onGlass?.((on) => _applyGlassFlag(on, 'push')); } catch {}
    // Main's glass engine wants the box frame by frame on every collapsed rung
    // (windowManager _ladderLiveWanted); the surface engine does the reporting.
    try { window.stripAPI.onGlassLadderLive?.((on) => { try { window.QMSurface?.setLadderLive?.(on); } catch { /* engine not up yet */ } }); } catch { /* an older preload */ }

    // ── THE SIZE SLIDER'S GESTURE ────────────────────────────────────────
    //
    // Same trick as the morph's content pin, for the same reason. The strip's
    // type and spacing are fluid — 28 rules read `--qm-vwb`, which defaults to
    // 100vw — so a live rescale re-resolved all of them and re-line-broke the
    // whole conversation on EVERY frame. Pin the box and freeze the basis at
    // the size the drag starts from, then let a compositor transform carry the
    // difference; unpin at the end for one honest relayout.
    try {
      window.stripAPI.onScaleGesture?.((d) => {
        const el = document.getElementById('strip');
        const b = document.body;
        if (!el) return;
        const phase = d && d.phase;

        if (phase === 'begin') {
          // A morph owns these same properties while it runs. Main already
          // refuses to rescale mid-morph; this is the belt to that braces.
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

        // Only ever touch what `begin` set — never a pin the morph is holding.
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
    // Window-morph: main drives the box by tweening the window itself. Pin the
    // panel to its final size first so the growing window reveals it instead
    // of relaying it out every frame, then flip the view so the strip is
    // already painted as the window opens.
    // Content pin, set as INLINE styles on the strip layer (see the note in
    // surface-morph.css for why it lives in JS rather than a rule).
    //
    // SIZE ONLY — deliberately NOT position. surface-morph.css already anchors
    // this layer (`inset:auto; left:50%; bottom:0; transform:translateX(-50%)`),
    // so position is handled and must not be touched here. An earlier attempt
    // added `left:50%; margin-left:-w/2` inline on top of that, which stacked a
    // second horizontal shift on the existing translateX(-50%) and threw the
    // panel a full width to the left mid-morph.
    //
    // What this DOES override is the layer's `width:100vw; height:100vh` — and
    // the viewport is the window, which is mid-animation. Same reason
    // --qm-vwb exists below: anything sized off the viewport re-resolves on
    // every frame of the morph.
    let _morphSafety = null;
    let _snapSafety = null;
    // ── MERCURY: the DOM's half of the composition morph ──────────────────
    //
    // On the native path main no longer tweens the window at all. It sizes the
    // window ONCE to a STAGE big enough for every key frame and animates the
    // backdrop's clip on the DWM compositor thread. This is the same curve,
    // running in Blink, and it must be the SAME NUMBERS: main resolves the key
    // frames (duration, per-segment easing, every box in px) once in
    // lib/surfaceGeometry.js and ships them in the 'begin' payload. Nothing
    // here derives geometry — one source of truth, two animators.
    //
    // WAAPI rather than a generated @keyframes rule: the values depend on the
    // live rung and on the user's saved strip size, so a CSS-text route means
    // building a rule and inserting it into a stylesheet on every open — a full
    // document style recalc at the worst possible moment. element.animate()
    // takes plain objects with per-key-frame offset AND easing (exactly what
    // the neck's ease-in needs), returns a cancellable handle, and exposes
    // startTime so the shape and the fade share one timeline origin.
    //
    // CARRIER: clip-path on .surface, which is held at stage size. Not
    // width/height — the surface's box never changing is what keeps the whole
    // subtree at ZERO layout per frame, the same property the pinned panel
    // exists to protect. clip-path's inset() is also the literal CSS twin of
    // the native RectangleClip, radius included.
    let _mercShape = null;
    let _mercFade = null;
    const _surfaceEl = () => document.getElementById('pill');
    /** The clip the surface is showing RIGHT NOW. Must be read BEFORE any
     *  cancel(): cancelling reverts to the base style, so a replacement built
     *  afterwards would start from the resting shape and an interrupt would
     *  snap instead of continuing. */
    const _liveClip = () => {
      // No longer gated on _mercShape: the clip is a static inline style now, not
      // an animation, so an interrupt has to read it from the element either way.
      if (!document.body.classList.contains('qm-mercury')) return null;
      try {
        const el = _surfaceEl();
        const v = el ? getComputedStyle(el).clipPath : null;
        return v && v !== 'none' ? v : null;
      } catch { return null; }
    };
    /** …and how visible the content is, for the same reason: interrupting an
     *  expand at 90% catches the strip part-way through its fade, and a
     *  replacement that restarts from the payload's 0 or 1 pops. */
    const _liveOpacity = () => {
      if (!_mercFade) return null;
      try {
        const el = document.getElementById('strip');
        const v = el ? Number(getComputedStyle(el).opacity) : NaN;
        return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : null;
      } catch { return null; }
    };
    /** Re-seat a fade at the opacity the content actually has, keeping the ramp
     *  MONOTONIC from there: a re-expand caught mid-fade must not dip back to
     *  zero before rising, and a collapse caught mid-fade must not flash back
     *  to full before going out. */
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
    /** Leave Mercury mode entirely. fill:'forwards' holds the last key frame,
     *  so releasing the pin without releasing the clip would leave the window
     *  carved to that shape for the rest of the session. */
    const _mercRelease = () => {
      _mercStop();
      // The clip is an inline style now rather than a fill:'forwards' animation,
      // so cancelling the animations no longer drops it. Left behind it would
      // carve the window to the panel rect for the rest of the session.
      try { const el = _surfaceEl(); if (el) el.style.removeProperty('clip-path'); } catch {}
      document.body.classList.remove('qm-mercury');
      document.body.style.removeProperty('--qm-lift-x');
      document.body.style.removeProperty('--qm-lift-y');
    };
    /** One key frame's box, expressed the way the native RectangleClip is. */
    const _inset = (f, sw, sh) =>
      `inset(${f.y}px ${sw - f.x - f.w}px ${sh - f.y - f.h}px ${f.x}px round ${f.radius}px)`;
    /** Start both animations on one timeline. Returns false to fall back to the
     *  window-tween mode's classes, which is also what a payload from an older
     *  main process gets. */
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
        // Per-key-frame easing, ALREADY SHIFTED for CSS semantics by
        // surfaceGeometry: composition eases the segment ENDING at a key frame,
        // CSS the one STARTING at it (qm-backdrop README gotcha 15). Never
        // re-shift it here — that is the one mistake that desyncs the glass
        // from the DOM in exactly the stretch where the box is narrowing.
        // `d.easing` is the payload's declared default for a frame that has
        // none, so the curve is never Blink's implementation default either.
        const ease = f.easing || d.easing;
        if (ease) kf.easing = ease;
        return kf;
      });
      // THE INTERRUPT. Main reconstructs where it believes the clip got to
      // (the native module can only write a shape, never read one back), but
      // the DOM knows exactly where ITS clip is — so prefer the measurement.
      if (live) clip[0] = { ...clip[0], offset: 0, clipPath: live };
      // 2D SIGNED lift: how far the panel's anchor point sits from the STAGE's
      // anchor point — zero/zero in every ordinary morph. Legacy scalar payloads
      // (a number) meant "ride ABOVE the stage bottom", i.e. y = -lift.
      const _lift = (d.lift && typeof d.lift === 'object') ? d.lift : { x: 0, y: -(d.lift || 0) };
      document.body.style.setProperty('--qm-lift-x', (_lift.x || 0) + 'px');
      document.body.style.setProperty('--qm-lift-y', (_lift.y || 0) + 'px');
      try {
        // ── THE CLIP IS STATIC. THE GLASS DOES THE SHAPE. ──────────────────
        //
        // This used to animate clip-path through all five key frames, mirroring
        // the glass. It looked right and it is the reason the morph never felt as
        // fluid as the artifact: clip-path is NOT a compositor-animatable
        // property in Chromium (only transform/opacity/filter/backdrop-filter
        // are), so that animation ran on the RENDERER'S MAIN THREAD — the same
        // thread laying out the conversation — while the glass ran on the Core
        // Animation render server. Two halves of one motion with different
        // frame-rate ceilings, and the DOM half drops frames under load.
        //
        // It also turns out to be clipping nothing. The content fade already
        // holds opacity at ZERO through the entire narrow phase:
        //     expand   content is 0 until 80.4%, by which point the box is
        //              415x739 — already panel-sized
        //     collapse content is gone by 19.6%, box still 415x739
        // so through the neck and the climb there is nothing on screen to clip.
        //
        // Where it IS load-bearing is the final stretch, because `.surface` is
        // laid out at STAGE size during the morph — without a clip the content
        // would render ~12px proud of the panel on each side as it fades in. A
        // STATIC clip at the panel rect covers exactly that, and the panel rect
        // is the box in both directions during the only window the content is
        // visible at all.
        //
        // So: no clip animation, opacity only. Opacity IS composited, so the
        // whole morph now runs off the main thread on both engines.
        const _panelFrame = frames[frames.length - 1].w >= frames[0].w ? frames[frames.length - 1] : frames[0];
        surface.style.clipPath = live || _inset(_panelFrame, sw, sh);
        _mercShape = null;
        // ── OPACITY ONLY. THE GLASS IS THE MOTION; THE CONTENT JUST APPEARS ──
        //
        // A previous version also SCALED and translated the content to "ride"
        // the morph. It read as laggy and jittery, and the reason is structural:
        // in the reference the shape and its content are ONE element, but here
        // the glass is a SEPARATE native layer BEHIND a heavy live DOM. Scaling
        // that DOM (a) re-rasterises the whole conversation every frame, and
        // (b) makes the content slide against a glass it can never stay
        // pixel-locked to — two layers on two threads (Blink's compositor and
        // DWM's) disagreeing by a hair, which the eye reads as jitter.
        //
        // Opacity is the ONE property with no spatial relationship to the glass
        // edges, so it cannot desync visually and it never re-rasterises. The
        // shape is carried ENTIRELY by the native clip (smooth, GPU); the
        // content simply fades in once the box is wide enough to sit behind it.
        // Whatever "riding" feel is possible in a two-layer design comes from
        // the CHARACTER (a gentler, wider morph like Swell reveals the content
        // sooner) — never from transforming the content on top of the glass.
        //
        // easing:'linear' at the effect level, deliberately: an effect easing
        // re-maps the whole timeline ON TOP of the per-key-frame curves, so the
        // character's curve would apply twice.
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
      // Freeze the fluid-type basis at the panel's FINAL width. Without this
      // the strip's clamp(...calc(Nvw)...) type and spacing sweep every frame,
      // so the whole conversation is re-shaped and re-line-broken 30-60x while
      // the window grows — the "it shows the text and it expands it" symptom.
      // Pinning the layer's box cannot fix that on its own: vw ignores the
      // containing block and tracks the window.
      // On #strip, not documentElement: every consumer lives inside the strip,
      // so scoping the custom-property invalidation to that subtree instead of
      // the whole document halves the recalc.
      el.style.setProperty('--qm-vwb', w + 'px');
      // Belt-and-braces declarative pin (see surface-morph.css): if this
      // handler ever fails to run, the CSS fallback still holds the layer's
      // box. Deleting the CSS pin in favour of a JS-only one made the whole
      // optimisation contingent on a message arriving and a bundle being
      // rebuilt — cheap insurance against that.
      document.body.style.setProperty('--qm-panel-w', w + 'px');
      document.body.style.setProperty('--qm-panel-h', h + 'px');
    };
    try {
      window.stripAPI.onSurfaceMorph?.((d) => {
        const { phase, mode, w, h } = d || {};
        const b = document.body;
        if (phase === 'begin') {
          // Measured BEFORE anything is cancelled or re-classed — see _liveClip.
          const live = _liveClip();
          const liveOpacity = _liveOpacity();
          // Exactly ONE of the two modes. body.qm-winmorph's
          // `.strip.layer { opacity: 1 !important }` would outrank the WAAPI
          // content fade (an important author declaration beats an animation in
          // the cascade), so the classes must never both be on.
          const mercury = d.engine === 'mercury' && _mercStart(d, live, liveOpacity);
          // The settled-expanded class is a RESTING state, and a new morph is
          // not one. Off first, whichever engine is about to run.
          b.classList.remove('qm-native');
          // ONE ENGINE PER ELEMENT PER MORPH. If Mercury did not take (an old
          // main process, a payload without frames, element.animate missing),
          // the fallback's classes are about to go on — and a `fill: 'forwards'`
          // clip left over from a PREVIOUS Mercury morph would still be carving
          // the surface underneath them, with qm-winmorph's
          // `.strip.layer { opacity: 1 !important }` pinning the content fully
          // visible over it. That is the "half new, half old" frame, and
          // _mercStart's own early returns do not reach its internal _mercStop.
          if (!mercury) _mercRelease();
          b.classList.toggle('qm-mercury', mercury);
          b.classList.toggle('qm-winmorph', !mercury);
          b.classList.add('qm-morphing');
          _pin(w, h);
          // Backstop: if 'end' is ever dropped the pin releases itself rather
          // than stranding the panel at a stale size. Still comfortably longer
          // than either engine (500ms tween / 620ms Mercury).
          clearTimeout(_morphSafety);
          _morphSafety = setTimeout(_unpin, 1200);
          _setViewMode(mode === 'expand' ? 'expanded' : 'collapsed', d.restRung);
        } else if (phase === 'end') {
          // Morph over. Snap the hand-off: the ladder transitions width/height
          // over .5s, so without suppressing it the morph is chased by a second
          // half-second animation (see .qm-nosnap in surface-morph.css).
          clearTimeout(_morphSafety);
          b.classList.add('qm-nosnap');
          // MERCURY IS A MORPH MODE, NOT A RESTING ONE. The window is the stage
          // only while the animation runs; by now main has re-shaped the glass
          // full-bleed and set the window's real bounds, so the clip has to come
          // off or it would keep carving the settled panel to the last key
          // frame.
          const _wasMercury = b.classList.contains('qm-mercury');
          // MORPH MODE OFF BEFORE THE ANIMATIONS ARE CANCELLED, not after.
          // `_mercRelease` cancels both effects, which reverts the elements to
          // their base style in that same tick — and while qm-morphing is still
          // on, `body.qm-mercury.qm-morphing .surface > .strip.layer` is the
          // only thing holding `transition: none` on the layer's opacity.
          // Dropping the class afterwards re-enables the ladder's .22s
          // opacity/background transition in the same tick the animated value
          // disappears, i.e. a CSS transition and a WAAPI animation driving one
          // property one statement apart. Harmless today only because the held
          // value happens to equal the base value.
          b.classList.remove('qm-morphing');
          if (mode === 'collapse') {
            // DON'T unpin here on collapse. Unpinning is a full style recalc +
            // relayout, and at this instant the window is pill-sized — so it
            // would re-typeset the entire conversation at 300px wide, every
            // clamp() collapsing to its minimum, for content that is about to
            // be hidden. The most expensive layout of the whole animation,
            // entirely invisible. The next 'begin' re-pins anyway, and the
            // stale values are harmless while collapsed.
            if (_wasMercury) _mercRelease();
            // Leaving morph mode entirely: the surface hands its size back to
            // the ladder, so NEITHER engine's full-bleed sizing may survive.
            b.classList.remove('qm-winmorph');
            b.classList.remove('qm-native');
          } else {
            // THE SETTLED EXPANDED STATE IS ITS OWN CLASS ON THE NATIVE PATH.
            // It used to hand back to qm-winmorph — the OLD engine's class —
            // purely because that block is what supplies the settled panel's
            // full-bleed sizing (`#collapsedView` stretch, `.pill-wrap` 100%,
            // `.surface` 100%/100% + 24px radius). Re-entering the fallback's
            // class on the composition path is exactly the "half new, half old"
            // state this pass exists to remove, and it is load-bearing: with
            // qm-winmorph on, a Mercury morph that failed to start would light
            // up `body.qm-winmorph.qm-morphing .strip.layer { opacity: 1
            // !important }` over a live forwards-filled clip. qm-native carries
            // the same sizing with no morph rules attached — see
            // surface-morph.css.
            //
            // Added BEFORE the morph class comes off so the surface is never,
            // even for one statement, without its full-bleed sizing.
            if (_wasMercury) b.classList.add('qm-native');
            // On expand the pin already equals the window size, so releasing it
            // is a no-op relayout.
            _unpin();
          }
          // Commit the new geometry inside the no-transition frame, then let
          // transitions back on. Two rAFs: the first runs before the frame is
          // painted, so releasing there could still catch the tail of it.
          void b.offsetWidth;
          const _unsnap = () => b.classList.remove('qm-nosnap');
          clearTimeout(_snapSafety);
          _snapSafety = setTimeout(_unsnap, 200);
          requestAnimationFrame(() => requestAnimationFrame(_unsnap));
        }
      });
    } catch {}
    // Boot reconcile: main is the source of truth for the view mode, and its
    // push may have fired before this listener existed (deferred bundle, slow
    // machine, auto-expand on launch). Ask once so the DOM can never disagree
    // with the window's actual size.
    try {
      window.stripAPI.getViewMode?.().then((mode) => {
        if (mode && mode !== 'collapsed') _setViewMode(mode);
      }).catch(() => {});
    } catch {}
    // Same reconcile for glass — onGlass is in this deferred bundle, so a first
    // expand can turn native glass on before the listener attaches. Without this
    // the opaque pre-glass fill never lifts and the strip stays a flat dark box.
    try {
      window.stripAPI.getGlass?.().then((on) => _applyGlassFlag(!!on, 'pull')).catch(() => {});
    } catch {}
  } catch {}
} catch {}
