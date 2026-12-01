import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const src = (p) => readFileSync(path.join(D, p), 'utf8');
const noComments = (s) => s.replace(/^\s*\/\/.*$/gm, '');
const html = src('overlay.html');
const layout = src('css/overlay/02-layout.css');
const renderer = noComments(src('src/overlay/window-resize.js'));
const preload = noComments(src('preload.js'));
const ipc = noComments(src('ipc/settings.js'));

/**
 * Resizing the frameless overlay by its edges was finicky: the OS offers a
 * few pixels, and the topbar/sidebar drag regions covered even those at the
 * top. Eight `.win-gutter` strips now ring the window: no-drag (so the drag
 * regions lose the outer 8px) AND real handles — a drag on one resizes the
 * window through the main process from a bounds snapshot.
 */
describe('overlay window: resize handles', () => {
  it('eight strips — four edges, four corners — first in the body, each tagged with its edge', () => {
    const bodyAt = html.indexOf('<body>');
    const first = html.indexOf('class="win-gutter win-gutter--t"');
    expect(first).toBeGreaterThan(bodyAt);
    expect(first - bodyAt).toBeLessThan(800);
    for (const e of ['t', 'b', 'l', 'r', 'tl', 'tr', 'bl', 'br']) expect(html).toContain(`class="win-gutter win-gutter--${e}" data-edge="${e}"`);
  });

  it('strips are fixed, no-drag, above everything, with the right resize cursors, and gone in fullscreen', () => {
    expect(layout).toMatch(/\.win-gutter\{position:fixed;z-index:2147483000;-webkit-app-region:no-drag;/);
    expect(layout).not.toMatch(/\.win-gutter\{[^}]*pointer-events:none/);      // they take the pointer now — they ARE the handle
    expect(layout).toMatch(/\.win-gutter--t\{[^}]*cursor:ns-resize;\}/);
    expect(layout).toMatch(/\.win-gutter--l\{[^}]*cursor:ew-resize;\}/);
    expect(layout).toMatch(/\.win-gutter--tl\{[^}]*cursor:nwse-resize;\}/);
    expect(layout).toMatch(/\.win-gutter--tr\{[^}]*cursor:nesw-resize;\}/);
    expect(layout).toMatch(/html\.qm-fullscreen \.win-gutter\{display:none;\}/);
  });

  it('renderer: pointer capture, screen-space deltas, one bounds update per frame', () => {
    expect(renderer).toMatch(/e\.currentTarget\.setPointerCapture\(e\.pointerId\);/);
    expect(renderer).toMatch(/dragging = \{ edge, sx: e\.screenX, sy: e\.screenY,/);
    expect(renderer).toMatch(/if \(!dragging\.raf\) dragging\.raf = requestAnimationFrame\(/);
    expect(renderer).toMatch(/api\.windowResizeEnd\?\.\(\);/);
    expect(src('src/overlay/main.js')).toContain("import './window-resize.js';");
    expect(preload).toMatch(/windowResizeBegin: \(edge\)\s+=> ipcRenderer\.send\("window-resize-begin", edge\)/);
    expect(preload).toMatch(/windowResizeMove:\s+\(dx, dy\) => ipcRenderer\.send\("window-resize-move", dx, dy\)/);
  });

  it('main: bounds snapshot at begin, whole rectangle re-derived per move (no drift), min size enforced on the moving edges, no-op when fullscreen/maximized', () => {
    expect(ipc).toMatch(/ipcMain\.on\("window-resize-begin", \(_, edge\) => \{[\s\S]*?if \(!win \|\| win\.isFullScreen\(\) \|\| win\.isMaximized\(\) \|\| typeof edge !== 'string'\)/);
    expect(ipc).toMatch(/_resize = \{ edge, start: win\.getBounds\(\) \};/);
    expect(ipc).toMatch(/if \(edge\.includes\('l'\)\) \{ width = Math\.max\(RESIZE_MIN_W, start\.width - dx\); x = start\.x \+ start\.width - width; \}/);
    expect(ipc).toMatch(/if \(edge\.includes\('t'\)\) \{ height = Math\.max\(RESIZE_MIN_H, start\.height - dy\); y = start\.y \+ start\.height - height; \}/);
    expect(ipc).toMatch(/const RESIZE_MIN_W = 720, RESIZE_MIN_H = 500;/);
    // the same floor the window was created with
    expect(src('lib/windowManager.js')).toMatch(/minWidth:\s+720,\s*\n\s*minHeight: 500,/);
  });

  it('the drag regions that caused it are still there — the gutter is what makes them safe', () => {
    expect(layout).toMatch(/\.topbar-drag\{[^}]*-webkit-app-region:drag;/);
  });
});
