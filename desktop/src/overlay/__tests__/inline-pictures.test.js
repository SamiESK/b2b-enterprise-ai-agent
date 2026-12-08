import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import { buildPictures, placePictures, coversFile, GONE_TEXT, FAILED_TEXT } from '../../shared/inline-pictures.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const require_ = createRequire(import.meta.url);

const B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const CHART = { id: ID_A, name: 'sales_by_region.png', mime: 'image/png', size: 70, kind: 'chart' };
const settle = () => new Promise((ok) => setTimeout(ok, 0));

function api(over = {}) {
  return {
    fetchPicture: vi.fn(async (id) => ({ ok: true, id, name: 'sales_by_region.png', mime: 'image/png', base64: B64 })),
    downloadFile: vi.fn(async () => ({ path: '/downloads/sales_by_region.png' })),
    copyPicture: vi.fn(async () => ({ ok: true })),
    ...over,
  };
}

function answer() {
  const msg = document.createElement('div');
  msg.className = 'chat-msg chat-msg-ai';
  const bubble = document.createElement('div');
  bubble.className = 'chat-msg-bubble';
  bubble.textContent = 'Sales were highest in the north.';
  msg.appendChild(bubble);
  document.body.appendChild(msg);
  return { msg, bubble };
}

beforeEach(() => { document.body.innerHTML = ''; });

describe('a picture in the answer', () => {
  it('is fetched by its id and shown under the answer text', async () => {
    const { msg, bubble } = answer();
    const a = api();
    const wrap = placePictures(msg, [CHART], a, { after: bubble });
    await settle();
    expect(a.fetchPicture).toHaveBeenCalledWith(ID_A);
    expect(bubble.nextElementSibling).toBe(wrap);
    const img = wrap.querySelector('img.qm-picture-img');
    expect(img.getAttribute('src')).toBe(`data:image/png;base64,${B64}`);
    expect(img.alt).toBe('sales by region');
    expect(wrap.querySelector('.qm-picture-name').textContent).toBe('sales_by_region.png');
    expect([...wrap.querySelectorAll('.qm-picture-btn')].map((b) => b.textContent)).toEqual(['Save', 'Copy']);
  });

  it('opens larger on a click', async () => {
    const { msg } = answer();
    const wrap = placePictures(msg, [CHART], api());
    await settle();
    wrap.querySelector('img').click();
    const big = document.querySelector('.qm-lightbox .qm-lightbox-img');
    expect(big.getAttribute('src')).toBe(`data:image/png;base64,${B64}`);
  });

  it('saves the file under its name and copies the picture', async () => {
    const { msg } = answer();
    const a = api();
    const wrap = placePictures(msg, [CHART], a);
    await settle();
    const [save, copy] = wrap.querySelectorAll('.qm-picture-btn');
    save.click();
    await settle();
    expect(a.downloadFile).toHaveBeenCalledWith('sales_by_region.png', B64);
    expect(save.textContent).toBe('Saved');
    copy.click();
    await settle();
    expect(a.copyPicture).toHaveBeenCalledWith(B64);
    expect(copy.textContent).toBe('Copied');
    expect(document.querySelector('.qm-lightbox')).toBe(null);
  });

  it('says so when the save or the copy did not work', async () => {
    const { msg } = answer();
    const wrap = placePictures(msg, [CHART], api({ downloadFile: vi.fn(async () => null), copyPicture: vi.fn(async () => ({ ok: false })) }));
    await settle();
    const [save, copy] = wrap.querySelectorAll('.qm-picture-btn');
    save.click();
    copy.click();
    await settle();
    expect([save.textContent, copy.textContent]).toEqual(['Not saved', 'Not copied']);
  });

  it('uses the description a tool gave it, and shows several in the order sent', async () => {
    const { msg } = answer();
    const wrap = placePictures(msg, [CHART, { id: ID_B, name: 'logo.png', mime: 'image/png', kind: 'made', alt: 'A blue logo' }], api());
    await settle();
    expect([...wrap.querySelectorAll('img')].map((i) => i.alt)).toEqual(['sales by region', 'A blue logo']);
  });

  it('the same picture sent twice is shown once', async () => {
    const { msg } = answer();
    const a = api();
    placePictures(msg, [CHART], a);
    placePictures(msg, [CHART, CHART], a);
    await settle();
    expect(msg.querySelectorAll('.qm-pictures').length).toBe(1);
    expect(msg.querySelectorAll('[data-picture-id]').length).toBe(1);
    expect(a.fetchPicture).toHaveBeenCalledTimes(1);
  });
});

