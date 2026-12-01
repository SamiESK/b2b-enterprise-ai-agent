'use strict';

/**
 * assistant/runner.js — one Assistant run, start to finish (ADR 0025):
 *
 *   messages_send   text someone
 *   app_type        new text into an app
 *   document_edit   changes to the document in front, each made where it is,
 *                   after a card that shows them
 *   computer_task   looking and clicking, one look at a time
 *
 * Pure orchestration. Everything it touches is injected:
 *
 *   ui      the overlay: the hand, Buddy, the question bubble, the confirm card
 *           (main-process implementation: assistant/controller.js)
 *   mac     the hands: constant AppleScripts and JXA through osascript
 *           (assistant/macHands.js) and the main process's clipboard, screen
 *           and accessibility (assistant/desktopHands.js)
 *   agent   `{ step(body) }`: one look of the looking and clicking, answered
 *           by the server (POST /api/agent/step)
 *   signal  `{ aborted, reason }`, set by Esc, Stop on the overlay, or the
 *           run's time limit (reason 'limit')
 *   sleep   pacing, so the user can see the hand move before it acts
 *
 * so the whole flow is unit-tested with fakes (assistant-runner.test.js).
 *
 * Every path ends in exactly one `ui.finish(...)` and returns
 * `{ status, message, permission? }`, status being one of
 * done | cancelled | stopped | failed.
 */

const policy = require('./policy');
const recipients = require('./recipients');
const scripts = require('./scripts');
const { QUIET_MS } = require('./userActivity');
const blocks = require('./blocks');

/** Where Messages' compose field sits in its window, near enough to ring it. */
function composeAreaOf(win) {
  if (!win) return null;
  const left = win.x + Math.round(win.w * 0.34);
  return { x: left, y: win.y + win.h - 52, w: Math.max(120, win.x + win.w - 16 - left), h: 40 };
}

async function runMessagesSend(payload, deps) {
  const { ui, mac, signal } = deps;
  const sleep = deps.sleep || (() => Promise.resolve());
  const stopped = () => finish('stopped', signal.reason === 'limit'
    ? 'Stopped: that was taking too long. Nothing was sent.'
    : 'Stopped. Nothing was sent.');
  function finish(status, message, extra) {
    ui.finish({ status, message, ...(extra || {}) });
    return { status, message, ...(extra || {}) };
  }
  // A question or confirmation that came back without an answer: the run was
  // stopped, or nobody answered in time (nothing is guessed; ADR 0025).
  const unanswered = (answer) => {
    if (!answer || answer.stopped || signal.aborted) return stopped();
    if (answer.timedOut) return finish('cancelled', 'No answer, so nothing was sent.');
    return null;
  };

  const checked = policy.validatePayload('messages_send', payload);
  if (!checked.ok) {
    ui.begin();
    return finish('failed', checked.error);
  }
  let { to, body } = checked.value;
  // The server flags a recipient the user never named (a prompt injection on
  // screen can pick one); the confirm card shows it above the message.
  const warning = payload && typeof payload.warning === 'string' ? payload.warning.trim().slice(0, 200) : '';

  ui.begin();
  ui.status({ label: `Finding ${to}`, face: 'think' });

  // ── 1. WHO ────────────────────────────────────────────────────────────────
  let resolved;
  if (recipients.isHandle(to)) {
    resolved = recipients.resolveRecipient(to, []);
  } else {
    let raw = '';
    try {
      raw = await mac.lookupContacts(to);
    } catch (e) {
      if (signal.aborted) return stopped();
      if (scripts.isNotAuthorized(e)) {
        return finish('failed', 'QuickMind needs your OK to look up contacts. Allow it in System Settings › Privacy & Security › Automation.', { permission: 'contacts' });
      }
      raw = '';   // any other lookup failure: treat as no match and ask
    }
    if (signal.aborted) return stopped();
    resolved = recipients.resolveRecipient(to, recipients.parseContactRows(raw));
  }

  let choice = resolved.choice || null;
  if (resolved.status === 'many') {
    const choices = resolved.choices;
    let answer = await ui.ask({
      question: `${choices.length} contacts match “${to}”. Which one gets it?`,
      choices: choices.map((c, i) => ({ id: String(i), text: c.text })),
      allowText: true,
    });
    let out = unanswered(answer);
    if (out) return out;
    if (answer.choiceId != null && choices[Number(answer.choiceId)]) {
      choice = choices[Number(answer.choiceId)];
    } else {
      choice = recipients.matchAnswer(answer.text, choices);
    }
    if (!choice) {
      // One more try, with the choices only: an answer that names none of
      // them is not a guess this run is allowed to make.
      answer = await ui.ask({
        question: `Sorry, which one? Tap it or say its label.`,
        choices: choices.map((c, i) => ({ id: String(i), text: c.text })),
        allowText: true,
      });
      out = unanswered(answer);
      if (out) return out;
      choice = answer.choiceId != null ? choices[Number(answer.choiceId)] : recipients.matchAnswer(answer.text, choices);
      if (!choice) return finish('cancelled', `Not sent: I couldn't tell which ${to}.`);
    }
  } else if (resolved.status === 'none') {
    const answer = await ui.ask({
      question: `I can't find “${to}” in your contacts. What's their number or email?`,
      choices: [],
      allowText: true,
    });
    const out = unanswered(answer);
    if (out) return out;
    const text = String(answer.text || '').trim();
    if (!recipients.isHandle(text)) return finish('cancelled', 'Not sent: that is not a phone number or an email.');
    choice = { name: to, label: '', handle: recipients.normalizeHandle(text), text: `${to} · ${text}` };
  }
  if (signal.aborted) return stopped();

  // ── 2. WHERE: Messages, in front, the hand on its compose field ───────────
  ui.status({ label: 'Opening Messages', face: 'work' });
  try {
    await mac.activateMessages();
  } catch (e) {
    if (signal.aborted) return stopped();
    if (scripts.isNotAuthorized(e)) {
      return finish('failed', 'QuickMind needs your OK to use Messages. Allow it in System Settings › Privacy & Security › Automation.', { permission: 'messages' });
    }
  }
  if (signal.aborted) return stopped();
  let win = null;
  try { win = await mac.messagesWindow(); } catch { win = null; }
  if (signal.aborted) return stopped();
  ui.point(composeAreaOf(win), { label: `Writing to ${choice.text}` });
  await sleep(700);
  if (signal.aborted) return stopped();

  // ── 3. CHECK WITH THE USER: a send is never automatic (policy) ────────────
  if (policy.needsConfirm('messages_send')) {
    const answer = await ui.confirm({
      title: `Send this to ${choice.text}?`,
      preview: body,
      confirmLabel: 'Send',
      editable: true,
      warning,
    });
    const out = unanswered(answer);
    if (out) return out;
    if (!answer.yes) return finish('cancelled', 'Not sent.');
    if (typeof answer.body === 'string' && answer.body !== body) {
      const edited = policy.validatePayload('messages_send', { to, body: answer.body });
      if (!edited.ok) return finish('cancelled', `Not sent: ${edited.error}`);
      body = edited.value.body;
    }
  }

  // ── 4. SEND ───────────────────────────────────────────────────────────────
  ui.press();
  ui.status({ label: 'Sending', face: 'work' });
  try {
    await mac.sendMessage(choice.handle, body);
  } catch (e) {
    if (scripts.isNotAuthorized(e)) {
      return finish('failed', 'QuickMind needs your OK to use Messages. Allow it in System Settings › Privacy & Security › Automation.', { permission: 'messages' });
    }
    return finish('failed', `Messages couldn't send it to ${choice.text}.`);
  }
  return finish('done', `Sent to ${choice.text}`);
}

