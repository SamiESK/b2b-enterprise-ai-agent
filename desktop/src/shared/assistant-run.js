/* ══ QUICKMIND ASSISTANT IN THE RUN CARD ══ (ADR 0025 · ADR 0018)

   An Assistant run, shown where the conversation already is: the run card
   under the answer that proposed it, in the strip and in the main window's
   chat. Buddy and the step it is on take the head line, with Stop; its
   questions and confirmations are rows that wait for the user, like an
   email's Send; the outcome is the summary it ends on.

     ┌──────────────────────────────────────────────────┐
     │ (••) Writing to Sam Lee · mobile         6s  (■) │  Buddy · step · Stop
     │ [◉] Text to Sam Lee · mobile       [Edit] [Send] │  waits for the user
     │     Running 10 minutes late, save me a seat!     │
     │     Enter sends · Esc stops                      │
     └──────────────────────────────────────────────────┘

   The overlay over the screen keeps only the hand: where it is acting. */

import { createRunCard } from './run-card.js';
import { actionCard, escHtml } from './action-cards.js';

// ── Buddy (the same pebble and eyes as the hand's label) ────────────────────
const PEBBLE = 'M32 8 C50 8 56 14 56 32 C56 50 50 56 32 56 C14 56 8 50 8 32 C8 14 14 8 32 8 Z';
export const BUDDY_EYES = {
  work: '<rect x="20" y="22" width="9" height="17" rx="4.5" fill="#fff"/><rect x="35" y="22" width="9" height="17" rx="4.5" fill="#fff"/>',
  think: '<rect x="24" y="19" width="8" height="13" rx="4" fill="#fff"/><rect x="38" y="19" width="8" height="13" rx="4" fill="#fff"/>',
  ask: '<rect x="19" y="20" width="11" height="21" rx="5.5" fill="#fff"/><rect x="34" y="20" width="11" height="21" rx="5.5" fill="#fff"/>',
  listen: '<rect x="20" y="21" width="9" height="19" rx="4.5" fill="#fff"/><rect x="35" y="21" width="9" height="19" rx="4.5" fill="#fff"/>',
  happy: '<path d="M19 35 Q24.5 24 30 35" fill="none" stroke="#fff" stroke-width="5.5" stroke-linecap="round"/><path d="M34 35 Q39.5 24 45 35" fill="none" stroke="#fff" stroke-width="5.5" stroke-linecap="round"/>',
  stopped: '<rect x="20" y="29" width="10" height="5" rx="2.5" fill="#fff"/><rect x="34" y="29" width="10" height="5" rx="2.5" fill="#fff"/>',
};
/** Buddy at `size` px with `face`'s eyes. */
export function buddySvg(face = 'work', size = 16) {
  const eyes = BUDDY_EYES[face] || BUDDY_EYES.work;
  return `<svg class="qmbuddy qmbuddy--${escHtml(face)}" width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><path d="${PEBBLE}" fill="#3B82F6"/>${eyes}</svg>`;
}

const ICONS = {
  message: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.4 8.4 0 0 1-12.2 7.5L3 21l2-5.4A8.5 8.5 0 1 1 21 11.5Z"/></svg>',
  doc: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><path d="M8 13h8M8 17h5"/></svg>',
  click: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m4 4 7.07 17 2.51-7.39L21 11.07Z"/></svg>',
  mic: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5"/></svg>',
  send: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
};

/** What a confirmation is about, from its button: Send, Replace, or a click. */
function _confirmKind(c) {
  if (Array.isArray(c.diff) && c.diff.length) return 'doc';
  if (/^send$/i.test(c.confirmLabel || '')) return 'message';
  return 'click';
}

/** Call a caller's handler; its error never breaks the card. */
function _call(fn, ...args) {
  if (typeof fn !== 'function') return;
  try { fn(...args); } catch { /* the caller's problem, not the card's */ }
}

function _btn(label, variant, html = '') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'qmac-btn' + (variant ? ' qmac-' + variant : '');
  b.innerHTML = html || escHtml(label);
  if (html) b.setAttribute('aria-label', label);
  return b;
}

/** A card whose first line is a row, with room under it (.qmac-col). */
function _colCard(kind, icon, title, sub) {
  const card = actionCard({ kind, icon, title, sub: sub ? [sub] : [] });
  card.classList.add('qmac-col', 'qmrun-confirm', 'qmast-row');
  const crow = document.createElement('div');
  crow.className = 'qmac-crow';
  while (card.firstChild) crow.appendChild(card.firstChild);
  card.appendChild(crow);
  const more = document.createElement('div');
  more.className = 'qmast-more';
  card.appendChild(more);
  return { card, crow, cact: crow.querySelector('.qmac-cact'), more };
}

