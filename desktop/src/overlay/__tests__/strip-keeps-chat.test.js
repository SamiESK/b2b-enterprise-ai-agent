/**
 * The strip keeps its chat through a close, and shows the new chats main
 * decides on (lib/stripChat.js).
 *
 * 2026-11-04, from the user: "if i have a chat about a conversation, minimize
 * the strip then open the mini strip again, it opened a new chat. empty chat …
 * it should continue there but all the way down at the end of the
 * conversation."
 *
 * The minimize button and the hotkey closed the strip with 'strip-reset',
 * which emptied the thread; the reopen rebuilt it from the server's active
 * conversation, which a strip chat never sets (the desktop sends its own hist_
 * id). The behaviour on the real page is scripts/strip-scroll-probe.js (red on
 * the old tree: "0 of 7 exchanges after the close"); this holds the rule, the
 * main-process hook run for real, and the wiring at every entry point.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const between = (src, a, b) => { const i = src.indexOf(a); expect(i, `missing: ${a}`).toBeGreaterThan(-1); const j = src.indexOf(b, i + a.length); return src.slice(i, j < 0 ? undefined : j); };
const stripChat = require(path.join(D, 'lib/stripChat.js'));

const A = [{ role: 'user', content: 'what did bob say?' }, { role: 'assistant', content: 'He asked about Friday.' }];
const B = [{ role: 'user', content: 'and before that?' }, { role: 'assistant', content: 'The venue.' }];

describe('the rule (lib/stripChat.js)', () => {
  it('a thread the strip shows continues, whatever app is behind it', () => {
    expect(stripChat.priorForTyped({ shown: A, kept: B, sameApp: false })).toBe(A);
    expect(stripChat.priorForTyped({ shown: A, kept: B, sameApp: true })).toBe(A);
  });

  it("main's copy, which the person cannot see, continues only in the same app", () => {
    expect(stripChat.priorForTyped({ shown: [], kept: B, sameApp: true })).toBe(B);
    expect(stripChat.priorForTyped({ shown: [], kept: B, sameApp: false })).toEqual([]);
    expect(stripChat.priorForTyped({})).toEqual([]);
  });

  it('a request with no prior turns starts a new chat only while one is open', () => {
    expect(stripChat.startsNewChat({ prior: [], sessionMessages: A })).toBe(true);
    expect(stripChat.startsNewChat({ prior: B, sessionMessages: A })).toBe(false);
    expect(stripChat.startsNewChat({ prior: [], sessionMessages: [] })).toBe(false);
    expect(stripChat.startsNewChat({})).toBe(false);
  });

  it("a new chat resets the session only: the request's own highlight, picture and file stay", () => {
    const st = {
      lastConversation: A.slice(), lastScreenContext: 'Gmail', lastImportedConversationMeta: { id: 'x' },
      lastActiveConversationId: 'hist_1', currentChatSessionId: 'hist_1', sessionMessages: A.slice(), sessionStartTime: 't',
      lastHighlightText: 'the selection', lastScreenCapture: 'png', pendingFileContext: { name: 'a.pdf' },
      pendingHighlightedText: 'the selection',
    };
    stripChat.beginNewChat(st);
    expect(st).toEqual({
      lastConversation: [], lastScreenContext: '', lastImportedConversationMeta: null,
      lastActiveConversationId: null, currentChatSessionId: null, sessionMessages: [], sessionStartTime: null,
      lastHighlightText: 'the selection', lastScreenCapture: 'png', pendingFileContext: { name: 'a.pdf' },
      pendingHighlightedText: 'the selection',
    });
  });
});

// ── state.startNewStripChat, the real one (ipc/conversations.js) ─────────────
let state, handlers = {}, sent = [], store;
beforeAll(() => {
  const ipcMain = { on: (ch, fn) => { handlers[ch] = fn; }, handle: (ch, fn) => { handlers[ch] = fn; }, removeHandler() {} };
  const fakeElectron = {
    ipcMain, nativeImage: { createFromBuffer: () => ({ isEmpty: () => true }) },
    app: { getPath: () => '/tmp', isPackaged: false, on() {}, getVersion: () => '0' },
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getAllDisplays: () => [] },
    BrowserWindow: Object.assign(function () {}, { getAllWindows: () => [], getFocusedWindow: () => null }),
    net: {}, shell: {}, clipboard: {},
  };
  const load = Module._load;
  Module._load = function (req) { return req === 'electron' ? fakeElectron : load.apply(this, arguments); };
  const data = {};
  store = { get: (k, d) => (k in data ? data[k] : d), set: (k, v) => { data[k] = v; }, delete: (k) => { delete data[k]; }, store: data };
  state = require(path.join(D, 'lib/appState.js'));
  const nop = async () => {};
  const log = console.log; console.log = () => {};
  try {
    require(path.join(D, 'ipc/conversations.js')).register({
      store, saveConversation: nop, deleteConversation: nop, clearConversations: nop, clearMemories: nop,
      clearSnippets: nop, clearDictionary: nop, clearNotes: nop, clearMeetings: nop, clearReminders: nop,
      mergeUserSettings: nop, resetQuickDotPromptsAPI: nop, getActiveConversation: nop, startNewConversation: nop,
      setActiveConversation: nop, clearActiveConversation: nop, submitTicket: nop, getTickets: nop,
      getSubscription: nop, chatViaAPI: nop, streamAICommand: nop,
    });
  } finally { console.log = log; }
  state.miniStripWindow = { isDestroyed: () => false, webContents: { send() {} } };
  state.sendToWindow = (w, ch) => { if (w === state.miniStripWindow) sent.push(ch); };
});

const quiet = (fn) => { const l = console.log; console.log = () => {}; try { return fn(); } finally { console.log = l; } };

describe('a new chat main decides on', () => {
  it('saves the open chat to history, starts the session over, then tells the strip', () => {
    sent = []; store.set('chatHistory', []);
    Object.assign(state, {
      sessionMessages: A.slice(), currentChatSessionId: 'hist_old', lastActiveConversationId: 'hist_old',
      lastConversation: A.slice(), lastScreenContext: 'WhatsApp', sessionStartTime: new Date().toISOString(),
      lastHighlightText: 'kept for this request',
    });
    expect(quiet(() => state.startNewStripChat('test'))).toBe(true);
    const saved = store.get('chatHistory', []).find((h) => h.id === 'hist_old');
    expect(saved && saved.messages).toEqual(A);
    expect(state.sessionMessages).toEqual([]);
    expect(state.currentChatSessionId).toBe(null);
    expect(state.lastActiveConversationId).toBe(null);   // nothing for the server to reload the old thread by
    expect(state.lastConversation).toEqual([]);
    expect(state.lastHighlightText).toBe('kept for this request');
    expect(sent[sent.length - 1]).toBe('strip-new-chat');
  });

  it('does nothing when no chat is open', () => {
    sent = [];
    Object.assign(state, { sessionMessages: [], currentChatSessionId: null });
    expect(quiet(() => state.startNewStripChat('test'))).toBe(false);
    expect(sent).toEqual([]);
  });

  it('a data wipe clears the strip too: its chat outlives a close now', async () => {
    sent = [];
    await quiet(() => handlers['clear-all-data']());
    expect(sent).toContain('strip-new-chat');
    expect(read('ipc/conversations.js').match(/'strip-new-chat'|"strip-new-chat"/g).length).toBeGreaterThanOrEqual(3); // the hook and both wipes
  });
});

describe('closing never ends the chat', () => {
  const WM = read('lib/windowManager.js');
  const collapse = between(WM, 'function collapseStrip(', '\nfunction isMainWindowVisible(');

  it('the close sends a tidy-up once the window lands, and nothing sends the old reset', () => {
    expect(collapse).toMatch(/function collapseStrip\(store, \{ tidy = false, animateOut = false, onCollapsed \} = \{\}\)/);
    expect(collapse).toMatch(/if \(tidy\) \{ try \{ win\.webContents\.send\('strip-closed'\); \} catch \{\} \}/);
    for (const f of ['lib/windowManager.js', 'ipc/strip.js', 'ipc/pill.js', 'preload-strip.js', 'src/strip/ipc-handlers.js']) {
      expect(read(f), f).not.toMatch(/send\(\s*['"]strip-reset['"]|on\(\s*['"]strip-reset['"]|onStripReset|reset: true/);
    }
  });

  it('the minimize button and the hotkey close with it; the pill icon as before', () => {
    expect(between(read('ipc/strip.js'), 'ipcMain.on("close-strip"', '\n  });\n')).toMatch(/collapseStrip\(store, \{ tidy: true \}\);/);
    expect(between(WM, 'function togglePill(', '\nfunction ')).toMatch(/collapseStrip\(store, \{ tidy: true, animateOut: true \}\);/);
    expect(between(read('ipc/pill.js'), 'ipcMain.on("pill-close-strip"', '\n  });\n')).toMatch(/windowManager\.collapseStrip\(store\);/);
  });

  it("the strip's close handler drops only what belonged to that opening", () => {
    const h = between(read('src/strip/ipc-handlers.js'), 'window.stripAPI.onStripClosed?.(', '});');
    expect(h).toMatch(/clearFileBadge\(\)/);
    expect(h).toMatch(/_clearPasteLatch\(\)/);
    expect(h).toMatch(/clearFadeTimer\(\)/);
    expect(h).not.toMatch(/setConversation|clearConvThread|setActiveConversationId|setOriginalScreenContext|closeMeetingNotesView|transcriptInput|cmdInput|_qm_setState/);
  });

  it('the preload carries the close and the new chat, and no reset', () => {
    const p = read('preload-strip.js');
    expect(p).toMatch(/onStripClosed: \(cb\) => ipcRenderer\.on\("strip-closed", \(\) => cb\(\)\),/);
    expect(p).toMatch(/onNewChat: +\(cb\) => ipcRenderer\.on\("strip-new-chat", \(\) => cb\(\)\),/);
  });
});

describe('what the AI gets matches what the strip shows', () => {
  it('a typed question carries the thread on screen (and the app is still noted)', () => {
    const t = between(read('ipc/strip.js'), 'ipcMain.on("strip-text-command"', 'const MATCHER_TIMEOUT_MS');
    expect(t).toMatch(/const priorConversation = require\('\.\.\/lib\/stripChat'\)\.priorForTyped\(\{\s*shown: rendererConv\.map/);
    expect(t).toMatch(/sameApp: _focusTracker\.shouldContinueConversation\(_focusTracker\.getFocusedAppName\(\)\),/);
  });

  it('a spoken command that starts fresh starts a new chat BEFORE its question reaches the strip', () => {
    const h = between(read('ipc/pill.js'), 'ipcMain.on("pill-start-stream"', 'const startStreaming = async');
    const decide = h.indexOf('const pillConversation = shouldContinueConversation(getFocusedAppName())');
    // Only a take with words: a silent one asks nothing, so it ends no chat.
    const fresh = h.indexOf("if (transcript && pillConversation.length === 0) {\n      try { state.startNewStripChat?.(");
    const queue = h.indexOf('state._pendingStripUserMessage = transcript;');
    const open = h.indexOf('windowManager.expandStrip(');
    expect(decide).toBeGreaterThan(-1);
    expect(fresh).toBeGreaterThan(decide);
    expect(queue).toBeGreaterThan(fresh);
    expect(open).toBeGreaterThan(fresh);
    expect(h.match(/const pillConversation =/g)).toHaveLength(1);
  });

  it('"Ask QuickMind" on a selection starts a new chat before its question is queued', () => {
    const ask = between(read('lib/windowManager.js'), 'case M.ASK: {', 'default:');
    expect(ask.indexOf("state.startNewStripChat?.('Ask QuickMind on a selection')")).toBeGreaterThan(-1);
    expect(ask.indexOf('state.startNewStripChat')).toBeLessThan(ask.indexOf('state._pendingStripUserMessage ='));
    const svc = between(read('ipc/auth.js'), 'function handleAskUrl(url) {', '\n  }');
    expect(svc.indexOf("state.startNewStripChat?.('Ask QuickMind service')")).toBeGreaterThan(-1);
    expect(svc.indexOf('state.startNewStripChat')).toBeLessThan(svc.indexOf('state._pendingStripUserMessage ='));
  });

  it("main's new chat clears the strip as the + does, without telling main to forget again", () => {
    const a = read('src/strip/actions.js');
    const fn = between(a, 'export function startNewChat({ fromMain = false } = {}) {', '\n}\n');
    expect(fn).toMatch(/if \(fromMain && \(isProc \|\| cur === S\.THINKING\)\) return false;/);
    expect(fn).toMatch(/if \(!fromMain\) \{\s*try \{ window\.stripAPI\.saveConversation\(\[\]\); \} catch \{\}\s*try \{ window\.stripAPI\.clearConv\(\); \} catch \{\}\s*\}/);
    expect(a).toMatch(/document\.getElementById\('discardBtn'\)\.addEventListener\('click', \(\) => \{ startNewChat\(\); \}\);/);
    // (the note in front is recorded first: it comes back if the AI changes it,
    // notes-live-update.test.js)
    expect(read('src/strip/ipc-handlers.js')).toMatch(/window\.stripAPI\.onNewChat\?\.\(\(\) => \{[\s\S]{0,300}?try \{ noteOnScreenAtCommand\(\); \} catch \{[^}]*\}\s*try \{ startNewChat\(\{ fromMain: true \}\); \} catch \{\}\s*\}\);/);
  });
});
