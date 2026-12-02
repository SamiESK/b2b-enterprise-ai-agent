
import { createAssistantRun, buddySvg } from './assistant-run.js';
import { createAssistantVoice } from './assistant-voice.js';

function _call(fn, ...args) {
  if (typeof fn !== 'function') return undefined;
  try { return fn(...args); } catch { return undefined; }
}

function _hints(ev) {
  const out = [];
  for (const c of (ev && Array.isArray(ev.choices) ? ev.choices : [])) {
    for (const w of String((c && c.text) || '').split(' · ')) if (w.trim()) out.push(w.trim());
  }
  return out;
}

export function createAssistantSurface({ api = {}, mount, reattach, onResize, onState, voice: voiceIn } = {}) {
  let run = null;
  let shown = false;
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
      if (!run.el.isConnected) _call(reattach, run.el);
      return run;
    }
    run = createAssistantRun({ label: 'Getting ready…', onStop: () => _call(api.stop), onResize });
    shown = !!_call(mount, run.el);
    return run;
  }

  function quiet() {
    try { voice.stopListening(); } catch { }
    try { voice.stopSpeaking(); } catch { }
  }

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
    get card() { return run ? run.el : null; },
    get waiting() { return !!(run && run.waiting); },
    get shown() { return shown; },
    takeShown() { const s = shown; shown = false; return s; },
  };
}

export { buddySvg };