/** A document_edit's changes, each as what was there (−) and what it becomes (+). */
function _diffHtml(diff) {
  const rows = (Array.isArray(diff) ? diff : []).filter((l) => l && l.op !== ' ' && String(l.text || '').trim());
  if (!rows.length) return '';
  return '<div class="qmac-diff">' + rows.map((l) => {
    const t = l.op === '+' ? 'add' : l.op === '-' ? 'rem' : 'more';
    const sg = l.op === '+' ? '+' : l.op === '-' ? '−' : '…';
    return `<div class="qmac-dl qmac-${t}"><span class="qmac-sg">${sg}</span><span>${escHtml(l.text)}</span></div>`;
  }).join('') + '</div>';
}

/**
 * What a run changed and what it could not, under its outcome: a count line
 * that opens a list. 2026-10-12: a run that made 18 of 26 changes ended on
 * "done" alone, and the user could not tell which were missing. The list
 * opens by itself when something was not made.
 * `details` is `{ made: [{ from, to }], missed: [{ text, why }] }`.
 */
function _summaryEl(details, resized) {
  const made = details && Array.isArray(details.made) ? details.made : [];
  const missed = details && Array.isArray(details.missed) ? details.missed : [];
  if (!made.length && !missed.length) return null;
  const box = document.createElement('div');
  box.className = 'qmast-sum';
  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'qmast-sum-head';
  head.innerHTML = `<span class="qmast-sum-ok">✓ ${made.length} made</span>`
    + (missed.length ? `<span class="qmast-sum-no">✕ ${missed.length} not made</span>` : '')
    + '<span class="qmast-sum-chev"></span>';
  const list = document.createElement('div');
  list.className = 'qmast-sum-list';
  const row = (cls, a, b) => `<div class="qmast-sum-row qmast-sum-${cls}"><span class="qmast-sum-a">${escHtml(a)}</span>${b ? `<span class="qmast-sum-b">${escHtml(b)}</span>` : ''}</div>`;
  list.innerHTML =
    (missed.length ? `<div class="qmast-sum-group">Not made</div>${missed.map((m) => row('no', m.text, m.why)).join('')}` : '')
    + (made.length ? `<div class="qmast-sum-group">Made</div>${made.map((m) => row('ok', m.to, m.from && m.from !== m.to ? `was: ${m.from}` : '')).join('')}` : '');
  const set = (open) => {
    list.hidden = !open;
    head.setAttribute('aria-expanded', String(open));
    head.querySelector('.qmast-sum-chev').textContent = open ? 'Hide' : 'Show';
  };
  set(missed.length > 0);
  head.addEventListener('click', (e) => { e.stopPropagation(); set(list.hidden); _call(resized); });
  box.appendChild(head);
  box.appendChild(list);
  return box;
}

/**
 * A run of QuickMind Assistant as a run card. Returns a controller; the
 * element is `ctl.el`. Answers go back through each prompt's `reply`.
 * @param {object} o
 * @param {string} [o.label]     the first head line
 * @param {Function} [o.onStop]  Stop was pressed
 * @param {Function} [o.onResize]
 */
