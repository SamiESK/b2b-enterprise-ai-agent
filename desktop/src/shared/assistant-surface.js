/* ══ QUICKMIND ASSISTANT IN A CONVERSATION WINDOW ══ (ADR 0025)

   The strip and the main window's chat each make one of these. Main sends a
   run's events to the window its command came from (ipc/assistant.js); this
   turns them into the run card under the answer (assistant-run.js), says the
   question out loud and hears the answer (assistant-voice.js), answers Enter
   on a confirmation, and tells the window how the run is going (the strip's
   pill follows it). Only that window can answer: main checks who sent it.

   Events: begin · status {label, face} · ask {id, question, choices,
   allowText, speak, listen} · confirm {id, title, preview, confirmLabel,
   editable, warning, diff} · cancel-prompts · finish {status, message}. */

import { createAssistantRun, buddySvg } from './assistant-run.js';
import { createAssistantVoice } from './assistant-voice.js';

function _call(fn, ...args) {
  if (typeof fn !== 'function') return undefined;
  try { return fn(...args); } catch { return undefined; }
}

/** What a spoken answer is likely to say: the choices' names and labels. */
function _hints(ev) {
  const out = [];
  for (const c of (ev && Array.isArray(ev.choices) ? ev.choices : [])) {
    for (const w of String((c && c.text) || '').split(' · ')) if (w.trim()) out.push(w.trim());
  }
  return out;
}

/**
 * @param {object} o
 * @param {object} o.api  { answer(id,payload), confirm(id,payload), activity(), stop(),
 *                          speak(text), transcribe(audio,mime,hints) }: the window's bridge
 * @param {(el:HTMLElement)=>boolean} o.mount  put the run card in the conversation
 * @param {(el:HTMLElement)=>boolean} [o.reattach]  put a card the window took down back under its request
 * @param {Function} [o.onResize]
 * @param {(s:object)=>void} [o.onState]  { live, waiting, turn, label, face, done, status, message }
 * @param {object} [o.voice]  a stand-in for assistant-voice.js (tests)
 */
export function createAssistantSurface({ api = {}, mount, reattach, onResize, onState, voice: voiceIn } = {}) {
  let run = null;       // the card of the run in progress (or the last one)
  let shown = false;    // that run got a card, so its outcome is on it
  let label = '';
  let face = 'work';
  const voice = voiceIn || createAssistantVoice({
    speakApi: (t) => _call(api.speak, t),
    transcribeApi: (a, m, h) => _call(api.transcribe, a, m, h),
  });

  function tell(extra = {}) {
    _call(onState, {
      live: !!(run && !run.finished),
      waiting: !!(run && run.waiting),
      turn: false,
      label, face,
      ...extra,
    });
  }

  function ensure() {
    if (run && !run.finished) {
      // The window rebuilt its conversation (the strip folding away resets
      // it): the card goes back under its request before it changes.
      if (!run.el.isConnected) _call(reattach, run.el);
      return run;
    }
    run = createAssistantRun({ label: 'Getting ready…', onStop: () => _call(api.stop), onResize });
    shown = !!_call(mount, run.el);
    return run;
  }

  function quiet() {
    try { voice.stopListening(); } catch { /* not listening */ }
    try { voice.stopSpeaking(); } catch { /* not speaking */ }
  }

  /** One spoken answer to question `pid` of card `r`. */
  async function listen(r, pid, ev) {
    if (run !== r || !r.waiting) return;
    r.voiceState(pid, 'listening');
    const blob = await voice.listenOnce((rms) => r.voiceState(pid, 'listening', { level: rms }));
    if (run !== r) return;
    if (!blob) { r.voiceState(pid, 'missed'); return; }
    r.voiceState(pid, 'heard');
    const text = await voice.transcribe(blob, _hints(ev));
    if (run !== r) return;
    if (!text) { r.voiceState(pid, 'missed'); return; }
    r.voiceState(pid, 'heard', { text });
    r.answerPrompt(pid, { text, via: 'voice' }, text);
  }

  async function speakThenListen(r, pid, ev) {
    if (ev.speak) await voice.speak(String(ev.question || ''));
    if (ev.listen) listen(r, pid, ev);
  }

  function event(ev) {
    if (!ev || typeof ev.type !== 'string') return;
    switch (ev.type) {
      case 'begin': {
        ensure();
        label = 'Getting ready…';
        face = 'think';
        tell();
        break;
      }
      case 'status': {
        const r = ensure();
        if (ev.label) label = String(ev.label);
        face = ev.face || 'work';
        r.status({ label: ev.label, face });
        tell();
        break;
      }
      case 'ask': {
        const r = ensure();
        let pid = null;
        pid = r.ask({
          ...ev,
          onMic: () => listen(r, pid, ev),
          onActivity: () => _call(api.activity),
        }, (payload) => {
          quiet();
          _call(api.answer, ev.id, payload);
          label = 'Thanks, going on…';
          face = 'work';
          tell();
        });
        label = 'Your turn';
        face = 'ask';
        tell({ turn: true });
        r.focusPrompt();
        speakThenListen(r, pid, ev);
        break;
      }
      case 'confirm': {
        const r = ensure();
        r.confirm(ev, (payload) => {
          _call(api.confirm, ev.id, payload);
          label = payload && payload.yes ? 'Going ahead…' : 'Cancelling…';
          face = 'work';
          tell();
        });
        label = 'Waiting for your OK';
        face = 'ask';
        tell({ turn: true });
        r.focusPrompt();
        break;
      }
      case 'cancel-prompts': {
        quiet();
        if (run) run.cancelPrompts();
        tell();
        break;
      }
      case 'finish': {
        quiet();
        const r = ensure();
        r.finish(ev);
        const st = String(ev.status || '');
        face = st === 'done' ? 'happy' : st === 'stopped' || st === 'cancelled' ? 'stopped' : 'ask';
        label = String(ev.message || '');
        tell({ live: false, waiting: false, done: true, status: st, message: label });
        break;
      }
      default:
        break;
    }
  }

  /** Enter answers a waiting confirmation, unless the user is typing in a field. */
  function keydown(e) {
    if (!run || !run.confirming || !e || e.key !== 'Enter' || e.shiftKey || e.isComposing) return false;
    const t = e.target;
    if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.tagName === 'BUTTON' || t.isContentEditable)) return false;
    e.preventDefault();
    e.stopPropagation();
    return run.primary();
  }

  return {
    event, keydown,
    get live() { return !!(run && !run.finished); },
    /** The card of the run in progress, or of the last one. */
    get card() { return run ? run.el : null; },
    get waiting() { return !!(run && run.waiting); },
    /** The last run had a card here, so its outcome is already on screen. */
    get shown() { return shown; },
    /** The same, asked once per outcome: a run that never got a card (refused
     *  before it began) still gets its one-line note. */
    takeShown() { const s = shown; shown = false; return s; },
  };
}

export { buddySvg };
