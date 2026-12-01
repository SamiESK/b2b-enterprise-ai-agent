/**
 * The Dock menu's New chat and New note (lib/trayMenu.js buildDockTemplate)
 * open the window on a blank chat and a blank note, ready to type: main sends
 * 'newChat' / 'newNote' to switchView, which clicks through the page's own
 * controls, so the page decides what "new" means, as it does for a click.
 */
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const PAGE = `
  <div class="view" id="historyView"></div><div class="view" id="notesView"></div>
  <button class="chats-tab active" data-chats-tab="history"></button><button class="chats-tab" data-chats-tab="chat"></button>
  <button id="chatsNewBtn"></button><textarea id="chatsInputField"></textarea>
  <button id="ntNewBtn"></button><div id="ntBodyEditor" contenteditable="true" tabindex="0"></div>`;

describe("the Dock menu's destinations", () => {
  let switchView;
  beforeEach(async () => {
    vi.useFakeTimers();
    document.body.innerHTML = PAGE;
    ({ switchView } = await import('../views.js'));
  });
  afterEach(() => vi.useRealTimers());

  it('New chat: the Chat tab, then New chat, then the field', () => {
    const order = [];
    document.querySelector('.chats-tab[data-chats-tab="chat"]').addEventListener('click', () => order.push('chat tab'));
    document.getElementById('chatsNewBtn').addEventListener('click', () => order.push('new chat'));
    switchView('newChat');
    expect(document.getElementById('historyView').classList.contains('active')).toBe(true);
    vi.advanceTimersByTime(300);
    expect(order).toEqual(['chat tab', 'new chat']);
    expect(document.activeElement.id).toBe('chatsInputField');
  });

  it('New note: the page\'s New note button, then the cursor in the body', () => {
    let opened = 0;
    document.getElementById('ntNewBtn').addEventListener('click', () => { opened++; });
    switchView('newNote');
    expect(document.getElementById('notesView').classList.contains('active')).toBe(true);
    vi.advanceTimersByTime(300);
    expect(opened).toBe(1);
    expect(document.activeElement.id).toBe('ntBodyEditor');
  });
});
