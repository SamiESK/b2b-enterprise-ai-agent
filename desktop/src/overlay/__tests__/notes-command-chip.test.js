import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * "If I'm in the notes and it's command mode, the voice chip needs to be
 * highlighted just like the pill, the same blue. Dictation can stay the way it
 * is." (2026-10-29)
 *
 * Both hotkeys light the notes editor's listening chip, through one broadcast
 * that said only "recording". A command spoken over a note looked exactly like
 * dictation into it. Main now names the mode, and the chip wears the pill's
 * command light for a command.
 */
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const require = createRequire(import.meta.url);

describe('main says which mode is recording (lib/dictationState.js)', () => {
  const state = require('../../../lib/appState');
  const { setDictationRecording, dictationMode } = require('../../../lib/dictationState');
  let sent;
  const win = () => ({ isDestroyed: () => false, webContents: { send: (ch, data) => sent.push([ch, data]) } });

  beforeEach(() => {
    sent = [];
    state.mainWindow = win();
    state.miniStripWindow = win();
    setDictationRecording(false);
    sent = [];
  });

  it('a command is "command" to both notes editors, dictation is "dictation"', () => {
    setDictationRecording(true, 'command');
    expect(sent).toEqual([
      ['dictation:state', { recording: true, mode: 'command' }],
      ['dictation:state', { recording: true, mode: 'command' }],
    ]);
    expect(dictationMode()).toBe('command');
    sent = [];
    setDictationRecording(false);
    expect(sent[0]).toEqual(['dictation:state', { recording: false, mode: null }]);
    sent = [];
    setDictationRecording(true, 'dictation');
    expect(sent[0]).toEqual(['dictation:state', { recording: true, mode: 'dictation' }]);
  });

  it('a follow-up is a command, as the pill treats it; no mode is dictation', () => {
    setDictationRecording(true, 'follow-up');
    expect(sent[0][1].mode).toBe('command');
    setDictationRecording(false);
    sent = [];
    setDictationRecording(true);
    expect(sent[0][1].mode).toBe('dictation');
  });

  it('says nothing when neither the recording nor its mode changed', () => {
    setDictationRecording(true, 'command');
    sent = [];
    setDictationRecording(true, 'command');
    setDictationRecording(false);
    setDictationRecording(false);
    expect(sent.map(([, d]) => d.recording)).toEqual([false, false]);   // one change, two windows
  });

  it('the hotkey start names the mode it starts', () => {
    expect(read('lib/shortcuts.js')).toMatch(/setDictationRecording\(true, config\.mode\);/);
  });
});

describe('both notes chips wear the pill\'s command blue for a command', () => {
  it('the strip\'s notes editor (src/strip/notes-panel.js)', () => {
    const PANEL = read('src/strip/notes-panel.js');
    expect(PANEL).toMatch(/onDictationState\(\(\{ recording, mode \} = \{\}\) => \{\s*if \(recording\) show\(mode\); else hide\(\);/);
    expect(PANEL).toMatch(/el\.classList\.toggle\('is-command', mode === 'command'\);/);
    expect(PANEL).toMatch(/el\.classList\.remove\('is-command'\);/);
  });

  it('the main window\'s notes editor (src/overlay/notes.js)', () => {
    const NOTES = read('src/overlay/notes.js');
    expect(NOTES).toMatch(/onDictationState\(\(\{ recording, mode \} = \{\}\) => \{\s*if \(recording\) show\(mode\); else hide\(\);/);
    expect(NOTES).toMatch(/el\.classList\.toggle\('is-command', mode === 'command'\);/);
    expect(NOTES).toMatch(/el\.classList\.remove\('is-live', 'is-command'\);/);
  });

  // The same blue as the pill, not a near miss: the rim, inner glow and outer
  // glow colours are read from the pill's own command rule.
  const rule = (css, selector) => {
    const i = css.indexOf(selector);
    expect(i, `${selector} exists`).toBeGreaterThan(-1);
    return css.slice(i, css.indexOf('}', i));
  };
  const colours = (block) => (block.match(/rgba\([^)]*\)/g) || []).map((c) => c.replace(/\s+/g, ''));
  const PILL = colours(rule(read('css/surface-morph.css'), '.pill.mode-command.state-processing {'));

  for (const [label, file, selector] of [
    ['strip', 'css/strip/12-notes.css', '.notes-dictation.is-command {'],
    ['main window', 'css/overlay/23-notes.css', '.nt-dictation.is-command {'],
  ]) {
    it(`${label}: rim, inner glow and outer glow in the pill's colours, and no fill`, () => {
      const block = rule(read(file), selector);
      expect(colours(block)).toEqual(PILL);
      expect(block).toMatch(/background: transparent;/);
      expect(block).toMatch(/border-color: transparent;/);
      expect(block).toMatch(/inset 0 0 0 1\.5px/);
    });
  }

  it('dictation keeps the neutral chip', () => {
    expect(rule(read('css/strip/12-notes.css'), '.notes-dictation {')).toMatch(/background: rgba\(255, 255, 255, 0\.07\);/);
    expect(rule(read('css/overlay/23-notes.css'), '.nt-dictation {')).toMatch(/background: rgba\(255, 255, 255, 0\.07\);/);
  });
});
