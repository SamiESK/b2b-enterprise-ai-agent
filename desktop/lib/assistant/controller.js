'use strict';

/**
 * assistant/controller.js — QuickMind Assistant runs, one at a time, from the
 * proposed action to its outcome (ADR 0025, first slice).
 *
 * runner.js decides the steps of a run. This owns everything around them:
 *
 *   - THE SETTING, checked again here before anything shows. The server's
 *     offer is not the desktop's permission: with the Assistant off, an
 *     action is refused and the overlay is never made.
 *   - ONE RUN AT A TIME. A second proposal while one is live is refused, not
 *     queued: the user is watching the first.
 *   - TWO WINDOWS, through adapters. The SURFACE is the conversation the
 *     command came from (the strip, or the main window's chat): it shows the
 *     run as a card under the answer, with its steps, questions and
 *     confirmations, and only it can answer them. The OVERLAY over the
 *     screen only draws the hand: where it is acting. Every question and
 *     confirmation is a promise that the surface's answer, the run stopping,
 *     or (for a question) the wait running out settles. Each is settled
 *     exactly once.
 *   - STOPPING: Esc in any app (the shared Escape claim, lib/shortcuts.js),
 *     Stop on the run card or the pill, and the run's time limit
 *     (policy.LIMITS.maxRunMs).
 *
 * Electron-free: ipc/assistant.js passes in the window adapter, the Escape
 * claim and the hands, so the whole lifecycle is tested with fakes
 * (assistant-controller.test.js).
 */

const policy = require('./policy');
const runner = require('./runner');

const OWNER = 'assistant';

// A run's change list as the conversation shows it: what was made, and what
// was not and why. Strings only, bounded, so nothing odd reaches the page.
function _details(d) {
  if (!d || typeof d !== 'object') return null;
  const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
  const made = Array.isArray(d.made) ? d.made.slice(0, 60).map((m) => ({ from: clip(m && m.from, 160), to: clip(m && m.to, 160) })) : [];
  const missed = Array.isArray(d.missed) ? d.missed.slice(0, 60).map((m) => ({ text: clip(m && m.text, 160), why: clip(m && m.why, 80) })) : [];
  return made.length || missed.length ? { made, missed } : null;
}

