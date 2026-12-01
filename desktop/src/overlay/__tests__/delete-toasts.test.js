import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * A DELETE SAYS SO, AS AN ADD DOES. "Added "Kubernetes" to Dictionary" had no
 * counterpart: a deleted word, snippet, meeting, chat, note, memory, prompt,
 * rule or connected server just went. Each now confirms with the same toast,
 * worded to mirror its add, and only once the delete has actually happened.
 */
const CASES = [
  // [file, the delete call, the toast it shows after]
  ['src/overlay/dictionary.js', 'await gone;', 'showOk(word ? `Deleted "${toastName(word)}" from Dictionary` : \'Word deleted\');'],
  ['src/overlay/snippets.js', 'await gone;', 'showOk(trigger ? `Deleted "${toastName(trigger)}"` : \'Snippet deleted\');'],
  ['src/overlay/meetings.js', 'await gone;', "showOk('Meeting deleted', m ? toastName(_meetingTitle(m)) : '');"],
  ['src/overlay/meetings.js', 'await window.electronAPI.meetingDelete(_currentMeeting.id);', "showOk('Meeting deleted', toastName(title));"],
  ['src/overlay/history.js', 'await window.electronAPI.deleteHistoryEntry({ id })', "if (ok) showOk('Chat deleted', toastName(title));"],
  ['src/overlay/history.js', 'await window.electronAPI.clearChatHistory();', "showOk('Chat history deleted');"],
  ['src/overlay/import.js', 'await window.electronAPI.deleteImportedConversation({ id: btn.dataset.id });', "showOk('Conversation deleted', toastName(btn.dataset.title || ''));"],
  ['src/overlay/import.js', 'await window.electronAPI.deleteImportedConversation({ id });', "showOk('Conversation deleted', conv ? toastName(conv.title) : '');"],
  ['src/overlay/notes.js', 'await window.electronAPI.deleteNote(note.id);', "showOk('Note deleted', toastName(note.title || ''));"],
  ['src/overlay/memory.js', 'await _forgetMemory(memory);', "showOk('Memory forgotten', toastName(memory.text));"],
  ['src/overlay/memory.js', 'await _forgetMemory(mem);', "showOk('Memory forgotten', toastName(mem.text));"],
  ['src/overlay/quickdot.js', 'await window.electronAPI.deleteQuickDotPrompt(_editingId);', 'showOk(name ? `Deleted "${toastName(name)}"` : \'Prompt deleted\');'],
  ['src/overlay/quickdot.js', 'await window.electronAPI.deleteQuickDotPrompt(_presetPrompt.id);', 'showOk(`Deleted "${toastName(name)}"`);'],
  ['src/overlay/style.js', '_rules = _rules.filter(x => x.id !== rule.id);', 'showOk(rule.name ? `Deleted "${toastName(rule.name)}"` : \'Rule deleted\');'],
  ['src/overlay/integrations.js', 'await window.electronAPI.removeMcpServer(id);', "showOk('Removed', server?.name || 'MCP server');"],
  ['src/overlay/settings.js', 'await window.electronAPI.removeMcpServer(id);', "showOk('Removed', server?.name || 'MCP server');"],
];

describe.each(CASES)('%s', (file, call, toast) => {
  it(`after "${call.slice(0, 48)}…" it says so`, () => {
    const src = read(file);
    const at = src.indexOf(call);
    expect(at, call).toBeGreaterThan(-1);
    // The toast follows the delete closely: never before it, never far off.
    const after = src.slice(at, at + 700);
    expect(after).toContain(toast);
    expect(src.slice(Math.max(0, at - 400), at)).not.toContain(toast);
  });
});

describe('toastName (src/overlay/utils.js)', async () => {
  const { toastName } = await import('../utils.js');
  it('keeps a name to one line', () => {
    expect(toastName('Kubernetes')).toBe('Kubernetes');
    expect(toastName('  two\n lines  ')).toBe('two lines');
    expect(toastName('x'.repeat(80))).toBe(`${'x'.repeat(59)}…`);
    expect(toastName(null)).toBe('');
  });
});

describe('the imported list\'s delete button knows its conversation\'s name', () => {
  it('carries data-title, like the button beside it', () => {
    expect(read('src/overlay/import.js')).toContain('class="mini-btn convo-del-btn" data-id="${c.id}" data-title="${escA(c.title || \'\')}"');
  });
});

describe('the sidebar count follows the list', () => {
  it.each([
    ['src/overlay/dictionary.js', 'navCountDictionary', '_words'],
    ['src/overlay/snippets.js', 'navCountSnippets', '_snippets'],
  ])('%s keeps %s in step, from the one count function every render goes through', (file, id, list) => {
    const src = read(file);
    const fn = src.slice(src.indexOf('function _updateCounts()'), src.indexOf('\n}\n', src.indexOf('function _updateCounts()')));
    expect(fn).toContain(`setNavCount('${id}', ${list}.length);`);
    const render = src.slice(src.indexOf('function _renderList()'), src.indexOf('function _renderList()') + 400);
    expect(render).toContain('_updateCounts();');
  });
});
