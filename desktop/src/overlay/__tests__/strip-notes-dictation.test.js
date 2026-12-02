import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const HTML      = read('mini-strip.html');
const PANEL     = read('src/strip/notes-panel.js');
const CSS       = read('css/strip/12-notes.css');
const PRELOAD   = read('preload-strip.js');
const DICTSTATE = read('lib/dictationState.js');

describe('the strip notes editor shows dictation too', () => {
  it('main broadcasts to both windows that host a notes editor', () => {
    const fn = DICTSTATE.slice(DICTSTATE.indexOf('function _targets'));
    expect(fn).toMatch(/state\.mainWindow/);
    expect(fn).toMatch(/state\.miniStripWindow/);
  });

  it('the strip preload exposes the channel', () => {
    expect(PRELOAD).toMatch(/onDictationState:\s*\(cb\)\s*=> ipcRenderer\.on\('dictation:state'/);
  });

  it('the chip is in the sub-header, hidden until it has something to say', () => {
    expect(HTML).toMatch(/id="noteDictation"[^>]*hidden/);
    const head = HTML.slice(HTML.indexOf('notes-subhead'), HTML.indexOf('notes-editor'));
    expect(head).toMatch(/id="noteDictation"/);
  });

  it('the saved chip sits in the sub-header, above the dictation waveform', () => {
    const head = HTML.slice(HTML.indexOf('notes-subhead'), HTML.indexOf('notes-editor'));
    expect(head, 'the chip lives in this row now').toMatch(/id="noteSavedChip"/);
    const css = CSS.slice(CSS.indexOf('.notes-subhead .notes-saved'));
    expect(css.slice(0, 400)).toMatch(/position: absolute;/);
    expect(css.slice(0, 400)).toMatch(/top: 8px;/);
    expect(css.slice(0, 400)).toMatch(/pointer-events: none;/);
    expect(CSS).toMatch(/\.notes-subhead \.notes-dictation \{ top: auto; bottom: 8px;/);
  });

  it('clears both chips when leaving the editor', () => {
    expect(PANEL).toMatch(/addEventListener\('click', \(\) => \{ hide\(\); _hideSaved\(\); \}\)/);
  });

  it('comes and goes without moving the row', () => {
    const chip = CSS.slice(CSS.indexOf('.notes-dictation {'), CSS.indexOf('.notes-dictation-bars'));
    expect(chip).toMatch(/position: absolute;/);
    expect(chip).not.toMatch(/margin-left: auto/);
    const head = CSS.slice(CSS.indexOf('.notes-subhead {'), CSS.indexOf('.notes-back'));
    expect(head, 'the row anchors it').toMatch(/position: relative;/);
    expect(chip).toMatch(/animation: noteDictationIn/);
  });

  it('is white, not the recording red', () => {
    const chip = CSS.slice(CSS.indexOf('.notes-dictation {'), CSS.indexOf('.notes-dictation-bars'));
    expect(chip).not.toMatch(/255, 69, 58/);
    const bars = CSS.slice(CSS.indexOf('.notes-dictation-bars i'));
    expect(bars.slice(0, 300)).toMatch(/background: rgba\(255, 255, 255/);
  });

  it('is a waveform and nothing else', () => {
    expect(HTML).toMatch(/id="noteDictationBars"/);
    expect(HTML, 'no text in the chip').not.toMatch(/noteDictationLabel/);
    expect(PANEL).not.toMatch(/textContent = '(Listening|Stopped)'/);
    expect(CSS).not.toMatch(/notes-dictation-label/);
  });

  it('only appears when the dictation is landing in this note', () => {
    const fn = PANEL.slice(PANEL.indexOf('function targetsThisNote'), PANEL.indexOf('function show(mode)'));
    expect(fn).toMatch(/editorPanel\?\.classList\.contains\('open'\)/);
    expect(fn).toMatch(/document\.hasFocus\(\)/);
    expect(fn).toMatch(/activeElement/);
    expect(fn).toMatch(/titleInput|bodyEditor/);
    const show = PANEL.slice(PANEL.indexOf('function show(mode)'), PANEL.indexOf('function hide()'));
    expect(show).toMatch(/if \(!targetsThisNote\(\)\) return;/);
  });

  describe('the waveform is the pill\'s, not a second one', () => {
    it('binds a bar row instead of creating an analyser', () => {
      expect(PANEL).toMatch(/QMWave\?\.bind\(barNodes/);
      expect(PANEL).toMatch(/QMWave\?\.unbind\(barNodes\)/);
      expect(PANEL).not.toMatch(/createAnalyser|getUserMedia|requestAnimationFrame/);
    });

    it('releases the row on every way out', () => {
      const hide = PANEL.slice(PANEL.indexOf('function hide()'), PANEL.indexOf('window.stripAPI.onDictationState'));
      expect(hide).toMatch(/_unbind\(\)/);
      expect(hide).toMatch(/el\.hidden = true/);
      expect(PANEL).toMatch(/noteEditorBack'\)\?\.addEventListener\('click', \(\) => \{ hide\(\); _hideSaved\(\); \}\)/);
    });

    it('sizes the row for a chip rather than reusing a taller preset', () => {
      expect(PANEL).toMatch(/const BARS = \{ min: 3, span: 9 \}/);
    });
  });

  it('carries no elapsed timer', () => {
    expect(HTML).not.toMatch(/noteDictationTime/);
    expect(PANEL).not.toMatch(/setInterval/);
    expect(CSS).not.toMatch(/notes-dictation-time/);
    expect(HTML, 'and no pulsing dot competing with the bars').not.toMatch(/notes-dictation-dot/);
    const dict = PANEL.slice(PANEL.indexOf("getElementById('noteDictation')"));
    expect(dict).not.toMatch(/setTimeout|setInterval/);
  });
});

describe('the saved chip is an event', () => {
  it('takes itself away again — with a fade, not a light switch', () => {
    const fn = PANEL.slice(PANEL.indexOf('function _showSaved'), PANEL.indexOf('async function _saveNow'));
    expect(fn).toMatch(/classList\.add\('show'\)/);
    expect(fn).toMatch(/setTimeout\(/);
    expect(fn).toMatch(/classList\.remove\('show'\)/);
    expect(fn).not.toMatch(/style\.visibility/);
    const css = CSS.slice(CSS.indexOf('.notes-saved {'));
    expect(css).toMatch(/transition: opacity/);
  });

  it('the hidden attribute actually hides the dictation chip', () => {
    const LAYOUT = read('css/strip/02-layout.css');
    expect(LAYOUT).toMatch(/\[hidden\] \{ display: none !important; \}/);
  });

  it('every collapsed rung follows the tint slider — bar, hover, dictation', () => {
    const MORPH = read('css/surface-morph.css');
    expect(MORPH, 'the floor').toMatch(
      /\.pill\.surface:not\(\.is-panel\):not\(\.is-bar\) \{\n\s+background: var\(--qm-glass-shade, rgba\(255, 255, 255, 0\.07\)\) !important;/
    );
    const barRule = MORPH.slice(MORPH.indexOf(':not(.qm-morphing) .surface.is-bar {'));
    expect(barRule.slice(0, barRule.indexOf('}')), 'the silent bar declares no background')
      .not.toMatch(/background:/);
    expect(MORPH).not.toMatch(/state-listening[^}]*background: var\(--qm-glass-shade, rgba\(255, 255, 255, 0\.18\)/);
  });

  it('does not re-arm itself on every keystroke-triggered save', () => {
    const fn = PANEL.slice(PANEL.indexOf('function _showSaved'), PANEL.indexOf('async function _saveNow'));
    expect(fn).toMatch(/clearTimeout\(_savedHideTimer\)/);
  });

  it('opening a note is not a save', () => {
    expect(PANEL).not.toMatch(/note\?\.id != null \? 'visible' : 'hidden'/);
    expect(HTML, 'no inline visibility for the fade to fight').not.toMatch(/noteSavedChip" style/);
    const open = PANEL.slice(PANEL.indexOf('_cameFromViewer = fromViewer'), PANEL.indexOf('_closeAllPanels()'));
    expect(open).toMatch(/_hideSaved\(\)/);
  });
});

describe('a dictation aimed at the open note lands in the note', () => {
  const PILL  = read('ipc/pill.js');
  const STRIP = read('ipc/strip.js');
  const STATE = read('lib/appState.js');

  it('main offers the text to the note before pasting it out', () => {
    const route = PILL.indexOf('_routeDictationToStripNote(textToPaste)');
    const paste = PILL.indexOf('pasteTextAndRestoreClipboard(textToPaste, restored');
    expect(route).toBeGreaterThan(-1);
    expect(paste).toBeGreaterThan(route);
  });

  it('only asks when the note actually holds the caret', () => {
    const fn = PILL.slice(PILL.indexOf('function _routeDictationToStripNote'), PILL.indexOf('function _routeDictationToStripNote') + 900);
    expect(fn).toMatch(/state\.stripNoteIsDictationTarget/);
    expect(fn).toMatch(/win\.isDestroyed\(\)/);
  });

  it('never swallows the text — a silent or refusing note falls back to paste', () => {
    const fn = PILL.slice(PILL.indexOf('function _routeDictationToStripNote'), PILL.indexOf('function _routeDictationToStripNote') + 1400);
    expect(fn).toMatch(/setTimeout\(\(\) => finish\(false\)/);
    expect(PILL).toMatch(/if \(await _routeDictationToStripNote\(textToPaste\)\) \{/);
  });

  it('the note re-checks the caret before it inserts — the mirror can be stale', () => {
    const h = PANEL.slice(PANEL.indexOf('onInsertDictation'), PANEL.indexOf('onInsertDictation') + 400);
    expect(h).toMatch(/targetsThisNote\(\)/);
    expect(h).toMatch(/dictationInserted\(id, ok\)/);
  });

  it('insertion fires the input event the autosave listens for', () => {
    const fn = PANEL.slice(PANEL.indexOf('function _insertAtCaret'), PANEL.indexOf('window.stripAPI.onInsertDictation'));
    expect(fn).toMatch(/execCommand\('insertText', false, text\)/);
    expect(fn).toMatch(/new Event\('input', \{ bubbles: true \}\)/);
  });

  it('the renderer mirrors caret-in-note to main on every focus change', () => {
    expect(PANEL).toMatch(/window\.stripAPI\.setDictationTarget\(targetsThisNote\(\)\)/);
    expect(PANEL).toMatch(/addEventListener\('blur',\s*_pushTarget\)/);
    expect(STRIP).toMatch(/ipcMain\.on\('strip:dictation-target'/);
    expect(STATE).toMatch(/stripNoteIsDictationTarget: false/);
  });

  it('the three channels are exposed in the preload', () => {
    expect(PRELOAD).toMatch(/setDictationTarget:/);
    expect(PRELOAD).toMatch(/onInsertDictation:/);
    expect(PRELOAD).toMatch(/dictationInserted:/);
  });
});
