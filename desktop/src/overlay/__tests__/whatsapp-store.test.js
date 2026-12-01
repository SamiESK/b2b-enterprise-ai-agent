// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';

// WhatsApp from its own message store (ADR 0034). 2026-10-28: WhatsApp open on
// Desktop 2, selected in the picker, read as nothing (macOS hides a window on
// another desktop from the accessibility read and from capture), and the model
// said QuickMind was not allowed to read private chats. The user's Mac showed
// the store: ChatStorage.sqlite, plain SQLite, 1,444 messages in 100 chats,
// these columns (ZWAMESSAGE: ZISFROMME ZMESSAGETYPE ZCHATSESSION ZGROUPMEMBER
// ZMEDIAITEM ZMESSAGEDATE ZFROMJID ZPUSHNAME ZTEXT …; ZWACHATSESSION: ZHIDDEN
// ZREMOVED ZLASTMESSAGEDATE ZCONTACTJID ZPARTNERNAME …). The fixture below is
// built with them, and the reader's own SQL runs on it through node:sqlite (the
// app runs the same SQL through the Mac's sqlite3).

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const S = require_(path.join(D, 'lib', 'whatsappStore.js'));
const { unreadNote } = require_(path.join(D, 'lib', 'unreadNote.js'));

let sqlite;
try { sqlite = require_('node:sqlite'); } catch { sqlite = null; }
const nodeQuery = async (file, sql) => {
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all().map((r) => ({ ...r })); } finally { db.close(); }
};

const APPLE = 978307200;
const at = (iso) => Date.parse(iso) / 1000 - APPLE;   // Core Data seconds
const NOW = new Date('2026-10-28T18:00:00Z');