export function createAssistantRun({ label = 'Getting ready…', onStop = null, onResize = null } = {}) {
  const run = createRunCard({ label, onResize });
  const el = run.el;
  el.classList.add('qmrun--assistant');
  const st = el.querySelector('.qmrun-st');
  st.innerHTML = buddySvg('work', 18);
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'qmrun-stop';
  stop.title = 'Stop (Esc)';
  stop.setAttribute('aria-label', 'Stop');
  stop.innerHTML = '<i></i>';
  stop.addEventListener('click', (e) => { e.stopPropagation(); _call(onStop); });
  el.querySelector('.qmrun-head').appendChild(stop);

  const prompts = new Map();   // id → { card, primary, settle }
  const resized = () => _call(onResize);

  function status({ label: text, face = 'work' } = {}) {
    if (run.finished) return;
    if (text) run.head(text);
    st.innerHTML = buddySvg(face, 18);
    el.dataset.face = face;
  }

  /**
   * A question: choices as buttons, a field for any other answer, and a mic.
   * `reply` gets what the controller reads: `{ choiceId, via }` or
   * `{ text, via }`. Hooks: `q.onMic()` (the mic was pressed), `q.onActivity()`
   * (the user is typing, so the question's wait starts over).
   */
  function ask(q = {}, reply) {
    const id = 'a' + q.id;
    const { card, more } = _colCard('task', buddySvg('ask', 18), String(q.question || ''), 'QuickMind needs you');
    card.classList.add('qmast-ask');
    const tile = card.querySelector('.qmac-tile');
    tile.classList.add('qmast-buddytile');
    let answered = false;
    const answer = (value, shown) => {
      if (answered) return false;
      answered = true;
      settle('done', shown);
      _call(reply, value);
      return true;
    };
    if (Array.isArray(q.choices) && q.choices.length) {
      const row = document.createElement('div');
      row.className = 'qmast-choices';
      for (const c of q.choices) {
        const b = _btn(String(c.text), 'gh');
        b.addEventListener('click', (e) => { e.stopPropagation(); answer({ choiceId: String(c.id), via: 'tap' }, String(c.text)); });
        row.appendChild(b);
      }
      more.appendChild(row);
    }
    let input = null;
    let mic = null;
    const hint = document.createElement('div');
    hint.className = 'qmast-hint';
    hint.hidden = true;
    if (q.allowText !== false) {
      const field = document.createElement('div');
      field.className = 'qmast-field';
      field.innerHTML = `<input class="qmast-input" type="text" placeholder="Type or say your answer" aria-label="Your answer">`;
      mic = _btn('Answer by voice', 'gh', ICONS.mic);
      mic.classList.add('qmast-mic');
      const go = _btn('Send answer', 'pri', ICONS.send);
      go.classList.add('qmast-go');
      field.appendChild(mic);
      field.appendChild(go);
      input = field.querySelector('input');
      const sendText = () => { const t = input.value.trim(); if (t) answer({ text: t, via: 'text' }, t); };
      go.addEventListener('click', (e) => { e.stopPropagation(); sendText(); });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); sendText(); } });
      let lastActivity = 0;
      input.addEventListener('input', () => {
        const now = Date.now();
        if (now - lastActivity > 1000) { lastActivity = now; _call(q.onActivity); }
      });
      mic.addEventListener('click', (e) => { e.stopPropagation(); _call(q.onMic); });
      more.appendChild(field);
    }
    more.appendChild(hint);
    /** The spoken answer's state: 'listening' (with a level), 'heard', 'missed' or 'idle'. */
    function voice(state, { text = '', level = 0 } = {}) {
      if (answered) return;
      if (mic) {
        mic.classList.toggle('on', state === 'listening');
        mic.style.setProperty('--lvl', String(Math.min(1, Math.max(0, level * 9))));
      }
      const words = {
        listening: 'Listening, just say it',
        heard: text ? `“${text}”` : 'Got it…',
        missed: 'Didn’t catch that. Tap the mic, a choice, or type.',
      };
      hint.textContent = words[state] || '';
      hint.hidden = !hint.textContent;
    }
    function settle(how, shown) {
      prompts.delete(id);
      card.classList.add('qmrun-settled');
      more.remove();
      const sub = card.querySelector('.qmac-csub');
      if (sub) sub.textContent = how === 'done' ? (shown ? `You said: ${shown}` : 'Answered') : 'No answer';
      run.settle(id, how === 'done' ? 'done' : 'fail');
      resized();
    }
    prompts.set(id, { card, primary: null, focus: () => input && input.focus(), settle, answer, voice });
    run.attach(id, card, 'wait');
    status({ label: 'Your turn', face: 'ask' });
    return id;
  }

  /** Answer an open question from outside the card (a spoken answer). */
  function answerPrompt(promptId, value, shown) {
    const p = prompts.get(promptId);
    return !!(p && p.answer && p.answer(value, shown));
  }

  /** Show a question's spoken-answer state (see ask's `voice`). */
  function voiceState(promptId, state, opts) {
    const p = prompts.get(promptId);
    if (p && p.voice) p.voice(state, opts);
  }

  /** A confirmation: the exact message, change or click, and its button. */
  function confirm(c = {}, reply) {
    const id = 'c' + c.id;
    const kind = _confirmKind(c);
    // A document change says what changed where the email row says "Waiting".
    const sub0 = kind === 'doc' && c.preview ? String(c.preview) : 'Waiting for you';
    const { card, cact, more } = _colCard(kind === 'message' ? 'mail' : kind === 'doc' ? 'file' : 'rule', ICONS[kind], String(c.title || ''), sub0);
    card.classList.add('qmast-confirm', 'qmast-' + kind);
    let text = String(c.preview || '');
    let editing = false;
    const body = document.createElement('div');
    body.className = 'qmast-body';
    const shown = document.createElement('div');
    const draw = () => {
      const diff = kind === 'doc' ? _diffHtml(c.diff) : '';
      shown.innerHTML =
        (editing
          ? `<textarea class="action-edit-area qmast-edit" aria-label="Message">${escHtml(text)}</textarea>`
          : (text && kind !== 'doc' ? `<div class="qmac-quote">${escHtml(text).replace(/\n/g, '<br>')}</div>` : '')) +
        (diff ? `<div class="qmast-diff">${diff}</div>` : '') +
        (c.warning ? `<div class="aef-warn">${escHtml(c.warning)}</div>` : '');
    };
    draw();
    body.appendChild(shown);
    // Under the message: changing it, or not doing it; and the keys.
    const foot = document.createElement('div');
    foot.className = 'qmast-foot';
    const dact = document.createElement('div');
    dact.className = 'qmrun-dact';
    const keys = document.createElement('span');
    keys.className = 'qmast-keys';
    keys.textContent = `Enter to ${String(c.confirmLabel || 'OK').toLowerCase()} · Esc stops`;
    foot.appendChild(dact);
    foot.appendChild(keys);
    body.appendChild(foot);
    more.appendChild(body);

    let done = false;
    const finish = (value, how) => {
      if (done) return;
      done = true;
      settle(how);
      _call(reply, value);
    };
    if (c.editable) {
      const edit = _btn('Edit', 'gh');
      edit.addEventListener('click', (e) => {
        e.stopPropagation();
        if (editing) { text = shown.querySelector('textarea')?.value ?? text; }
        editing = !editing;
        edit.textContent = editing ? 'Done editing' : 'Edit';
        draw();
        if (editing) shown.querySelector('textarea')?.focus();
        resized();
      });
      dact.appendChild(edit);
    }
    const cancel = _btn(kind === 'message' ? 'Don’t send' : 'Cancel', 'gh');
    cancel.addEventListener('click', (e) => { e.stopPropagation(); finish({ yes: false }, 'cancel'); });
    dact.appendChild(cancel);
    const yes = _btn(String(c.confirmLabel || 'OK'), 'pri');
    const primary = () => {
      if (editing) text = shown.querySelector('textarea')?.value ?? text;
      // What the controller reads: the edited message travels as `body`.
      finish(c.editable ? { yes: true, body: text } : { yes: true }, 'yes');
    };
    yes.addEventListener('click', (e) => { e.stopPropagation(); primary(); });
    cact.appendChild(yes);

    function settle(how) {
      prompts.delete(id);
      card.classList.add('qmrun-settled');
      cact.replaceChildren();
      foot.remove();
      if (editing) { editing = false; draw(); }
      const sub = card.querySelector('.qmac-csub');
      if (sub) sub.textContent = how === 'yes' ? 'Going ahead' : how === 'cancel' ? 'Cancelled' : 'Not done';
      run.settle(id, how === 'yes' ? 'done' : 'cancel');
      resized();
    }
    prompts.set(id, { card, primary, focus: () => yes.focus(), settle });
    run.attach(id, card, 'wait');
    status({ label: 'Waiting for your OK', face: 'ask' });
    return id;
  }

  /** The run stopped or timed out: every open prompt closes, unanswered. */
  function cancelPrompts() {
    for (const [, p] of [...prompts]) p.settle('none');
  }

  /** The prompt Enter answers: the newest confirmation, if one waits. */
  function primary() {
    const open = [...prompts.values()].filter((p) => p.primary);
    const p = open[open.length - 1];
    if (!p) return false;
    p.primary();
    return true;
  }

  /** How it ended: `{ status, message }` (done | cancelled | stopped | failed). */
  function finish(res = {}) {
    if (run.finished) return;
    cancelPrompts();
    run.finish();
    stop.remove();
    const ok = res.status === 'done';
    const face = ok ? 'happy' : res.status === 'stopped' || res.status === 'cancelled' ? 'stopped' : 'ask';
    st.innerHTML = buddySvg(face, 18);
    const txt = el.querySelector('.qmrun-txt');
    if (txt && res.message) txt.textContent = String(res.message);
    el.dataset.mode = ok ? 'done' : 'ended';
    el.dataset.status = String(res.status || '');
    el.classList.add('qmast-over');   // the outcome is read in full: its line may wrap
    const sum = _summaryEl(res.details, resized);
    if (sum) el.appendChild(sum);
    resized();
  }

  return {
    el, status, ask, confirm, cancelPrompts, primary, finish, answerPrompt, voiceState,
    get finished() { return run.finished; },
    focusPrompt: () => { const p = [...prompts.values()].pop(); if (p) p.focus(); return !!p; },
    get waiting() { return prompts.size > 0; },
    /** Is a confirmation (not a question) waiting? Enter answers that one. */
    get confirming() { return [...prompts.values()].some((p) => !!p.primary); },
  };
}
