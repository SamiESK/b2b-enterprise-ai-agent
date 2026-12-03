import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import {
  MAX_ATTACHMENTS, createAttachmentList, attachmentKey, forSending, refusalMessage, readErrorMessage, chipsFor,
} from '../../shared/attachment-list.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const require_ = createRequire(import.meta.url);
const AP = require_(path.join(D, 'lib', 'attachPayload.js'));
const PP = require_(path.join(D, 'lib', 'pickedPath.js'));

const img = (n, body = `IMG${n}`) => ({ type: 'image', name: `photo-${n}.jpg`, mimeType: 'image/jpeg', base64: Buffer.from(body).toString('base64') });
const doc = (n) => ({ type: 'text', name: `notes-${n}.txt`, content: `document ${n}` });

describe('the attachment list', () => {
  it('holds up to 5, and the sixth is refused', () => {
    const list = createAttachmentList();
    for (let i = 1; i <= MAX_ATTACHMENTS; i++) expect(list.add(img(i)).ok).toBe(true);
    expect(list.add(img(6))).toEqual({ ok: false, reason: 'limit' });
    expect(list.count()).toBe(5);
    expect(refusalMessage('limit')).toBe('You can attach up to 5 files');
  });

  it('the same file twice is one attachment: by path, and by content for pastes', () => {
    const list = createAttachmentList();
    expect(list.add({ ...img(1), path: 'C:\\Users\\A\\Pictures\\id.jpg' }).ok).toBe(true);
    expect(list.add({ ...img(1), path: 'c:\\users\\a\\pictures\\ID.jpg' })).toEqual({ ok: false, reason: 'duplicate' });
    expect(list.add({ ...img(2), name: 'pasted-image-1.png' }).ok).toBe(true);
    expect(list.add({ ...img(2), name: 'pasted-image-2.png' }).reason).toBe('duplicate');
    expect(list.count()).toBe(2);
  });

  it('two different images with the same name are both kept', () => {
    const list = createAttachmentList();
    expect(list.add(img(1, 'first')).ok).toBe(true);
    expect(list.add({ ...img(1, 'second'), name: img(1).name }).ok).toBe(true);
    expect(list.count()).toBe(2);
  });

  it('removing one leaves the others', () => {
    const list = createAttachmentList();
    list.add(img(1)); const two = list.add(img(2)); list.add(doc(3));
    expect(list.remove(two.key)).toBe(true);
    expect(list.items().map((a) => a.name)).toEqual(['photo-1.jpg', 'notes-3.txt']);
  });

  it('clear empties it and tells the owner once', () => {
    const onChange = vi.fn();
    const list = createAttachmentList({ onChange });
    list.add(img(1)); list.add(img(2));
    onChange.mockClear();
    list.clear(); list.clear();
    expect(list.count()).toBe(0);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('what is sent carries no path and no internal key', () => {
    const list = createAttachmentList();
    list.add({ ...img(1), path: '/home/a/id.jpg' });
    const [sent] = forSending(list.items());
    expect(sent).not.toHaveProperty('path');
    expect(sent).not.toHaveProperty('_key');
    expect(sent.base64).toBe(img(1).base64);
  });

  it('one chip per attachment, images with their own picture', () => {
    const list = createAttachmentList();
    list.add(img(1)); list.add(img(2)); list.add(doc(3));
    const chips = chipsFor(list.items());
    expect(chips.map((c) => c.label)).toEqual(['photo-1.jpg', 'photo-2.jpg', 'notes-3.txt']);
    expect(chips[0].imageData).toContain(img(1).base64);
    expect(chips[1].imageData).toContain(img(2).base64);
    expect(chips[2].imageData).toBe(null);
  });

  it('keys differ for different content of the same length', () => {
    expect(attachmentKey(img(1, 'aaaa'))).not.toBe(attachmentKey(img(1, 'aaab')));
  });
});

describe('a file that cannot be attached says why', () => {
  it('the reasons parse-file gives', () => {
    const wrap = (m) => new Error(`Error invoking remote method 'parse-file': Error: ${m}`);
    expect(readErrorMessage(wrap('Access denied: file is outside allowed directories.'), 'id.jpg'))
      .toBe("Couldn't attach id.jpg: the app is not allowed to read that folder.");
    expect(readErrorMessage(wrap('File too large (max 100 MB): big.pdf'), 'big.pdf'))
      .toBe("Couldn't attach big.pdf: File too large (max 100 MB).");
    expect(readErrorMessage(wrap('File not found.'), 'gone.txt')).toBe("Couldn't attach gone.txt: the file was not found.");
    expect(readErrorMessage(wrap('something else'), 'x.bin')).toBe("Couldn't attach x.bin: the file could not be read.");
    expect(refusalMessage('duplicate', 'id.jpg')).toBe('id.jpg is already attached');
  });
});

describe('the main window picker (context-picker.js)', () => {
  let CP; let showErr; let api; let picked; let parse;

  beforeEach(async () => {
    vi.resetModules();
    document.body.innerHTML = '<div id="ctxChipsBar"></div><div id="ctxPickerMount"></div><button id="chatsAttachBtn"></button>';
    showErr = vi.fn();
    vi.doMock('../utils.js', async (orig) => ({ ...(await orig()), showErr }));
    picked = []; parse = vi.fn(async (p) => ({ ...img(path.basename(p), p), name: path.basename(p) }));
    api = {
      openFilePicker: vi.fn(async (opts) => (opts && opts.multiple ? picked.slice() : picked[0])),
      parseFile: (p) => parse(p),
      attachLog: vi.fn(),
      getScreenContext: async () => false,
      onScreenContextChanged: () => {},
      onAppContext: () => {},
      getRecentApps: async () => [],
    };
    window.electronAPI = api;
    CP = await import('../context-picker.js');
  });

  afterEach(() => { vi.doUnmock('../utils.js'); delete window.electronAPI; });

  const sent = () => (CP.getContextPayload() || {}).attachments || [];
  const chips = () => [...document.querySelectorAll('#ctxChipsBar .ctx-chip--attachment')];

  it('picking two images gives two chips and sends both', async () => {
    picked = ['/tmp/a/first.jpg', '/tmp/a/second.jpg'];
    await CP.uploadFileFlow();
    expect(api.openFilePicker).toHaveBeenCalledWith({ multiple: true });
    expect(chips()).toHaveLength(2);
    expect(sent().map((a) => a.name)).toEqual(['first.jpg', 'second.jpg']);
  });

  it('a second pick adds to the first instead of replacing it', async () => {
    picked = ['/tmp/a/first.jpg']; await CP.uploadFileFlow();
    picked = ['/tmp/a/second.jpg']; await CP.uploadFileFlow();
    expect(sent().map((a) => a.name)).toEqual(['first.jpg', 'second.jpg']);
  });

  it('the same file picked again stays one attachment and the user is told', async () => {
    picked = ['/tmp/a/first.jpg']; await CP.uploadFileFlow(); await CP.uploadFileFlow();
    expect(sent()).toHaveLength(1);
    expect(showErr).toHaveBeenCalledWith('first.jpg is already attached');
  });

  it('a sixth is refused with the message', async () => {
    picked = ['1', '2', '3', '4', '5', '6'].map((n) => `/tmp/a/${n}.jpg`);
    await CP.uploadFileFlow();
    expect(sent()).toHaveLength(5);
    expect(showErr).toHaveBeenCalledWith('You can attach up to 5 files');
  });

  it('a file the reader refuses is shown to the user and logged, and the others still attach', async () => {
    picked = ['/tmp/a/ok.jpg', '/tmp/a/locked.jpg'];
    parse.mockImplementation(async (p) => {
      if (p.endsWith('locked.jpg')) throw new Error("Error invoking remote method 'parse-file': Error: Access denied: file is outside allowed directories.");
      return { ...img(1, p), name: path.basename(p) };
    });
    await CP.uploadFileFlow();
    expect(sent().map((a) => a.name)).toEqual(['ok.jpg']);
    expect(showErr).toHaveBeenCalledWith("Couldn't attach locked.jpg: the app is not allowed to read that folder.");
    expect(api.attachLog).toHaveBeenCalledWith('refused', expect.objectContaining({ name: 'locked.jpg' }));
    expect(api.attachLog).toHaveBeenCalledWith('added', expect.objectContaining({ name: 'ok.jpg', count: 1 }));
  });

  it('removing a chip removes it from what is sent', async () => {
    picked = ['/tmp/a/first.jpg', '/tmp/a/second.jpg'];
    await CP.uploadFileFlow();
    chips()[0].querySelector('.ctx-chip-close').click();
    expect(sent().map((a) => a.name)).toEqual(['second.jpg']);
  });

  it('pasted images join the list; after a send, a new paste sends only itself', () => {
    CP.addAttachment({ ...img(1, 'paste-one'), name: 'pasted-image-1.png' }, { source: 'paste' });
    CP.addAttachment({ ...img(2, 'paste-two'), name: 'pasted-image-2.png' }, { source: 'paste' });
    expect(sent()).toHaveLength(2);
    CP.clearAllContext();
    CP.addAttachment({ ...img(3, 'paste-three'), name: 'pasted-image-3.png' }, { source: 'paste' });
    expect(sent().map((a) => a.name)).toEqual(['pasted-image-3.png']);
  });

  it('clearing (after send, on New chat) leaves nothing to send', async () => {
    picked = ['/tmp/a/first.jpg']; await CP.uploadFileFlow();
    CP.clearAllContext();
    expect(CP.getContextPayload()).toBe(null);
    expect(chips()).toHaveLength(0);
  });
});

describe('the main window wiring', () => {
  const H = read('src/overlay/ipc-handlers.js');
  it('the old paste pile is gone and a paste adds to the list', () => {
    expect(H).not.toMatch(/_pastedImages/);
    expect(H).toMatch(/addAttachment\(\{ type: 'image', name, mimeType: blob\.type, base64, content: null, preview: null \}, \{ source: 'paste' \}\);/);
  });
  it('send passes the list and clears it; New chat and a meeting chat clear it', () => {
    expect(H).toMatch(/window\.electronAPI\.overlayChatSend\(msg, attachments, [^\n]*\);\n\s*clearAllContext\(\);/);
    const reset = H.slice(H.indexOf('const _reset = () => {'), H.indexOf('const _reset = () => {') + 600);
    expect(reset).toMatch(/clearAllContext\(\);/);
    const meeting = H.slice(H.indexOf('window._qm_startMeetingChat = function'), H.indexOf('window._qm_startMeetingChat = function') + 400);
    expect(meeting).toMatch(/clearAllContext\(\);/);
  });
  it('the unused second dialog is gone', () => {
    expect(read('ipc/conversations.js')).not.toMatch(/overlay-chat:attach/);
    expect(read('preload.js')).not.toMatch(/overlayChatAttach/);
  });
});

describe('what the main process sends to the server (attachPayload)', () => {
  it('documents and images together: files and attachImages', () => {
    const built = AP.build({ attachments: [doc(1), img(1), doc(2), img(2)] });
    const payload = AP.applyToPayload({}, built);
    expect(payload.files).toEqual([{ name: 'notes-1.txt', content: 'document 1' }, { name: 'notes-2.txt', content: 'document 2' }]);
    expect(payload.attachImages).toEqual([
      { data: img(1).base64, mimeType: 'image/jpeg' }, { data: img(2).base64, mimeType: 'image/jpeg' },
    ]);
    expect(payload).not.toHaveProperty('fileText');
    expect(built.hasImage && built.hasDoc).toBe(true);
    expect(built.fileMetas.map((f) => f.name)).toEqual(['notes-1.txt', 'notes-2.txt']);
  });

  it('one document also goes as fileText and fileName', () => {
    const payload = AP.applyToPayload({}, AP.build({ attachments: [doc(1)] }));
    expect(payload).toMatchObject({ fileText: 'document 1', fileName: 'notes-1.txt', files: [{ name: 'notes-1.txt' }] });
    expect(payload).not.toHaveProperty('attachImages');
  });

  it('a scanned PDF sends all its pages', () => {
    const pages = [img(1), img(2), img(3)];
    const built = AP.build({ attachments: [{ ...pages[0], name: 'scan.pdf', _allImages: pages, _scanned: true }] });
    expect(built.images).toHaveLength(3);
    expect(built.count).toBe(1);
  });

  it('never more than 5 attachments, whatever arrives', () => {
    const built = AP.build({ attachments: [1, 2, 3, 4, 5, 6, 7].map((n) => img(n)) });
    expect(built.count).toBe(5);
    expect(built.images).toHaveLength(5);
  });

  it('an app still sending one fileContext works the same', () => {
    expect(AP.applyToPayload({}, AP.build({ fileContext: img(1) })).attachImages).toHaveLength(1);
    expect(AP.applyToPayload({}, AP.build({ fileContext: doc(1) })).fileText).toBe('document 1');
    expect(AP.build({}).count).toBe(0);
  });

  it('the send handler uses it and logs the counts', () => {
    const C = read('ipc/conversations.js');
    expect(C).toMatch(/require\('\.\.\/lib\/attachPayload'\)\.build\(\{ attachments, fileContext \}\)/);
    expect(C).toMatch(/require\('\.\.\/lib\/attachPayload'\)\.applyToPayload\(payload, _attach\)/);
    expect(C).toMatch(/console\.log\(`\[attach\] sent /);
  });
});

describe('the picked file is the file allowed (pickedPath)', () => {
  it('Windows: the same file in another case or through a link is the same key', () => {
    const realpath = (p) => p.replace('C:\\Users\\a\\Desktop\\Link', 'D:\\Data\\Real');
    const k1 = PP.pathKey('C:\\Users\\a\\Desktop\\Link\\ID.jpg', { platform: 'win32', realpath });
    const k2 = PP.pathKey('d:\\data\\real\\id.jpg', { platform: 'win32', realpath });
    expect(k1).toBe(k2);
    expect(PP.pathKey('C:\\X\\A.JPG', { platform: 'win32', realpath: (p) => p })).toBe(PP.pathKey('c:\\x\\a.jpg', { platform: 'win32', realpath: (p) => p }));
  });

  it('elsewhere case still matters', () => {
    expect(PP.pathKey('/tmp/A.jpg', { platform: 'linux', realpath: (p) => p })).not.toBe(PP.pathKey('/tmp/a.jpg', { platform: 'linux', realpath: (p) => p }));
  });

  it('log lines: known events only, one line each', () => {
    expect(PP.attachLogLine('added', { name: 'a\nb.jpg', count: 2, extra: 'x' })).toBe('[attach] added name=a b.jpg count=2');
    expect(PP.attachLogLine('anything', {})).toBe(null);
  });
});

describe('ipc/files.js: pick several, and the picked file is always readable', () => {
  const FILES_JS = path.join(D, 'ipc', 'files.js');
  let origLoad; let handlers; let listeners; let dialogPaths; let dir;

  beforeEach(() => {
    handlers = {}; listeners = {};
    dir = mkdtempSync(path.join(tmpdir(), 'qm-pick-'));
    const fakeElectron = {
      ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; }, on: (ch, fn) => { listeners[ch] = fn; } },
      dialog: { showOpenDialog: vi.fn(async (opts) => ({ canceled: false, filePaths: dialogPaths, opts })) },
      app: { on: () => {}, focus: () => {} },
    };
    origLoad = Module._load;
    Module._load = function (request, parent, ...rest) {
      if (request === 'electron') return fakeElectron;
      if (/fileParseHost$/.test(request)) return { warm: () => {}, parse: async (p) => ({ type: 'text', name: path.basename(p), content: 'x' }) };
      return origLoad.call(this, request, parent, ...rest);
    };
    delete require_.cache[require_.resolve(FILES_JS)];
    require_(FILES_JS).register({});
    handlers._dialog = fakeElectron.dialog;
  });

  afterEach(() => { Module._load = origLoad; delete require_.cache[require_.resolve(FILES_JS)]; });

  it('asks for several when the main window asks, and returns them all', async () => {
    const a = path.join(dir, 'a.txt'); const b = path.join(dir, 'b.txt');
    writeFileSync(a, 'a'); writeFileSync(b, 'b');
    dialogPaths = [a, b];
    const got = await handlers['open-file-picker'](null, { multiple: true });
    expect(got).toEqual([a, b]);
    expect(handlers._dialog.showOpenDialog.mock.calls[0][0].properties).toEqual(['openFile', 'multiSelections']);
    for (const p of got) await expect(handlers['parse-file'](null, { filePath: p })).resolves.toMatchObject({ type: 'text' });
  });

  it('the strip still gets one path, as before', async () => {
    const a = path.join(dir, 'a.txt'); writeFileSync(a, 'a');
    dialogPaths = [a];
    expect(await handlers['open-file-picker']()).toBe(a);
    expect(handlers._dialog.showOpenDialog.mock.calls[0][0].properties).toEqual(['openFile']);
  });

  it('a file that was not picked, outside the allowed folders, is still refused', async () => {
    const c = path.join(dir, 'c.txt'); writeFileSync(c, 'c');
    await expect(handlers['parse-file'](null, { filePath: c })).rejects.toThrow(/Access denied/);
  });

  it('the renderer can write attach lines to the log', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    listeners['attach:log'](null, { event: 'rejected', detail: { name: 'x.jpg', reason: 'limit', count: 5 } });
    listeners['attach:log'](null, { event: 'nonsense', detail: {} });
    expect(log.mock.calls.map((c) => c[0])).toEqual(['[attach] rejected name=x.jpg reason=limit count=5']);
    log.mockRestore();
  });
});
