import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const html = readFileSync(path.join(DESKTOP, 'overlay.html'), 'utf8');
const ATLAS = cutBetween(html, '<div class="atlas-root mood-ink" id="atlasRoot">', '<div id="memoryPanelMap"');

const ctrl = {};
const resetCtrl = () => {
  for (const k of ['setMood', 'setFresh', 'setFilter', 'setMarked', 'focusTopic', 'setPanelOpen', 'highlightNode', 'clearHighlight', 'selectNode', 'deselectNode', 'destroy', 'pause', 'resume']) ctrl[k] = vi.fn();
};
vi.mock('../atlas-canvas.js', () => ({ initAtlasCanvas: vi.fn(() => ctrl) }));
vi.mock('../dialog.js', () => ({ qmConfirm: vi.fn(async () => true) }));
vi.mock('../utils.js', async (orig) => ({ ...(await orig()), showOk: vi.fn(), showErr: vi.fn() }));

const DAY = 86400000;
const iso = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString();
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RAW = [
  { id: id(1), content: 'Wants every chart to say when things happened', category: 'Facts', topic: 'product', created_at: iso(1), source_conversation_id: 'c-1', source_conversation_title: 'Chart dates' },
  { id: id(2), content: 'Likes cards with 16 px corners', category: 'Facts', topic: 'product', created_at: iso(20) },
  { id: id(3), content: 'Signs emails with just a first name', category: 'Facts', topic: 'you', created_at: iso(30) },
  { id: id(4), content: 'Dictates most emails instead of typing', category: 'Facts', topic: 'voice', created_at: iso(2) },
  { id: id(5), content: 'Runs Postgres with pgvector for search', category: 'Facts', topic: 'eng', created_at: iso(40) },
];
const RULES = [{ id: 'r1', name: 'Email', instructions: 'Never send an email without asking me first', addedAt: Date.now() - 60 * DAY }];

let mod, utils, api;
const $ = (sel) => document.querySelector(sel);
const row = (topic) => $(`.atlas-legend__row[data-topic="${topic}"]`);
const readRows = () => [...document.querySelectorAll('#atlasRead .atlas-read__row')];
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(async () => {
  vi.resetModules();
  resetCtrl();
  document.body.innerHTML = `<div class="view active" id="memoryView">${ATLAS}</div>`;
  window.__qmPlan = { memory: true };
  api = window.electronAPI = {
    platform: 'darwin',
    getMemories: vi.fn(async () => RAW.map((m) => ({ ...m }))),
    getMemoryGraph: vi.fn(async () => ({ nodes: [], links: [{ source: id(1), target: id(2) }] })),
    getSettings: vi.fn(async () => ({ writingRules: RULES.map((r) => ({ ...r })) })),
    saveSettings: vi.fn(async () => ({})),
    updateMemory: vi.fn(async (mid, content) => ({ ok: true, memory: { id: mid, content } })),
    deleteMemory: vi.fn(async () => true),
  };
  utils = await import('../utils.js');
  mod = await import('../memory.js');
  await mod.loadAtlas();
});

describe('the topics, under the title', () => {
  it('New this week first (the last 7 days), then every topic, as buttons; the title says how many', () => {
    const newRow = row('new');
    expect(newRow.tagName).toBe('BUTTON');
    expect(newRow.textContent).toMatch(/New this week\s*2/);
    expect(row('product').textContent).toMatch(/Product & Design\s*2/);
    expect(row('rules').textContent).toMatch(/Rules\s*1/);
    expect($('#atlasHeroSub').textContent).toBe('6 memories across 5 topics');
    expect($('#atlasSide').contains($('#atlasLegend'))).toBe(true);
    expect(ctrl.setFresh).toHaveBeenCalledWith([id(1), id(4)]);
  });

  it('pointing at a topic lights it; leaving the list goes back to the open one', () => {
    row('eng').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(ctrl.focusTopic).toHaveBeenLastCalledWith('eng');
    $('#atlasLegendList').dispatchEvent(new MouseEvent('mouseleave'));
    expect(ctrl.focusTopic).toHaveBeenLastCalledWith(null);
    row('product').click();
    row('eng').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    $('#atlasLegendList').dispatchEvent(new MouseEvent('mouseleave'));
    expect(ctrl.focusTopic).toHaveBeenLastCalledWith('product');
  });
});

