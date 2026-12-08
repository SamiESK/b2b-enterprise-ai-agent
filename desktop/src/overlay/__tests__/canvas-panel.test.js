import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCanvasPanel, versionLabel } from '../canvas-panel.js';
import { renderMarkdown, toMarkdown } from '../../shared/canvas-doc.js';
import { addCanvasButton } from '../../shared/canvas-button.js';
import { actionCard } from '../../shared/action-cards.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const flush = () => new Promise((r) => setTimeout(r, 0));

function fakeServer({ on = true } = {}) {
  const s = { on, docs: [], calls: [], downloads: [] };
  const latest = () => s.docs[s.docs.length - 1] || null;
  const add = (content, by, note = '') => { const d = { version: (latest() ? latest().version : 0) + 1, content, by, note }; s.docs.push(d); return d; };
  s.add = add;
  s.api = {
    canvasOn: async () => s.on,
    canvasConversation: async (id) => id || 'qm_chat_1',
    downloadFile: async (filename) => { s.downloads.push(filename); return { path: `/Downloads/${filename}` }; },
    canvasCall: async (method, p, body) => {
      s.calls.push([method, p, body]);
      if (!s.on) return { ok: false, status: 403, code: 'feature_off', error: 'The canvas is turned off for your organization.' };
      if (method === 'GET' && p === '/api/canvas/qm_chat_1') return { ok: true, data: { document: latest(), versions: [...s.docs].reverse() } };
      const v = p.match(/\/versions\/(\d+)$/);
      if (method === 'GET' && v) return { ok: true, data: { document: s.docs.find((d) => d.version === Number(v[1])) } };
      if (method === 'POST' && p === '/api/canvas/qm_chat_1') {
        if (body.baseVersion !== (latest() ? latest().version : 0)) return { ok: false, status: 409, code: 'canvas_changed', error: 'changed' };
        return { ok: true, data: { document: add(body.content, 'person', 'Edited by you') } };
      }
      if (method === 'POST' && p.endsWith('/restore')) {
        const old = s.docs.find((d) => d.version === body.version);
        return { ok: true, data: { document: add(old.content, 'restore', `Back to version ${old.version}`) } };
      }
      if (method === 'POST' && p.endsWith('/export')) return { ok: true, data: { file: { filename: `Plan.${body.type}`, base64: 'AAAA' } } };
      if (method === 'POST' && p.endsWith('/from-file')) {
        if (body.spec.expired) return { ok: false, status: 410, code: 'canvas_file_expired', error: 'This file is no longer kept on the server (files are kept for 24 hours), so it cannot be opened in the canvas.' };
        return { ok: true, data: { document: add(`# ${body.spec.title}`, 'file') } };
      }
      return { ok: false, status: 404, error: 'not found' };
    },
  };
  return s;
}

function mount(server) {
  document.body.innerHTML = '<div class="view" id="historyView"><div class="chats-tab-bar"></div><div class="chats-panel" id="chatsChatPanel"></div></div>';
  const host = document.getElementById('historyView');
  const c = createCanvasPanel({ api: server.api, host, tabBar: host.querySelector('.chats-tab-bar'), doc: document });
  return { c, host };
}

describe('canvas document rendering', () => {
  it('shows headings, lists, bold and tables as formatted text, and model text is never run as HTML', () => {
    const box = document.createElement('div');
    box.appendChild(renderMarkdown('# Plan\n\nSome **bold** <img src=x onerror=alert(1)> text\n\n- one\n- two\n\n| A | B |\n| --- | --- |\n| 1 | <b>2</b> |', document));
    expect([...box.children].map((e) => e.tagName)).toEqual(['H1', 'P', 'UL', 'TABLE']);
    expect(box.querySelector('strong').textContent).toBe('bold');
    expect(box.querySelector('img')).toBe(null);
    expect(box.querySelector('p').textContent).toContain('<img src=x onerror=alert(1)>');
    expect(box.querySelector('td b')).toBe(null);
    expect(box.querySelectorAll('li')).toHaveLength(2);
  });

  it('tables and code blocks are view-only and keep their Markdown exactly', () => {
    const md = '## Costs\n\n| Item | Limit |\n| --- | --- |\n| Meals | 40 |\n\n```\nraw # text\n```';
    const box = document.createElement('div');
    box.appendChild(renderMarkdown(md, document));
    expect(box.querySelector('table').getAttribute('contenteditable')).toBe('false');
    expect(box.querySelector('pre').getAttribute('contenteditable')).toBe('false');
    expect(toMarkdown(box)).toBe(md);
  });

  it('turns the edited text back into Markdown', () => {
    const box = document.createElement('div');
    box.appendChild(renderMarkdown('# Plan\n\nOld line\n\n1. a\n2. b', document));
    box.querySelector('p').textContent = 'New line';
    const b = document.createElement('b');
    b.textContent = 'now';
    box.querySelector('p').append(' ', b);
    box.querySelectorAll('li')[1].textContent = 'c';
    expect(toMarkdown(box)).toBe('# Plan\n\nNew line **now**\n\n1. a\n2. c');
  });

  it('text the person did not touch comes back the same', () => {
    const md = '# Notes\n\nfile_name_here and 2 * 3 * 4, *quiet* and `code`\n\n- a **b**';
    const box = document.createElement('div');
    box.appendChild(renderMarkdown(md, document));
    expect(toMarkdown(box)).toBe(md);
  });

  it('names the version and who made it', () => {
    expect(versionLabel(null, null)).toBe('No document yet');
    expect(versionLabel({ version: 3, by: 'agent' }, { version: 3 })).toBe('Version 3, changed by the agent');
    expect(versionLabel({ version: 1, by: 'person' }, { version: 3 })).toBe('Version 1 of 3, edited by you');
  });
});

