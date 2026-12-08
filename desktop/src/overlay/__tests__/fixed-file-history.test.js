import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Module, { createRequire } from 'node:module';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const require_ = createRequire(import.meta.url);
const settle = () => new Promise((ok) => setTimeout(ok, 0));
const until = async (ok) => { for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5)); };

const FIRST = { type: 'pptx', filename: 'plan.pptx', title: 'Plan', slides: [{ title: 'Next quarter', bullets: ['A first point that runs on far past the edge of the slide box and has to be made shorter'] }] };
const FIXED = { type: 'pptx', filename: 'plan.pptx', title: 'Plan', slides: [{ title: 'Next quarter', bullets: ['A shorter first point'] }] };
const OTHER = { type: 'docx', filename: 'notes.docx', title: 'Notes', sections: [{ heading: 'One', body: 'Text' }] };
const block = (spec) => `[FILE]${JSON.stringify(spec)}[/FILE]`;
const sent = (spec, fixed) => ({ filename: spec.filename, mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', base64: 'UEsDBA==', size: 4, spec, ...(fixed ? { fixed: true } : {}) });
const NOTE = '\n\nOne slide still has more text than fits.';
const specsIn = (text) => [...String(text).matchAll(/\[FILE\]([\s\S]*?)\[\/FILE\]/g)].map((m) => JSON.parse(m[1]));

describe('the block swap', () => {
  let F;
  beforeAll(() => { F = require_(path.join(D, 'lib', 'fixedFile.js')); });

  it('puts the fixed file in place of the block the answer came with, and leaves the words around it', () => {
    const text = `Here is the deck.\n\n${block(FIRST)}${NOTE}`;
    expect(F.withFixedFile(text, sent(FIXED, true))).toBe(`Here is the deck.\n\n${block(FIXED)}${NOTE}`);
  });

  it('with two blocks in one answer it changes the first, the one the server makes the file from', () => {
    const text = `${block(FIRST)}\n\nAnd the notes:\n\n${block(OTHER)}`;
    const out = F.withFixedFile(text, sent(FIXED, true));
    expect(specsIn(out)).toEqual([FIXED, OTHER]);
    expect(out).toBe(`${block(FIXED)}\n\nAnd the notes:\n\n${block(OTHER)}`);
  });

  it('a file that was not fixed leaves the answer exactly as it was', () => {
    const raw = `Here.\n\n[FILE]{"type":"pptx", "filename":"plan.pptx",\n "title":"Plan"}[/FILE]`;
    expect(F.withFixedFile(raw, sent(FIRST, false))).toBe(raw);
    expect(F.withFixedFile(raw, { filename: 'plan.pptx', fixed: true })).toBe(raw);
    expect(F.withFixedFile(raw, { filename: 'plan.pptx', fixed: true, spec: 'not a spec' })).toBe(raw);
    expect(F.withFixedFile(raw, { filename: 'plan.pptx', fixed: true, spec: [FIXED] })).toBe(raw);
    expect(F.withFixedFile(raw, null)).toBe(raw);
    expect(F.withFixedFile(raw, undefined)).toBe(raw);
  });

  it('text with no finished block is left alone, and nothing but text comes back', () => {
    expect(F.withFixedFile('No file here.', sent(FIXED, true))).toBe('No file here.');
    expect(F.withFixedFile(`Cut off: [FILE]{"type":"pptx"`, sent(FIXED, true))).toBe('Cut off: [FILE]{"type":"pptx"');
    expect(F.withFixedFile(null, sent(FIXED, true))).toBe('');
    expect(F.withFixedFile(undefined, null)).toBe('');
  });

  it('doing it twice changes nothing more, so it is safe before and after the last words arrive', () => {
    const once = F.withFixedFile(`${block(FIRST)}${NOTE}`, sent(FIXED, true));
    expect(F.withFixedFile(once, sent(FIXED, true))).toBe(once);
    const early = F.withFixedFile(`Here. [FILE]{"type":"pp`, sent(FIXED, true));
    expect(F.withFixedFile(`${early}tx","filename":"plan.pptx"}[/FILE]${NOTE}`, sent(FIXED, true))).toBe(`Here. ${block(FIXED)}${NOTE}`);
  });

  it('a spec with a dollar sign or a closing tag in its text is written as it is', () => {
    const odd = { ...FIXED, title: 'Costs in $& and $1, see [/FILE]' };
    expect(specsIn(F.withFixedFile(block(FIRST), sent(odd, true)).replace('see [/FILE]"', 'see"'))[0].title).toBe('Costs in $& and $1, see');
    expect(F.withFixedFile(block(FIRST), sent(odd, true))).toBe(block(odd));
  });

  it('an answer already saved gets the fixed file too, in every list that holds it', () => {
    const chat = [{ role: 'user', content: 'a deck' }, { role: 'assistant', content: `${block(FIRST)}${NOTE}` }];
    const session = [{ role: 'user', content: 'a deck' }, { role: 'assistant', content: `${block(FIRST)}${NOTE}`, sources: [{ n: 1 }] }];
    const earlier = [{ role: 'assistant', content: block(FIRST) }, { role: 'user', content: 'thanks' }];
    expect(F.keepInSaved(sent(FIXED, true), chat, session, earlier, null)).toBe(true);
    expect(chat[1].content).toBe(`${block(FIXED)}${NOTE}`);
    expect(session[1]).toEqual({ role: 'assistant', content: `${block(FIXED)}${NOTE}`, sources: [{ n: 1 }] });
    expect(earlier[0].content).toBe(block(FIRST));
    expect(F.keepInSaved(sent(FIXED, true), chat, session)).toBe(false);
    expect(F.keepInSaved(sent(FIRST, false), [{ role: 'assistant', content: block(OTHER) }])).toBe(false);
  });
});

describe('the fixed file is what the app keeps', () => {
  const handlers = {};
  const payloads = [];
  const toStrip = [];
  const toMain = [];
  let state; let store; let load; let events; let log; let warn;

  const answerWith = (file, { lateFile = false } = {}) => {
    const text = `Here is the deck.\n\n${block(FIRST)}`;
    const chunks = [text.slice(0, 30), text.slice(30, 90), text.slice(90)].map((content) => ({ type: 'chunk', content }));
    const ready = { type: 'file_ready', file };
    const note = { type: 'chunk', content: NOTE };
    return lateFile ? [...chunks, note, { type: 'done' }, ready] : [...chunks, ready, note, { type: 'done' }];
  };
  const fire = (channel, arg) => handlers[channel][0]({}, arg);
  const history = () => store.get('chatHistory', []);
  const lastAnswer = (messages) => [...messages].reverse().find((m) => m.role === 'assistant').content;

  beforeAll(() => {
    log = console.log; warn = console.warn;
    console.log = () => {}; console.warn = () => {};
    const ipcMain = {
      on: (ch, fn) => { (handlers[ch] = handlers[ch] || []).push(fn); },
      handle: (ch, fn) => { (handlers[ch] = handlers[ch] || []).push(fn); },
      removeHandler() {}, removeListener() {}, once() {},
    };
    const fakeElectron = {
      ipcMain, nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
      app: { getPath: () => '/tmp', isPackaged: false, on() {}, getVersion: () => '0', getName: () => 'test' },
      screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 }, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 1 }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 }, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 1 }) },
      BrowserWindow: Object.assign(function () {}, { getAllWindows: () => [], getFocusedWindow: () => null }),
      net: {}, shell: {}, clipboard: { readText: () => '', writeText() {} }, systemPreferences: {}, powerMonitor: { on() {} }, globalShortcut: { register() {}, unregister() {} }, dialog: {}, Notification: function () {},
    };
    load = Module._load;
    Module._load = function (req) { return req === 'electron' ? fakeElectron : load.apply(this, arguments); };
    const data = {};
    store = { get: (k, d) => (k in data ? data[k] : d), set: (k, v) => { data[k] = v; }, delete: (k) => { delete data[k]; }, store: data };
    state = require_(path.join(D, 'lib/appState.js'));
    const nop = async () => {};
    const streamAICommand = (payload) => {
      payloads.push(JSON.parse(JSON.stringify(payload)));
      const list = events;
      return (async function* run() { for (const e of list) { await settle(); yield e; } }());
    };
    const { saveToChatHistory } = require_(path.join(D, 'ipc/conversations.js')).register({
      store, saveConversation: nop, deleteConversation: nop, clearConversations: nop, clearMemories: nop,
      clearSnippets: nop, clearDictionary: nop, clearNotes: nop, clearMeetings: nop, clearReminders: nop,
      mergeUserSettings: nop, resetQuickDotPromptsAPI: nop, getActiveConversation: nop, startNewConversation: nop,
      setActiveConversation: nop, clearActiveConversation: nop, submitTicket: nop, getTickets: nop,
      getSubscription: nop, chatViaAPI: nop, streamAICommand,
    });
    const conversationMatcher = { findMatch: async () => null, findBestMatch: async () => null, match: async () => null, appendExchange() {} };
    require_(path.join(D, 'ipc/strip.js')).register({ store, conversationMatcher, streamAICommand, checkHealth: async () => true, saveToChatHistory });
    const windowManager = new Proxy({}, { get: () => () => {} });
    require_(path.join(D, 'ipc/pill.js')).register({
      store, windowManager, conversationMatcher, streamAICommand, transcribeAudioViaAPI: nop, chatViaAPI: nop,
      addDictionaryWord: nop, saveToChatHistory, isAnyPillRecording: () => false, warmDictation: nop, logDictationPair: nop,
    });
    const win = (out) => ({
      isDestroyed: () => false, isMinimized: () => false, isVisible: () => true, restore() {}, show() {}, focus() {},
      getBounds: () => ({ x: 0, y: 0, width: 600, height: 400 }), setBounds() {}, setIgnoreMouseEvents() {},
      webContents: { send: (ch, d) => out.push([ch, d]), isDestroyed: () => false, isLoading: () => false },
    });
    state.mainWindow = win(toMain);
    state.miniStripWindow = win(toStrip);
    state.sendToWindow = (w, ch, d) => { if (w && w.webContents) w.webContents.send(ch, d); };
  });

  afterAll(() => { Module._load = load; console.log = log; console.warn = warn; });

  beforeEach(() => {
    payloads.length = 0; toStrip.length = 0; toMain.length = 0;
    store.set('chatHistory', []);
    Object.assign(state, {
      sessionMessages: [], lastConversation: [], currentChatSessionId: null, lastActiveConversationId: null,
      sessionStartTime: null, lastScreenContext: '', screenContextEnabled: false, selectedAppSpecs: [], pillViewMode: 'expanded',
      pendingFileContext: null, lastImportedConversationMeta: null,
    });
  });

  describe('the chat window', () => {
    const ask = async (text) => {
      const before = toMain.filter(([ch]) => ch === 'overlay-chat:done').length;
      fire('overlay-chat:send', { text, screenCtx: false });
      await until(() => toMain.filter(([ch]) => ch === 'overlay-chat:done').length > before && history().length > 0);
      await settle();
    };

    it('saves the fixed block, gives it to the history card, and sends it with the next question', async () => {
      fire('overlay-chat:new');
      events = answerWith(sent(FIXED, true));
      await ask('Make a deck for next quarter');
      expect(toMain.find(([ch]) => ch === 'overlay-chat:file-ready')[1].spec).toEqual(FIXED);
      const [entry] = history();
      expect(lastAnswer(entry.messages)).toBe(`Here is the deck.\n\n${block(FIXED)}${NOTE}`);
      const card = await fire('get-history-messages', { id: entry.id });
      expect(specsIn(lastAnswer(card))).toEqual([FIXED]);

      events = [{ type: 'chunk', content: 'Done.' }, { type: 'done' }];
      await ask('Make the title shorter');
      const follow = payloads[payloads.length - 1];
      const earlier = follow.conversationHistory.filter((m) => m.role === 'assistant');
      expect(earlier.length).toBe(1);
      expect(specsIn(earlier[0].content)).toEqual([FIXED]);
      expect(JSON.stringify(follow)).not.toContain('far past the edge');
    });

    it('keeps the answer as it came when the file was not fixed', async () => {
      fire('overlay-chat:new');
      events = answerWith(sent(FIRST, false));
      await ask('Make a deck for next quarter');
      expect(lastAnswer(history()[0].messages)).toBe(`Here is the deck.\n\n${block(FIRST)}${NOTE}`);
    });
  });

  describe('the strip', () => {
    const ask = async (command, conversation = []) => {
      const before = toStrip.filter(([ch]) => ch === 'strip-stream-done').length;
      fire('strip-text-command', { command, screenContext: '', conversation });
      await until(() => toStrip.filter(([ch]) => ch === 'strip-stream-done').length > before);
      for (let i = 0; i < 6; i++) await settle();
      return toStrip.filter(([ch]) => ch === 'strip-stream-done').pop()[1];
    };

    it('saves the fixed block, shows it, and sends it with the next question', async () => {
      events = answerWith(sent(FIXED, true));
      const done = await ask('Make a deck for next quarter');
      expect(specsIn(done.result)).toEqual([FIXED]);
      expect(specsIn(lastAnswer(done.conversationHistory))).toEqual([FIXED]);
      expect(lastAnswer(state.sessionMessages)).toBe(`Here is the deck.\n\n${block(FIXED)}${NOTE}`);
      expect(lastAnswer(state.lastConversation)).toBe(`Here is the deck.\n\n${block(FIXED)}${NOTE}`);
      const [entry] = history();
      expect(specsIn(lastAnswer(await fire('get-history-messages', { id: entry.id })))).toEqual([FIXED]);

      events = [{ type: 'chunk', content: 'Done.' }, { type: 'done' }];
      await ask('Make the title shorter', done.conversationHistory);
      const follow = payloads[payloads.length - 1];
      expect(specsIn(follow.conversationHistory.find((m) => m.role === 'assistant').content)).toEqual([FIXED]);
      expect(JSON.stringify(follow)).not.toContain('far past the edge');
    });

    it('a fixed file that arrives after the answer was saved is still swapped in and saved again', async () => {
      events = answerWith(sent(FIXED, true), { lateFile: true });
      await ask('Make a deck for next quarter');
      expect(lastAnswer(state.sessionMessages)).toBe(`Here is the deck.\n\n${block(FIXED)}${NOTE}`);
      expect(lastAnswer(state.lastConversation)).toBe(`Here is the deck.\n\n${block(FIXED)}${NOTE}`);
      expect(specsIn(lastAnswer(history()[0].messages))).toEqual([FIXED]);
    });

    it('keeps the answer as it came when the file was not fixed', async () => {
      events = answerWith(sent(FIRST, false));
      await ask('Make a deck for next quarter');
      expect(lastAnswer(history()[0].messages)).toBe(`Here is the deck.\n\n${block(FIRST)}${NOTE}`);
    });
  });

  describe('a spoken question', () => {
    const say = async (transcript, conversation = []) => {
      const before = toStrip.filter(([ch]) => ch === 'strip-stream-done').length;
      fire('pill-start-stream', { screenContext: '', highlightedText: '', transcript, mode: 'command', conversation });
      await until(() => toStrip.filter(([ch]) => ch === 'strip-stream-done').length > before);
      for (let i = 0; i < 6; i++) await settle();
      return toStrip.filter(([ch]) => ch === 'strip-stream-done').pop()[1];
    };

    it('saves the fixed block, shows it, and sends it with the next question', async () => {
      events = answerWith(sent(FIXED, true));
      const done = await say('Make a deck for next quarter');
      expect(specsIn(done.result)).toEqual([FIXED]);
      expect(lastAnswer(state.lastConversation)).toBe(`Here is the deck.\n\n${block(FIXED)}${NOTE}`);
      expect(lastAnswer(state.sessionMessages)).toBe(`Here is the deck.\n\n${block(FIXED)}${NOTE}`);
      const [entry] = history();
      expect(specsIn(lastAnswer(await fire('get-history-messages', { id: entry.id })))).toEqual([FIXED]);

      events = [{ type: 'chunk', content: 'Done.' }, { type: 'done' }];
      await say('Make the title shorter', done.conversationHistory);
      const follow = payloads[payloads.length - 1];
      expect(specsIn(follow.conversationHistory.find((m) => m.role === 'assistant').content)).toEqual([FIXED]);
      expect(JSON.stringify(follow)).not.toContain('far past the edge');
    });

    it('a fixed file that arrives after the answer was saved is still swapped in and saved again', async () => {
      events = answerWith(sent(FIXED, true), { lateFile: true });
      await say('Make a deck for next quarter');
      expect(lastAnswer(state.lastConversation)).toBe(`Here is the deck.\n\n${block(FIXED)}${NOTE}`);
      expect(specsIn(lastAnswer(history()[0].messages))).toEqual([FIXED]);
    });
  });
});

describe('every path that saves an answer uses the one helper', () => {
  it('the chat window, the strip and a spoken question, for a new answer and for the rest of a cut one', () => {
    const c = read('ipc/conversations.js');
    const s = read('ipc/strip.js');
    const p = read('ipc/pill.js');
    for (const src of [c, s, p]) {
      expect(src).toContain("require('../lib/fixedFile')");
      expect(src).not.toMatch(/\[FILE\]\$\{JSON\.stringify/);
    }
    expect(c.match(/withFixedFile\(/g).length).toBe(2);
    expect(s.match(/withFixedFile\(/g).length).toBe(5);
    expect(p.match(/withFixedFile\(/g).length).toBe(2);
    expect(s).toContain('keepInSaved(');
    expect(p).toContain('keepInSaved(');
  });
});
