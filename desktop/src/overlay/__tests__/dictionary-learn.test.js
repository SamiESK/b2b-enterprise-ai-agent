import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * A NAME FIXED BY HAND AFTER DICTATION IS OFFERED FOR THE DICTIONARY.
 *
 * 2026-11-05, from the user: "I said the dictation, and it typed in the word
 * "MODHS" … I went to a section, changed the "MOD" to what I wanted, and then
 * hit enter. I expected it to actually put it in my dictionary, because it
 * checks what got pasted and what got sent … Same thing I did for "Gofsco," but
 * it didn't trigger."
 *
 * Three things kept the card from ever showing:
 *  · a dictation of one or two words shares no WORDS with its own correction
 *    ("Mods" → "MODHS" is 0% the same), and the diff skipped anything under 50%
 *    as "Text too different";
 *  · a name heard as two words ("Mod HS", "Go FSCO") and joined into one was
 *    paired word by word, half with nothing;
 *  · the diff compares words in lowercase, so "Gofsco" → "GOFSCO" read as no
 *    change at all.
 *
 * The real lib/dictionaryCorrection.js on the macOS path, as the user did it: the
 * paste lands, the user retypes the word (the 300 ms typing read), presses
 * Enter, and a send-on-Enter app clears the box. Stand-ins: Electron's ipcMain,
 * the keyboard hook, the card (ipc/pill notify) and osascript, which answers in
 * the script's own "ok|<text>" / "empty|<app>" form.
 *
 * The card still ASKS: nothing is written until Add is pressed.
 */

const handlers = {};
const ipcMain = {
  on(ch, fn) { (handlers[ch] = handlers[ch] || []).push(fn); },
  handle(ch, fn) { handlers[ch] = [fn]; },
};
const keydown = [];
const hook = { uIOhook: { on(ev, fn) { if (ev === 'keydown') keydown.push(fn); } }, UiohookKey: {} };
let cards = [];
const pill = { notify(opts, onAction) { cards.push({ opts, onAction }); } };
const field = { app: 'Messages', text: '' };
const data = {};
const store = { get: (k, d) => (k in data ? data[k] : d), set: (k, v) => { data[k] = v; } };
const logs = [];

let dc, cp, realExecFile, realLoad, platform;

beforeAll(() => {
  platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  realLoad = Module._load;
  Module._load = function (req) {
    if (req === 'electron') return { ipcMain };
    if (req === 'uiohook-napi') return hook;
    if (req === '../ipc/pill') return pill;
    return realLoad.apply(this, arguments);
  };
  cp = require('child_process');
  realExecFile = cp.execFile;
  // The focused field, as the osascript in _readFieldText reports it.
  cp.execFile = (file, args, opts, cb) => {
    const reply = field.text ? `ok|${field.text}` : `empty|${field.app}`;
    setTimeout(() => cb(null, `${reply}\n`, ''), 40);
  };
  dc = require(path.join(D, 'lib/dictionaryCorrection.js'));
  dc.init({ store, addDictionaryWord: async (word, from) => ({ id: `srv_${word}`, word, ...(from ? { sounds_like: from } : {}) }) });
});

afterAll(() => {
  cp.execFile = realExecFile;
  Module._load = realLoad;
  Object.defineProperty(process, 'platform', platform);
});

