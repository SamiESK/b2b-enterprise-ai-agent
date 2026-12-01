/* ══ RUN CARD ══ (ADR 0018)

   One card per request that does real work — looks things up, or makes
   things (a reminder, a note, a file, an email). It replaces the step trail
   (step-trail.js), the thinking line and the separate reminder / file / email
   cards that used to pile into the strip one after another.

     ┌───────────────────────────────────────────────┐
     │ ◌ Making the PDF…                          4s │  one line: what it is doing
     │ ✓ Read "Clips Engine Automation" · 49 min      │  lookups (fold away when done)
     │ ✓ Talk to Ayub · today 5:00 PM        [Undo]   │  one row per thing it made,
     │ ◌ Making the PDF ▁▁▁▁▁▁▁                       │  with its own buttons
     │ ○ Email to Ayub                                │  announced early, ticked live
     └───────────────────────────────────────────────┘

   Rules (the reasons are in docs/adr/0018-run-card.md):
   · one loader: the head line is the only "working" indicator; no model names
   · each thing appears ONCE: a row is a placeholder until the real card for
     it (reminder / note / file / email) is attached in the same slot
   · grow, never jump: a new row grows in from zero height; nothing already on
     screen is replaced or re-laid out
   · when it finishes, the lookups fold into the head line; rows with
     something to do stay open

   Rows carry the existing qmac-* cards (action-cards.js), restyled as flat
   rows inside `.qmrun`, so every button keeps the wiring it already has.
   Both desktop renderers use this module; mobile mirrors it
   (mobile/src/lib/runCard.ts) from the same step events. */

import { actionCard, busyCard, escHtml } from './action-cards.js';

const STATES = new Set(['queued', 'run', 'done', 'fail', 'wait']);
const MODEL_LABEL_RE = /^Using\s/i;   // "Using Gemini Flash…" — plumbing, never shown

/** The write-step id for each kind of thing a request can make (server ai.js _WS_ID). */
export const ACTION_ID = { reminder: 'w1', note: 'w2', file: 'w3', email: 'w4', event: 'w4' };
const KIND_OF_ID = { w1: 'rem', w2: 'note', w3: 'file', w4: 'mail' };

/** Is this a status label worth showing on the head line? */
export function isShowableLabel(label) {
  const s = String(label || '').trim();
  return !!s && !MODEL_LABEL_RE.test(s);
}

/**
 * The head line once the work is over: what got done, and what still waits.
 * @param {{state:string}[]} actions  one per thing it made
 * @param {number} reads             how many lookups it did
 * @returns {{text:string, mode:'done'|'needs'}}
 */
export function summarize(actions = [], reads = 0) {
  const n = (st) => actions.filter((a) => a && a.state === st).length;
  const done = n('done'), wait = n('wait'), fail = n('fail');
  const parts = [];
  if (done) parts.push(`${done} done`);
  if (wait) parts.push(`${wait} waiting for you`);
  if (fail) parts.push(`${fail} couldn’t be done`);
  if (!parts.length) parts.push(reads ? `Looked at ${reads} thing${reads === 1 ? '' : 's'}` : 'Done');
  return { text: parts.join(' · '), mode: wait ? 'needs' : 'done' };
}

const ICONS = {
  rem: '<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="5.5" stroke="currentColor" stroke-width="1.3"/><path d="M7 4.2V7L8.7 8.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  note: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  file: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  mail: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="3.5" width="12" height="9" rx="1.6"/><path d="m2.6 4.4 5.4 4.2 5.4-4.2" stroke-linejoin="round"/></svg>',
};
export const RUN_ICONS = ICONS;

function _placeholder(kind, state, title, sub) {
  const icon = ICONS[kind] || ICONS.file;
  if (state === 'run') {
    const c = busyCard({ kind, icon, title, sub: sub ? [sub] : [], bar: kind === 'file' });
    return c;
  }
  const c = actionCard({
    kind: state === 'fail' ? 'gone' : kind,
    badge: state === 'done' ? 'done' : null,
    icon, title, sub: sub ? [sub] : [],
  });
  if (state === 'queued') c.classList.add('qmrun-queued');
  if (state === 'fail') c.classList.add('qmrun-failed');
  return c;
}

