import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const HTML      = read('overlay.html');
const NOTES     = read('src/overlay/notes.js');
const CSS       = read('css/overlay/23-notes.css');
const PRELOAD   = read('preload.js');
const DICTSTATE = read('lib/dictationState.js');
const PILL      = read('ipc/pill.js');
const SHORTCUTS = read('lib/shortcuts.js');

/**
 * NOTHING IN NOTES SAID IT WAS LISTENING.
 *
 * Notes is written by voice more than anything else in the app, and the only
 * "we are recording" signal was the floating pill — a separate window, usually
 * behind this one, never where the eye is while dictating into a note.
 *
 * The reason it could not be drawn is the interesting part: there was no signal
 * to draw. `state.floatingPillRecording` was assigned directly in five places
 * across two files and broadcast nowhere, while preload.js carried an
 * `onDictationStart` binding for a `dictation-start` channel THAT NOTHING HAS
 * EVER SENT — a listener wired to silence, which reads as a feature that exists.
 */
describe('main has a dictation signal to send', () => {
  it('owns the flag in one place instead of five', () => {
    expect(DICTSTATE).toMatch(/function setDictationRecording/);
    expect(DICTSTATE).toMatch(/state\.floatingPillRecording = next/);
  });

  it('leaves no direct assignment behind to bypass the broadcast', () => {
    // The failure mode is a sixth setter that quietly does not notify.
    for (const [name, src] of [['pill.js', PILL], ['shortcuts.js', SHORTCUTS]]) {
      expect(src, `${name} assigns the flag directly`).not.toMatch(/state\.floatingPillRecording\s*=/);
      expect(src, `${name} routes through the setter`).toMatch(/setDictationRecording\(/);
    }
  });

  it('broadcasts on change and says nothing when unchanged', () => {
    // unchanged = the same recording AND the same mode (command or dictation)
    expect(DICTSTATE).toMatch(/if \(state\.floatingPillRecording === next && _mode === nextMode\) return/);
    expect(DICTSTATE).toMatch(/'dictation:state'/);
  });

  it('exposes the channel the renderer can actually receive', () => {
    expect(PRELOAD).toMatch(/onDictationState: \(cb\) => ipcRenderer\.on\("dictation:state"/);
  });
});

describe('the Notes indicator', () => {
  it('exists in the title row, hidden until it has something to say', () => {
    expect(HTML).toMatch(/id="ntDictation"[^>]*hidden/);
    const row = HTML.slice(HTML.indexOf('nt-title-row'), HTML.indexOf('nt-body-editor'));
    expect(row, 'lives in the title row, not over the editor').toMatch(/id="ntDictation"/);
  });

  it('is a waveform, matching the mini strip — no dot, no label', () => {
    // Same design as the strip: white bars on neutral glass. The overlay has no
    // dictation analyser (that lives in the strip window), so the bars are a
    // canned CSS wave rather than audio-reactive, but the look is the strip's.
    expect(HTML).toMatch(/nt-dictation-bars/);
    expect(HTML, 'the dot is gone').not.toMatch(/nt-dictation-dot/);
    expect(HTML, 'the label is gone').not.toMatch(/ntDictationLabel/);
    expect(NOTES, 'no label text').not.toMatch(/'(Listening|Stopped)'/);
    expect(CSS).toMatch(/@keyframes ntWave/);
    expect(HTML, 'no timer element').not.toMatch(/ntDictationTime/);
    expect(NOTES, 'no interval driving one').not.toMatch(/setInterval/);
  });

  it('the bars are driven by the real mic level, with a canned fallback', () => {
    // The strip's analyser level is relayed here (dictation:level) and drives the
    // bar heights; the CSS wave only shows when no level is arriving.
    expect(NOTES).toMatch(/onDictationLevel/);
    expect(NOTES).toMatch(/paint\(Number\(lvl\)/);
    expect(NOTES).toMatch(/is-live/);
    expect(CSS).toMatch(/@keyframes ntWave/);              // fallback still exists
    expect(CSS).toMatch(/\.nt-dictation\.is-live[^}]*animation: none/);  // …suppressed when live
  });

  it('only shows while Notes is the visible view', () => {
    // Dictation is global. This chip is about THIS editor, so it shows only
    // when Notes is on screen.
    expect(NOTES).toMatch(/notesVisible/);
    expect(NOTES).toMatch(/classList\.contains\('active'\)/);
    expect(NOTES).toMatch(/function show\(mode\) \{\s*if \(!notesVisible\(\)\) return;/);
  });


  it('shows only while Notes is the visible view, and hides on leave', () => {
    expect(NOTES).toMatch(/function show\(mode\) \{\s*if \(!notesVisible\(\)\) return;/);
    expect(NOTES).toMatch(/if \(!notesVisible\(\)\) hide\(\)/);
  });

  it('uses hidden rather than a display style', () => {
    // The host page's reset makes [hidden] !important; a display style can be
    // overridden and leave the chip half-present.
    expect(NOTES).not.toMatch(/el\.style\.display/);
  });

  it('respects reduced motion', () => {
    expect(CSS).toMatch(/prefers-reduced-motion: reduce/);
  });
});
