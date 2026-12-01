'use strict';

/**
 * ownFieldDictation.js — dictation into QuickMind's OWN text fields.
 *
 * The dictation hotkey pastes into the app the user was in, and that app is
 * deliberately never QuickMind: focusTracker.captureLastFocusedApp skips it,
 * because clicking into the always-open pill or strip must not make QuickMind
 * the paste target. So with the caret in QuickMind's own Notes, its chat
 * composer or any other field, the words went to whatever app had been in
 * front before (2026-10-26: "if I wanna dictate into a note section or a chat
 * and I hit my hotkey, it pastes it into a different app"). The strip's note
 * editor already had its own route (ipc/pill.js _routeDictationToStripNote);
 * nothing else did.
 *
 * The rule is the caret, not the app. At every hotkey press,
 * captureLastFocusedApp also records which QuickMind window has keyboard focus
 * (captureOwnFocus). When the transcript is ready, and before anything is
 * pasted, that window is offered the text (insertIntoOwnField), provided it is
 * STILL the focused window. A short page script then looks at the focused
 * element: a text input, a textarea or a contenteditable takes the text at the
 * caret, the way typing would; anything else (a button, the sidebar, no
 * focus) answers "none", and the paste goes out to the other app exactly as
 * before. Nothing is lost: every way this can fail is a "no", and a "no" is the
 * old behaviour.
 *
 * Insertion is execCommand('insertText'), which Chromium supports in inputs,
 * textareas and contenteditables: it replaces the selection, joins the field's
 * own undo stack (so "scratch that", which sends ⌘Z / Ctrl+Z, takes it back) and
 * fires the `input` event the pages' autosave and send buttons listen for. When
 * it refuses, setRangeText (fields) or a range insert (contenteditables) does
 * the same job and dispatches the input event by hand.
 */

const DEFAULT_TIMEOUT_MS = 600;
// A dictation can run for minutes; a snapshot older than this belongs to some
// earlier hotkey whose dictation never reached a transcript.
const DEFAULT_MAX_AGE_MS = 15 * 60 * 1000;

let _snap = null;   // { id, at } — the QuickMind window with keyboard focus at the last hotkey

/**
 * Record which QuickMind window has keyboard focus right now, or that none
 * does. Called at every hotkey press (focusTracker.captureLastFocusedApp).
 * Never throws.
 */
function captureOwnFocus(BrowserWindow, now = Date.now) {
  try {
    const BW = BrowserWindow || require('electron').BrowserWindow;
    const w = BW.getFocusedWindow();
    _snap = w && !w.isDestroyed() ? { id: w.id, at: now() } : null;
  } catch { _snap = null; }
  return _snap;
}

/**
 * The page script: put `text` at the caret of the focused text field, if a
 * text field has it. Answers 'ok', 'none' (no text field has the caret),
 * 'readonly', or 'nofocus' (the page does not have focus). The text travels as
 * one JSON literal, never as code. Pure.
 */
function insertScript(text) {
  return `(() => {
  const t = ${JSON.stringify(String(text))};
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return 'nofocus';
  let a = document.activeElement;
  while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
  if (!a || a === document.body || a === document.documentElement) return 'none';
  const TEXT_TYPES = { '': 1, text: 1, search: 1, email: 1, url: 1, tel: 1, password: 1 };
  const tag = String(a.tagName || '').toUpperCase();
  const isField = tag === 'TEXTAREA' || (tag === 'INPUT' && TEXT_TYPES[String(a.getAttribute('type') || '').toLowerCase()] === 1);
  const isEditable = !isField && (a.isContentEditable === true
    || !!(a.closest && a.closest('[contenteditable]:not([contenteditable="false"])')));
  if (!isField && !isEditable) return 'none';
  if (isField && (a.disabled || a.readOnly)) return 'readonly';
  // A note change still typing itself in (src/shared/write-out.js) finishes
  // first, so the words land in the whole text. execCommand fires no beforeinput.
  try { a.dispatchEvent(new Event('qm:before-insert', { bubbles: true })); } catch (e) {}
  let ok = false;
  try { ok = document.execCommand('insertText', false, t) === true; } catch (e) { ok = false; }
  if (ok) return 'ok';
  const fire = (el) => {
    try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: t })); }
    catch (e) { el.dispatchEvent(new Event('input', { bubbles: true })); }
  };
  if (isField) {
    const len = String(a.value || '').length;
    const s = typeof a.selectionStart === 'number' ? a.selectionStart : len;
    const e = typeof a.selectionEnd === 'number' ? a.selectionEnd : len;
    a.setRangeText(t, s, e, 'end');
    fire(a);
    return 'ok';
  }
  const sel = window.getSelection && window.getSelection();
  if (!sel || !sel.rangeCount) return 'none';
  const r = sel.getRangeAt(0);
  const host = a.closest ? (a.closest('[contenteditable]:not([contenteditable="false"])') || a) : a;
  if (!host.contains(r.startContainer)) return 'none';
  r.deleteContents();
  const node = document.createTextNode(t);
  r.insertNode(node);
  r.setStartAfter(node);
  r.collapse(true);
  sel.removeAllRanges();
  sel.addRange(r);
  fire(host);
  return 'ok';
})()`;
}

/**
 * Offer `text` to the QuickMind window that had keyboard focus at the hotkey.
 * Consumes the snapshot (one hotkey, one dictation). Resolves
 * { ok: true } when the text went in, else { ok: false, why } — and a "no" is
 * the caller's cue to paste out exactly as before. Never throws.
 *
 * @param {string} text
 * @param {{ BrowserWindow?: object, now?: () => number, timeoutMs?: number, maxAgeMs?: number }} [deps]
 */
async function insertIntoOwnField(text, deps = {}) {
  const snap = _snap;
  _snap = null;
  if (!snap) return { ok: false, why: 'no QuickMind window had focus at the hotkey' };
  if (typeof text !== 'string' || !text) return { ok: false, why: 'no text' };
  const now = deps.now || Date.now;
  if (now() - snap.at > (deps.maxAgeMs || DEFAULT_MAX_AGE_MS)) return { ok: false, why: 'stale snapshot' };
  let BW;
  try { BW = deps.BrowserWindow || require('electron').BrowserWindow; } catch { return { ok: false, why: 'no electron' }; }
  let win = null;
  try { win = BW.fromId(snap.id); } catch { win = null; }
  if (!win || win.isDestroyed()) return { ok: false, why: 'window gone' };
  // Still the window the user is in. Moving to another app (or another of our
  // windows) during the dictation is moving away from this field.
  let focused = null;
  try { focused = BW.getFocusedWindow(); } catch { focused = null; }
  if (!focused || focused.id !== snap.id) return { ok: false, why: 'focus moved' };
  const ms = deps.timeoutMs || DEFAULT_TIMEOUT_MS;
  let answer = null;
  try {
    answer = await Promise.race([
      Promise.resolve(win.webContents.executeJavaScript(insertScript(text), true)),
      new Promise((resolve) => { const t = setTimeout(() => resolve('timeout'), ms); if (t.unref) t.unref(); }),
    ]);
  } catch { answer = 'error'; }
  return answer === 'ok' ? { ok: true } : { ok: false, why: String(answer || 'no answer') };
}

/** Test seam: the current snapshot. */
function _peek() { return _snap; }

module.exports = { captureOwnFocus, insertIntoOwnField, insertScript, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_AGE_MS, _peek };
