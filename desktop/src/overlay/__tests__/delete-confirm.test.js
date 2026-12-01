import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * ONE CLICK ON THE BIN DROPPED IT. A dictionary word or a snippet went the
 * moment its delete button was clicked, with no way back. Both now ask first,
 * in the house confirm dialog (dialog.js qmConfirm, the red "Delete"), and
 * name what is going.
 *
 * AND THE LIST JUMPED. A delete reloaded the list, and the reload painted the
 * loading skeleton over it first (eight grey rows, then the list again); a long
 * list lost its scroll on top. Now the row closes up in place, the list follows
 * the data, and the skeleton belongs to the first load only. Meetings had the
 * same reload and gets the same fix.
 */
describe.each([
  ['src/overlay/dictionary.js', '.dv-word-act-del', 'deleteDictionaryWord(id)', 'Delete this word?', '.dv-word-item'],
  ['src/overlay/snippets.js', '.sn-item-act-del', 'deleteSnippet(id)', 'Delete this snippet?', '.sn-item'],
])('%s', (file, button, call, title, row) => {
  const src = read(file);
  const handler = src.slice(src.indexOf(`listEl.querySelectorAll('${button}')`), src.indexOf('});\n  });\n}', src.indexOf(`listEl.querySelectorAll('${button}')`)));

  it('asks before it deletes, and does nothing when the answer is no', () => {
    expect(src).toContain("import { qmConfirm } from './dialog.js';");
    expect(handler).toMatch(/if \(!await qmConfirm\(\{[\s\S]*?\}\)\) return;/);
    expect(handler.indexOf('qmConfirm(')).toBeLessThan(handler.indexOf(`window.electronAPI.${call}`));
  });

  it('says what is going, in red', () => {
    expect(handler).toContain(`title: '${title}'`);
    expect(handler).toContain("confirmText: 'Delete'");
    expect(handler).toContain('danger: true');
  });

  it('closes the row up in place: no reload (no skeleton) between the delete and the list', () => {
    expect(handler).toContain(`await collapseOut(btn.closest('${row}'));`);
    expect(handler).toContain('_renderList();');
    // A reload only if the delete failed, to put the row back.
    expect(handler.replace(/catch \{[^}]*\}/, '')).not.toContain('_reload()');
  });

  it('the skeleton is for the first load only', () => {
    const reload = src.slice(src.indexOf('async function _reload()'), src.indexOf('\n}\n', src.indexOf('async function _reload()')));
    expect(reload).toMatch(/if \(!_loaded\) _showSkeleton\(\);/);
    expect(reload).toContain('_loaded = true;');
  });

  it('editing still replaces the entry without asking (that is not a delete)', () => {
    expect(src).toMatch(/if \(_editingId\) \{\s*await window\.electronAPI\.\w+\(_editingId\);/);
  });
});

describe('meetings: the same reload, the same fix', () => {
  const src = read('src/overlay/meetings.js');
  it('skeleton on the first load only, and a deleted meeting closes up first', () => {
    expect(src).toContain('if (!_meetingsLoaded) listEl.innerHTML = _skeletonList();');
    expect(src).toContain("await collapseOut(btn.closest('.mtg-item'));");
  });
});

describe('collapseOut (src/overlay/utils.js)', async () => {
  const { collapseOut } = await import('../utils.js');
  afterEach(() => { vi.useRealTimers(); });

  it('closes the row and takes it out, even when no transition reports', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div id="list"><div class="row" style="padding:10px">one</div><div class="row">two</div></div>';
    const row = document.querySelector('.row');
    const done = collapseOut(row, 180);
    expect(row.style.height).toBe('0px');
    expect(row.style.opacity).toBe('0');
    vi.advanceTimersByTime(300);
    await done;
    expect(document.querySelectorAll('.row')).toHaveLength(1);
  });

  it('a row already gone resolves at once', async () => {
    await expect(collapseOut(null)).resolves.toBeUndefined();
  });
});

describe('chats, notes and memories ask first too', () => {
  it('a chat', () => {
    const src = read('src/overlay/history.js');
    const at = src.indexOf("list.querySelectorAll('.chats-history-delete[data-id]')");
    const handler = src.slice(at, src.indexOf('renderHistory();', at));
    expect(handler).toMatch(/if \(!await qmConfirm\(\{\s*title: 'Delete this chat\?'[\s\S]*?danger: true,\s*\}\)\) return;/);
    expect(handler.indexOf('qmConfirm(')).toBeLessThan(handler.indexOf('deleteHistoryEntry('));
  });

  it('a note, inside deleteNote, so every way to delete one asks', () => {
    const src = read('src/overlay/notes.js');
    expect(src).toContain("import { qmConfirm } from './dialog.js';");
    const fn = src.slice(src.indexOf('async function deleteNote(note)'), src.indexOf('// ── Quick compose'));
    expect(fn).toMatch(/if \(!await qmConfirm\(\{\s*title: 'Delete this note\?'[\s\S]*?danger: true,\s*\}\)\) return;/);
    expect(fn.indexOf('qmConfirm(')).toBeLessThan(fn.indexOf('window.electronAPI.deleteNote('));
  });

  it('a memory, at every place one is forgotten (the reading panel, the detail panel, the Windows window, the static button)', () => {
    const src = read('src/overlay/memory.js');
    expect(src).toContain("title: 'Forget this memory?'");
    expect(src).toContain("confirmText: 'Forget'");
    expect((src.match(/!await _confirmForget\(/g) || []).length).toBe(4);
    // Each ask comes before its forget.
    for (const call of ['await _forgetMemory(memory);', 'await _forgetMemory(mem);', 'await window.electronAPI.deleteMemory(id);']) {
      const at = src.indexOf(call);
      expect(src.slice(Math.max(0, at - 200), at)).toContain('_confirmForget(');
    }
  });
});