describe('click a topic to read it', () => {
  it('opens beside the map, newest first; the map lights it, holds still and makes room', () => {
    expect($('#atlasRead').hidden).toBe(true);
    row('product').click();
    expect($('#atlasRead').hidden).toBe(false);
    expect($('.atlas-read__title').textContent).toBe('Product & Design');
    expect(readRows().map((r) => r.querySelector('.atlas-read__text').textContent)).toEqual([
      'Wants every chart to say when things happened', 'Likes cards with 16 px corners',
    ]);
    expect(readRows()[0].querySelector('.atlas-read__new')).not.toBeNull();
    expect(row('product').classList.contains('is-open')).toBe(true);
    expect(ctrl.focusTopic).toHaveBeenLastCalledWith('product');
    expect(ctrl.setPanelOpen).toHaveBeenLastCalledWith(true);
  });

  it('pointing at a memory rings its dot; clicking it opens it', () => {
    row('product').click();
    readRows()[1].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    expect(ctrl.highlightNode).toHaveBeenLastCalledWith(id(2));
    readRows()[1].querySelector('[data-act="open"]').click();
    expect(ctrl.selectNode).toHaveBeenLastCalledWith(id(2));
    expect($('#atlasDetail').classList.contains('is-open')).toBe(true);
  });

  it('clicking the open topic again, or ×, closes it', () => {
    row('product').click();
    row('product').click();
    expect($('#atlasRead').hidden).toBe(true);
    expect(ctrl.setPanelOpen).toHaveBeenLastCalledWith(false);
    row('you').click();
    $('#atlasRead [data-act="close"]').click();
    expect($('#atlasRead').hidden).toBe(true);
  });

  it('New this week lists what was learned in the last 7 days, from every topic', () => {
    row('new').click();
    expect($('.atlas-read__title').textContent).toBe('New this week');
    expect(readRows().map((r) => r.dataset.memoryId)).toEqual([id(1), id(4)]);
    expect(ctrl.focusTopic).toHaveBeenLastCalledWith('new');
  });
});

describe('search lists what it found', () => {
  it('in the panel, the words marked, and rings them on the map; clearing it goes back to the open topic', async () => {
    row('eng').click();
    const input = $('#atlasSearchInput');
    input.value = 'email';
    input.dispatchEvent(new Event('input'));
    await new Promise((r) => setTimeout(r, 200));
    expect($('.atlas-read__title').textContent).toBe('3 found for “email”');
    expect([...document.querySelectorAll('#atlasRead mark')].map((m) => m.textContent)).toEqual(['email', 'email', 'email']);
    expect(ctrl.setMarked).toHaveBeenLastCalledWith(expect.arrayContaining([id(3), id(4), 'rule:r1']));
    input.value = '';
    input.dispatchEvent(new Event('input'));
    await new Promise((r) => setTimeout(r, 200));
    expect($('.atlas-read__title').textContent).toBe('Engineering');
    expect(ctrl.setMarked).toHaveBeenLastCalledWith([]);
    expect(ctrl.setFilter).toHaveBeenLastCalledWith(null);
  });
});

