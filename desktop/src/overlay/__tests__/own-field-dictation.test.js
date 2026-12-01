/**
 * Dictation into QuickMind's own text fields (2026-10-26: "if I wanna dictate
 * into a note section or a chat or whatever, and I hit my hotkey, it needs to
 * paste into it. It pastes it into a different app.").
 *
 * The paste target is never QuickMind (focusTracker skips it, on purpose, so a
 * click on the pill does not become the target). So at every hotkey the
 * QuickMind window with keyboard focus is recorded, and the transcript is
 * offered to it before anything is pasted out; a page script puts the text at
 * the caret of the focused text field, or answers "none" and the paste goes
 * out as before.
 *
 * Here the page script runs for real in jsdom on a textarea, an input and a
 * contenteditable (jsdom has no execCommand, so this is the fallback path —
 * the execCommand path is Chromium's and was checked there), the routing runs
 * with fake windows, and the wiring is pinned by source.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.join(D, ...p), 'utf8');
const OF = require(path.join(D, 'lib', 'ownFieldDictation.js'));

const run = (text) => new Function(`return ${OF.insertScript(text)};`)();

beforeEach(() => { document.body.innerHTML = ''; });

describe('the page script puts the text at the caret', () => {
  it('a textarea: at the caret, caret after it, and an input event', () => {
    document.body.innerHTML = '<textarea id="t">Hello world</textarea>';
    const t = document.getElementById('t');
    const seen = [];
    t.addEventListener('input', (e) => seen.push(e.inputType || 'input'));
    t.focus();
    t.setSelectionRange(6, 6);
    expect(run('big ')).toBe('ok');
    expect(t.value).toBe('Hello big world');
    expect(t.selectionStart).toBe(10);
    expect(seen).toEqual(['insertText']);
  });

  it('an input: replaces the selection', () => {
    document.body.innerHTML = '<input id="i" value="Ask anything">';
    const i = document.getElementById('i');
    i.focus();
    i.setSelectionRange(0, 3);
    expect(run('Tell')).toBe('ok');
    expect(i.value).toBe('Tell anything');
  });

  it('a contenteditable (the notes editor, the strip input): at the caret', () => {
    document.body.innerHTML = '<div id="n" contenteditable="true" tabindex="0">Groceries: </div>';
    const n = document.getElementById('n');
    let inputs = 0;
    n.addEventListener('input', () => { inputs++; });
    n.focus();
    const r = document.createRange();
    r.setStart(n.firstChild, n.firstChild.length);
    r.collapse(true);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    expect(run('milk and eggs')).toBe('ok');
    expect(n.textContent).toBe('Groceries: milk and eggs');
    expect(inputs).toBe(1);
  });

  it('the text arrives verbatim, never as code', () => {
    document.body.innerHTML = '<textarea id="t"></textarea>';
    const t = document.getElementById('t');
    t.focus();
    const nasty = 'He said "hi" \\ </script> `${x}`   line\nnext';
    expect(run(nasty)).toBe('ok');
    expect(t.value).toBe(nasty);
  });

  it('nothing that is not a text field takes it', () => {
    document.body.innerHTML = '<button id="b">Send</button><input id="c" type="checkbox"><textarea id="r" readonly>x</textarea>';
    document.getElementById('b').focus();
    expect(run('x')).toBe('none');
    document.getElementById('c').focus();
    expect(run('x')).toBe('none');
    document.getElementById('r').focus();
    expect(run('x')).toBe('readonly');
    expect(document.getElementById('r').value).toBe('x');
  });

  it('a page without focus answers so, and changes nothing', () => {
    document.body.innerHTML = '<textarea id="t">keep</textarea>';
    const t = document.getElementById('t');
    t.focus();
    t.blur();
    expect(run('x')).toBe('nofocus');
    expect(t.value).toBe('keep');
  });
});

describe('the route: the window that had focus at the hotkey, if it still has it', () => {
  const makeWin = (id, answer) => ({
    id,
    isDestroyed: () => false,
    webContents: { executeJavaScript: vi.fn(answer || (async () => 'ok')) },
  });
  const makeBW = (focused, wins) => ({
    getFocusedWindow: vi.fn(() => focused()),
    fromId: vi.fn((id) => wins.find((w) => w.id === id) || null),
  });

  it('types into the focused QuickMind window, once, with the text as a literal', async () => {
    const win = makeWin(7);
    const BW = makeBW(() => win, [win]);
    expect(OF.captureOwnFocus(BW)).toEqual({ id: 7, at: expect.any(Number) });
    expect(await OF.insertIntoOwnField('pick up milk', { BrowserWindow: BW })).toEqual({ ok: true });
    const [script, gesture] = win.webContents.executeJavaScript.mock.calls[0];
    expect(script).toContain(JSON.stringify('pick up milk'));
    expect(gesture).toBe(true);
    // One hotkey, one dictation: the snapshot is gone.
    expect(await OF.insertIntoOwnField('again', { BrowserWindow: BW })).toEqual({ ok: false, why: 'no QuickMind window had focus at the hotkey' });
  });

  it('no QuickMind window had focus: nothing is asked, the paste goes out', async () => {
    const BW = makeBW(() => null, []);
    expect(OF.captureOwnFocus(BW)).toBe(null);
    expect((await OF.insertIntoOwnField('x', { BrowserWindow: BW })).ok).toBe(false);
  });

  it('focus moved during the dictation: the field is not written to', async () => {
    const win = makeWin(7);
    const other = makeWin(9);
    let focused = win;
    const BW = makeBW(() => focused, [win, other]);
    OF.captureOwnFocus(BW);
    focused = null;   // the user went to another app
    expect(await OF.insertIntoOwnField('x', { BrowserWindow: BW })).toEqual({ ok: false, why: 'focus moved' });
    OF.captureOwnFocus(BW);   // focused is null now → nothing recorded
    focused = win; OF.captureOwnFocus(BW); focused = other;   // another of our windows
    expect(await OF.insertIntoOwnField('x', { BrowserWindow: BW })).toEqual({ ok: false, why: 'focus moved' });
    expect(win.webContents.executeJavaScript).not.toHaveBeenCalled();
  });

  it('every page answer short of "ok" is a no; a throw or a hang too', async () => {
    for (const [answer, why] of [[async () => 'none', 'none'], [async () => 'readonly', 'readonly'], [async () => { throw new Error('gone'); }, 'error'], [() => new Promise(() => {}), 'timeout']]) {
      const win = makeWin(7, answer);
      const BW = makeBW(() => win, [win]);
      OF.captureOwnFocus(BW);
      expect(await OF.insertIntoOwnField('x', { BrowserWindow: BW, timeoutMs: 30 })).toEqual({ ok: false, why });
    }
  });

  it('a snapshot from long ago, or a window since closed, is not used', async () => {
    let t = 1000;
    const win = makeWin(7);
    const BW = makeBW(() => win, [win]);
    OF.captureOwnFocus(BW, () => t);
    t += OF.DEFAULT_MAX_AGE_MS + 1;
    expect(await OF.insertIntoOwnField('x', { BrowserWindow: BW, now: () => t })).toEqual({ ok: false, why: 'stale snapshot' });
    OF.captureOwnFocus(BW);
    win.isDestroyed = () => true;
    expect(await OF.insertIntoOwnField('x', { BrowserWindow: BW })).toEqual({ ok: false, why: 'window gone' });
  });
});

describe('the wiring', () => {
  it('every hotkey records the focused QuickMind window first', () => {
    const ft = read('lib', 'focusTracker.js');
    expect(ft).toMatch(/function captureLastFocusedApp\(\) \{\s*\n\s*try \{ require\('\.\/ownFieldDictation'\)\.captureOwnFocus\(BrowserWindow\); \} catch \{ \/\* [^*]+ \*\/ \}/);
  });

  it('the transcript goes to the strip note, then a QuickMind field, then out — in that order', () => {
    const pill = read('ipc', 'pill.js');
    const note = pill.indexOf('if (await _routeDictationToStripNote(textToPaste)) {');
    const own = pill.indexOf('const _own = await ownField.insertIntoOwnField(textToPaste);');
    const paste = pill.indexOf('pasteTextAndRestoreClipboard(textToPaste, restored ? textToPaste : savedClipboard, pasteOpts);');
    expect(note).toBeGreaterThan(-1);
    expect(own).toBeGreaterThan(note);
    expect(paste).toBeGreaterThan(own);
    const block = pill.slice(own, paste);
    expect(block).toMatch(/if \(_own\.ok\) \{[\s\S]*?_dictStripDone\(true\);[\s\S]*?return;\s*\n\s*\}/);
    expect(block).toMatch(/app: 'QuickMind'/);
  });

  it('a snippet expansion takes the same way', () => {
    const pill = read('ipc', 'pill.js');
    const own = pill.indexOf('if ((await ownField.insertIntoOwnField(snippetMatch.expansion)).ok) {');
    const paste = pill.indexOf('pasteTextAndRestoreClipboard(snippetMatch.expansion, savedClipboard, pasteOpts);');
    expect(own).toBeGreaterThan(-1);
    expect(paste).toBeGreaterThan(own);
  });
});
