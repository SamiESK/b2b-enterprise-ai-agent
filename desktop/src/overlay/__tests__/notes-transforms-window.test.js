import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire as __cr } from 'module';
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');

// ── The Notes editor's Transforms menu is a native acrylic window ───────────
//
// Two in-page attempts failed the same way: a position:fixed menu inside the
// overlay is captured by `.app`'s backdrop-filter / `.view.active`'s retained
// transform, which offsets it AND clips it at the Notes view's edge (it opened
// cut off at the window's right side), and its CSS glass could only imitate the
// acrylic the strip has. So it is now what the notification bell's popup
// already is: a separate OS window, anchored by main, wearing the real
// material. Both are instances of one controller, ipc/popoverWindow.js.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');

describe('one popover controller, two instances', () => {
  const pop = read('ipc', 'popoverWindow.js');

  it('notifWindow.js and transformsWindow.js are thin configs over createAnchoredPopover', () => {
    for (const f of ['notifWindow.js', 'transformsWindow.js']) {
      const src = read('ipc', f);
      expect(src).toContain("require('./popoverWindow')");
      expect(src).toContain('createAnchoredPopover({');
      expect(src).not.toContain('new BrowserWindow');
      expect(src).toContain('module.exports = { register: popover.register, close: popover.close };');
    }
    expect(pop).toContain('new BrowserWindow(');
  });

  it('the factory keeps the acrylic + follow + dismiss behaviour the bell popup had', () => {
    expect(pop).toContain('windowManager.applyAcrylic(win)');
    expect(pop).toContain('backdrop.applyNativeTint(win)');
    // The macOS material: the vibrancy, or Liquid Glass when the main window is
    // on it (lib/liquidGlass.js; glass-panels.test.js has the rest).
    expect(pop).toContain('...liquidGlass.popupMaterialOptions(),');
    expect(pop).toContain("w.on('move', move); w.on('moved', move); w.on('resize', move);");
    expect(pop).toContain("uIOhook.on('mouseup'");
    expect(pop).toContain('state[cfg.stateKey] = win;');
  });

  it('the bell keeps its channel names, so notifications.js and notif-window.js are untouched', () => {
    const n = read('ipc', 'notifWindow.js');
    for (const ch of ['notif:render', 'notif:progress', 'notif:close', 'notif:action', 'notif:closed',
                      'notifw:render', 'notifw:progress', 'notifw:action', 'notifw:set-height', 'notifw:dismiss']) {
      expect(n).toContain(`'${ch}'`);
    }
    expect(n).toContain("stateKey: 'notifWindow'");
    expect(n).toContain('width: 420');   // larger since 2026-10-23 (notif-panel.test.js)
  });

  it('HTML is optional: a static popover sends only the anchor', () => {
    expect(pop).toContain('_pendingHtml = payload.html == null ? null : String(payload.html);');
    expect(pop).toContain('if (_pendingHtml != null) win.webContents.send(CH.wRender, { html: _pendingHtml });');
  });
});