describe('edit and forget, in the list', () => {
  it('Edit: the text in a box, Save sends it, the list shows the new words', async () => {
    row('product').click();
    readRows()[1].querySelector('[data-act="edit"]').click();
    const box = $('#atlasEditText');
    expect(box.value).toBe('Likes cards with 16 px corners');
    box.value = 'Likes cards with 12 px corners';
    $('#atlasRead [data-act="save"]').click();
    await flush();
    expect(api.updateMemory).toHaveBeenCalledWith(id(2), 'Likes cards with 12 px corners');
    expect(readRows()[1].querySelector('.atlas-read__text').textContent).toBe('Likes cards with 12 px corners');
    expect(utils.showOk).toHaveBeenCalled();
  });

  it('a change the server could not save says so, and keeps the box open', async () => {
    api.updateMemory.mockResolvedValueOnce({ ok: false, error: 'The change could not be saved right now. Try again in a moment.' });
    row('product').click();
    readRows()[0].querySelector('[data-act="edit"]').click();
    $('#atlasEditText').value = 'Wants charts to say when';
    $('#atlasRead [data-act="save"]').click();
    await flush();
    expect(utils.showErr).toHaveBeenCalledWith('The change could not be saved right now. Try again in a moment.');
    expect($('#atlasEditText')).not.toBeNull();
  });

  it('Esc cancels; an empty memory is refused', async () => {
    row('product').click();
    readRows()[0].querySelector('[data-act="edit"]').click();
    $('#atlasEditText').value = '   ';
    $('#atlasRead [data-act="save"]').click();
    await flush();
    expect(api.updateMemory).not.toHaveBeenCalled();
    expect(utils.showErr).toHaveBeenCalled();
    $('#atlasEditText').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect($('#atlasEditText')).toBeNull();
  });

  it('a rule is edited where rules live: its instructions in settings', async () => {
    row('rules').click();
    readRows()[0].querySelector('[data-act="edit"]').click();
    $('#atlasEditText').value = 'Never send anything without asking me first';
    $('#atlasRead [data-act="save"]').click();
    await flush(); await flush();
    expect(api.updateMemory).not.toHaveBeenCalled();
    expect(api.saveSettings).toHaveBeenCalledWith({ writingRules: [expect.objectContaining({ id: 'r1', instructions: 'Never send anything without asking me first' })] });
  });

  it('Forget asks first, then forgets', async () => {
    const { qmConfirm } = await import('../dialog.js');
    row('product').click();
    readRows()[0].querySelector('[data-act="forget"]').click();
    await flush(); await flush();
    expect(qmConfirm).toHaveBeenCalled();
    expect(api.deleteMemory).toHaveBeenCalledWith(id(1));
  });
});

describe('while the memories load', () => {
  it('a grey nebula and shimmering topics, gone once the map draws', async () => {
    vi.resetModules();
    resetCtrl();
    document.body.innerHTML = `<div class="view active" id="memoryView">${ATLAS}</div>`;
    let release;
    window.electronAPI = { ...api, getMemories: vi.fn(() => new Promise((r) => { release = () => r(RAW.map((m) => ({ ...m }))); })) };
    const m = await import('../memory.js');
    const loading = m.loadAtlas();
    await flush();
    expect($('#atlasLoading').hidden).toBe(false);
    expect(document.querySelectorAll('#atlasLoading circle').length).toBeGreaterThan(100);
    expect(document.querySelectorAll('#atlasLegendList .atlas-legend__skel')).toHaveLength(7);
    expect($('#atlasHeroSub .atlas-skel-line')).not.toBeNull();
    release();
    await loading;
    expect($('#atlasLoading').classList.contains('is-done')).toBe(true);
    expect(document.querySelectorAll('#atlasLegendList .atlas-legend__skel')).toHaveLength(0);
    expect($('#atlasHeroSub').textContent).toBe('6 memories across 5 topics');
    await new Promise((r) => setTimeout(r, 350));
    expect($('#atlasLoading').hidden).toBe(true);
  });

  it('a reload (after a forget) keeps the map that is there: no nebula', async () => {
    await new Promise((r) => setTimeout(r, 350));
    expect($('#atlasLoading').hidden).toBe(true);
    const again = mod.loadAtlas();
    expect($('#atlasLoading').hidden).toBe(true);
    await again;
    expect($('#atlasLoading').hidden).toBe(true);
  });

  it('waves run outward, the whole turns slowly, and neither moves when motion is reduced', () => {
    const css = readFileSync(path.join(DESKTOP, 'css/overlay/28-atlas.css'), 'utf8');
    expect(css).toMatch(/animation: atlasNebulaPulse 2\.8s ease-in-out infinite; animation-delay: var\(--d, 0s\);/);
    expect(css).toMatch(/\.atlas-loading__cloud \{[^}]*animation: atlasNebulaTurn 60s linear infinite;/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.atlas-loading__cloud, \.atlas-loading__cloud circle, \.atlas-loading__label \{ animation: none; \}/);
  });
});