function buildStore(file, { full = true } = {}) {
  const db = new sqlite.DatabaseSync(file);
  db.exec(`
    CREATE TABLE ZWACHATSESSION (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZARCHIVED INTEGER, ZHIDDEN INTEGER,
      ZREMOVED INTEGER, ZSESSIONTYPE INTEGER, ZUNREADCOUNT INTEGER, ZLASTMESSAGEDATE TIMESTAMP, ZCONTACTJID VARCHAR,
      ZLASTMESSAGETEXT VARCHAR, ZPARTNERNAME VARCHAR, ZMESSAGECOUNTER INTEGER);
    CREATE TABLE ZWAMESSAGE (Z_PK INTEGER PRIMARY KEY, Z_ENT INTEGER, Z_OPT INTEGER, ZISFROMME INTEGER, ZMESSAGETYPE INTEGER,
      ZGROUPEVENTTYPE INTEGER, ZCHATSESSION INTEGER, ${full ? 'ZGROUPMEMBER INTEGER, ZMEDIAITEM INTEGER,' : ''}
      ZMESSAGEDATE TIMESTAMP, ZFROMJID VARCHAR, ZPUSHNAME VARCHAR, ZTEXT VARCHAR, ZTOJID VARCHAR);
  `);
  if (full) {
    db.exec(`
      CREATE TABLE ZWAGROUPMEMBER (Z_PK INTEGER PRIMARY KEY, ZCHATSESSION INTEGER, ZCONTACTNAME VARCHAR, ZFIRSTNAME VARCHAR, ZMEMBERJID VARCHAR);
      CREATE TABLE ZWAPROFILEPUSHNAME (Z_PK INTEGER PRIMARY KEY, ZJID VARCHAR, ZPUSHNAME VARCHAR);
      CREATE TABLE ZWAMEDIAITEM (Z_PK INTEGER PRIMARY KEY, ZTITLE VARCHAR);
      INSERT INTO ZWAGROUPMEMBER VALUES (1, 1, 'Dana Cruz', 'Dana', '15550000001@s.whatsapp.net');
      INSERT INTO ZWAGROUPMEMBER VALUES (2, 1, NULL, NULL, '15550000002@s.whatsapp.net');
      INSERT INTO ZWAGROUPMEMBER VALUES (3, 1, NULL, NULL, '15559876543@s.whatsapp.net');
      INSERT INTO ZWAPROFILEPUSHNAME VALUES (1, '15559876543@s.whatsapp.net', 'Mei');
      INSERT INTO ZWAMEDIAITEM VALUES (1, 'storyboard v2');
    `);
  }
  const chat = db.prepare('INSERT INTO ZWACHATSESSION (Z_PK, ZHIDDEN, ZREMOVED, ZLASTMESSAGEDATE, ZCONTACTJID, ZPARTNERNAME) VALUES (?, ?, 0, ?, ?, ?)');
  chat.run(1, 0, at('2026-10-28T15:00:00Z'), '120363000000000001@g.us', 'Clips Hunter');
  chat.run(2, 0, at('2026-10-28T16:00:00Z'), '15551234567@s.whatsapp.net', 'Abe Isleem');
  chat.run(3, 0, at('2026-10-28T17:00:00Z'), 'status@broadcast', null);
  chat.run(4, 1, at('2026-10-28T17:30:00Z'), '15550009999@s.whatsapp.net', 'Old Hidden');
  chat.run(5, 0, at('2026-10-20T10:00:00Z'), '15550001234@s.whatsapp.net', 'WhatsApp');
  const cols = full
    ? '(Z_PK, ZISFROMME, ZMESSAGETYPE, ZCHATSESSION, ZGROUPMEMBER, ZMEDIAITEM, ZMESSAGEDATE, ZFROMJID, ZPUSHNAME, ZTEXT)'
    : '(Z_PK, ZISFROMME, ZMESSAGETYPE, ZCHATSESSION, ZMESSAGEDATE, ZFROMJID, ZPUSHNAME, ZTEXT)';
  const msg = db.prepare(`INSERT INTO ZWAMESSAGE ${cols} VALUES (${full ? '?, ?, ?, ?, ?, ?, ?, ?, ?, ?' : '?, ?, ?, ?, ?, ?, ?, ?'})`);
  const add = (pk, me, ty, chatId, member, media, iso, from, push, text) => (full
    ? msg.run(pk, me, ty, chatId, member, media, at(iso), from, push, text)
    : msg.run(pk, me, ty, chatId, at(iso), from, push, text));
  add(1, 0, 0, 1, 1, null, '2026-10-27T15:00:00Z', '120363000000000001@g.us', null, 'Kickoff is Monday');
  add(2, 1, 0, 1, null, null, '2026-10-27T15:01:00Z', null, null, "I'll draft the brief");
  add(3, 0, 0, 1, 2, null, '2026-10-27T15:02:00Z', '120363000000000001@g.us', 'Raj', 'Sounds good');
  add(4, 0, 6, 1, null, null, '2026-10-27T15:02:30Z', null, null, null);                       // a group event
  add(5, 0, 1, 1, 1, 1, '2026-10-27T15:03:00Z', '120363000000000001@g.us', null, null);           // a photo
  add(6, 0, 0, 1, 3, null, '2026-10-28T15:00:00Z', '15559876543@s.whatsapp.net', null, 'Next day message');
  add(7, 0, 0, 2, null, null, '2026-10-28T15:59:00Z', '15551234567@s.whatsapp.net', null, 'hey');
  add(8, 1, 0, 2, null, null, '2026-10-28T16:00:00Z', null, null, 'hi Abe');
  db.close();
}

let dir; let store; let lean;
beforeAll(() => {
  if (!sqlite) return;
  dir = mkdtempSync(path.join(os.tmpdir(), 'qm-wa-test-'));
  store = path.join(dir, 'ChatStorage.sqlite');
  lean = path.join(dir, 'Lean.sqlite');
  buildStore(store);
  buildStore(lean, { full: false });
});
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
afterEach(() => vi.restoreAllMocks());

const readChat = (opts) => S.readChat({ dbPath: store, query: nodeQuery, now: NOW, ...opts });