// ── Shared by the runs below ────────────────────────────────────────────────

/**
 * finish / stopped / unanswered for one run. `nothing` says what did not
 * happen when it stops ("Nothing was typed.").
 */
function _ends(ui, signal, nothing) {
  function finish(status, message, extra) {
    ui.finish({ status, message, ...(extra || {}) });
    return { status, message, ...(extra || {}) };
  }
  const and = (m) => (nothing ? `${m} ${nothing}` : m);
  const stopped = () => finish('stopped', signal.reason === 'limit'
    ? and('Stopped: that was taking too long.')
    : signal.reason === 'moved'
      ? and('You moved the mouse, so QuickMind stopped.')
      : and('Stopped.'));
  const unanswered = (answer) => {
    if (!answer || answer.stopped || signal.aborted) return stopped();
    if (answer.timedOut) return finish('cancelled', and('No answer, so QuickMind stopped.'));
    return null;
  };
  return { finish, stopped, unanswered };
}

const _errText = (e) => String((e && (e.stderr || e.message)) || e || '');

/**
 * `promise`, or null the moment the run is stopped — so Esc, Stop and the time
 * limit end a run that is waiting on the server, not when the request gives up.
 */
function _orStop(promise, signal) {
  if (signal.aborted) return Promise.resolve(null);
  return Promise.race([
    promise,
    new Promise((resolve) => { if (Array.isArray(signal.subs)) signal.subs.push(() => resolve(null)); }),
  ]);
}

/** The finish for a hand that failed, by why it failed. */
function _handFailure(e, finish, app) {
  if (e && e.permission === 'accessibility') {
    return finish('failed', 'QuickMind needs Accessibility to use the mouse and keyboard. Allow it in System Settings › Privacy & Security › Accessibility.', { permission: 'accessibility' });
  }
  if (scripts.isNotAuthorized(e)) {
    return finish('failed', `QuickMind needs your OK to use ${app || 'that app'}. Allow it in System Settings › Privacy & Security › Automation.`, { permission: 'automation' });
  }
  if (/Unable to find application|can.t find an application|-10814\b|can.t get application/i.test(_errText(e))) {
    return finish('failed', `QuickMind couldn't find an app called “${app}” on this Mac.`);
  }
  return null;
}

/** A window, as the rect the hand rings: its content, below the title bar. */
function _contentOf(win) {
  if (!win || !(win.w > 0) || !(win.h > 0)) return null;
  return { x: win.x + 8, y: win.y + 36, w: Math.max(40, win.w - 16), h: Math.max(40, win.h - 44) };
}

async function _windowOf(mac, app) {
  let win = null;
  try { win = app ? await mac.appWindow(app) : null; } catch { win = null; }
  if (!win) { try { win = mac.focusedWindow(); } catch { win = null; } }
  return win || null;
}