describe('the Transforms menu instance', () => {
  const t = read('ipc', 'transformsWindow.js');

  it('is 320 wide (a name and what it does), up to 520 tall, anchored 6px under the button, on its own appState slot', () => {
    expect(t).toContain("stateKey: 'transformsWindow'");
    expect(t).toContain('width: 320');
    expect(t).toContain('maxHeight: 520');
    expect(t).toContain('gap: 6');
    expect(t).toContain("htmlFile: 'transforms-window.html'");
    expect(t).toContain("preloadFile: 'preload-transforms-window.js'");
    expect(read('lib', 'appState.js')).toMatch(/^\s+transformsWindow: null,/m);
  });

  it('is registered in main and packaged', () => {
    const main = read('main.js');
    expect(main).toContain("require('./ipc/transformsWindow')");
    expect(main).toContain('ipcTransformsWindow.register();');
    for (const f of ['transforms-window.html', 'transforms-window.js', 'preload-transforms-window.js']) expect(ships(f), f).toBe(true);
  });

  it('windowManager keeps it above the strip and pushes it the tint slider\'s shade', () => {
    const wm = read('lib', 'windowManager.js');
    // (and the account menu's window after it: account-menu.test.js)
    expect(wm).toContain('[state.miniStripWindow, state.magicDotWindow, state.notifWindow, state.transformsWindow, state.accountWindow]');
    expect(wm).toContain('[state.notifWindow, state.contextPickerWindow, state.transformsWindow, state.accountWindow]');
  });

  it('the page holds the three rows on the shared glass shade, and relays the choice', () => {
    const html = read('transforms-window.html');
    for (const k of ['polish', 'professional', 'concise']) expect(html).toContain(`data-transform="${k}"`);
    expect(html).toContain('background: var(--qm-glass-shade, rgba(22,22,30,0.5));');
    expect(html).not.toContain('backdrop-filter');   // the material is the window's, not CSS
    const js = read('transforms-window.js');
    expect(js).toContain("API.action({ action: 'transform', transform: item.dataset.transform });");
    expect(js).toContain("if (e.key === 'Escape') API.dismiss();");
    const pre = read('preload-transforms-window.js');
    for (const ch of ['xformw:render', 'xformw:action', 'xformw:set-height', 'xformw:dismiss', 'glass:tint-css']) expect(pre).toContain(`'${ch}'`);
  });

  it('shows the menu the page drew, scrolls past its cap, and relays every kind of row', () => {
    const js = read('transforms-window.js');
    expect(js).toMatch(/API\.onRender\(\(\{ html \} = \{\}\) => \{[\s\S]*?root\.innerHTML = html;\s*autosize\(\);/);
    expect(js).toContain('const h = Math.ceil(root.scrollHeight);');   // the natural height, not the capped box
    for (const a of ["action: 'edit', id: edit.dataset.edit", "action: 'mine', id: mine.dataset.mine", "action: 'new'"]) expect(js).toContain(a);
    const html = read('transforms-window.html');
    expect(html).toMatch(/max-height: 100vh;/);
    expect(html).toMatch(/overflow-y: auto;/);
  });
});

describe('the overlay side', () => {
  const html = read('overlay.html');
  const js = read('src', 'overlay', 'notes.js');
  const css = read('css', 'overlay', '23-notes.css');
  const pre = read('preload.js');

  it('no in-page dropdown survives — markup, styles or positioning helper', () => {
    expect(html).not.toContain('ntTransformsDropdown');
    expect(html).not.toContain('nt-transform-item');
    expect(html).toContain('id="ntTransformsBtn"');
    expect(css).not.toContain('.nt-transforms-dropdown {');
    expect(css).not.toContain('.nt-transform-item');
    expect(js).not.toContain('anchor-menu');
    expect(js).not.toContain('ntTransformsDropdown');
  });

  it('opening sends the button rect and the menu; each row does its job; main\'s close clears the button state', () => {
    expect(js).toContain('window.electronAPI.transformsMenuOpen({ anchorRel: { x: r.left, y: r.top, width: r.width, height: r.height }, html });');
    expect(js).toContain("if (p.action === 'transform' && p.transform) applyBuiltIn(p.transform);");
    expect(js).toContain("else if (p.action === 'mine' && p.id != null) applyMine(p.id);");
    expect(js).toContain("else if (p.action === 'edit' && p.id != null) editTransform(p.id);");
    expect(js).toContain("else if (p.action === 'new') transformDialog(null);");
    expect(js).toMatch(/onTransformsClosed\?\.\(\(\) => \{\s*_transformsOpen = false;/);
    expect(js).toContain("if (_transformsOpen) { try { window.electronAPI.transformsMenuClose(); } catch {} }");
  });

  it('closes on outside click, Escape and resize, and applying a transform closes it first', () => {
    expect(js).toMatch(/if \(wrap && !wrap\.contains\(e\.target\)\) closeTransforms\(\);/);
    expect(js).toMatch(/e\.key === 'Escape'\) closeTransforms\(\)/);
    expect(js).toContain("window.addEventListener('resize', () => closeTransforms());");
    const apply = js.slice(js.indexOf('async function applyTransform'), js.indexOf('const gen = saver.generation();'));
    expect(apply).toContain('closeTransforms();');
  });

  it('preload exposes exactly the four bridge calls on the xform channels', () => {
    expect(pre).toContain('transformsMenuOpen:  (payload) => ipcRenderer.send("xform:open", payload)');
    expect(pre).toContain('transformsMenuClose: ()        => ipcRenderer.send("xform:close")');
    expect(pre).toContain('ipcRenderer.on("xform:action"');
    expect(pre).toContain('ipcRenderer.on("xform:closed"');
  });
});