describe('canvas panel', () => {
  let server, c, host;
  beforeEach(async () => {
    server = fakeServer();
    server.add('# Plan\n\n## Goals\n\nGrow.', 'agent');
    ({ c, host } = mount(server));
    await c.refreshStatus();
  });

  it('shows beside the chat with the formatted document when the switch is on', async () => {
    expect(c.toggle.hidden).toBe(false);
    c.toggle.click();
    await flush(); await flush();
    expect(c.panel.hidden).toBe(false);
    expect(host.classList.contains('qm-canvas-open')).toBe(true);
    expect(c.editor.querySelector('h2').textContent).toBe('Goals');
    expect(c.editor.getAttribute('contenteditable')).toBe('true');
    expect(c.panel.querySelector('.qm-canvas__version').textContent).toBe('Version 1, changed by the agent');
  });

  it('an edit by the person saves a new version', async () => {
    await c.open();
    c.editor.querySelector('p').textContent = 'Grow a lot.';
    expect(c.isDirty()).toBe(true);
    await c.saveEdits();
    expect(server.calls.find((x) => x[0] === 'POST')).toEqual(['POST', '/api/canvas/qm_chat_1', { content: '# Plan\n\n## Goals\n\nGrow a lot.', baseVersion: 1 }]);
    expect(c.state.latest.version).toBe(2);
    expect(c.panel.querySelector('.qm-canvas__note').textContent).toBe('Saved as version 2.');
    expect(c.isDirty()).toBe(false);
  });

  it('steps back to an earlier version, read-only, and can make it current again', async () => {
    server.add('# Plan\n\n## Goals\n\nShrink.', 'person');
    await c.open();
    await c.step(-1);
    expect(c.state.shown.version).toBe(1);
    expect(c.editor.getAttribute('contenteditable')).toBe('false');
    expect(c.panel.querySelector('[data-canvas-act="restore"]').hidden).toBe(false);
    expect(c.editor.textContent).toContain('Grow.');
    await c.restoreShown();
    expect(server.docs.map((d) => d.by)).toEqual(['agent', 'person', 'restore']);
    expect(c.state.latest.version).toBe(3);
    expect(c.editor.textContent).toContain('Grow.');
    expect(c.panel.querySelector('.qm-canvas__note').textContent).toBe('Version 1 is now the current version (3).');
  });

  it('the agent\'s change appears in place, and the panel is locked while the reply is written', async () => {
    await c.open();
    const req = await c.beforeSend();
    expect(req).toEqual({ open: true, version: 1 });
    expect(c.editor.getAttribute('contenteditable')).toBe('false');
    c.agentChanged({ conversationId: 'qm_chat_1', canvas: { version: 2, content: '# Plan\n\n## Goals\n\nGrow fast.', by: 'agent', note: 'Shorter goals.' } });
    expect(c.editor.textContent).toContain('Grow fast.');
    expect(c.panel.querySelector('.qm-canvas__version').textContent).toBe('Version 2, changed by the agent');
    expect(c.panel.querySelector('.qm-canvas__note').textContent).toBe('The agent saved version 2: Shorter goals.');
    c.replyDone();
    expect(c.editor.getAttribute('contenteditable')).toBe('true');
    c.agentChanged({ conversationId: 'qm_other', canvas: { version: 9, content: 'x' } });
    expect(c.state.latest.version).toBe(2);
  });

  it('unsaved edits are saved before a message goes out, so the agent sees them', async () => {
    await c.open();
    c.editor.querySelector('p').textContent = 'Mine.';
    expect(await c.beforeSend()).toEqual({ open: true, version: 2 });
    expect(server.docs[1]).toMatchObject({ by: 'person', content: '# Plan\n\n## Goals\n\nMine.' });
  });

  it('sends nothing about the canvas when it is closed', async () => {
    expect(await c.beforeSend()).toBe(null);
  });

  it('exports the shown version to Word or PDF and saves it to Downloads', async () => {
    await c.open();
    await c.exportAs('docx');
    await c.exportAs('pdf');
    expect(server.calls.filter((x) => x[1].endsWith('/export')).map((x) => x[2])).toEqual([{ type: 'docx', version: 1 }, { type: 'pdf', version: 1 }]);
    expect(server.downloads).toEqual(['Plan.docx', 'Plan.pdf']);
  });

  it('opens a made file in the canvas, and says so plainly when it has expired', async () => {
    expect(await c.openFromFile({ title: 'Report', filename: 'Report.docx' })).toBe(true);
    expect(c.state.latest).toMatchObject({ version: 2, by: 'file' });
    expect(c.editor.querySelector('h1').textContent).toBe('Report');
    expect(await c.openFromFile({ expired: true, filename: 'Old.docx' })).toBe(false);
    expect(c.panel.querySelector('.qm-canvas__note').textContent).toMatch(/no longer kept on the server/);
  });

  it('the switch turned off hides the button and an open panel', async () => {
    await c.open();
    expect(c.panel.hidden).toBe(false);
    server.on = false;
    await c.refreshStatus();
    expect(c.toggle.hidden).toBe(true);
    expect(c.panel.hidden).toBe(true);
    expect(await c.open()).toBe(false);
  });

  it('a refusal from the server for a switch turned off since also hides it', async () => {
    await c.open();
    server.on = false;
    await c.reload();
    expect(c.panel.hidden).toBe(true);
    expect(c.toggle.hidden).toBe(true);
  });
});

