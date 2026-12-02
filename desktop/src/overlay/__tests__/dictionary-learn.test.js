import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');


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

async function correct({ before = '', pasted, final, atEnter = '' }) {
  cards = [];
  data.dictionary = [];
  logs.length = 0;
  field.text = before + pasted;
  dc.trackPaste(pasted, null);
  field.text = final;
  for (const fn of keydown) fn({ keycode: 0x1f });
  await vi.advanceTimersByTimeAsync(400);
  field.text = atEnter;
  for (const fn of handlers['_dict-enter-pressed']) fn();
  await vi.advanceTimersByTimeAsync(800);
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
    ['I have a call with gofsco tomorrow.', 'I have a call with Gofsco tomorrow.', 'Gofsco', 'gofsco'],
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
    expect(await (await correct({ pasted: 'Mods.', final: 'MODHS' })).add()).toEqual([{ word: 'MODHS' }]);
  });
});
