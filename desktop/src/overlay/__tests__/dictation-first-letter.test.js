import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire as __cr } from 'module';
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

let handlers, pill, macField;

beforeAll(() => {
  handlers = {};
  const fakeElectron = {
    ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; }, on: () => {}, removeListener: () => {}, removeHandler: () => {} },
    clipboard: { readText: () => '', writeText: () => {} },
    app: { getPath: () => '/tmp', isPackaged: false, getVersion: () => '0' },
    screen: { getPrimaryDisplay: () => ({ workArea: {} }) },
  };
  const load = Module._load;
  Module._load = function (req) { return req === 'electron' ? fakeElectron : load.apply(this, arguments); };
  macField = { before: null };
  require.cache[require.resolve(path.join(D, 'lib/macSelection.js'))] = {
    id: 'macSelection', loaded: true,
    exports: { textBeforeCaret: () => macField.before, frontmostAppName: () => null, readSelection: () => null },
  };
  const log = console.log; console.log = () => {};
  try {
    pill = require(path.join(D, 'ipc/pill.js'));
    pill.register({ store: { get: (_k, d) => d, set: () => {} }, windowManager: {}, conversationMatcher: {},
      isAnyPillRecording: () => false, addDictionaryWord: () => {}, logDictationPair: async () => {} });
  } finally { console.log = log; }
});

async function dictate(raw, before, after = '') {
  macField.before = before;
  const cp = require('child_process');
  const execFile = cp.execFile;
  cp.execFile = (_cmd, _args, _opts, cb) => cb(null, `${before}${after}\n`, '');
  const plat = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  try { pill.captureFieldContext(); } finally { Object.defineProperty(process, 'platform', plat); cp.execFile = execFile; }
  await new Promise((r) => setTimeout(r, 0));
  const log = console.log; console.log = () => {};
  try {
    const r = await handlers['local-cleanup']({}, { rawText: raw, confidence: 0.95, appContext: 'Google Chrome — Gmail', isDict: true });
    expect(r.fast).toBe(true);
    return r.text;
  } finally { console.log = log; }
}

describe('the first letter, on the fast path', () => {
  it('an empty reply: the capital Nova left off is added', async () => {
    expect(await dictate('thanks for sending this over, I will take a look today.', '')).toBe('Thanks for sending this over, I will take a look today.');
  });

  it('a reply with a signature and the quoted thread BELOW the caret keeps its capital', async () => {
    expect(await dictate('Thanks for sending this over.', '', '\n\n--\nSami')).toBe('Thanks for sending this over.');
    expect(await dictate('Thanks for sending this over.', '', '\n\nOn Thu, Oct 23, 2026 at 3:10 PM Priya <priya@example.com> wrote:\n> Here is the deck'))
      .toBe('Thanks for sending this over.');
  });

  it('a new paragraph after the greeting starts a sentence', async () => {
    expect(await dictate('thanks for the update.', 'Hi Priya,\n\n')).toBe('Thanks for the update.');
  });

  it('carrying on a sentence flows in lowercase, but "I" stays "I"', async () => {
    expect(await dictate('And then we can meet on Friday.', 'I finished the draft')).toBe('and then we can meet on Friday.');
    expect(await dictate('I will send it tonight.', 'I finished the draft and')).toBe('I will send it tonight.');
  });
});

describe('wired', () => {
  it('macOS reads the text before the caret natively, never the end of the whole field', () => {
    const src = readFileSync(path.join(D, 'ipc/pill.js'), 'utf8');
    const cap = src.slice(src.indexOf('function _captureFieldContext()'), src.indexOf('function _pushDictationHistory('));
    expect(cap).toContain("before = require('../lib/macSelection').textBeforeCaret(500);");
    expect(cap).not.toMatch(/AXValue" of el/);
    expect(src).toContain("const _case = _sharedServerModule('dictationCase');");
    expect(src).toContain('text = _case.applyCaretCase(text, fieldContext);');
    expect(readFileSync(path.join(D, 'scripts/stage-server.js'), 'utf8')).toContain("'dictationCase.js'");
    expect(ships('server/dictationCase.js')).toBe(true);
  });

  it('macSelection.textBeforeCaret copies only the stretch before the caret', () => {
    const src = readFileSync(path.join(D, 'lib/macSelection.js'), 'utf8');
    const fn = src.slice(src.indexOf('function textBeforeCaret('), src.indexOf('function focusedFrame('));
    expect(fn).toContain('axRange = _copyAttr(focused, _kSelRange);');
    expect(fn).toContain('_AXUIElementCopyParameterizedAttributeValue(focused, _kStringForRange, want, out)');
    expect(fn).toMatch(/if \(loc === 0\) return '';/);
  });
});