/**
 * Build a run card. Returns a controller; the element is `ctl.el`.
 * @param {object} [o]
 * @param {string} [o.label]  first head line (the status line it takes over from)
 * @param {Function} [o.onResize]  called after anything changes height
 */
export function createRunCard({ label = 'Getting ready…', onResize = null } = {}) {
  const el = document.createElement('div');
  el.className = 'qmrun';
  el.dataset.mode = 'live';
  el.dataset.open = 'false';
  el.innerHTML =
    '<div class="qmrun-head"><span class="qmrun-st"><span class="qmac-spin"></span></span>' +
    '<span class="qmrun-txt qms-sh"></span><span class="qmrun-time"></span>' +
    '<button type="button" class="qmrun-chev" aria-label="Show what it looked at" aria-expanded="false" hidden>▸</button></div>' +
    '<div class="qmrun-reads qmrun-grow in"><div><div class="qmrun-readsin"></div></div></div>' +
    '<div class="qmrun-acts"></div>';
  const txt = el.querySelector('.qmrun-txt');
  const time = el.querySelector('.qmrun-time');
  const readsIn = el.querySelector('.qmrun-readsin');
  const acts = el.querySelector('.qmrun-acts');
  const chev = el.querySelector('.qmrun-chev');
  const reads = new Map();     // id → {state,label,result,node}
  const actions = new Map();   // id → {state, slot, card, real}
  const t0 = Date.now();
  let finished = false;
  const resized = () => { try { onResize && onResize(); } catch {} };
  const tick = setInterval(() => {
    if (finished || !el.isConnected) { if (!el.isConnected && Date.now() - t0 > 2000) clearInterval(tick); return; }
    time.textContent = Math.floor((Date.now() - t0) / 1000) + 's';
  }, 500);

  function head(text) {
    if (finished || !isShowableLabel(text)) return;
    const t = String(text).trim();
    if (txt.textContent === t) return;
    if (!txt.textContent) { txt.textContent = t; return; }   // first line: no fade
    txt.classList.add('qmrun-out');
    setTimeout(() => { if (!finished) txt.textContent = t; txt.classList.remove('qmrun-out'); }, 110);
  }
  head(label);

  // A slot grows in from zero height, then holds whatever card is in it.
  function _slot(parent) {
    const slot = document.createElement('div');
    slot.className = 'qmrun-grow';
    slot.innerHTML = '<div></div>';
    parent.appendChild(slot);
    requestAnimationFrame(() => requestAnimationFrame(() => { slot.classList.add('in'); setTimeout(resized, 260); }));
    return slot;
  }
  function _put(slot, node) {
    const inner = slot.firstElementChild;
    inner.replaceChildren(node);
    resized();
  }
  function _layout() {
    el.classList.toggle('qmrun--solo', reads.size === 0 && actions.size <= 1);
    chev.hidden = !(finished && reads.size);
  }

  /** A lookup step ({id,state,label,result}). */
  function read(s) {
    if (!s || !s.id) return;
    const state = STATES.has(s.state) ? s.state : 'run';
    let r = reads.get(s.id);
    if (!r) { r = { slot: _slot(readsIn) }; reads.set(s.id, r); }
    Object.assign(r, { state, label: String(s.label || ''), result: s.result ? String(s.result) : '' });
    const mod = state === 'fail' ? ' qmst-res--warn' : '';
    const res = (state === 'done' || state === 'fail') && r.result ? `<span class="qmst-res${mod}">${escHtml(r.result)}</span>` : '';
    const row = document.createElement('div');
    row.className = `qmst-step qmst-step--${state === 'queued' ? 'queued' : state}`;
    row.innerHTML = `<span class="qmst-ic"><i></i></span><span class="qmst-lbl" title="${escHtml(r.label)}">${escHtml(r.label)}</span>${res}`;
    _put(r.slot, row);
    if (state === 'run') head(r.label + '…');
    _layout();
  }

  /**
   * A thing it makes: announce (queued), progress (run), or settle without its
   * real card yet (done / fail / wait). Never downgrades a slot that already
   * holds the real card.
   */
  function action(id, { state = 'queued', kind, title = '', sub = '' } = {}) {
    if (!id) return;
    let a = actions.get(id);
    if (!a) { a = { slot: _slot(acts) }; actions.set(id, a); }
    const st = STATES.has(state) ? state : 'run';
    if (a.real) { if (st === 'fail' || st === 'wait' || st === 'done') a.state = a.state === 'wait' && st === 'done' ? 'wait' : st; return; }
    a.state = st;
    a.kind = kind || a.kind || KIND_OF_ID[id] || 'file';
    a.title = title || a.title || '';
    a.sub = sub || '';
    _put(a.slot, _placeholder(a.kind, st, a.title, a.sub));
    if (st === 'run' && a.title) head(a.title + '…');
    _layout();
  }

  /** Put the real card for `id` into its slot (creating the slot if needed). */
  function attach(id, card, state = 'done') {
    if (!id || !card) return;
    let a = actions.get(id);
    if (!a) { a = { slot: _slot(acts) }; actions.set(id, a); }
    a.real = card; a.state = state;
    card.classList.add('qmrun-row');
    _put(a.slot, card);
    _layout();
    if (finished) _summary();
  }

  /** The state of one row changed after the fact (email sent, reminder undone). */
  function settle(id, state) {
    const a = actions.get(id);
    if (!a) return;
    a.state = state;
    if (finished) _summary();
  }

  function _summary() {
    const s = summarize([...actions.values()], reads.size);
    txt.textContent = s.text;
    el.dataset.mode = s.mode;
    const st = el.querySelector('.qmrun-st');
    st.innerHTML = s.mode === 'needs' ? '<span class="qmrun-dot qmrun-dot--wait"></span>' : '<span class="qmrun-dot qmrun-dot--ok">✓</span>';
  }

  /** The request is over: fold the lookups, say what happened. */
  function finish() {
    if (finished) return;
    // A placeholder that never got its card (the model dropped the block, the
    // server never confirmed) must not spin forever.
    for (const [, a] of actions) {
      if (!a.real && (a.state === 'queued' || a.state === 'run')) {
        a.state = 'fail';
        _put(a.slot, _placeholder(a.kind, 'fail', a.title || 'Couldn’t finish this', 'Not done'));
      }
    }
    finished = true;
    clearInterval(tick);
    txt.classList.remove('qms-sh');
    el.querySelector('.qmrun-reads').classList.remove('in');
    _summary();
    _layout();
    setTimeout(resized, 280);
  }

  chev.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = el.dataset.open !== 'true';
    el.dataset.open = String(open);
    chev.setAttribute('aria-expanded', String(open));
    el.querySelector('.qmrun-reads').classList.toggle('in', open);
    setTimeout(resized, 280);
  });

  return {
    el, head, read, action, attach, settle, finish,
    get finished() { return finished; },
    has: (id) => actions.has(id),
    hasReal: (id) => !!(actions.get(id) && actions.get(id).real),
    get empty() { return !reads.size && !actions.size; },
    /** Rows waiting on the user, for the docked bar. */
    waiting: () => [...actions.entries()].filter(([, a]) => a.state === 'wait').map(([id, a]) => ({ id, node: a.slot })),
  };
}