describe.skipIf(!sqlite)('reading a chat from the store', () => {
  it('the chat the request names, whole, with who said what', async () => {
    const r = await readChat({ command: 'summarize the clips hunter group for me' });
    expect(r.reason).toBeNull();
    expect(r.chat).toEqual({ name: 'Clips Hunter', how: 'named' });
    expect(r.text).toMatch(/^\[WhatsApp group chat "Clips Hunter", the chat the request names\. Read from WhatsApp's own message store on this Mac, not from its window: the whole conversation stored on this Mac, 5 messages from /);
    expect(r.text).toContain('Dana Cruz: Kickoff is Monday');          // the member's contact name
    expect(r.text).toContain("Me: I'll draft the brief");               // the user
    expect(r.text).toContain('Raj: Sounds good');                       // no contact name: the message's push name
    expect(r.text).toContain('Dana Cruz: [photo] storyboard v2');       // media, with its caption
    expect(r.text).toContain('Mei: Next day message');                  // the profile push name, by the member's JID
    expect((r.text.match(/^— .+ —$/gm) || []).length).toBe(2);         // a heading per day
    expect(r.text.indexOf('Kickoff')).toBeLessThan(r.text.indexOf('Next day message'));   // oldest first
    expect(r.text).toMatch(/\[Other WhatsApp chats on this Mac, most recent first: "Abe Isleem", "WhatsApp"\. Naming one in the request reads it instead\.\]$/);
  });

  it('no chat named and no window to read: the most recently active person or group, never Status or a hidden chat', async () => {
    const r = await readChat({ command: 'what is this conversation about? summarize the entire thing', visibleText: async () => null });
    expect(r.chat).toEqual({ name: 'Abe Isleem', how: 'recent' });
    expect(r.text).toContain("the most recently active chat (the request names none, and no chat could be seen open in WhatsApp's window)");
    expect(r.text).toContain('Abe Isleem: hey');
    expect(r.text).toContain('Me: hi Abe');
    expect(r.text).not.toContain('Old Hidden');
  });

  // The window on this desktop with an older chat open: "this conversation"
  // is that one, not the busiest.
  const WINDOW = [
    'Chats', 'Abe Isleem', 'hi Abe', '4:00 PM', 'Clips Hunter', 'Mei: Next day message',   // the chat list
    'Clips Hunter', 'Dana Cruz', 'Kickoff is Monday', "I'll draft the brief", 'Raj', 'Sounds good', 'Mei', 'Next day message',
  ].join('\n');

  it('no chat named, the window readable: the chat open in it', async () => {
    const r = await readChat({ command: 'summarize this conversation', visibleText: async () => WINDOW });
    expect(r.chat).toEqual({ name: 'Clips Hunter', how: 'open' });
    expect(r.text).toContain('the chat open in WhatsApp\'s window. Read from WhatsApp\'s own message store on this Mac, not from its window: the whole conversation');
  });

  it('the chat list alone shows no chat open; a named chat never reads the window', async () => {
    const listOnly = 'Chats\nAbe Isleem\nhi Abe\nClips Hunter\nMei: Next day message';
    expect((await readChat({ command: 'summarize this', visibleText: async () => listOnly })).chat.how).toBe('recent');
    const visibleText = vi.fn(async () => WINDOW);
    expect((await readChat({ command: 'what did I tell abe', visibleText })).chat.how).toBe('named');
    expect(visibleText).not.toHaveBeenCalled();
    // A window read that throws is no window read.
    expect((await readChat({ command: 'summarize this', visibleText: async () => { throw new Error('AX stalled'); } })).chat.how).toBe('recent');
  });

  it('"WhatsApp" in the request names no chat, a first name does', async () => {
    expect((await readChat({ command: 'summarize this whatsapp chat' })).chat.name).toBe('Abe Isleem');
    expect((await readChat({ command: 'summarize this whatsapp chat' })).chat.how).toBe('recent');
    expect((await readChat({ command: 'what did I tell abe' })).chat).toEqual({ name: 'Abe Isleem', how: 'named' });
  });

  it('a store without the member, push-name and media tables still reads', async () => {
    const r = await S.readChat({ dbPath: lean, query: nodeQuery, now: NOW, command: 'clips hunter' });
    expect(r.reason).toBeNull();
    expect(r.text).toContain('Raj: Sounds good');                       // the message's own push name
    expect(r.text).toContain('A member: Kickoff is Monday');            // nothing names this one
    expect(r.text).toContain('[photo]');
  });

  it('says why when it cannot read: no store, no permission, not a store', async () => {
    expect((await S.readChat({ dbPath: path.join(dir, 'none.sqlite'), query: nodeQuery })).reason).toBe('missing');
    vi.spyOn(require_('fs').promises, 'copyFile').mockRejectedValueOnce(Object.assign(new Error('not permitted'), { code: 'EPERM' }));
    expect((await readChat({})).reason).toBe('permission');
    const junk = path.join(dir, 'junk.sqlite');
    writeFileSync(junk, 'this is not a database');
    expect((await S.readChat({ dbPath: junk, query: nodeQuery })).reason).toBe('unreadable');
  });
});

describe('the transcript', () => {
  const chat = { id: 1, name: 'Clips Hunter', jid: '1@g.us' };
  const rows = Array.from({ length: 300 }, (_, i) => ({
    d: at('2026-10-20T12:00:00Z') + i * 600, me: i % 2, t: `message ${i} ${'x'.repeat(80)}`, ty: 0, push: 'Dana',
  }));

  it('whole when it fits; past the limit the newest messages stay and the header says how many did not fit', () => {
    const whole = S.formatChat({ chat, how: 'named', rows: rows.slice(0, 5), charLimit: 200_000, now: NOW });
    expect(whole).toMatch(/the whole conversation stored on this Mac, 5 messages from/);
    const cut = S.formatChat({ chat, how: 'named', rows, charLimit: 6000, now: NOW });
    expect(cut.length).toBeLessThanOrEqual(6000);
    expect(cut).toContain('message 299 ');
    expect(cut).not.toContain('message 0 ');
    // "context truncated", as every cut says (lib/contextBudget.js cutWithNote).
    const m = cut.match(/the latest (\d+) of the 300 messages stored on this Mac, from .+ \(context truncated: the (\d+) before them did not fit\)/);
    expect(m).toBeTruthy();
    expect(Number(m[1]) + Number(m[2])).toBe(300);
    expect(whole).not.toMatch(/context truncated/);
  });

  it('a group event is not a message; media without text says what it was', () => {
    expect(S.bodyOf({ ty: 6, t: null })).toBeNull();
    expect(S.bodyOf({ ty: 3, t: null })).toBe('[voice message]');
    expect(S.bodyOf({ ty: 1, t: null, caption: 'the plan' })).toBe('[photo] the plan');
    expect(S.bodyOf({ ty: 0, t: 'hello' })).toBe('hello');
  });

  it('the open chat: two or more of its messages in view, and more than any other chat', () => {
    const chats = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const recent = [
      { id: 1, t: 'Kickoff is Monday at ten' }, { id: 1, t: 'Bring the storyboard please' }, { id: 1, t: 'ok' },
      { id: 2, t: 'Dinner at eight tonight?' }, { id: 2, t: 'Sure, see you there' },
      { id: 3, t: 'The invoice is attached' },
    ];
    const view = 'Dinner at eight tonight?\nThe invoice is attached\nKickoff is Monday at ten\nBring the storyboard please\nok';
    expect(S.openChatIn(view, chats, recent)).toEqual({ id: 1 });
    expect(S.openChatIn('Dinner at eight tonight?\nKickoff is Monday at ten', chats, recent)).toBeNull();   // one line each: the chat list
    expect(S.openChatIn('ok ok ok', chats, recent)).toBeNull();                                           // short texts count for none
    // A long message is matched by its start, as a window cuts it short.
    const long = `${'Here is the full plan for the launch, step by step '.repeat(4)}end`;
    expect(S.openChatIn(`Here is the full plan for the launch, step by…\nSure, see you there`, chats, [{ id: 2, t: long }, { id: 2, t: 'Sure, see you there' }])).toEqual({ id: 2 });
  });

  it('knows WhatsApp by its name, invisible mark or not', () => {
    expect(S.isWhatsAppApp('WhatsApp')).toBe(true);
    expect(S.isWhatsAppApp('\u200eWhatsApp')).toBe(true);
    expect(S.isWhatsAppApp('WhatsApp Web - Google Chrome')).toBe(false);
    expect(S.chatKind('status@broadcast')).toBe('status');
    expect(S.chatKind('1@g.us')).toBe('group');
  });
});

describe('wiring', () => {
  const MAC = read('lib/macCapture.js');
  const STORE = read('lib/whatsappStore.js');
  const CTX = read('lib/commandContext.js');

  it('the app reads a copy of the store read-only, through the Mac\'s sqlite3, and deletes it', () => {
    expect(STORE).toMatch(/execFile\(SQLITE, \['-readonly', '-json', dbFile, sql\]/);
    expect(STORE).toMatch(/for \(const ext of \['-wal', '-shm'\]\)/);
    expect(STORE).toMatch(/\} finally \{\n\s+cleanup\(tmp\);/);
  });

  it('a selected WhatsApp is read from its store before its window; a refused copy asks for Full Disk Access', () => {
    expect(MAC).toMatch(/async function extractTextMac\(specs, \{ command = '' \} = \{\}\)/);
    const nonBrowser = MAC.slice(MAC.indexOf("if (appName === 'Messages') text = await _extractMessagesDbMac(charLimit);"));
    expect(nonBrowser.indexOf('else if (isWhatsAppApp(appName))')).toBeLessThan(nonBrowser.indexOf('if (!text) text = await _extractAXTextMac(appName, charLimit);'));
    const fn = MAC.slice(MAC.indexOf('async function _extractWhatsAppStoreMac('), MAC.indexOf('// Chrome/Chromium (and Electron/CEF apps)'));
    expect(fn).toMatch(/if \(r\.reason === 'permission'\) \{\n\s+try \{ require\('\.\/permissionGuard'\)\.explain\('fullDisk'\); \}/);
    expect(CTX).toMatch(/await extractTextMac\(specs, \{ command \}\);/);
  });

  it('the window is read to see the open chat only when one is on this desktop', () => {
    expect(MAC).toMatch(/readChat\(\{ command, charLimit, visibleText: \(\) => _whatsAppWindowText\(appName\) \}\)/);
    const fn = MAC.slice(MAC.indexOf('async function _whatsAppWindowText('), MAC.indexOf('// Chrome/Chromium (and Electron/CEF apps)'));
    expect(fn).toMatch(/frontWindowOf\(appName\)[\s\S]*if \(w && w\.id == null\) return null;\n\s+return _extractAXTextMac\(appName, 30000\);/);
  });

  it('what was not read is said with its reason; nothing invites a guess', () => {
    expect(CTX.replace(/^\s*\/\/.*$/gm, '')).not.toMatch(/answer as best you can/);
    expect(CTX).toMatch(/sc = require\('\.\/unreadNote'\)\.unreadNote\(await _unreadItemsMac\(specs, appNotes\)\);/);
    expect(CTX).toMatch(/const w = await require\('\.\/macWindowProbe'\)\.frontWindowOf\(s\.appName\);\n\s+if \(w\) window = w\.id == null \? 'none' : 'open';/);
  });
});

describe('the note on what was not read (lib/unreadNote.js)', () => {
  it('no window on this desktop says so, and where it could be', () => {
    const n = unreadNote([{ label: 'WhatsApp', window: 'none' }]);
    expect(n).toMatch(/^\[Selected by the user, but NOT read: nothing here is their content\.\]\n/);
    expect(n).toContain('• "WhatsApp": running, but none of its windows is on the current desktop (closed, minimised, hidden, or on another desktop)');
  });

  it('a store\'s own reason wins; a window that is there but unreadable, and a tab, say so', () => {
    expect(unreadNote([{ label: 'WhatsApp', window: 'none', note: 'needs Full Disk Access' }])).toContain('• "WhatsApp": needs Full Disk Access');
    expect(unreadNote([{ label: 'Figma', window: 'open' }])).toContain('its window is on this desktop, but neither its text nor a picture of it could be taken');
    expect(unreadNote([{ label: 'Docs', tab: true }])).toContain('• Browser tab "Docs": its page could not be read.');
  });
});