const _short = (s, n = 48) => { const t = String(s || '').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** A small rect at the middle of `rect`: where the hand points to say "here". */
function _middleOf(rect) {
  if (!rect) return null;
  return { x: rect.x + rect.w / 2 - 20, y: rect.y + rect.h / 2 - 20, w: 40, h: 40 };
}

// ── The user is using the Mac: wait, then carry on ─────────────────────────
// 2026-10-12: the user scrolled the document while Buddy worked, and the run
// stopped: "You moved the mouse, so QuickMind stopped." Using the computer is
// not a stop (Esc and Stop are). The run waits until the user has been still
// for a moment (userActivity.js QUIET_MS), says it is waiting, and carries on.
// Only input after `since` counts: the click that said yes is not a reason.
// Without the input listener, a pointer that moved from where Buddy left it is
// the sign, as it always was.
const MAX_PAUSE_MS = 5 * 60 * 1000;

function _userBusy(deps, since, left) {
  const ua = deps.userActivity;
  if (ua && typeof ua.busySince === 'function') return ua.busySince(since, QUIET_MS);
  const mac = deps.mac;
  if (!left || !mac || typeof mac.cursor !== 'function') return false;
  const c = mac.cursor();
  return !!(c && Math.hypot(c.x - left.x, c.y - left.y) > 6);
}

/** Wait while the user is busy. True when it waited (so the screen may have changed). */
async function _waitForUser(deps, since, left) {
  if (!_userBusy(deps, since, left)) return false;
  const { ui, mac, signal } = deps;
  const sleep = deps.sleep || (() => Promise.resolve());
  const log = deps.log || (() => {});
  const ua = deps.userActivity;
  ui.status({ label: 'Paused while you use your Mac', face: 'think' });
  log('[assistant] paused: the user is using the Mac');
  let still = 0;
  let at = mac && typeof mac.cursor === 'function' ? mac.cursor() : null;
  for (let waited = 0; !signal.aborted && waited < MAX_PAUSE_MS; waited += 250) {
    await sleep(250);
    if (ua && typeof ua.quietFor === 'function') {
      if (ua.quietFor() >= QUIET_MS) break;
      continue;
    }
    const c = mac.cursor();
    if (c && at && Math.hypot(c.x - at.x, c.y - at.y) <= 2) {
      still += 250;
      if (still >= QUIET_MS) break;
    } else { still = 0; at = c; }
  }
  if (!signal.aborted) log('[assistant] carrying on');
  return true;
}

/** Plain text as a Notes body: one <div> a line, escaped. */
function noteHtml(text) {
  const esc = (l) => l.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return String(text || '').split(/\r?\n/).map((l) => (l.trim() ? `<div>${esc(l)}</div>` : '<div><br></div>')).join('');
}

// ── app_type: new text into an app ──────────────────────────────────────────

async function runAppType(payload, deps) {
  const { ui, mac, signal } = deps;
  const sleep = deps.sleep || (() => Promise.resolve());
  const { finish, stopped } = _ends(ui, signal, 'Nothing was typed.');
  const checked = policy.validatePayload('app_type', payload);
  ui.begin();
  if (!checked.ok) return finish('failed', checked.error);
  const { app, text, newDocument } = checked.value;

  let target = app;
  if (!target) { try { target = await mac.frontApp(); } catch { target = ''; } }
  if (signal.aborted) return stopped();
  if (!target) return finish('failed', "QuickMind couldn't tell which app to type into. Name the app, or click into it and ask again.");
  if (policy.isNeverTouch({ name: target })) return finish('failed', `QuickMind Assistant doesn't type into ${target}.`);

  ui.status({ label: app ? `Opening ${target}` : `Typing into ${target}`, face: 'work' });
  try {
    // TextEdit and Notes make their own new document, exactly and with no
    // clipboard: both are scriptable.
    if (newDocument && /^textedit$/i.test(target)) {
      await mac.newTextEditDocument(text);
      if (signal.aborted) return stopped();
      ui.point(_contentOf(await _windowOf(mac, 'TextEdit')), { label: 'Typed into TextEdit' });
      ui.press();
      return finish('done', 'Typed it into a new TextEdit document.');
    }
    if (newDocument && /^notes$/i.test(target)) {
      await mac.newNote(noteHtml(text));
      if (signal.aborted) return stopped();
      ui.point(_contentOf(await _windowOf(mac, 'Notes')), { label: 'Made a new note' });
      ui.press();
      return finish('done', 'Made a new note with it.');
    }
    await mac.openApp(target);
    await sleep(600);
    if (signal.aborted) return stopped();
    if (newDocument) {
      await mac.key('cmd+n');
      await sleep(800);
      if (signal.aborted) return stopped();
    }
    ui.point(_contentOf(await _windowOf(mac, target)), { label: `Typing into ${target}` });
    await sleep(350);
    if (signal.aborted) return stopped();
    // Never type blind: the keyboard must be in something that takes text.
    if (mac.focusIsEditable() === false) {
      return finish('failed', `There's nowhere to type in ${target} right now. Click where the text should go, then ask again.`);
    }
    ui.press();
    await mac.typeText(text);
    return finish('done', `Typed it into ${target}.`);
  } catch (e) {
    if (signal.aborted) return stopped();
    return _handFailure(e, finish, target) || finish('failed', `QuickMind couldn't type into ${target}.`);
  }
}

// ── document_edit: changes made where they are, after a card that shows each ─

async function runDocumentEdit(payload, deps) {
  const { ui, mac, signal } = deps;
  const sleep = deps.sleep || (() => Promise.resolve());
  const quietEscape = deps.quietEscape || ((fn) => fn());
  const log = deps.log || (() => {});
  const { finish, stopped, unanswered } = _ends(ui, signal, 'The document was not changed.');
  const checked = policy.validatePayload('document_edit', payload);
  ui.begin();
  if (!checked.ok) return finish('failed', checked.error);
  const { app, edits, summary } = checked.value;

  let target = app;
  if (!target) { try { target = await mac.frontApp(); } catch { target = ''; } }
  if (signal.aborted) return stopped();
  if (target && policy.isNeverTouch({ name: target })) return finish('failed', `QuickMind Assistant doesn't edit anything in ${target}.`);
  if (!mac.inputAllowed()) {
    return finish('failed', 'QuickMind needs Accessibility to edit the document. Allow it in System Settings › Privacy & Security › Accessibility.', { permission: 'accessibility' });
  }

  ui.status({ label: 'Reading the document', face: 'think' });
  // Always in front, named or not: after a command typed into the strip, the
  // strip has the keyboard, and the app's Find must open in the document.
  try {
    if (target) { await mac.openApp(target); await sleep(500); }
  } catch (e) {
    if (signal.aborted) return stopped();
    return _handFailure(e, finish, target) || finish('failed', `QuickMind couldn't bring ${target} to the front.`);
  }
  if (signal.aborted) return stopped();
  let doc = null;
  try { doc = await mac.readDocument(); } catch { doc = null; }
  if (signal.aborted) return stopped();
  if (!doc || !doc.text || !doc.text.trim()) {
    return finish('failed', "QuickMind couldn't read the document in front, so it changed nothing.");
  }
  // Each change must still be in the document, and only once: the document
  // may have changed since the request, and a change made at the wrong one of
  // two matches is a change nobody asked for.
  const matched = policy.matchEdits(edits, doc.text);
  const { missing } = matched;
  // In a spreadsheet, added lines would be pasted down over the cells below.
  const cells = policy.isSpreadsheet(target, doc.title);
  const spill = cells ? matched.ready.filter(policy.addsLines) : [];
  const ready = matched.ready.filter((e) => !spill.includes(e));
  if (!ready.length) {
    return finish('failed', spill.length
      ? "Those changes add lines, which the spreadsheet would paste over the cells below, so it was not touched."
      : "QuickMind couldn't find the text it was going to change, so the document was not touched.");
  }
  const name = _short(doc.title || target || 'the document');
  const n = ready.length;

  ui.point(_contentOf(await _windowOf(mac, target)), { label: `Editing ${name}` });
  await sleep(400);
  if (signal.aborted) return stopped();
  const answer = await ui.confirm({
    title: `Make ${n === 1 ? 'this change' : `these ${n} changes`} to “${name}”?`,
    preview: summary,
    diff: editsDiff(ready),
    confirmLabel: n === 1 ? 'Make change' : 'Make changes',
    editable: false,
    warning: [
      missing.length && `${missing.length === 1 ? 'One more change' : `${missing.length} more changes`} could not be found in the document and will be left out.`,
      spill.length && `${spill.length === 1 ? 'One more change adds lines' : `${spill.length} more changes add lines`}, which the spreadsheet would paste over the cells below, so ${spill.length === 1 ? 'it is' : 'they are'} left out.`,
    ].filter(Boolean).join(' '),
  });
  const out = unanswered(answer);
  if (out) return out;
  if (!answer.yes) return finish('cancelled', 'The document was not changed.');

  // The card had the keyboard a moment ago; the document's app gets it back.
  try { if (target) await mac.openApp(target); } catch { /* the first Find checks */ }
  await sleep(400);
  if (signal.aborted) return stopped();
  const since = Date.now();   // input from here on is the user's, and pauses the run
  const where = _contentOf(await _windowOf(mac, target));

  // Back in front if something else took it (the user, another app): a Find
  // opened anywhere else would search the wrong window.
  const refocus = async () => {
    if (!target) return;
    let front = '';
    try { front = await mac.frontApp(); } catch { front = ''; }
    if (front && front === target) return;
    try { await mac.openApp(target); } catch { /* the Find checks below */ }
    await sleep(400);
  };

  // One change at a time, each where it is: nothing else in the document is
  // selected, deleted or typed over.
  // Whether each kind of leading mark (☐, *, 3.) is typed text in this
  // document or drawn by its lists, once a change has shown which: that
  // spelling is tried first for the rest.
  const marks = new Map();
  const attempt = async (edit) => {
    const insert = policy.isInsert(edit);
    const at = insert ? edit.after : edit.find;   // what Find looks for
    const bare = policy.bareEdit(edit);
    const kind = bare ? policy.leadMarkKind(at) : null;
    const tries = [edit];
    if (bare && policy.countInDocument(doc.text, insert ? bare.after : bare.find) === 1) tries[marks.get(kind) === 'drawn' ? 'unshift' : 'push'](bare);
    const opts = { sleep, quietEscape, signal, log, ui, where };
    let r = 'failed';
    for (const t of tries) {
      r = insert
        ? await insertAfter(mac, t, { ...opts, listItem: policy.afterListItem(doc.text, edit.after) })
        : await replaceInPlace(mac, t, opts);
      if (r === 'done' && bare) marks.set(kind, t === bare ? 'drawn' : 'typed');
      if (r !== 'not_found' || signal.aborted) break;
    }
    return r;
  };
  const made = [];
  const failed = [];   // { edit, r }: Find could not make it
  const one = async (edit, label) => {
    await _waitForUser(deps, since, null);
    await refocus();
    if (signal.aborted) return 'stopped';
    ui.status({ label, face: 'work' });
    let r = 'failed';
    try { r = await attempt(edit); } catch (e) {
      if (signal.aborted) return 'stopped';
      const f = _handFailure(e, finish, target);
      if (f) return f;
      r = 'failed';
    }
    if (r === 'done') { made.push(edit); ui.press(); }
    return r;
  };
  for (let i = 0; i < ready.length; i++) {
    if (signal.aborted) break;
    const r = await one(ready[i], n > 1 ? `Changing ${name} (${i + 1} of ${n})` : `Changing ${name}`);
    if (r && typeof r === 'object') return r;   // a hand failure already finished the run
    if (r !== 'done' && r !== 'stopped') failed.push(ready[i]);
    // No Find to type into: the rest would fail the same way now. They wait
    // for the second pass, after the document is brought back.
    if (r === 'no_find' && !made.length) { failed.push(...ready.slice(i + 1)); break; }
  }
  // One more try for each that Find could not reach (focus lost, a slow app),
  // after the ones that worked.
  const retry = failed.splice(0);
  let recovered = 0;
  for (let i = 0; i < retry.length && !signal.aborted; i++) {
    const r = await one(retry[i], `Trying again (${i + 1} of ${retry.length})`);
    if (r && typeof r === 'object') return r;
    if (r === 'done') recovered++;
    else if (r !== 'stopped') failed.push(retry[i]);
    if (r === 'no_find' && !made.length) { failed.push(...retry.slice(i + 1)); break; }
  }
  // Untried after an early stop count as not made.
  for (const e of ready) if (!made.includes(e) && !failed.includes(e)) failed.push(e);

  const total = n + missing.length + spill.length;
  const where_ = (e) => (policy.isInsert(e) ? e.after : e.find);
  const details = {
    made: made.map((e) => (policy.isInsert(e)
      ? { from: `after “${_short(e.after, 60)}”`, to: _firstLine(blocks.blocksText(e.insert)) }
      : { from: e.find, to: _firstLine(e.replace) })),
    missed: [
      ...failed.map((e) => ({ text: where_(e), why: signal.aborted ? 'not tried: stopped' : 'Find could not reach it' })),
      ...missing.map((e) => ({ text: where_(e), why: _whyMissing(doc.text, e) })),
      ...spill.map((e) => ({ text: where_(e), why: 'adds lines in a spreadsheet' })),
    ],
  };
  const logNote = `made ${made.length} of ${total}${recovered ? `, ${recovered} on a second try` : ''}`;
  if (signal.aborted) {
    return made.length
      ? finish('stopped', `Stopped after ${made.length} of ${n} changes to “${name}”. Cmd+Z undoes them.`, { details, logNote })
      : stopped();
  }
  if (!made.length) {
    return finish('failed', `QuickMind couldn't make the changes in “${name}”, so the document was not touched. Click into the document and ask again.`, { details, logNote });
  }
  const notMade = total - made.length;
  return finish('done', notMade
    ? `Made ${made.length} of ${total} changes to “${name}”. ${notMade === 1 ? "One couldn't be made; it's listed below." : `${notMade} couldn't be made; they're listed below.`}`
    : `Made ${made.length === 1 ? 'the change' : `all ${made.length} changes`} to “${name}”. Cmd+Z undoes ${made.length === 1 ? 'it' : 'them'}.`,
  { details, logNote });
}

const _firstLine = (t) => { const l = String(t || '').split('\n'); return l[0] + (l.length > 1 ? ' …' : ''); };

/** Why a change was left out before it was tried: what the document's text says. */
function _whyMissing(text, e) {
  const at = policy.isInsert(e) ? e.after : e.find;
  const n = policy.countInDocument(text, at);
  if (n > 1) return 'in the document more than once';
  if (n === 1 && policy.isInsert(e)) return 'does not end a line, so the new part has nowhere to go';
  return 'not in the document';
}

/**
 * A document_edit's changes as the confirmation shows them: each "-" what was
 * there, "+" what it becomes. An insert is "…" where it goes, then "+" each
 * line it adds.
 */
function editsDiff(edits) {
  const lines = [];
  for (const e of edits || []) {
    if (policy.isInsert(e)) {
      lines.push({ op: '~', text: `After “${_short(e.after, 80)}”` });
      for (const l of blocks.blocksText(e.insert).split('\n')) lines.push({ op: '+', text: l });
      continue;
    }
    lines.push({ op: '-', text: e.find });
    for (const l of String(e.replace).split('\n')) lines.push({ op: '+', text: l });
  }
  return lines.slice(0, 200);
}

// The app's Find field, by what accessibility says it is.
const FIND_FIELD_ROLE = /^AX(TextField|SearchField|ComboBox)$/;
function _isFindField(r) {
  return !!(r && (FIND_FIELD_ROLE.test(r.role || '') || r.subrole === 'AXSearchField'));
}

const _roleName = (r) => (r ? [r.role, r.subrole].filter(Boolean).join('/') || 'nothing' : 'unknown');

/**
 * Select `text` in the document with the app's own Find, the way a person
 * does it, and touch nothing else:
 *
 *   1. Cmd+F opens the app's own Find (Google Docs', TextEdit's, Pages',
 *      Notes'…). Accessibility must say a find field has the keyboard after
 *      Cmd+F and did not before it, or nothing is typed: the words searched
 *      for never land in the document, and Cmd+A never selects the document.
 *   2. The text goes into that field, Return goes to it, and Esc closes
 *      Find, leaving the match selected in the document.
 *   3. The selection is copied and must be exactly the text; else nothing
 *      more happens.
 *
 * Esc is QuickMind's own here, not the user's stop (`quietEscape`).
 * → 'selected' | 'no_find' (no find field took the keyboard) | 'not_found'
 */
async function _findAndSelect(mac, text, { sleep = () => Promise.resolve(), quietEscape = (fn) => fn(), signal = {}, log = () => {}, ui = null } = {}) {
  // Already in a field (a Find left open)? Close it. If the keyboard is still
  // in something field-like, that is the document itself, and nothing below
  // could tell its Find from it.
  const before = mac.focusedRole();
  if (_isFindField(before)) {
    await quietEscape(() => mac.key('escape'));
    await sleep(300);
    const still = mac.focusedRole();
    if (_isFindField(still)) {
      log(`[assistant] document_edit: the keyboard is in ${_roleName(still)} before Find, so nothing was typed`);
      return 'no_find';
    }
  }
  await mac.key('cmd+f');
  await sleep(450);
  const after = mac.focusedRole();
  if (!_isFindField(after)) {
    // Something opened, or nothing did: put it away and touch nothing.
    log(`[assistant] document_edit: Cmd+F left the keyboard in ${_roleName(after)}, not a find field, so nothing was typed`);
    await quietEscape(() => mac.key('escape'));
    return 'no_find';
  }
  // The hand goes where the work is: the find field, then the change.
  const field = typeof mac.focusedFrame === 'function' ? mac.focusedFrame() : null;
  if (ui && field) ui.point(field, { label: 'Finding the text', fast: true });
  await mac.key('cmd+a');          // the field's last search, never the document (checked above)
  await mac.typeText(text);
  await sleep(500);
  if (signal.aborted) return 'not_found';
  // Return in the document would be a new line: the find field must still have the keyboard.
  if (!_isFindField(mac.focusedRole())) {
    log('[assistant] document_edit: Find lost the keyboard before Return, so Return was not pressed');
    return 'not_found';
  }
  await mac.key('return');
  await sleep(450);
  await quietEscape(() => mac.key('escape'));
  await sleep(400);
  if (signal.aborted) return 'not_found';
  if (_isFindField(mac.focusedRole())) {   // Find is still open: the document has no selection
    log('[assistant] document_edit: Find stayed open after Esc, so nothing was typed');
    return 'not_found';
  }
  const got = await mac.selectedText();
  if (got == null || policy.normText(got) !== policy.normText(text)) {
    // Lengths only: the document's words stay out of the log.
    log(`[assistant] document_edit: the selection is ${got == null ? 'empty' : `${got.length} characters`}, not the ${text.length} it looked for, so nothing was typed`);
    return 'not_found';
  }
  if (signal.aborted) return 'not_found';
  return 'selected';
}

/**
 * Make one change where it is, and nothing else: select it with the app's
 * own Find (_findAndSelect), then paste the replacement over that selection
 * and only it.
 * → 'done' | 'no_find' | 'not_found'
 */
async function replaceInPlace(mac, edit, opts = {}) {
  const r = await _findAndSelect(mac, edit.find, opts);
  if (r !== 'selected') return r;
  const { ui = null, where = null, sleep = () => Promise.resolve() } = opts;
  if (ui && where) ui.point(_middleOf(where), { label: 'Changing it', fast: true });
  await mac.typeText(edit.replace);
  await sleep(350);
  return 'done';
}

/**
 * New blocks after a line, formatted the way the document's editor takes them
 * (assistant/blocks.js): "add a section in the same format".
 *
 *   1. The line's last words are selected with the app's own Find, exactly as
 *      for a change (_findAndSelect); they end the line (policy.matchEdits).
 *   2. Right arrow leaves the caret where they end: the end of the line.
 *   3. Return starts a new paragraph. After a list item that is an empty
 *      item, so a second Return leaves the list (`listItem`).
 *   4. The blocks are pasted as rich text: headings, paragraphs and lists.
 *
 * Nothing is selected when it pastes, so nothing is typed over.
 * → 'done' | 'no_find' | 'not_found'
 */
async function insertAfter(mac, edit, opts = {}) {
  const r = await _findAndSelect(mac, edit.after, opts);
  if (r !== 'selected') return r;
  const { ui = null, where = null, sleep = () => Promise.resolve(), signal = {}, listItem = false } = opts;
  await mac.key('right');
  await sleep(150);
  if (signal.aborted) return 'not_found';   // only the caret moved
  // From here the insert is finished in one go: never an empty line alone.
  await mac.key('return');
  if (listItem) { await sleep(150); await mac.key('return'); }
  await sleep(250);
  if (ui && where) ui.point(_middleOf(where), { label: 'Adding it', fast: true });
  await mac.typeText(blocks.blocksText(edit.insert), { html: blocks.blocksHtml(edit.insert) });
  await sleep(450);
  return 'done';
}

// ── computer_task: looking and clicking ─────────────────────────────────────

// Apps where Return adds a line rather than sending something.
const RETURN_IS_A_NEWLINE = /^(textedit|pages|microsoft word|microsoft excel|microsoft powerpoint|numbers|keynote|notes|bbedit|visual studio code|code|xcode|sublime text)$/i;

/** Keys whose press can send or delete something: they wait for a yes too. */
function riskyKey(keys, app) {
  const k = String(keys || '').toLowerCase();
  if (/(^|\+)(return|enter)$/.test(k)) return !RETURN_IS_A_NEWLINE.test(String(app || '').trim());
  return /cmd\+(?:.*\+)?(delete|backspace|forwarddelete)$/.test(k) || /^cmd\+q$/.test(k);
}

/** What the server said, in words for the user, when a look failed. */
function agentFailure(e) {
  const body = e && e.body && typeof e.body === 'object' ? e.body : null;
  if (body && typeof body.error === 'string' && body.error) return body.error;
  if (e && (e.code === 'ECONNREFUSED' || e.code === 'ENOTFOUND' || e.code === 'ETIMEDOUT' || /network|socket|timed? ?out/i.test(String(e.message)))) {
    return 'QuickMind lost its connection, so it stopped.';
  }
  return "QuickMind couldn't work out the next step, so it stopped.";
}

function _describe(act) {
  if (act.type === 'type') return `typed ${JSON.stringify(_short(act.text, 40))}`;
  if (act.type === 'key') return `pressed ${act.keys}`;
  if (act.type === 'scroll') return `scrolled ${act.dy > 0 ? 'down' : 'up'} ${Math.abs(act.dy)}${act.label ? ` on "${_short(act.label, 40)}"` : ''}`;
  if (act.type === 'wait') return `waited ${act.ms}ms`;
  const verb = { click: 'clicked', double_click: 'double-clicked', right_click: 'right-clicked' }[act.type] || act.type;
  return `${verb} "${_short(act.label || '?', 40)}"`;
}

/** An action as the log shows it: what kind, never the words it typed or clicked. */
function _logAct(act) {
  if (act.type === 'type') return `type (${String(act.text || '').length} characters)`;
  if (act.type === 'key') return `key ${act.keys}`;
  if (act.type === 'scroll') return `scroll ${act.dy > 0 ? 'down' : 'up'} ${Math.abs(Number(act.dy) || 0)}`;
  if (act.type === 'wait') return `wait ${act.ms}ms`;
  return String(act.type);
}

async function runComputerTask(payload, deps) {
  const { ui, mac, signal, agent } = deps;
  const sleep = deps.sleep || (() => Promise.resolve());
  const log = deps.log || (() => {});
  const quietEscape = deps.quietEscape || ((fn) => fn());
  const { finish, stopped, unanswered } = _ends(ui, signal, '');
  const checked = policy.validatePayload('computer_task', payload);
  ui.begin();
  if (!checked.ok) return finish('failed', checked.error);
  const { app, goal } = checked.value;
  if (!agent || typeof agent.step !== 'function') return finish('failed', "Looking and clicking isn't available in this version.");
  if (!mac.inputAllowed()) {
    return finish('failed', 'QuickMind needs Accessibility to use the mouse and keyboard. Allow it in System Settings › Privacy & Security › Accessibility.', { permission: 'accessibility' });
  }
  if (!mac.screenAllowed()) {
    return finish('failed', 'QuickMind needs Screen Recording to see what it is doing. Allow it in System Settings › Privacy & Security › Screen & System Audio Recording.', { permission: 'screen' });
  }

  let target = app;
  if (!target) { try { target = await mac.frontApp(); } catch { target = ''; } }
  if (signal.aborted) return stopped();
  if (target && policy.isNeverTouch({ name: target })) return finish('failed', `QuickMind Assistant doesn't work in ${target}.`);
  // In front before the first look, named or not: the strip may have the
  // keyboard after a typed command.
  try {
    if (target) { ui.status({ label: `Opening ${target}`, face: 'work' }); await mac.openApp(target); await sleep(700); }
  } catch (e) {
    if (signal.aborted) return stopped();
    return _handFailure(e, finish, target) || finish('failed', `QuickMind couldn't open ${target}.`);
  }

  const home = mac.cursor();          // the user's pointer goes back here at the end
  let left = null;                    // where our last action left the pointer
  const since = Date.now();           // input from here on is the user's, and pauses the run
  let run = null;
  let answer = '';
  const history = [];
  let failures = 0;
  const done = (status, message, extra) => {
    if (home && status !== 'stopped') { mac.moveCursor(home.x, home.y).catch(() => {}); }
    return finish(status, message, extra);
  };

  for (let step = 0; step < policy.LIMITS.maxSteps; step++) {
    if (signal.aborted) return stopped();
    // The user is using the Mac (scrolling, clicking, typing): wait until
    // they are done, then look again, since the screen has changed.
    if (await _waitForUser(deps, since, left)) {
      if (signal.aborted) return stopped();
      left = mac.cursor();
    }
    let front = '';
    try { front = await mac.frontApp(); } catch { front = ''; }
    if (front && policy.isNeverTouch({ name: front })) return done('stopped', `QuickMind stopped: it doesn't work in ${front}.`);

    // ── Look ──
    ui.status({ label: step ? 'Looking again' : `Looking at ${target || 'the screen'}`, face: 'think' });
    let win = await _windowOf(mac, front || target);
    if (!win) { const c = mac.cursor(); const disp = c ? mac.displayAt(c) : null; win = disp ? { x: disp.x, y: disp.y, w: disp.width, h: disp.height } : null; }
    if (!win) return done('failed', "QuickMind couldn't find the window to work in, so it stopped.");
    let shot = null;
    try { shot = await mac.capture(win); } catch { shot = null; }
    if (signal.aborted) return stopped();
    if (!shot) return done('failed', "QuickMind couldn't see the screen, so it stopped.");

    let reply;
    try {
      reply = await _orStop(agent.step({
        run, goal, app: front || target,
        screenshot: { data: shot.data, mimeType: shot.mimeType, width: shot.width, height: shot.height },
        history: history.slice(-12), answer,
      }), signal);
    } catch (e) {
      if (signal.aborted) return stopped();
      return done('failed', agentFailure(e));
    }
    if (signal.aborted) return stopped();
    if (!reply || typeof reply !== 'object') return done('failed', "QuickMind couldn't work out the next step, so it stopped.");
    log(`[assistant] look ${step + 1}: ${reply.done ? 'done' : reply.ask ? 'asks the user' : `${(reply.actions || []).length} action(s)`}`);
    run = typeof reply.run === 'string' ? reply.run : run;
    answer = '';
    if (reply.say) ui.status({ label: _short(reply.say, 60), face: 'work' });
    if (reply.done) return done('done', _short(reply.summary || 'Done.', 200));

    if (reply.ask && reply.ask.question) {
      const choices = Array.isArray(reply.ask.choices) ? reply.ask.choices : [];
      const a = await ui.ask({ question: reply.ask.question, choices: choices.map((t, i) => ({ id: String(i), text: String(t) })), allowText: true });
      const out = unanswered(a);
      if (out) return out;
      answer = a.choiceId != null && choices[Number(a.choiceId)] != null ? String(choices[Number(a.choiceId)]) : String(a.text || '').trim();
      history.push(`asked "${_short(reply.ask.question, 80)}" and the user answered "${_short(answer, 80)}"`);
      continue;
    }

    const actions = Array.isArray(reply.actions) ? reply.actions : [];
    if (!actions.length) {
      if (++failures >= policy.LIMITS.maxFailuresInARow) return done('failed', "QuickMind couldn't work out how to do that, so it stopped.");
      history.push('no action was given');
      continue;
    }

    // ── Act ──
    const sx = (x) => shot.rect.x + x * (shot.rect.w / shot.width);
    const sy = (y) => shot.rect.y + y * (shot.rect.h / shot.height);
    for (const act of actions) {
      if (signal.aborted) return stopped();
      // The user started using the Mac mid-step: what was planned from the
      // last look may no longer fit the screen. Wait, then look again.
      if (_userBusy(deps, since, left)) { history.push('paused while the user used the Mac; the rest of that step was not done'); break; }
      let result = 'ok';
      try {
        if (act.type === 'click' || act.type === 'double_click' || act.type === 'right_click') {
          const x = sx(act.x), y = sy(act.y);
          const el = mac.elementAt(x, y) || {};
          const name = el.title || el.description || act.label || 'that';
          ui.point({ x: x - 14, y: y - 14, w: 28, h: 28 }, { label: `Clicking “${_short(name, 40)}”`, fast: true });
          await sleep(260);
          if (policy.riskyClick(act.label, el.title, el.description)) {
            const ok = await ui.confirm({ title: `Click “${_short(name, 60)}”?`, preview: `QuickMind wants to click “${_short(name, 80)}” in ${front || target || 'this app'}.`, confirmLabel: 'Click it', editable: false });
            const out = unanswered(ok);
            if (out) return out;
            if (!ok.yes) return done('cancelled', `Nothing was clicked. QuickMind stopped before “${_short(name, 60)}”.`);
          }
          ui.press();
          ui.acting(true);
          try { await mac.click(x, y, { button: act.type === 'right_click' ? 'right' : 'left', count: act.type === 'double_click' ? 2 : 1 }); }
          finally { ui.acting(false); }
        } else if (act.type === 'type') {
          if (mac.focusIsEditable() === false) result = 'skipped: no text field has the cursor';
          else { ui.acting(true); try { await mac.typeText(act.text); } finally { ui.acting(false); } }
        } else if (act.type === 'key') {
          if (riskyKey(act.keys, front || target)) {
            const ok = await ui.confirm({ title: `Press ${act.keys}?`, preview: `In ${front || target || 'this app'} that can send or delete something.`, confirmLabel: 'Press it', editable: false });
            const out = unanswered(ok);
            if (out) return out;
            if (!ok.yes) return done('cancelled', `QuickMind stopped before pressing ${act.keys}.`);
          }
          ui.acting(true);
          // Esc it presses itself (closing a menu) is not the user's stop.
          try { await (/(^|\+)esc(ape)?$/i.test(String(act.keys || '')) ? quietEscape(() => mac.key(act.keys)) : mac.key(act.keys)); } finally { ui.acting(false); }
        } else if (act.type === 'scroll') {
          const x = sx(act.x), y = sy(act.y);
          ui.point({ x: x - 14, y: y - 14, w: 28, h: 28 }, { label: 'Scrolling', fast: true });
          ui.acting(true);
          try { await mac.scroll(x, y, act.dy); } finally { ui.acting(false); }
        } else if (act.type === 'wait') {
          await sleep(act.ms);
        }
      } catch (e) {
        if (signal.aborted) return stopped();
        const f = _handFailure(e, done, front || target);
        if (f) return f;
        result = `failed: ${_short(_errText(e), 80)}`;
      }
      history.push(`${_describe(act)}: ${result}`);
      log(`[assistant]   ${_logAct(act)}${result !== 'ok' ? `: ${result}` : ''}`);
      failures = result === 'ok' ? 0 : failures + 1;
      if (failures >= policy.LIMITS.maxFailuresInARow) return done('failed', "QuickMind couldn't get that to work, so it stopped.");
      left = mac.cursor();
      await sleep(act.type === 'type' || act.type === 'key' ? 200 : 350);
    }
    await sleep(500);   // let the screen settle before the next look
  }
  return done('stopped', `QuickMind took ${policy.LIMITS.maxSteps} steps without finishing, so it stopped.`);
}

/**
 * Run one action. Refuses anything this build does not know on this platform
 * (policy.isKnownAction), before touching the screen.
 */
async function runAction(name, payload, deps) {
  if (!policy.isKnownAction(name, deps.platform)) {
    return { status: 'failed', message: `QuickMind Assistant can't do “${name}” here yet.` };
  }
  if (name === 'messages_send') return runMessagesSend(payload, deps);
  if (name === 'app_type') return runAppType(payload, deps);
  if (name === 'document_edit') return runDocumentEdit(payload, deps);
  if (name === 'computer_task') return runComputerTask(payload, deps);
  return { status: 'failed', message: `QuickMind Assistant can't do “${name}” here yet.` };
}

module.exports = { runAction, composeAreaOf, noteHtml, riskyKey, agentFailure, replaceInPlace, insertAfter, editsDiff };
