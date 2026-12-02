'use strict';


const DEFAULT_TIMEOUT_MS = 600;
const DEFAULT_MAX_AGE_MS = 15 * 60 * 1000;

let _snap = null;

function captureOwnFocus(BrowserWindow, now = Date.now) {
  try {
    const BW = BrowserWindow || require('electron').BrowserWindow;
    const w = BW.getFocusedWindow();
    _snap = w && !w.isDestroyed() ? { id: w.id, at: now() } : null;
  } catch { _snap = null; }
  return _snap;
}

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

function _peek() { return _snap; }

module.exports = { captureOwnFocus, insertIntoOwnField, insertScript, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_AGE_MS, _peek };