/**
 * The email (or calendar / Drive / tool) confirmation as a run-card row:
 * one line with Review and Send; Review opens the message in place, Edit
 * turns it into fields. Handlers stay with the caller.
 * @param {object} action   the server's pending action
 * @param {object} h
 * @param {(a:object)=>Promise<{ok:boolean,error?:string}>} h.execute
 * @param {Function} [h.onChange]  height changed
 * @param {Function} [h.onSettle]  (state:'done'|'fail'|'cancel')
 */
export function buildConfirmRow(action, { execute, onChange, onSettle } = {}) {
  const a = { ...action };
  // A reply in an email's own thread (Microsoft 365, ADR 0043): Outlook sends
  // it to whoever the thread says, so only the message can be edited.
  const isReply = a.type === 'reply_email';
  const isMail = a.type === 'send_email' || isReply;
  const mailTitle = () => (isReply ? 'Reply to ' : 'Email to ') + _firstName(a.to);
  const fileName = a.filename || (a.spec && a.spec.filename) || 'Your file';
  const META = {
    send_email: ['mail', mailTitle(), 'Email sent'],
    reply_email: ['mail', mailTitle(), 'Reply sent'],
    create_calendar_event: ['rem', a.title || 'New calendar event', 'Added to your calendar'],
    update_calendar_event: ['rem', a.title || 'Calendar event', 'Event updated'],
    delete_calendar_event: ['gone', a.title || 'Calendar event', 'Event deleted'],
    save_to_drive: ['file', fileName, 'Saved to Drive'],
    save_to_onedrive: ['file', fileName, 'Saved to OneDrive'],
    mcp_tool_call: ['rule', a.toolName || 'Tool', 'Tool ran'],
  };
  const [kind, title0, doneLabel] = META[a.type] || ['file', 'Confirm this action', 'Done'];
  const card = actionCard({ kind: kind === 'gone' ? 'rem' : kind, icon: ICONS[kind] || ICONS.mail, title: title0, sub: [_waitSub(a)] });
  card.classList.add('qmac-col', 'qmrun-confirm');
  // qmac-col wants its first row wrapped: move tile/body/actions into .qmac-crow.
  const crow = document.createElement('div');
  crow.className = 'qmac-crow';
  while (card.firstChild) crow.appendChild(card.firstChild);
  card.appendChild(crow);
  const cact = crow.querySelector('.qmac-cact');
  const more = document.createElement('div');
  more.className = 'qmrun-grow qmrun-more';
  more.innerHTML = '<div><div class="qmac-cdet"></div></div>';
  card.appendChild(more);
  const det = more.querySelector('.qmac-cdet');

  const btn = (label, variant) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'qmac-btn' + (variant ? ' qmac-' + variant : ''); b.textContent = label; return b; };
  const review = btn('Review', 'gh');
  const send = btn(isMail ? 'Send' : 'Confirm', 'pri');
  if (isMail || a.type === 'create_calendar_event') cact.appendChild(review);
  cact.appendChild(send);
  let editing = false;

  function drawDetail() {
    if (editing && isReply) {
      det.innerHTML =
        `<div class="qmac-fld"><span class="qmac-flab">To</span><span class="qmac-fval">${escHtml(a.to || 'the sender')}</span></div>` +
        `<textarea class="action-edit-area" data-f="body" placeholder="Message">${escHtml(a.body || '')}</textarea>` +
        '<div class="qmrun-dact"><button type="button" class="qmac-btn qmac-gh" data-do="done">Done editing</button></div>';
      return;
    }
    if (editing) {
      det.innerHTML =
        `<input class="action-edit-inp" data-f="to" type="email" placeholder="To" value="${escHtml(a.to || '')}">` +
        `<input class="action-edit-inp" data-f="cc" type="email" placeholder="CC (optional)" value="${escHtml(a.cc || '')}">` +
        `<input class="action-edit-inp" data-f="subject" type="text" placeholder="Subject" value="${escHtml(a.subject || '')}">` +
        `<textarea class="action-edit-area" data-f="body" placeholder="Message">${escHtml(a.body || '')}</textarea>` +
        '<div class="qmrun-dact"><button type="button" class="qmac-btn qmac-gh" data-do="done">Done editing</button></div>';
      return;
    }
    const fld = (k, v) => v ? `<div class="qmac-fld"><span class="qmac-flab">${k}</span><span class="qmac-fval">${escHtml(v)}</span></div>` : '';
    if (isMail) {
      det.innerHTML = fld('To', a.to) + fld('CC', a.cc) + fld('Subject', a.subject) +
        (a.body ? `<div class="qmac-quote">${escHtml(a.body).replace(/\n/g, '<br>')}</div>` : '') +
        (a.attachment ? `<span class="qmrun-att">📄 ${escHtml(a.attachment)}</span>` : '') +
        (a.warning ? `<div class="aef-warn">${escHtml(a.warning)}</div>` : '') +
        '<div class="qmrun-dact"><button type="button" class="qmac-btn qmac-gh" data-do="edit">Edit</button><button type="button" class="qmac-btn qmac-gh" data-do="cancel">Don’t send</button></div>';
    } else {
      det.innerHTML = fld('What', title0) + fld('When', a.start || '') +
        '<div class="qmrun-dact"><button type="button" class="qmac-btn qmac-gh" data-do="cancel">Cancel</button></div>';
    }
  }
  const setOpen = (open) => {
    more.classList.toggle('in', open);
    review.textContent = open ? 'Hide' : 'Review';
    setTimeout(() => { try { onChange && onChange(open ? card : null); } catch {} }, 270);
  };
  review.addEventListener('click', (e) => { e.stopPropagation(); if (!det.innerHTML) drawDetail(); setOpen(!more.classList.contains('in')); });
  det.addEventListener('click', (e) => {
    const b = e.target.closest('[data-do]'); if (!b) return;
    e.stopPropagation();
    if (b.dataset.do === 'edit') { editing = true; drawDetail(); onChange && onChange(card); }
    if (b.dataset.do === 'done') { _readEdits(); editing = false; drawDetail(); _retitle(); onChange && onChange(card); }
    if (b.dataset.do === 'cancel') _settle('cancel');
  });
  function _readEdits() {
    det.querySelectorAll('[data-f]').forEach((i) => { const v = i.value; a[i.dataset.f] = i.dataset.f === 'body' ? v : (v.trim() || undefined); });
  }
  function _retitle() {
    if (!isMail) return;
    card.querySelector('.qmac-ctitle').textContent = mailTitle();
  }
  send.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (editing) { _readEdits(); editing = false; }
    send.disabled = true; review.disabled = true;
    send.textContent = isMail ? 'Sending…' : 'Working…';
    setOpen(false);
    let r = null;
    try { r = await execute({ ...a }); } catch (err) { r = { ok: false, error: err && err.message }; }
    if (r && r.ok) _settle('done'); else { send.disabled = false; review.disabled = false; send.textContent = 'Try again'; _setSub(['✕ ' + ((r && r.error) || 'Couldn’t complete that')]); try { onSettle && onSettle('fail'); } catch {} }
  });
  function _setSub(parts) {
    const s = card.querySelector('.qmac-csub'); if (s) s.innerHTML = parts.map(escHtml).join('<span class="qmac-d"></span>');
  }
  function _settle(how) {
    card.classList.add('qmrun-settled');
    cact.replaceChildren();
    more.classList.remove('in');
    const tile = card.querySelector('.qmac-tile');
    if (how === 'done') {
      tile.classList.add('qmac-done');
      card.querySelector('.qmac-ctitle').textContent = isMail ? (isReply ? 'Replied to ' : 'Sent to ') + _firstName(a.to) : doneLabel;
      _setSub(isMail ? [a.to || '', a.attachment ? 'PDF attached' : ''].filter(Boolean) : [doneLabel]);
    } else {
      card.classList.add('qmac-gone');
      _setSub([isMail ? 'Not sent' : 'Cancelled']);
    }
    setTimeout(() => { try { onChange && onChange(null); } catch {} }, 270);
    try { onSettle && onSettle(how); } catch {}
  }
  card.openReview = () => { if (!det.innerHTML) drawDetail(); setOpen(true); };
  return card;
}

function _firstName(to) {
  const s = String(to || '').split(',')[0].trim();
  if (!s) return 'them';
  // "Dana Lee <dana@acme.com>": the name, not "Dana Lee <dana".
  const named = s.match(/^"?([^"<]*?)"?\s*<[^>]*>$/);
  if (named && named[1].trim()) return named[1].trim();
  const addr = (s.match(/<([^>]*)>/) || [])[1] || s;
  const local = addr.split('@')[0];
  return addr.includes('@') ? local.charAt(0).toUpperCase() + local.slice(1) : s;
}
function _waitSub(a) {
  if (a.type === 'send_email') return ['Waiting for you', a.attachment ? 'file attached' : a.to].filter(Boolean).join(' · ');
  if (a.type === 'reply_email') return ['Waiting for you', 'in the thread'].join(' · ');
  if (a.type === 'create_calendar_event' && (a.online === true || String(a.online).toLowerCase() === 'true')) return 'Waiting for you · Teams meeting';
  return 'Waiting for you';
}
