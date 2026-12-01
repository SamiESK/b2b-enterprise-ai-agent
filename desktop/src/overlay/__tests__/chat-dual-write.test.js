import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const ROOT = path.resolve(D, '..');
const require_ = createRequire(import.meta.url);
const { mergeCloudHistory, fingerprint, prefer } = require_(path.join(D, 'lib', 'historyMerge.js'));
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8').replace(/^\s*\/\/.*$/gm, '');

/**
 * One chat showed up twice in Chats — "Prayer for Success" and
 * "--- دعاء وتضرع", the same messages under two ids with two titles. The
 * server saved the exchange under an id it minted; the desktop uploaded the
 * same exchange under its own; each generated a title. These pin the three
 * pieces of the fix: the id is settled before the first request, the desktop
 * upload defers to the server's save, and the history merge collapses any
 * twins that already exist.
 */

const conv = (id, first, ts, extra = {}) => ({
  id, title: extra.title || first, timestamp: ts, lastInteractedAt: ts,
  messages: [{ role: 'user', content: first }, { role: 'assistant', content: 'ok' }], ...extra,
});

describe('history merge collapses twins of one conversation', () => {
  it('two ids, two titles, same first message in the same minute → one row, the server-minted one', () => {
    const cloud = [
      conv('qm_1', 'اللهم يفتحها عليك', '2026-09-09T09:38:10Z', { title: 'Prayer for Success' }),
      conv('hist_1', 'اللهم يفتحها عليك', '2026-09-09T09:38:12Z', { title: '--- دعاء وتضرع' }),
    ];
    const out = mergeCloudHistory(cloud, []);
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('qm_1');
    expect(out[0].title).toBe('Prayer for Success');
  });

  it('the fingerprint is the first user message, not the title', () => {
    const a = conv('a', 'hello there', '2026-09-09T09:38:10Z', { title: 'One' });
    const b = conv('b', 'hello there', '2026-09-09T09:38:50Z', { title: 'Two' });
    expect(fingerprint(a)).toBe(fingerprint(b));
    const c = conv('c', 'hello there', '2026-09-09T09:39:10Z', { title: 'One' });
    expect(fingerprint(a)).not.toBe(fingerprint(c)); // a minute apart is a new chat
  });

  it('a longer thread beats a shorter one when neither is server-minted', () => {
    const short = conv('hist_a', 'x', '2026-09-09T09:00:00Z');
    const long = { ...conv('hist_b', 'x', '2026-09-09T09:00:05Z'), messages: [...short.messages, { role: 'user', content: 'more' }, { role: 'assistant', content: 'yes' }] };
    expect(prefer(short, long).id).toBe('hist_b');
  });

  it('cloud wins on an id it knows; local-only survives; newest first; capped', () => {
    const cloud = [conv('qm_1', 'a', '2026-09-09T09:00:00Z', { title: 'Cloud title' })];
    const local = [conv('qm_1', 'a', '2026-09-09T09:00:00Z', { title: 'Stale local title' }), conv('hist_2', 'b', '2026-09-09T10:00:00Z')];
    const out = mergeCloudHistory(cloud, local, { max: 5 });
    expect(out.map((h) => h.id)).toEqual(['hist_2', 'qm_1']);
    expect(out[1].title).toBe('Cloud title');
    expect(mergeCloudHistory([], Array.from({ length: 10 }, (_, i) => conv(`h${i}`, `m${i}`, `2026-09-09T0${i % 10}:00:00Z`)), { max: 3 })).toHaveLength(3);
  });

  it('is the one rule both sync sites use', () => {
    expect(read('desktop/ipc/auth.js')).toContain("require('../lib/historyMerge').mergeCloudHistory(cloud, local)");
    expect(read('desktop/main.js')).toContain("require('./lib/historyMerge').mergeCloudHistory(cloud, local)");
    expect(read('desktop/main.js')).not.toMatch(/\.slice\(0, 60\)\}\|\$\{minute\}/);
  });
});

describe('the overlay settles its thread id before the first request', () => {
  const src = read('desktop/ipc/conversations.js');
  // The send handler alone: the Continue handler after it (an answer at its
  // length limit) runs on the thread whose id the send already settled.
  const send = src.slice(src.indexOf("ipcMain.on('overlay-chat:send'"), src.indexOf("ipcMain.on('overlay-chat:continue'"));

  it('mints the id, sends it, and caches under it — never the strip\'s session', () => {
    expect(send).toMatch(/if \(!_overlayChatConvId\) _overlayChatConvId = `qm_\$\{Date\.now\(\)\}_/);
    expect(send).toMatch(/conversationId: _sendConvId,/);
    expect(send).toMatch(/saveToChatHistory\(_overlayChatHistory, null, store, \{ sessionId: _overlayChatConvId \|\| _sendConvId \}\)/);
    expect(send).not.toMatch(/conversationId: _overlayChatConvId \|\| undefined/);
  });
});

describe('the desktop upload yields to the server\'s save', () => {
  const src = read('desktop/ipc/conversations.js');

  it('the cloud upload is deferred, and a conversation_saved for the id cancels it and takes the title', () => {
    expect(src).toMatch(/const CLOUD_SAVE_DELAY_MS = 4000;/);
    expect(src).toMatch(/_pendingCloud\.set\(id, setTimeout\(\(\) => _cloudSaveNow\(id\), CLOUD_SAVE_DELAY_MS\)\)/);
    expect(src).toMatch(/function _cloudSaveNow\(id\) \{[\s\S]*?if \(_serverSaved\.has\(id\)\) return;/);
    expect(src).toMatch(/state\.noteServerConversationSaved = function noteServerConversationSaved\(serverId, title/);
    // saveToChatHistory no longer uploads inline.
    const fn = src.slice(src.indexOf('function saveToChatHistory'), src.indexOf('ipcMain.handle("get-chat-history"'));
    expect(fn).not.toMatch(/saveConversation\(/);
    expect(fn).not.toMatch(/_generateSummary\(/);
    expect(fn).toMatch(/_scheduleCloudSave\(sessionId\);/);
  });

  it('every stream that hears conversation_saved reports it — overlay, strip (both loops), pill', () => {
    expect(src).toMatch(/state\.noteServerConversationSaved\(event\.conversationId, event\.title, \{ localId: _sendConvId \}\)/);
    const strip = read('desktop/ipc/strip.js');
    expect(strip.match(/state\.noteServerConversationSaved\?\.\((event|ev)\.conversationId, (event|ev)\.title/g)).toHaveLength(2);
    expect(read('desktop/ipc/pill.js')).toMatch(/state\.noteServerConversationSaved\?\.\(event\.conversationId, event\.title/);
  });

  it('a "---" rule the model prepends does not become the title', () => {
    expect(src).toMatch(/\.replace\(\/\^\[-–—\\s\]\+\|\[-–—\\s\]\+\$\/g, ''\)/);
  });
});