describe('a picture that can no longer be fetched', () => {
  it('shows a placeholder that says it is no longer kept, with its name and no broken image', async () => {
    const { msg } = answer();
    const wrap = placePictures(msg, [CHART], api({ fetchPicture: vi.fn(async () => ({ ok: false, gone: true })) }));
    await settle();
    const fig = wrap.querySelector('figure');
    expect(fig.classList.contains('qm-picture--gone')).toBe(true);
    expect(fig.querySelector('img')).toBe(null);
    expect(fig.querySelector('.qm-picture-name').textContent).toBe('sales_by_region.png');
    expect(fig.querySelector('.qm-picture-why').textContent).toBe(GONE_TEXT);
    expect(fig.querySelector('.qm-picture-retry')).toBe(null);
    expect(fig.querySelector('[role="img"]').getAttribute('aria-label')).toContain(GONE_TEXT);
  });

  it('when the server could not be reached it says so and can try again', async () => {
    const { msg } = answer();
    let n = 0;
    const fetchPicture = vi.fn(async (id) => (n++ ? { ok: true, id, name: 'sales_by_region.png', mime: 'image/png', base64: B64 } : { ok: false, gone: false }));
    const wrap = placePictures(msg, [CHART], api({ fetchPicture }));
    await settle();
    expect(wrap.querySelector('.qm-picture-why').textContent).toBe(FAILED_TEXT);
    wrap.querySelector('.qm-picture-retry').click();
    await settle();
    expect(wrap.querySelector('img.qm-picture-img')).not.toBe(null);
    expect(wrap.querySelector('.qm-picture-why')).toBe(null);
  });

  it('a fetch that throws, or a file that is not a picture, is a placeholder too', async () => {
    const { msg } = answer();
    const wrap = buildPictures([CHART, { ...CHART, id: ID_B }], api({
      fetchPicture: vi.fn(async (id) => { if (id === ID_A) throw new Error('offline'); return { ok: true, mime: 'text/html', base64: B64 }; }),
    }));
    msg.appendChild(wrap);
    await settle();
    expect(wrap.querySelectorAll('.qm-picture--gone').length).toBe(2);
    expect(wrap.querySelector('img')).toBe(null);
  });
});

describe('an answer from an older server, or an old saved answer', () => {
  it('no pictures: nothing is added and nothing is fetched', () => {
    const { msg } = answer();
    const a = api();
    expect(placePictures(msg, undefined, a)).toBe(null);
    expect(placePictures(msg, [], a)).toBe(null);
    expect(placePictures(msg, [{ name: 'no id' }], a)).toBe(null);
    expect(msg.querySelector('.qm-pictures')).toBe(null);
    expect(msg.children.length).toBe(1);
    expect(a.fetchPicture).not.toHaveBeenCalled();
  });

  it('a file without picture ids always gets its download card', () => {
    const { msg } = answer();
    placePictures(msg, [CHART], api());
    expect(coversFile(msg, { filename: 'by_region.png', mime: 'image/png', base64: B64 })).toBe(false);
    expect(coversFile(msg, { filename: 'report.pdf', pictureIds: [] })).toBe(false);
  });

  it('the chart file is left out only when every picture in it is already shown', () => {
    const { msg } = answer();
    expect(coversFile(msg, { filename: 'charts.pdf', pictureIds: [ID_A] })).toBe(false);
    placePictures(msg, [CHART], api());
    expect(coversFile(msg, { filename: 'by_region.png', pictureIds: [ID_A] })).toBe(true);
    expect(coversFile(msg, { filename: 'charts.pdf', pictureIds: [ID_A, ID_B] })).toBe(false);
  });
});

