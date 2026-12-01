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

/**
 * "THE CONTEXT MENU IS TOO LARGE ON THE STRIP."
 *
 * The picker is its own window that grows to fit its content, and the content
 * is "every running app" — unbounded by nature. With eight of them it measured
 * 521px against a 470px strip: TALLER THAN THE SURFACE IT BELONGS TO.
 *
 * That is not only ugly. _place() puts the picker above the "+" button, which
 * is what its open animation is built for (transform-origin: bottom center,
 * growing upward out of the button). A picker that cannot fit there flips
 * below instead — so it hung off the bottom of the strip and played its
 * grow-upward animation downward. Size was breaking placement.
 *
 * Fixed from both ends: the rows and chrome got denser (521 → 414, measured by
 * rendering the real CSS in Chromium), and the ceiling became the owner's own
 * height instead of a flat number nobody could justify.
 */

describe('the picker may not outgrow the surface it opens from', () => {
  it('derives its ceiling from the owner window, not a magic number', () => {
    expect(MAIN).toMatch(/function _capHeight\(h\)/);
    const fn = MAIN.slice(MAIN.indexOf('function _capHeight(h)'), MAIN.indexOf('function _place(win, h)'));
    expect(fn, "the owner's height is the cap").toMatch(/_ownerWin\.getBounds\(\)\.height/);
    expect(fn, 'with clearance so it never reaches the edge').toMatch(/OWNER_MARGIN/);
    // …and a fallback for an owner that vanished mid-flight.
    expect(fn).toMatch(/workArea\.height/);
  });

  it('applies the cap on every resize, not just at open', () => {
    const h = MAIN.slice(MAIN.indexOf("ipcMain.on('ctx:set-height'"), MAIN.indexOf("ipcMain.on('ctx:set-height'") + 260);
    expect(h).toMatch(/_capHeight\(h\)/);
    // The old flat clamp is gone from both sides.
    expect(MAIN).not.toMatch(/Math\.min\(560,/);
    expect(REND).not.toMatch(/Math\.min\(520,/);
  });

  it('splits the decision: the renderer measures, main decides what fits', () => {
    // The renderer knows the content and nothing about the window it sits over,
    // so a ceiling there is a number it cannot justify.
    const fn = REND.slice(REND.indexOf('function autosize()'), REND.indexOf('function autosize()') + 1400);
    expect(fn).toMatch(/API\.setHeight\(h\)/);
    expect(fn, 'only a sanity bound, not a design cap').toMatch(/Math\.min\(2000,/);
  });

  it('still fits with the strip at its design size', () => {
    // 430x470 is the panel; the picker measured 414 after the density pass.
    // If PANEL_H ever shrinks below the picker's content height the cap starts
    // clipping the list, and this is where that gets noticed.
    const panelH = Number((WM.match(/const PANEL_H = (\d+);/) || [])[1]);
    const margin = Number((MAIN.match(/const OWNER_MARGIN = (\d+);/) || [])[1]);
    expect(panelH, 'PANEL_H still parses').toBeGreaterThan(0);
    expect(panelH - margin, 'a full picker (~414px measured) fits the cap').toBeGreaterThanOrEqual(414);
  });
});

/**
 * "CAN WE MAKE THE CONTEXT MENU A BIT TALLER?"
 *
 * The header rule caps the picker at the room between the strip's header and
 * its "+". The strip sizes itself to its conversation, so a fresh one is short,
 * the cap fell to its floor, and the floor was 240: after ~152px of chrome the
 * list had two and a half rows.
 *
 * _capHeight is run for real here, lifted out of the source with its
 * constants and handed stand-ins for the windows and the display.
 */
describe('a short strip still gets a menu', () => {
  const num = (name) => Number((MAIN.match(new RegExp(`const ${name} = (\\d+);`)) || [])[1]);
  const CHROME = 152;   // 414 measured for eight apps, less 8 x 32px rows and 6px of list padding
  const ROW = 32;
  const WORK_AREA = { x: 0, y: 25, width: 1440, height: 875 };

  // A strip at `stripY`, `stripH` tall, header ending 56px down, "+" `plusY`
  // down it; the picker's content wants `want` px.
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
    // A fresh 330px strip: header to "+" leaves 166px, under the floor.
    const h = cap({ stripY: 400, stripH: 330, plusY: 250, want: 900 });
    expect(Math.floor((h - CHROME - 6) / ROW), 'whole rows visible').toBeGreaterThanOrEqual(6);
    // It was 240 — two and a half rows.
    expect(h).toBeGreaterThan(240);
  });

  it('still fits a short list to its content', () => {
    expect(cap({ stripY: 400, stripH: 330, plusY: 250, want: 250 })).toBe(250);
  });

  it('fits seven rows outright, so a list that nearly fits does not scroll by a sliver', () => {
    // Seven rows measured 384px in Chromium. Under a 380 floor that list
    // scrolled by 4px and its last row sat greyed out under the fade.
    expect(cap({ stripY: 400, stripH: 330, plusY: 250, want: 384 })).toBe(384);
  });

  it('still lets a tall strip fill to its header, above the floor', () => {
    // 800px strip: header to "+" is 636px, so 600px of content gets all 600.
    expect(cap({ stripY: 50, stripH: 800, plusY: 720, want: 600 })).toBe(600);
  });

  it('never grows so tall that _place() would flip it below the strip', () => {
    // Strip high on the display: only 205px above the "+". A taller menu would
    // cross the top of the work area and be flipped below the button.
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
  // Measured by rendering this CSS in Chromium at 300px wide with eight apps.
  // Source assertions because vitest has no layout engine; each pins one value
  // that the measurement depended on.
  const rule = (sel) => {
    const i = CSS.indexOf(sel);
    expect(i, `missing rule: ${sel}`).toBeGreaterThan(-1);
    return CSS.slice(i, CSS.indexOf('}', i));
  };

  it('keeps the list row at 32px — a 22px icon in 5px of padding', () => {
    // It was a 26px icon in 8px of padding: 42px, a menu row's worth of air for
    // a list that is only ever scanned. Eight rows was two thirds of the window.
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
    // .picker-item belongs to a different surface (src/overlay/context-picker.js)
    // that shares this stylesheet. Shrinking it here would have been a silent
    // change to a menu nobody complained about.
    expect(rule('.picker-item {')).toMatch(/padding: 9px 14px;/);
  });
});

describe('the bottom fade means "there is more below"', () => {
  it('is dropped when there is not', () => {
    // Painted unconditionally, it greyed out the last app in a list that fits —
    // reading as disabled. Visible in every screenshot of this menu.
    expect(CSS).toMatch(/\.ctx-list\.no-fade \{ -webkit-mask-image: none; mask-image: none; \}/);
    expect(REND).toMatch(/classList\.toggle\('no-fade', elList\.scrollHeight <= elList\.clientHeight \+ 1\)/);
  });

  it('keeps the fade for the in-strip popover, which is opt-out', () => {
    // src/strip/app-context.js renders the same ctx-* markup into a fixed-height
    // list that really does scroll. It never sets no-fade, so it is unchanged.
    expect(rulelessMask()).toBe(true);
    function rulelessMask() {
      const list = CSS.slice(CSS.indexOf('.ctx-list {'), CSS.indexOf('.ctx-list.no-fade'));
      return /mask-image: linear-gradient/.test(list);
    }
  });
});

describe('the picker does not chase a strip being dragged', () => {
  it('closes on move instead of re-placing itself', () => {
    // The expanded strip is dragged by `-webkit-app-region: drag` — an
    // OS-level window move with no drag-start, no drag-end and no IPC. All
    // main sees is a stream of 'move' events, so the old handler fired a
    // setBounds on a SECOND window for every frame of a drag whose start and
    // end it could not see. The two windows visibly came apart.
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
    // Closing on that would mean the menu never appeared at all.
    expect(MAIN).toMatch(/const FOLLOW_GRACE_MS = \d+;/);
    const fn = MAIN.slice(MAIN.indexOf('function _attachStripFollow()'), MAIN.indexOf('function _close(reason)'));
    expect(fn).toMatch(/Date\.now\(\) - _openedAt < FOLLOW_GRACE_MS\) return;/);
  });
});

describe('the picker can be closed by aiming at something', () => {
  it('has a close button', () => {
    // Dismiss was click-outside only, which a menu cannot teach you: no
    // affordance, nothing to aim at, and on a picker that overlaps its own
    // strip most of the obvious "click away" spots are still inside it.
    expect(REND).toMatch(/function makeCloseBtn\(\)/);
    const fn = REND.slice(REND.indexOf('function makeCloseBtn()'), REND.indexOf('function makeCloseBtn()') + 500);
    expect(fn).toMatch(/API\.dismiss\(\)/);
    expect(fn, 'a bare glyph needs a name').toMatch(/aria-label', 'Close'/);
    expect(fn, 'the row is clickable too — do not dismiss twice').toMatch(/e\.stopPropagation\(\)/);
  });

  it('is in BOTH headers, not just the one', () => {
    // The meetings sub-view swaps in its own .ctx-tabs header (#ctxBack).
    // Building the button inline would have left that view with no way out,
    // which is the exact state this fixes.
    expect((REND.match(/makeCloseBtn\(\)\)/g) || []).length).toBe(2);
    const meet = REND.slice(REND.indexOf('function openMeetings()'), REND.indexOf('function openMeetings()') + 1300);
    expect(meet).toMatch(/back\.appendChild\(makeCloseBtn\(\)\)/);
  });

  it('sits inline in the tab row and costs no height', () => {
    // Measured: the header stays 42px and the picker stays 414px. Without the
    // flex row the button wrapped onto a second line and the header went to 62.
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
