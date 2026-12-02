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

describe('main has a dictation signal to send', () => {
  it('owns the flag in one place instead of five', () => {
    expect(DICTSTATE).toMatch(/function setDictationRecording/);
    expect(DICTSTATE).toMatch(/state\.floatingPillRecording = next/);
  });

  it('leaves no direct assignment behind to bypass the broadcast', () => {
    for (const [name, src] of [['pill.js', PILL], ['shortcuts.js', SHORTCUTS]]) {
      expect(src, `${name} assigns the flag directly`).not.toMatch(/state\.floatingPillRecording\s*=/);
      expect(src, `${name} routes through the setter`).toMatch(/setDictationRecording\(/);
    }
  });

  it('broadcasts on change and says nothing when unchanged', () => {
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
    expect(HTML).toMatch(/nt-dictation-bars/);
    expect(HTML, 'the dot is gone').not.toMatch(/nt-dictation-dot/);
    expect(HTML, 'the label is gone').not.toMatch(/ntDictationLabel/);
    expect(NOTES, 'no label text').not.toMatch(/'(Listening|Stopped)'/);
    expect(CSS).toMatch(/@keyframes ntWave/);
    expect(HTML, 'no timer element').not.toMatch(/ntDictationTime/);
    expect(NOTES, 'no interval driving one').not.toMatch(/setInterval/);
  });

  it('the bars are driven by the real mic level, with a canned fallback', () => {
    expect(NOTES).toMatch(/onDictationLevel/);
    expect(NOTES).toMatch(/paint\(Number\(lvl\)/);
    expect(NOTES).toMatch(/is-live/);
    expect(CSS).toMatch(/@keyframes ntWave/);
    expect(CSS).toMatch(/\.nt-dictation\.is-live[^}]*animation: none/);
  });

  it('only shows while Notes is the visible view', () => {
    expect(NOTES).toMatch(/notesVisible/);
    expect(NOTES).toMatch(/classList\.contains\('active'\)/);
    expect(NOTES).toMatch(/function show\(mode\) \{\s*if \(!notesVisible\(\)\) return;/);
  });


  it('shows only while Notes is the visible view, and hides on leave', () => {
    expect(NOTES).toMatch(/function show\(mode\) \{\s*if \(!notesVisible\(\)\) return;/);
    expect(NOTES).toMatch(/if \(!notesVisible\(\)\) hide\(\)/);
  });

  it('uses hidden rather than a display style', () => {
    expect(NOTES).not.toMatch(/el\.style\.display/);
  });

  it('respects reduced motion', () => {
    expect(CSS).toMatch(/prefers-reduced-motion: reduce/);
  });
});