describe('the main process side', () => {
  const P = require_('../../../ipc/pictures.js');

  function wired(file) {
    const handlers = {};
    const calls = { fetched: [], copied: [] };
    P.register({
      ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
      api: { getGeneratedFile: async (id) => { calls.fetched.push(id); return file; } },
      clipboard: { writeImage: (img) => calls.copied.push(img) },
      nativeImage: { createFromBuffer: (buf) => ({ isEmpty: () => buf.length === 0, bytes: buf.length }) },
    });
    return { handlers, calls };
  }

  it('fetches a picture by id with the signed-in request', async () => {
    const { handlers, calls } = wired({ ok: true, filename: 'a.png', mime: 'image/png', base64: B64 });
    expect(await handlers['picture:fetch']({}, ID_A)).toEqual({ ok: true, id: ID_A, name: 'a.png', mime: 'image/png', base64: B64 });
    expect(calls.fetched).toEqual([ID_A]);
  });

  it('something that is not an id is never sent to the server', async () => {
    const { handlers, calls } = wired({ ok: true, filename: 'a.png', mime: 'image/png', base64: B64 });
    expect(await handlers['picture:fetch']({}, '../../settings')).toEqual({ ok: false, gone: true });
    expect(await handlers['picture:fetch']({}, null)).toEqual({ ok: false, gone: true });
    expect(calls.fetched).toEqual([]);
  });

  it('tells "no longer kept" from "could not be reached", and refuses a file that is not a picture', async () => {
    expect(await wired({ ok: false, gone: true }).handlers['picture:fetch']({}, ID_A)).toEqual({ ok: false, gone: true });
    expect(await wired({ ok: false, gone: false }).handlers['picture:fetch']({}, ID_A)).toEqual({ ok: false, gone: false });
    expect(await wired({ ok: true, filename: 'x.html', mime: 'text/html', base64: B64 }).handlers['picture:fetch']({}, ID_A)).toEqual({ ok: false, gone: false });
  });

  it('copies the picture itself to the clipboard', async () => {
    const { handlers, calls } = wired(null);
    expect(await handlers['picture:copy']({}, B64)).toEqual({ ok: true });
    expect(calls.copied.length).toBe(1);
    expect(await handlers['picture:copy']({}, '')).toEqual({ ok: false });
    expect(calls.copied.length).toBe(1);
  });

  it('keeps a turn\'s pictures with that turn\'s answer only', () => {
    const t = P.tracker();
    expect(t.add(CHART)).toBe(true);
    expect(t.add(CHART)).toBe(false);
    expect(t.add({ name: 'no id' })).toBe(false);
    const chat = [{ role: 'user', content: 'chart it' }, { role: 'assistant', content: 'Here.' }];
    const other = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'An earlier answer.' }];
    t.attach('Here.', chat, other, null);
    expect(chat[1].pictures).toEqual([CHART]);
    expect('pictures' in other[1]).toBe(false);
    const none = P.tracker();
    none.attach('Here.', other);
    expect('pictures' in other[1]).toBe(false);
  });

  it('the chat window, the strip and a spoken question all pass the event on and save it with the answer', () => {
    const c = read('ipc/conversations.js');
    expect(c).toContain("if (_overlayPictures.add(event.picture)) state.sendToWindow(win, 'overlay-chat:picture', { picture: event.picture });");
    expect(c).toContain('...(_overlayPictures.list.length ? { pictures: _overlayPictures.list.slice() } : {}),');
    const s = read('ipc/strip.js');
    expect(s).toContain('sendToStrip("strip-picture", { picture: event.picture });');
    expect(s.match(/_turnPictures\.attach\(fullResult, state\.sessionMessages, state\.lastConversation\);\n\s*_turnSaved = true;/g).length).toBe(3);
    const p = read('ipc/pill.js');
    expect(p).toContain('sendToStrip("strip-picture", { picture: event.picture });');
    expect(p).toContain('if (transcript) _turnPictures.attach(fullResult, state.lastConversation);');
    for (const src of [c, s, p]) expect(src).toMatch(/event\.type === ['"]file_ready['"]/);
  });

  it('both windows can fetch, copy and hear about a picture', () => {
    const main = read('preload.js');
    const strip = read('preload-strip.js');
    expect(main).toContain("onOverlayChatPicture:(cb) => ipcRenderer.on('overlay-chat:picture', (_, d) => cb(d)),");
    expect(strip).toContain('onPicture:      (cb) => ipcRenderer.on("strip-picture",       (_, data) => cb(data)),');
    for (const src of [main, strip]) {
      expect(src).toMatch(/fetchPicture:\s+\(id\)\s+=> ipcRenderer\.invoke\('picture:fetch', id\),/);
      expect(src).toMatch(/copyPicture:\s+\(base64\) => ipcRenderer\.invoke\('picture:copy', base64\),/);
    }
    expect(read('main.js')).toContain("require('./ipc/pictures').register({ ipcMain, api: require(path.join(serverPath, 'apiClient')), clipboard: require('electron').clipboard, nativeImage });");
  });
});

