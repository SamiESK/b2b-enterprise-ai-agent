import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { threadHasContent, MEETING_CONTEXT_CLASS } from '../../strip/thread-content.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.join(D, ...p), 'utf8');

const thread = (html) => { const el = document.createElement('div'); el.innerHTML = html; return el; };

describe('what a new chat would clear', () => {
  it('an empty thread: nothing', () => {
    expect(threadHasContent(thread(''))).toBe(false);
    expect(threadHasContent(null)).toBe(false);
    expect(threadHasContent(thread('<div class="conv-spacer"></div>'))).toBe(false);
  });

  it('an exchange', () => {
    expect(threadHasContent(thread('<div class="conv-exchange"><div class="conv-user">hi</div></div>'))).toBe(true);
  });

  it('a meeting being asked about — the block the history viewer renders', () => {
    expect(threadHasContent(thread(`<div class="${MEETING_CONTEXT_CLASS}"><div class="viewer-meeting-title">Standup</div></div>`))).toBe(true);
  });

  it('the meeting notes view, wherever the thread stands', () => {
    const view = document.createElement('div');
    view.className = 'meeting-notes-view show';
    document.body.appendChild(view);
    try {
      expect(threadHasContent(thread(''))).toBe(true);
      view.classList.remove('show');
      expect(threadHasContent(thread(''))).toBe(false);
    } finally { view.remove(); }
  });
});

describe('the wiring', () => {
  it('the history viewer tags the meeting block it renders into the thread', () => {
    const h = read('src', 'strip', 'history.js');
    expect(h).toMatch(/import \{ MEETING_CONTEXT_CLASS \} from '\.\/thread-content\.js';/);
    expect(h).toMatch(/ctx\.className = MEETING_CONTEXT_CLASS;/);
  });

  it('the + is greyed and acts by the same rule, and a new chat restores the plain prompt', () => {
    const sm = read('src', 'strip', 'state-machine.js');
    expect(sm).toMatch(/import \{ threadHasContent \} from '\.\/thread-content\.js';/);
    expect(sm).toMatch(/discardBtn\.disabled = !!\(isProc \|\| s === S\.THINKING\) \|\| !threadHasContent\(convThread\);/);
    expect(sm).not.toMatch(/hasMeetingNotes/);
    const a = read('src', 'strip', 'actions.js');
    expect(a).toMatch(/import \{ threadHasContent \} from '\.\/thread-content\.js';/);
    expect(a).toMatch(/if \(!threadHasContent\(convThread\)\) return false; \/\/ already a new chat/);
    expect(a).toMatch(/cmdInput\.dataset\.placeholder = 'Ask anything';/);
    expect(a).toMatch(/setOriginalScreenContext\(''\);/);
    expect(a).toMatch(/window\._qm_closeMeetingNotesView\?\.\(\);/);
  });
});
