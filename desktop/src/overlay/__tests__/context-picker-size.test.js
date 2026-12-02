import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const CSS  = read('css/strip/07-app-context.css');
const MAIN = read('ipc/contextPicker.js');
const REND = read('context-picker.js');
const WM   = read('lib/windowManager.js');


describe('the picker may not outgrow the surface it opens from', () => {
  it('derives its ceiling from the owner window, not a magic number', () => {
    expect(MAIN).toMatch(/function _capHeight\(h\)/);
    const fn = MAIN.slice(MAIN.indexOf('function _capHeight(h)'), MAIN.indexOf('function _place(win, h)'));
    expect(fn, "the owner's height is the cap").toMatch(/_ownerWin\.getBounds\(\)\.height/);
    expect(fn, 'with clearance so it never reaches the edge').toMatch(/OWNER_MARGIN/);
    expect(fn).toMatch(/workArea\.height/);
  });

  it('applies the cap on every resize, not just at open', () => {
    const h = MAIN.slice(MAIN.indexOf("ipcMain.on('ctx:set-height'"), MAIN.indexOf("ipcMain.on('ctx:set-height'") + 260);
    expect(h).toMatch(/_capHeight\(h\)/);
    expect(MAIN).not.toMatch(/Math\.min\(560,/);
    expect(REND).not.toMatch(/Math\.min\(520,/);
  });

  it('splits the decision: the renderer measures, main decides what fits', () => {
    const fn = REND.slice(REND.indexOf('function autosize()'), REND.indexOf('function autosize()') + 1400);
    expect(fn).toMatch(/API\.setHeight\(h\)/);
    expect(fn, 'only a sanity bound, not a design cap').toMatch(/Math\.min\(2000,/);
  });

  it('still fits with the strip at its design size', () => {
    const panelH = Number((WM.match(/const PANEL_H = (\d+);/) || [])[1]);
    const margin = Number((MAIN.match(/const OWNER_MARGIN = (\d+);/) || [])[1]);
    expect(panelH, 'PANEL_H still parses').toBeGreaterThan(0);
    expect(panelH - margin, 'a full picker (~414px measured) fits the cap').toBeGreaterThanOrEqual(414);
  });
});

describe('a short strip still gets a menu', () => {
  const num = (name) => Number((MAIN.match(new RegExp(`const ${name} = (\\d+);`)) || [])[1]);
  const CHROME = 152;
  const ROW = 32;
  const WORK_AREA = { x: 0, y: 25, width: 1440, height: 875 };

  function cap({ stripY, stripH, plusY, want, owner = 'strip' }) {
    const src = MAIN.slice(MAIN.indexOf('function _capHeight(h)'), MAIN.indexOf('function _place(win, h)'));
    const consts = ['DEFAULT_H', 'MIN_H', 'MIN_USABLE_H', 'OWNER_MARGIN', 'OVERLAY_MAX_H', 'GAP', 'HEADER_GAP']
      .map((n) => `const ${n} = ${num(n)};`).join('\n');
    const ownerWin = { isDestroyed: () => false, getBounds: () => ({ x: 400, y: stripY, width: 430, height: stripH }) };
    const state = { mainWindow: owner === 'main' ? ownerWin : null };
    const screen = { getDisplayNearestPoint: () => ({ workArea: WORK_AREA }) };
    const anchor = { x: 420, y: stripY + plusY, width: 26, height: 26 };
    const make = new Function('_anchor', '_headerBottomRel', '_ownerWin', 'state', 'screen', `${consts}\n${src}\nreturn _capHeight;`);
    return make(anchor, owner === 'main' ? 0 : 56, ownerWin, state, screen)(want);
  }

  it('shows a menu\'s worth of rows over a short strip — the reported case', () => {
    const h = cap({ stripY: 400, stripH: 330, plusY: 250, want: 900 });
    expect(Math.floor((h - CHROME - 6) / ROW), 'whole rows visible').toBeGreaterThanOrEqual(6);
    expect(h).toBeGreaterThan(240);
  });

  it('still fits a short list to its content', () => {
    expect(cap({ stripY: 400, stripH: 330, plusY: 250, want: 250 })).toBe(250);
  });

  it('fits seven rows outright, so a list that nearly fits does not scroll by a sliver', () => {
    expect(cap({ stripY: 400, stripH: 330, plusY: 250, want: 384 })).toBe(384);
  });

  it('still lets a tall strip fill to its header, above the floor', () => {
    expect(cap({ stripY: 50, stripH: 800, plusY: 720, want: 600 })).toBe(600);
  });

  it('never grows so tall that _place() would flip it below the strip', () => {
    const plusScreenY = 30 + 220;
    const h = cap({ stripY: 30, stripH: 300, plusY: 220, want: 900 });
    const top = plusScreenY - num('GAP') - h;
    expect(top, 'its top stays on the display').toBeGreaterThanOrEqual(WORK_AREA.y);
    expect(h).toBe(plusScreenY - num('GAP') - WORK_AREA.y);
  });

  it('leaves the main window\'s picker at the in-window fallback\'s ceiling', () => {
    expect(cap({ stripY: 40, stripH: 900, plusY: 820, want: 900, owner: 'main' })).toBe(num('OVERLAY_MAX_H'));
  });
});

describe('density — the numbers that produced 414', () => {
  const rule = (sel) => {
    const i = CSS.indexOf(sel);
    expect(i, `missing rule: ${sel}`).toBeGreaterThan(-1);
    return CSS.slice(i, CSS.indexOf('}', i));
  };

  it('keeps the list row at 32px — a 22px icon in 5px of padding', () => {
    const item = rule('.ctx-item {');
    expect(item).toMatch(/padding: 5px 7px;/);
    expect(rule('.ctx-item__icon {')).toMatch(/width: 22px; height: 22px;/);
  });

  it('keeps the chrome tight', () => {
    expect(rule('.ctx-tabs {'), 'tab bar').toMatch(/padding: 8px 10px 6px;/);
    expect(rule('.ctx-clear {'), 'Clear All row').toMatch(/padding: 2px 12px 4px;/);
    expect(rule('.ctx-actions {'), 'footer').toMatch(/padding: 8px 10px 10px;/);
    expect(rule('.ctx-action {'), 'footer buttons').toMatch(/padding: 7px 11px;/);
  });

  it('leaves the OVERLAY\'s picker rows alone', () => {
    expect(rule('.picker-item {')).toMatch(/padding: 9px 14px;/);
  });
});

describe('the bottom fade means "there is more below"', () => {
  it('is dropped when there is not', () => {
    expect(CSS).toMatch(/\.ctx-list\.no-fade \{ -webkit-mask-image: none; mask-image: none; \}/);
    expect(REND).toMatch(/classList\.toggle\('no-fade', elList\.scrollHeight <= elList\.clientHeight \+ 1\)/);
  });

  it('keeps the fade for the in-strip popover, which is opt-out', () => {
    expect(rulelessMask()).toBe(true);
    function rulelessMask() {
      const list = CSS.slice(CSS.indexOf('.ctx-list {'), CSS.indexOf('.ctx-list.no-fade'));
      return /mask-image: linear-gradient/.test(list);
    }
  });
});

describe('the picker does not chase a strip being dragged', () => {
  it('closes on move instead of re-placing itself', () => {
    const fn = MAIN.slice(MAIN.indexOf('function _attachStripFollow()'), MAIN.indexOf('function _close(reason)'));
    expect(fn).toMatch(/_close\('strip-' \+ \(e\?\.type \|\| 'move'\)\)/);
    expect(fn, 'no more setBounds-per-frame chase').not.toMatch(/_place\(state\.contextPickerWindow/);
  });

  it('still closes when the strip goes away entirely', () => {
    const fn = MAIN.slice(MAIN.indexOf('function _attachStripFollow()'), MAIN.indexOf('function _close(reason)'));
    for (const ev of ['move', 'moved', 'resize', 'hide', 'minimize']) {
      expect(fn, `still listens for "${ev}"`).toMatch(new RegExp(`sw\\.on\\('${ev}'`));
    }
  });

  it('ignores a move that is the open settling, not a drag', () => {
    expect(MAIN).toMatch(/const FOLLOW_GRACE_MS = \d+;/);
    const fn = MAIN.slice(MAIN.indexOf('function _attachStripFollow()'), MAIN.indexOf('function _close(reason)'));
    expect(fn).toMatch(/Date\.now\(\) - _openedAt < FOLLOW_GRACE_MS\) return;/);
  });
});

describe('the picker can be closed by aiming at something', () => {
  it('has a close button', () => {
    expect(REND).toMatch(/function makeCloseBtn\(\)/);
    const fn = REND.slice(REND.indexOf('function makeCloseBtn()'), REND.indexOf('function makeCloseBtn()') + 500);
    expect(fn).toMatch(/API\.dismiss\(\)/);
    expect(fn, 'a bare glyph needs a name').toMatch(/aria-label', 'Close'/);
    expect(fn, 'the row is clickable too — do not dismiss twice').toMatch(/e\.stopPropagation\(\)/);
  });

  it('is in BOTH headers, not just the one', () => {
    expect((REND.match(/makeCloseBtn\(\)\)/g) || []).length).toBe(2);
    const meet = REND.slice(REND.indexOf('function openMeetings()'), REND.indexOf('function openMeetings()') + 1300);
    expect(meet).toMatch(/back\.appendChild\(makeCloseBtn\(\)\)/);
  });

  it('sits inline in the tab row and costs no height', () => {
    const tabs = CSS.slice(CSS.indexOf('.ctx-tabs {'), CSS.indexOf('.ctx-tabs__group'));
    expect(tabs).toMatch(/display: flex; align-items: center;/);
    const group = CSS.slice(CSS.indexOf('.ctx-tabs__group {'), CSS.indexOf('.ctx-close {'));
    expect(group, 'a flex item defaults to min-width:auto and would push it off the edge')
      .toMatch(/min-width: 0;/);
  });

  it('stays right in the Back header too, which has no flexible group', () => {
    const close = CSS.slice(CSS.indexOf('.ctx-close {'), CSS.indexOf('.ctx-close:hover'));
    expect(close).toMatch(/margin-left: auto;/);
  });
});