describe('where the pictures go in each chat', () => {
  const overlay = read('src/overlay/ipc-handlers.js');
  const stripPage = read('src/strip/ipc-handlers.js');
  const stripDraw = read('src/strip/conv-renderer.js');

  it('chat window: under the answer as it arrives, and again when the chat is reopened', () => {
    expect(overlay).toContain("placePictures(lastAi, [picture], _pictureApi, { after: lastAi.querySelector('.chat-msg-bubble') });");
    expect(overlay).toContain('if (Array.isArray(m.pictures) && m.pictures.length) placePictures(aiDiv, m.pictures, _pictureApi, { after: bubble });');
    expect(overlay).toContain('if (coversFile(lastAi, file)) return;');
  });

  it('strip: held until the answer is finished, then placed; redraws pass the saved pictures', () => {
    expect(stripPage).toContain('window._qm_lastPictures = waiting;');
    expect(stripDraw).toContain('placeStripPictures(_streamingBubbleEl, window._qm_lastPictures);');
    expect(stripDraw).toContain('placeStripPictures(aBubble, aiPictures);');
    expect(stripDraw).toContain('window._qm_lastPictures = null;');
    expect(read('src/strip/history.js')).toContain('placeStripPictures(wrap, m.pictures)');
  });

  it('image search results are drawn as before', () => {
    expect(overlay).toContain('host.insertBefore(_buildImageGrid(images), host.firstChild);');
    expect(overlay).toContain('bubble.insertBefore(_buildImageGrid(m.images), bubble.firstChild);');
    expect(stripPage).toContain('aBubble.insertBefore(buildImageGrid(images), aBubble.firstChild);');
    expect(stripDraw).toContain('aBubble.insertBefore(buildImageGrid(aiImages), aBubble.firstChild);');
  });
});

describe('the styles', () => {
  const css = read('css/inline-pictures.css');

  it('are loaded in both windows', () => {
    expect(read('overlay.css')).toContain("@import url('css/inline-pictures.css');");
    expect(read('mini-strip.css')).toContain("@import url('css/inline-pictures.css');");
  });

  it('fit the chat width', () => {
    expect(css).toMatch(/\.qm-picture-img \{[^}]*width: 100%; max-width: 100%; height: auto;/);
  });

  it('take their colours from the theme and name no side, so a light theme or a right-to-left layout needs no change here', () => {
    expect(css).toMatch(/var\(--bdr,/);
    expect(css).toMatch(/var\(--t1,/);
    expect(css).not.toMatch(/(margin|padding|border)-(left|right)|text-align:\s*(left|right)|\b(left|right):/);
  });
});
