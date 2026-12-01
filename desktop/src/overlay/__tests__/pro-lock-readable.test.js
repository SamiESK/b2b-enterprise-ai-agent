import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The Pro lock screens (Memory, memory.js; Tasks, 32-tasks.css) have no ground
// of their own: on the glass at tint 0 the wallpaper is right behind the words.
// Memory's text was var(--t3), #464c68, and its list var(--t2), #8a90aa, and on
// a blue-green wallpaper the paragraph all but vanished (2026-10-22). Both locks
// now use white at the same set alphas.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

describe('the Pro lock screens read on the glass', () => {
  const mem = read('src/overlay/memory.js');
  const lock = mem.slice(mem.indexOf('function _renderMemoryLock()'), mem.indexOf('function _clearMemoryLock()'));
  const css = read('css/overlay/32-tasks.css');
  const rule = (sel) => (css.match(new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\{([^}]*)\\}`)) || [])[1] || '';

  it('Memory: no slate tokens on the text, white at 0.8 / 0.9 / 0.6', () => {
    expect(lock).not.toMatch(/color:var\(--t[23]\)/);
    expect(lock).toMatch(/<p style="font-size:14px;line-height:1\.6;color:rgba\(255,255,255,0\.8\);/);
    expect(lock).toMatch(/gap:11px;font-size:13px;color:rgba\(255,255,255,0\.9\);/);
    expect(lock).toMatch(/font-size:12px;color:rgba\(255,255,255,0\.6\);">Included in Pro and Max/);
  });

  it('Tasks: the same values', () => {
    expect(rule('.qt-lock-p')).toMatch(/font-size:14px;line-height:1\.6;color:rgba\(255,255,255,0\.8\);/);
    expect(rule('.qt-lock-list li')).toMatch(/color:rgba\(255,255,255,0\.9\);/);
    expect(rule('.qt-lock-note')).toMatch(/color:rgba\(255,255,255,0\.6\);/);
  });
});
