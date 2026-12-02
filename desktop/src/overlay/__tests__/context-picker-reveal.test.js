import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CP = readFileSync(path.join(D, 'ipc/contextPicker.js'), 'utf8');

describe('context picker reveal', () => {
  const load = CP.slice(CP.indexOf("win.webContents.once('did-finish-load'"));
  const loadBody = load.slice(0, load.indexOf('\n  });'));

  const seed = CP.slice(CP.indexOf('function _seed('), CP.indexOf('function _reveal('));

  it('seeds the content before anything is shown', () => {
    expect(seed).toMatch(/send\('ctx:init'/);
    expect(seed).not.toMatch(/showInactive\(\)/);
    expect(loadBody).not.toMatch(/showInactive\(\)/);
  });

  it('shows only from one place, so the guard cannot be bypassed', () => {
    const code = CP.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    expect((code.match(/showInactive\(\)/g) || []).length).toBe(1);
    const reveal = CP.slice(CP.indexOf('function _reveal('), CP.indexOf('function _open('));
    expect(reveal).toMatch(/showInactive\(\)/);
    expect(reveal).toMatch(/win\.isVisible\(\)\)\s*return/);
  });

  it('places at the measured height BEFORE revealing', () => {
    const h = CP.slice(CP.indexOf("ipcMain.on('ctx:set-height'"));
    const body = h.slice(0, h.indexOf('\n  });'));
    expect(body.indexOf('_place(')).toBeGreaterThan(-1);
    expect(body.indexOf('_reveal(')).toBeGreaterThan(body.indexOf('_place('));
  });

  it('still opens if the renderer never reports a height', () => {
    expect(seed).toMatch(/_revealTimer = setTimeout\(\(\) => _reveal\(win, 'timeout'\)/);
  });

  it('disarms that fallback on close', () => {
    const close = CP.slice(CP.indexOf('function _close('), CP.indexOf('function _close(') + 900);
    expect(close).toMatch(/clearTimeout\(_revealTimer\)/);
  });
});

const REND = readFileSync(path.join(D, 'context-picker.js'), 'utf8');

describe('context picker window reuse', () => {
  it('keeps the window and hides it instead of destroying it', () => {
    const close = CP.slice(CP.indexOf('function _close('), CP.indexOf('function _capHeight'));
    expect(close).toMatch(/win\.hide\(\)/);
    expect(close).not.toMatch(/win\.close\(\)/);
    expect(close).not.toMatch(/state\.contextPickerWindow = null/);
  });

  it('stops treating "a window exists" as "the picker is open"', () => {
    const fn = CP.slice(CP.indexOf('function _isOpen()'), CP.indexOf('function _isOpen()') + 220);
    expect(fn).toMatch(/_openState/);
  });

  it('seeds a reused window directly, since it will never load again', () => {
    expect(CP).toMatch(/if \(reusing\) _seed\(win, payload\)/);
    const dfl = CP.slice(CP.indexOf("once('did-finish-load'"));
    const handler = dfl.slice(0, dfl.indexOf("win.on('blur'"));
    expect(handler).toMatch(/_seed\(win, payload\)/);
    expect(handler.indexOf('insertCSS(liquidGlass.popupCss(')).toBeLessThan(handler.indexOf('_seed(win, payload)'));
  });

  it('opens at the height it last settled on', () => {
    expect(CP).toMatch(/_place\(win, _capHeight\(_lastHeight \|\| DEFAULT_H\)\)/);
    expect(CP).toMatch(/_lastHeight = _capHeight\(h\)/);
  });

  it('binds the native backdrop once per window, not once per open', () => {
    expect(CP).toMatch(/if \(!_acrylicApplied\)/);
    const closed = CP.slice(CP.indexOf("win.on('closed'"));
    expect(closed.slice(0, 400)).toMatch(/_acrylicApplied = false/);
  });

  it('undoes the fade-out that the previous close left on the root', () => {
    const init = REND.slice(REND.indexOf('API.onInit('), REND.indexOf('API.onInit(') + 3000);
    expect(init).toMatch(/classList\.remove\('ctx-closing'\)/);
  });

  it('restarts the open animation, which will not replay on its own', () => {
    const init = REND.slice(REND.indexOf('API.onInit('), REND.indexOf('API.onInit(') + 3000);
    expect(init).toMatch(/animation = 'none'/);
    expect(init).toMatch(/void el\.offsetWidth/);
  });

  it('resets the renderer state that used to die with the window', () => {
    const init = REND.slice(REND.indexOf('API.onInit('), REND.indexOf('API.onInit(') + 2200);
    for (const v of ['currentTab', 'inMeetingView', 'meetingsCache']) {
      expect(init, `${v} would carry over into the next open`).toMatch(new RegExp(`${v} =`));
    }
  });
});