function createController(deps) {
  const overlay = deps.overlay;       // { open, send, toLocal, launch, close, passThrough }: the hand
  const escape = deps.escape;         // { claim(owner, onEscape), release(owner), pressOwn(press) }
  const makeHands = deps.hands;       // ({ onConsent }) => the hands (macHands + desktopHands), with cancel()
  const agent = deps.agent || null;   // { step(body) }: one look, answered by the server
  const readSettings = deps.settings; // () => { enabled, speak, listen }
  const platform = deps.platform || process.platform;
  const limits = deps.limits || policy.LIMITS;
  const timers = deps.timers || { setTimeout, clearTimeout };
  const sleep = deps.sleep || ((ms) => new Promise((r) => timers.setTimeout(r, ms)));
  const log = deps.log || (() => {});
  const userActivity = deps.userActivity || null;   // is the user using the Mac? (userActivity.js)
  const available = typeof deps.available === 'function' ? deps.available : () => true;   // released? (availability.js)

  let live = null;   // the run in progress, or null
  let seq = 0;

  function _settings() {
    let s = {};
    try { s = readSettings() || {}; } catch { s = {}; }
    return { enabled: s.enabled === true, speak: s.speak !== false, listen: s.listen !== false };
  }

  /** Settle every open question and confirmation of run `r` with `value`. */
  function _settleAll(r, value) {
    for (const [id, p] of r.pending) {
      r.pending.delete(id);
      p.done(value);
    }
  }

  /** Stop the live run. `reason`: 'escape' | 'user' | 'limit'. */
  function stop(reason = 'user') {
    const r = live;
    if (!r || r.signal.aborted) return false;
    r.signal.aborted = true;
    r.signal.reason = reason;
    // Whatever the run is waiting on (a look at the server) gives way now.
    for (const fn of r.signal.subs.splice(0)) { try { fn(); } catch {} }
    try { if (r.mac && r.mac.cancel) r.mac.cancel(); } catch {}
    if (r.pending.size) _toSurface(r, { type: 'cancel-prompts' });
    _settleAll(r, { stopped: true });
    return true;
  }

  /** Send to run `r`'s conversation window. Never throws. */
  function _toSurface(r, ev) {
    try { if (r && r.surface) r.surface.send(ev); } catch { /* the window went away: the run goes on, Esc still stops it */ }
  }

  function _ui(r, s) {
    function prompt(kind, ev, timeoutMs) {
      return new Promise((resolve) => {
        if (r.signal.aborted) { resolve({ stopped: true }); return; }
        const id = ++seq;
        let timer = null;
        const done = (value) => {
          if (timer) timers.clearTimeout(timer);
          timer = null;
          try { r.surface.focus(false); } catch { /* gone */ }
          resolve(value);
        };
        const arm = () => {
          if (!timeoutMs) return;
          if (timer) timers.clearTimeout(timer);
          timer = timers.setTimeout(() => {
            if (!r.pending.has(id)) return;
            r.pending.delete(id);
            _toSurface(r, { type: 'cancel-prompts' });
            done({ timedOut: true });
          }, timeoutMs);
        };
        r.pending.set(id, { kind, done, touch: arm });
        arm();
        // The user's turn is in the conversation; the hand steps back so it
        // never sits on top of it. Its next move brings it back.
        overlay.send({ type: 'yield' });
        _toSurface(r, { ...ev, type: kind, id });
        try { r.surface.focus(true); } catch { /* gone */ }
      });
    }
    const at = () => { try { return overlay.launch() || {}; } catch { return {}; } };
    return {
      begin() {
        const { from, rest } = at();
        overlay.send({ type: 'begin', from: from || null, rest: rest || null });
        _toSurface(r, { type: 'begin' });
      },
      status({ label, face } = {}) {
        const ev = { type: 'status', label: String(label || ''), face: face || 'work' };
        overlay.send(ev);
        _toSurface(r, ev);
      },
      point(rect, opts = {}) {
        let local = null;
        try { local = rect ? overlay.toLocal(rect) : null; } catch { local = null; }
        overlay.send({ type: 'point', rect: local, label: opts.label || '', fast: !!opts.fast });
      },
      press() { overlay.send({ type: 'press' }); },
      /** A click or a key is being sent: nothing on the overlay may catch it. */
      acting(on) { try { if (overlay.passThrough) overlay.passThrough(!!on); } catch {} },
      ask(q = {}) {
        return prompt('ask', {
          question: String(q.question || ''),
          choices: Array.isArray(q.choices) ? q.choices.map((c) => ({ id: String(c.id), text: String(c.text) })) : [],
          allowText: q.allowText !== false,
          speak: s.speak,
          listen: s.listen,
        }, limits.askTimeoutMs);
      },
      confirm(c = {}) {
        // No timeout of its own: the user may be editing the message. The run's
        // time limit still bounds it.
        return prompt('confirm', {
          title: String(c.title || ''),
          preview: String(c.preview || ''),
          confirmLabel: String(c.confirmLabel || 'OK'),
          editable: !!c.editable,
          warning: c.warning ? String(c.warning) : '',
          // A document_edit's changes, each as what was there (-) and what it becomes (+).
          diff: Array.isArray(c.diff)
            ? c.diff.slice(0, 200).map((l) => ({ op: ['+', '-', ' ', '~'].includes(l && l.op) ? l.op : ' ', text: String((l && l.text) || '').slice(0, 400) }))
            : null,
        }, 0);
      },
      finish(res = {}) {
        if (r.finished) return;
        r.finished = res;
        try { if (overlay.passThrough) overlay.passThrough(false); } catch {}
        const { home } = at();
        overlay.send({ type: 'finish', status: res.status, home: home || null });
        const details = _details(res.details);
        _toSurface(r, { type: 'finish', status: res.status, message: String(res.message || ''), ...(details ? { details } : {}) });
      },
    };
  }

  /**
   * Run one proposed action. Resolves `{ status, message, permission? }`:
   * status is done | cancelled | stopped | failed, or refused when no run
   * started at all (Assistant off, unknown here, already busy, nowhere to
   * show it).
   * `opts.surface` is the conversation the command came from:
   * `{ send(ev), focus(on) }` (ipc/assistant.js).
   */
  async function run(action, opts = {}) {
    const name = action && typeof action.type === 'string' ? action.type : '';
    // Unreleased: refused without a word. The user never hears of a feature
    // they cannot see (availability.js).
    if (!available()) {
      log(`[assistant] ${name || 'action'} refused: not released in this build`);
      return { status: 'refused', message: '' };
    }
    const s = _settings();
    // A refusal leaves its own line: no run starts, so nothing else would.
    if (!s.enabled) {
      log(`[assistant] ${name || 'action'} refused: the Assistant is off`);
      return { status: 'refused', message: 'QuickMind Assistant is off, so nothing was done. Turn it on in Settings › Assistant to let QuickMind do this for you.' };
    }
    if (!policy.isKnownAction(name, platform)) {
      log(`[assistant] ${name || 'action'} refused: not something it can do on ${platform}`);
      return { status: 'refused', message: 'QuickMind Assistant can’t do that on this computer yet.' };
    }
    if (live) {
      log(`[assistant] ${name} refused: another run is still going`);
      return { status: 'refused', message: 'QuickMind Assistant is busy with something else. Press Esc to stop it, then ask again.' };
    }
    // Its questions and confirmations are shown in the conversation it came
    // from, and only answered there: with no such window, nothing runs.
    const sf = opts && opts.surface;
    if (!sf || typeof sf.send !== 'function') {
      log(`[assistant] ${name} refused: no conversation to show it in`);
      return { status: 'refused', message: 'QuickMind couldn’t show the Assistant here, so nothing was done.' };
    }
    const surface = { send: (ev) => sf.send(ev), focus: (on) => { if (typeof sf.focus === 'function') sf.focus(on); } };

    const r = { signal: { aborted: false, reason: null, subs: [] }, pending: new Map(), finished: null, mac: null, sendTried: false, surface };
    live = r;
    const startedAt = Date.now();
    log(`[assistant] ${name} started`);
    // Looking and clicking, and a document's changes (up to 40, a few seconds
    // each through the app's own Find), get the longer limit.
    const limitMs = (name === 'computer_task' || name === 'document_edit') ? (limits.maxComputerRunMs || limits.maxRunMs) : limits.maxRunMs;
    const limitTimer = timers.setTimeout(() => stop('limit'), limitMs);
    try { escape.claim(OWNER, () => stop('escape')); } catch (e) { log('[assistant] could not claim Escape:', e && e.message); }

    let result = null;
    let ui = null;
    try {
      let opened = false;
      try { opened = await overlay.open(); } catch { opened = false; }
      if (!opened) {
        // No hand on screen: the user could not see where it acts, so nothing runs.
        result = { status: 'failed', message: 'QuickMind couldn’t show the Assistant on screen, so nothing was sent.' };
      } else if (r.signal.aborted) {
        ui = _ui(r, s);
        ui.begin();
        result = { status: 'stopped', message: 'Stopped. Nothing was sent.' };
        ui.finish(result);
      } else {
        ui = _ui(r, s);
        const hands = makeHands({
          onConsent: (app) => ui.status({ label: `Allow QuickMind to use ${app} in the macOS prompt`, face: 'ask' }),
        });
        r.mac = hands;
        // The hands as they are, but a send is remembered: if anything breaks
        // after it, the user is told to check rather than told nothing went.
        const mac = { ...hands, sendMessage: (handle, body) => { r.sendTried = true; return hands.sendMessage(handle, body); } };
        const { type: _t, provider: _p, ...payload } = action;
        // QuickMind's own Esc (closing an app's Find bar, a menu) must reach the
        // app, not stop the run. 2026-10-12: letting go of the claim for the
        // keystroke was not enough; the key listener reported the press after
        // the claim was back, and the run stopped itself. pressOwn marks the
        // press as QuickMind's, so the listener skips it, and holds the key
        // again only once the press has gone by. The claim stays put.
        const quietEscape = (fn) => (typeof escape.pressOwn === 'function' ? escape.pressOwn(fn) : fn());
        result = await runner.runAction(name, payload, { ui, mac, agent, signal: r.signal, sleep, platform, log, quietEscape, userActivity });
      }
    } catch (e) {
      log('[assistant] run failed:', e && e.message);
      result = r.sendTried
        ? { status: 'failed', message: 'Something went wrong. Check Messages before you try again: it may have been sent.' }
        : name === 'messages_send'
          ? { status: 'failed', message: 'Something went wrong, so nothing was sent.' }
          : { status: 'failed', message: 'Something went wrong, so QuickMind stopped. Check the app before you try again.' };
      if (ui) { try { ui.finish(result); } catch {} }
    } finally {
      timers.clearTimeout(limitTimer);
      try { escape.release(OWNER); } catch {}
      _settleAll(r, { stopped: true });
      if (live === r) live = null;
      try { overlay.close(r.finished && r.finished.status === 'done' ? 2600 : 4600); } catch {}
      // What happened, never what was typed or sent: a failure's reason, the
      // time it took, and why it stopped.
      const st = result ? result.status : 'unknown';
      // A run's own counts (logNote: "made 18 of 26") carry no words of the document.
      const note = result && typeof result.logNote === 'string' && result.logNote ? ` (${result.logNote})` : '';
      log(`[assistant] ${name} → ${st}${st !== 'done' && result && result.message ? `: ${result.message}` : ''}${note}${r.signal.reason ? ` (stopped by ${r.signal.reason})` : ''} in ${Date.now() - startedAt}ms`);
    }
    return result;
  }

  /** The page answered question `id`. Ignored unless that question is open. */
  function answer(id, payload = {}) {
    const r = live;
    const p = r && r.pending.get(id);
    if (!p || p.kind !== 'ask') return false;
    r.pending.delete(id);
    const out = { via: typeof payload.via === 'string' ? payload.via.slice(0, 10) : '' };
    if (typeof payload.choiceId === 'string' && payload.choiceId.length <= 10) out.choiceId = payload.choiceId;
    if (typeof payload.text === 'string') out.text = payload.text.slice(0, 500);
    p.done(out);
    return true;
  }

  /** The page's yes or no on confirmation `id`, with the edited text if any. */
  function confirmResult(id, payload = {}) {
    const r = live;
    const p = r && r.pending.get(id);
    if (!p || p.kind !== 'confirm') return false;
    r.pending.delete(id);
    p.done({ yes: payload.yes === true, ...(typeof payload.body === 'string' ? { body: payload.body } : {}) });
    return true;
  }

  /** The user is typing an answer: a question's wait starts over. */
  function activity() {
    const r = live;
    if (!r) return;
    for (const p of r.pending.values()) if (p.kind === 'ask') p.touch();
  }

  return { run, stop, answer, confirmResult, activity, isRunning: () => !!live };
}

module.exports = { createController };
