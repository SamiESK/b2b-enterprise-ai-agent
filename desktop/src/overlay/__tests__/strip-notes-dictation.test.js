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

/**
 * NOTES EXISTS TWICE, AND THE INDICATOR WAS BUILT INTO THE WRONG ONE.
 *
 * The main window has a notes editor and the strip has another. The one people
 * actually dictate into is the strip's — it floats over whatever they are
 * working on, which is the whole reason a note gets spoken rather than typed —
 * and it is also the surface with no fallback signal, because the pill's own
 * recording chrome belongs to a rung this panel replaces.
 *
 * The first pass shipped the chip, the broadcast, and the preload binding for
 * the OVERLAY only, so it was correct, tested, and invisible where it was being
 * looked for. Same shape as the picker and the meeting capture-mode handover:
 * one rule, two surfaces, and only one of them wired.
 */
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
    // Both chips are absolute and share the sub-header's right edge; the chip
    // anchors to the row's top, the waveform to its bottom, so "Auto Saved"
    // stacks directly over the bars. Out of flow and mouse-transparent.
    const head = HTML.slice(HTML.indexOf('notes-subhead'), HTML.indexOf('notes-editor'));
    expect(head, 'the chip lives in this row now').toMatch(/id="noteSavedChip"/);
    const css = CSS.slice(CSS.indexOf('.notes-subhead .notes-saved'));
    expect(css.slice(0, 400)).toMatch(/position: absolute;/);
    expect(css.slice(0, 400)).toMatch(/top: 8px;/);
    expect(css.slice(0, 400)).toMatch(/pointer-events: none;/);
    // …and the waveform moved to the row's bottom so they never overlap.
    expect(CSS).toMatch(/\.notes-subhead \.notes-dictation \{ top: auto; bottom: 8px;/);
  });

  it('clears both chips when leaving the editor', () => {
    // The header is shared with Settings and History; a save landing just
    // before Back would otherwise carry "Auto Saved" into a panel that saved
    // nothing at all.
    expect(PANEL).toMatch(/addEventListener\('click', \(\) => \{ hide\(\); _hideSaved\(\); \}\)/);
  });

  it('comes and goes without moving the row', () => {
    // In the flex flow the chip out-heighted the Back button's line, so showing
    // it inflated the sub-header and hiding it deflated it — which the strip's
    // height-fitting amplified into the whole window twitching at the start and
    // end of every dictation. Out of flow, its arrival changes nothing.
    const chip = CSS.slice(CSS.indexOf('.notes-dictation {'), CSS.indexOf('.notes-dictation-bars'));
    expect(chip).toMatch(/position: absolute;/);
    expect(chip).not.toMatch(/margin-left: auto/);
    const head = CSS.slice(CSS.indexOf('.notes-subhead {'), CSS.indexOf('.notes-back'));
    expect(head, 'the row anchors it').toMatch(/position: relative;/);
    // Animation, not transition: [hidden] means display:none, and a transition
    // cannot run from an unrendered element.
    expect(chip).toMatch(/animation: noteDictationIn/);
  });

  it('is white, not the recording red', () => {
    // Red is the app's capture colour — the pill's dot, the meeting timer — and
    // it means "this is being recorded and will cost you". A note taking
    // dictation is neither, and a red chip beside a half-written note reads as
    // a warning about the note.
    const chip = CSS.slice(CSS.indexOf('.notes-dictation {'), CSS.indexOf('.notes-dictation-bars'));
    expect(chip).not.toMatch(/255, 69, 58/);
    const bars = CSS.slice(CSS.indexOf('.notes-dictation-bars i'));
    expect(bars.slice(0, 300)).toMatch(/background: rgba\(255, 255, 255/);
  });

  it('is a waveform and nothing else', () => {
    // A dot, a word and a clock were each tried here. All three LABEL the state;
    // the bars SHOW it, and showing it is the whole job.
    expect(HTML).toMatch(/id="noteDictationBars"/);
    expect(HTML, 'no text in the chip').not.toMatch(/noteDictationLabel/);
    expect(PANEL).not.toMatch(/textContent = '(Listening|Stopped)'/);
    expect(CSS).not.toMatch(/notes-dictation-label/);
  });

  /**
   * IT ALSO CLAIMED DICTATIONS THAT WERE GOING SOMEWHERE ELSE.
   *
   * "The editor is open" was the gate, and dictation is global: far more often
   * it is aimed at another app with the strip sitting open behind it. A
   * waveform pulsing on a note receiving none of it is a confident, wrong claim
   * about where the words are landing.
   */
  it('only appears when the dictation is landing in this note', () => {
    const fn = PANEL.slice(PANEL.indexOf('function targetsThisNote'), PANEL.indexOf('function show(mode)'));
    // The panel is on screen…
    expect(fn).toMatch(/editorPanel\?\.classList\.contains\('open'\)/);
    // …this window has focus, which it does not while speaking at another app…
    expect(fn).toMatch(/document\.hasFocus\(\)/);
    // …and the caret is actually in the note.
    expect(fn).toMatch(/activeElement/);
    expect(fn).toMatch(/titleInput|bodyEditor/);
    const show = PANEL.slice(PANEL.indexOf('function show(mode)'), PANEL.indexOf('function hide()'));
    expect(show).toMatch(/if \(!targetsThisNote\(\)\) return;/);
  });

  /**
   * A dot said "on", which the user already suspects. A clock answered a
   * question nobody has mid-sentence. Bars moving with the voice answer the one
   * that matters while dictating — can it hear me — so a dead microphone shows
   * immediately rather than at the end, when the note turns out to be empty.
   */
  describe('the waveform is the pill\'s, not a second one', () => {
    it('binds a bar row instead of creating an analyser', () => {
      expect(PANEL).toMatch(/QMWave\?\.bind\(barNodes/);
      expect(PANEL).toMatch(/QMWave\?\.unbind\(barNodes\)/);
      // The whole point: no stream, no analyser, no second animation loop.
      expect(PANEL).not.toMatch(/createAnalyser|getUserMedia|requestAnimationFrame/);
    });

    it('releases the row on every way out', () => {
      // Bound rows are painted every frame for as long as something drives the
      // loop; a row left bound after the editor closes is a hidden element
      // being written to forever.
      const hide = PANEL.slice(PANEL.indexOf('function hide()'), PANEL.indexOf('window.stripAPI.onDictationState'));
      expect(hide).toMatch(/_unbind\(\)/);
      expect(hide).toMatch(/el\.hidden = true/);
      // …and closing the editor goes through the same door.
      expect(PANEL).toMatch(/noteEditorBack'\)\?\.addEventListener\('click', \(\) => \{ hide\(\); _hideSaved\(\); \}\)/);
    });

    it('sizes the row for a chip rather than reusing a taller preset', () => {
      // QMWave.PILL is 4→26px and STRIP is 3→18px; both overflow a line of
      // 11px text.
      expect(PANEL).toMatch(/const BARS = \{ min: 3, span: 9 \}/);
    });
  });

  it('carries no elapsed timer', () => {
    // Removed deliberately: a number counting up next to the words being
    // dictated is movement competing with the writing, and the question it
    // answers is not one anybody has mid-sentence.
    expect(HTML).not.toMatch(/noteDictationTime/);
    expect(PANEL).not.toMatch(/setInterval/);
    expect(CSS).not.toMatch(/notes-dictation-time/);
    expect(HTML, 'and no pulsing dot competing with the bars').not.toMatch(/notes-dictation-dot/);
    // No lingering "Stopped" state either — with no text there is nothing to
    // hold on screen, so the chip just goes. Scoped to the dictation block:
    // _showSaved legitimately owns a setTimeout of its own.
    const dict = PANEL.slice(PANEL.indexOf("getElementById('noteDictation')"));
    expect(dict).not.toMatch(/setTimeout|setInterval/);
  });
});

/**
 * "AUTO SAVED" WAS A LABEL, NOT A CONFIRMATION.
 *
 * _showSaved() made the chip visible and nothing ever hid it, and openEditor lit
 * it for any note that had an id — so it appeared the moment an existing note
 * opened, before a character was typed, and stayed lit for the rest of the
 * session. A confirmation that is always on screen confirms nothing: the one
 * moment it means something looks exactly like every other moment.
 */
describe('the saved chip is an event', () => {
  it('takes itself away again — with a fade, not a light switch', () => {
    const fn = PANEL.slice(PANEL.indexOf('function _showSaved'), PANEL.indexOf('async function _saveNow'));
    // A class toggle: the ease lives in CSS, and an inline visibility on top of
    // it would turn the fade back into a snap.
    expect(fn).toMatch(/classList\.add\('show'\)/);
    expect(fn).toMatch(/setTimeout\(/);
    expect(fn).toMatch(/classList\.remove\('show'\)/);
    expect(fn).not.toMatch(/style\.visibility/);
    const css = CSS.slice(CSS.indexOf('.notes-saved {'));
    expect(css).toMatch(/transition: opacity/);
  });

  it('the hidden attribute actually hides the dictation chip', () => {
    // .notes-dictation sets display:inline-flex, and a class outranks the UA's
    // [hidden]{display:none} — so the waveform sat on screen permanently while
    // its attribute said hidden. The page-wide rule is what makes `el.hidden`
    // mean what it says.
    const LAYOUT = read('css/strip/02-layout.css');
    expect(LAYOUT).toMatch(/\[hidden\] \{ display: none !important; \}/);
  });

  it('every collapsed rung follows the tint slider — bar, hover, dictation', () => {
    // Round one changed the state-listening ground and the tint STILL jumped,
    // because that rule never won: the luminosity floor outranks it, and the
    // silent bar has a rule of its own. The slider now feeds the two rules that
    // actually paint — the floor (hover, dictation, every capsule rung) and the
    // bar — so pill → expand → strip is one continuous colour, and the old
    // fixed values survive only as fallbacks where the slider never spoke.
    const MORPH = read('css/surface-morph.css');
    expect(MORPH, 'the floor').toMatch(
      /\.pill\.surface:not\(\.is-panel\):not\(\.is-bar\) \{\n\s+background: var\(--qm-glass-shade, rgba\(255, 255, 255, 0\.07\)\) !important;/
    );
    // The bar has NO ground of its own: its old `transparent !important`
    // out-specified the shade rule, which is exactly how it escaped the slider.
    const barRule = MORPH.slice(MORPH.indexOf(':not(.qm-morphing) .surface.is-bar {'));
    expect(barRule.slice(0, barRule.indexOf('}')), 'the silent bar declares no background')
      .not.toMatch(/background:/);
    // …and no state rung reintroduces a ground of its own to lose with.
    expect(MORPH).not.toMatch(/state-listening[^}]*background: var\(--qm-glass-shade, rgba\(255, 255, 255, 0\.18\)/);
  });

  it('does not re-arm itself on every keystroke-triggered save', () => {
    // Each save restarts the window rather than stacking timers, or a burst of
    // saves leaves one firing after the chip was legitimately shown again.
    const fn = PANEL.slice(PANEL.indexOf('function _showSaved'), PANEL.indexOf('async function _saveNow'));
    expect(fn).toMatch(/clearTimeout\(_savedHideTimer\)/);
  });

  it('opening a note is not a save', () => {
    // The old line: savedChip.style.visibility = note?.id != null ? ... — which
    // is what made it look permanent.
    expect(PANEL).not.toMatch(/note\?\.id != null \? 'visible' : 'hidden'/);
    expect(HTML, 'no inline visibility for the fade to fight').not.toMatch(/noteSavedChip" style/);
    const open = PANEL.slice(PANEL.indexOf('_cameFromViewer = fromViewer'), PANEL.indexOf('_closeAllPanels()'));
    expect(open).toMatch(/_hideSaved\(\)/);
  });
});

/**
 * …AND THE WAVEFORM PULSED OVER TEXT THAT WENT SOMEWHERE ELSE.
 *
 * The indicator above was honest about the mic being live, but the words still
 * travelled the ordinary dictation path: on macOS that activates the frontmost
 * APP and ⌘V's into it. The strip is a non-activating NSPanel — it can hold the
 * caret without its app ever becoming frontmost — so "frontmost app" is
 * whatever sits behind the strip, the editor the user came from. Dictating into
 * the open note pasted into VS Code / iMessage / the last focused app, while
 * the note's own waveform pulsed as if the words were landing there.
 *
 * The fix routes the finished transcript into the note FIRST when the caret is
 * there, and only falls back to the paste when it is not — so nothing is ever
 * dropped.
 */
describe('a dictation aimed at the open note lands in the note', () => {
  const PILL  = read('ipc/pill.js');
  const STRIP = read('ipc/strip.js');
  const STATE = read('lib/appState.js');

  it('main offers the text to the note before pasting it out', () => {
    // The offer must come BEFORE the external paste, or the note only ever gets
    // a copy of what already went to the wrong window.
    const route = PILL.indexOf('_routeDictationToStripNote(textToPaste)');
    const paste = PILL.indexOf('pasteTextAndRestoreClipboard(textToPaste, restored');
    expect(route).toBeGreaterThan(-1);
    expect(paste).toBeGreaterThan(route);
  });

  it('only asks when the note actually holds the caret', () => {
    // The gate is the mirror the renderer keeps — without it every dictation
    // aimed at another app would pay a round-trip to a note that is not open.
    const fn = PILL.slice(PILL.indexOf('function _routeDictationToStripNote'), PILL.indexOf('function _routeDictationToStripNote') + 900);
    expect(fn).toMatch(/state\.stripNoteIsDictationTarget/);
    expect(fn).toMatch(/win\.isDestroyed\(\)/);
  });

  it('never swallows the text — a silent or refusing note falls back to paste', () => {
    const fn = PILL.slice(PILL.indexOf('function _routeDictationToStripNote'), PILL.indexOf('function _routeDictationToStripNote') + 1400);
    // A timeout resolves false (paste), and the renderer's own "no" resolves
    // false (paste). The early return only happens on a confirmed insert.
    expect(fn).toMatch(/setTimeout\(\(\) => finish\(false\)/);
    expect(PILL).toMatch(/if \(await _routeDictationToStripNote\(textToPaste\)\) \{/);
  });

  it('the note re-checks the caret before it inserts — the mirror can be stale', () => {
    const h = PANEL.slice(PANEL.indexOf('onInsertDictation'), PANEL.indexOf('onInsertDictation') + 400);
    expect(h).toMatch(/targetsThisNote\(\)/);
    expect(h).toMatch(/dictationInserted\(id, ok\)/);
  });

  it('insertion fires the input event the autosave listens for', () => {
    // execCommand('insertText') and the manual-range fallback both dispatch
    // `input`, so a spoken note saves exactly like a typed one.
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