describe('canvas when the switch is off from the start, or the server is older', () => {
  it('shows no button and no panel', async () => {
    const server = fakeServer({ on: false });
    const { c } = mount(server);
    await c.refreshStatus();
    expect(c.toggle.hidden).toBe(true);
    expect(c.panel.hidden).toBe(true);
    expect(await c.open()).toBe(false);
    const older = fakeServer();
    older.api.canvasOn = async () => { throw new Error('404'); };
    const m = mount(older);
    await m.c.refreshStatus();
    expect(m.c.toggle.hidden).toBe(true);
  });

  it('a file card shows Open in canvas only when the switch is on and the card has a spec', async () => {
    const mkCard = (spec) => { const card = actionCard({ kind: 'file', title: 'Plan.docx' }); card._driveFile = spec ? { spec } : {}; return card; };
    const opened = [];
    const onCard = mkCard({ type: 'docx', title: 'Plan' });
    const b1 = addCanvasButton(onCard, { isOn: async () => true, open: (s) => opened.push(s) });
    const b2 = addCanvasButton(mkCard({ type: 'docx' }), { isOn: async () => false, open: () => {} });
    const b3 = addCanvasButton(mkCard(null), { isOn: async () => true, open: () => {} });
    await flush(); await flush();
    expect([b1.style.display, b2.style.display, b3.style.display]).toEqual(['', 'none', 'none']);
    b1.click();
    expect(opened).toEqual([{ type: 'docx', title: 'Plan' }]);
  });
});

describe('canvas wiring', () => {
  it('the chat request carries the canvas only when it is open, and the agent\'s change reaches the panel', () => {
    const conv = read('ipc/conversations.js');
    expect(conv).toContain("if (canvas && canvas.open === true) payload.canvas = { open: true, version: Number(canvas.version) || 0 };");
    expect(conv).toContain("state.sendToWindow(win, 'canvas:updated', { conversationId: _sendConvId, canvas: event.canvas });");
    const pre = read('preload.js');
    expect(pre).toContain("ipcRenderer.send('overlay-chat:send', { text, attachments, selectedApps, meetingContext, screenCtx, canvas })");
    const h = read('src/overlay/ipc-handlers.js');
    expect(h).toContain("const _canvas = window._qm_canvas && window._qm_canvas.state.open ? window._qm_canvas : null;");
    expect(h).toContain('addCanvasButton(card, {');
  });

  it('the strip opens the canvas in the main window', () => {
    expect(read('preload-strip.js')).toContain('openCanvas: (spec) => ipcRenderer.send("canvas:open-from-strip", { spec })');
    expect(read('ipc/canvas.js')).toContain("state.sendToWindow(state.mainWindow, 'canvas:open', {");
    expect(read('src/strip/conv-renderer.js')).toContain('addCanvasButton(card, { isOn: () => window.stripAPI.canvasOn?.(), open: (spec) => window.stripAPI.openCanvas?.(spec) });');
  });
});