describe('a memory names the chat it came from, and opens it', () => {
  const openRow = (n) => {
    row('product').click();
    readRows().find((r) => r.dataset.memoryId === id(n)).querySelector('[data-act="open"]').click();
  };

  it('shows the chat title as a link and opens that chat', async () => {
    const session = { id: 'c-1', messages: [{ role: 'user', content: 'x' }] };
    api.getChatHistory = vi.fn(async () => [{ id: 'other', messages: [] }, session]);
    window._qm_openChatSession = vi.fn();
    openRow(1);
    const link = $('#atlasDetail .atlas-source-link');
    expect(link.tagName).toBe('BUTTON');
    expect(link.textContent).toBe('Chart dates');
    expect(link.dataset.conversationId).toBe('c-1');
    link.click();
    await flush();
    expect(window._qm_openChatSession).toHaveBeenCalledWith(session);
    expect($('#atlasDetail').classList.contains('is-open')).toBe(false);
  });

  it('says so when the chat is not on this computer', async () => {
    api.getChatHistory = vi.fn(async () => []);
    window._qm_openChatSession = vi.fn();
    openRow(1);
    $('#atlasDetail .atlas-source-link').click();
    await flush();
    expect(window._qm_openChatSession).not.toHaveBeenCalled();
    expect(utils.showErr).toHaveBeenCalledWith('That chat is not on this computer');
  });

  it('without a source chat it stays plain text', () => {
    openRow(2);
    expect($('#atlasDetail .atlas-source-link')).toBeNull();
    expect($('#atlasDetail').textContent).toMatch(/Source\s*Conversation/);
  });

  it('the Windows detail window relays the click to the main window', () => {
    const read = (p) => readFileSync(path.join(DESKTOP, p), 'utf8');
    expect(read('memory-detail.html')).toMatch(/closest\('\.atlas-source-link\[data-conversation-id\]'\);\s*if \(src\) \{ window\.detailAPI\.openSource\(src\.dataset\.conversationId\)/);
    expect(read('preload-memory-detail.js')).toMatch(/openSource: \(id\) => ipcRenderer\.send\('mdetail:open-source', id\)/);
    expect(read('ipc/memoryDetail.js')).toMatch(/ipcMain\.on\('mdetail:open-source'[\s\S]*?sc\.send\('memory-detail:open-source', id\)/);
    const relay = read('ipc/memoryDetail.js').match(/ipcMain\.on\('mdetail:open-source'[\s\S]*?\n {2}\}\);/)[0];
    expect(relay, 'only a short string id').toContain("if (typeof id !== 'string' || !id || id.length > 200) return;");
    expect(relay, 'only from the detail window').toContain('if (!_isOpen() || e.sender !== state.memoryDetailWindow.webContents) return;');
    expect(read('preload.js')).toMatch(/onMemoryDetailOpenSource:\s+\(cb\) => ipcRenderer\.on\('memory-detail:open-source'/);
    expect(read('src/overlay/memory.js')).toMatch(/onMemoryDetailOpenSource\?\.\(\(id\) => _openSourceChat\(id\)\)/);
  });
});