beforeEach(() => {
  vi.useFakeTimers();
  const keep = (...a) => { logs.push(a.map(String).join(' ')); };
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'warn').mockImplementation(keep);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Paste, retype, Enter. `before` is text the user had typed before dictating. */
async function correct({ before = '', pasted, final, atEnter = '' }) {
  cards = [];
  data.dictionary = [];
  logs.length = 0;
  field.text = before + pasted;              // the paste lands
  dc.trackPaste(pasted, null);               // ipc/pill.js, after the paste
  field.text = final;                        // the user retypes the word…
  for (const fn of keydown) fn({ keycode: 0x1f });
  await vi.advanceTimersByTimeAsync(400);    // …and pauses: the typing read
  field.text = atEnter;                      // Enter; a send-on-Enter app clears the box
  for (const fn of handlers['_dict-enter-pressed']) fn();
  await vi.advanceTimersByTimeAsync(800);    // the live read, and a re-read if mid-edit
  return {
    titles: cards.map((c) => c.opts.title),
    heard: cards.map((c) => c.opts.sub),
    written: (store.get('dictionary', []) || []).map((w) => w.word),
    why: logs.filter((l) => l.startsWith('[Dictionary]')).join('\n'),
    async add() {
      for (const c of cards) c.onAction('add');
      await vi.advanceTimersByTimeAsync(50);
      return store.get('dictionary', []).map(({ word, from }) => (from ? { word, from } : { word }));
    },
  };
}

const ask = (word) => `Add “${word}” to your dictionary?`;

describe('the report: a dictation that was only the name, retyped and sent', () => {
  it.each([
    ['Mods.', 'MODHS', 'Mods'],
    ['mods', 'MODHS', 'mods'],
    ['MOD.', 'MODHS', 'MOD'],
    ['Mod HS.', 'MODHS', 'Mod HS'],
    ['MOD HS.', 'MODHS', 'MOD HS'],
    ['Go FSCO.', 'GOFSCO', 'Go FSCO'],
    ['Golfsco.', 'Gofsco', 'Golfsco'],
    ['Gofsco.', 'GOFSCO', 'Gofsco'],
  ])('"%s" retyped as "%s" is offered', async (pasted, final, heard) => {
    const r = await correct({ pasted, final });
    expect(r.titles, r.why).toEqual([ask(final)]);
    expect(r.heard).toEqual([`heard as “${heard}”`]);
  });

  it('after text the user typed first ("Hey team, " then the dictated name)', async () => {
    const r = await correct({ before: 'Hey team, ', pasted: 'Mods.', final: 'Hey team, MODHS' });
    expect(r.titles, r.why).toEqual([ask('MODHS')]);
  });

  it('in an app where Enter does not send (the box still holds the text)', async () => {
    const r = await correct({ pasted: 'Mods.', final: 'MODHS', atEnter: 'MODHS' });
    expect(r.titles, r.why).toEqual([ask('MODHS')]);
  });
});

describe('the same fixes inside a longer dictation', () => {
  it.each([
    ['Can you send the deck to Mod HS today?', 'Can you send the deck to MODHS today?', 'MODHS', 'Mod HS'],
    ['I have a call with MOD tomorrow.', 'I have a call with MODHS tomorrow.', 'MODHS', 'MOD'],
    ['I have a call with Golfsco tomorrow.', 'I have a call with Gofsco tomorrow.', 'Gofsco', 'Golfsco'],
    ['I have a call with Gofsco tomorrow.', 'I have a call with GOFSCO tomorrow.', 'GOFSCO', 'Gofsco'],
    // A capital given mid-sentence makes a name.
    ['I have a call with gofsco tomorrow.', 'I have a call with Gofsco tomorrow.', 'Gofsco', 'gofsco'],
    // The respelling this feature was first built for still works.
    ["My wife's name is Aya Alaiza", "My wife's name is Aya Aleiza", 'Aleiza', 'Alaiza'],
  ])('"%s" → "%s"', async (pasted, final, word, heard) => {
    const r = await correct({ pasted, final });
    expect(r.titles, r.why).toEqual([ask(word)]);
    expect(r.heard).toEqual([`heard as “${heard}”`]);
  });
});

describe('what is not offered', () => {
  it.each([
    ['a capital at the start of the dictation (grammar, not spelling)', 'gofsco is on the call.', 'Gofsco is on the call.'],
    ['a common word put in capitals', 'I said ok.', 'I said OK.'],
    ['a common word for a common word', 'Their.', 'There'],
    ['a dictation replaced with something else', 'Mods.', 'Thanks for the update'],
    ['a reading caught mid-word', 'Mods.', 'MOD', 'MOD'],
    ['the classic half-typed name', "My wife's name is Aya Alaiza", "My wife's name is Aya Alai", "My wife's name is Aya Alai"],
    ['nothing changed', 'Mod HS.', 'Mod HS.'],
  ])('%s', async (_label, pasted, final, atEnter = '') => {
    const r = await correct({ pasted, final, atEnter });
    expect(r.titles, r.why).toEqual([]);
  });
});

describe('the card asks; Add writes', () => {
  it('nothing is in the dictionary until Add; a joined name keeps how it was heard as its spelling rule', async () => {
    const r = await correct({ pasted: 'Go FSCO.', final: 'GOFSCO' });
    expect(r.written).toEqual([]);
    expect(await r.add()).toEqual([{ word: 'GOFSCO', from: 'go fsco' }]);
  });

  it('a capitalization fix is the word alone: its casing is the rule', async () => {
    const r = await correct({ pasted: 'Gofsco.', final: 'GOFSCO' });
    expect(r.written).toEqual([]);
    expect(await r.add()).toEqual([{ word: 'GOFSCO' }]);
  });

  it('a respelled rare word keeps the misheard spelling; a common one does not', async () => {
    expect(await (await correct({ pasted: 'Golfsco.', final: 'Gofsco' })).add()).toEqual([{ word: 'Gofsco', from: 'golfsco' }]);
    // "mods" is an everyday word: rewriting it in every dictation would hijack it.
    expect(await (await correct({ pasted: 'Mods.', final: 'MODHS' })).add()).toEqual([{ word: 'MODHS' }]);
  });
});
