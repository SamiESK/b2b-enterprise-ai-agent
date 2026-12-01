import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';

// ── WHERE THE DOT GOES ───────────────────────────────────────────────────────
//
// "It doesn't seem to be always at the end of the word. Sometimes it'll be in
// the middle of the screen" — chat apps, Windows and Mac, after a double-click,
// a drag or Ctrl+A (2026-10-29).
//
// On Windows (desktop/scripts/quickdot-place-probe.js, a chat page on a Windows
// runner, the real mouse, the real QuickMindUIA.exe): the only probe that
// answered in a chat was the text search, and it took the LAST occurrence in
// the conversation: a double-clicked "quarterly" put the dot on the last
// message, 374px down, and a dragged phrase on the next message that repeated
// it. The precise probe crashed the helper (GetText), and the found range's box
// ran 50-60px past the last letter.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const squash = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');
const req = createRequire(import.meta.url);
const { implausibleEnd, firstPlausible, dragEnd, macSelectionEnd, LINE_SLACK, CLICK_REACH } = req(path.join(DESKTOP, 'lib', 'quickDotPlace.js'));

const DISPLAY = [{ x: 0, y: 0, width: 1920, height: 1080 }];

describe('an end point the gesture vouches for (lib/quickDotPlace.js)', () => {
  const click = { x: 500, y: 220 };
  const drag = { leftX: 300, rightX: 580, topY: 210, bottomY: 330 };

  it('a double-click: on the clicked line, within reach along it', () => {
    const ctx = { source: 'mouse', gesture: click, bounds: null, displays: DISPLAY };
    expect(implausibleEnd({ x: 540, y: 222 }, ctx)).toBe(null);
    // The search hit on the last message, 374px below the click.
    expect(implausibleEnd({ x: 415, y: 596 }, ctx)).toBe('is away from the click');
    expect(implausibleEnd({ x: click.x + CLICK_REACH + 1, y: 220 }, ctx)).toBe('is away from the click');
  });

  it('a drag: between where it started and where it ended, a line either side', () => {
    const ctx = { source: 'mouse', gesture: { x: 300, y: 330 }, bounds: drag, displays: DISPLAY };
    expect(implausibleEnd({ x: 1200, y: 330 }, ctx), 'the far end of a long last line is fine').toBe(null);
    expect(implausibleEnd({ x: 400, y: drag.bottomY + LINE_SLACK + 1 }, ctx)).toBe('is away from the drag');
    // The caret in a chat's message box, at the bottom of the window.
    expect(implausibleEnd({ x: 390, y: 640 }, ctx)).toBe('is away from the drag');
  });

  it('Ctrl+A has no gesture: on a display, and in the window when known', () => {
    const ctx = { source: 'ctrla', gesture: { x: 10, y: 10 }, bounds: null, displays: DISPLAY, window: { x: 100, y: 100, width: 800, height: 600 } };
    expect(implausibleEnd({ x: 390, y: 640 }, ctx)).toBe(null);
    expect(implausibleEnd({ x: 2500, y: 640 }, ctx)).toBe('is off every display');
    expect(implausibleEnd({ x: 950, y: 640 }, ctx)).toBe('is outside the app window');
  });

  it('takes the first answer that passes, and says why the others did not', () => {
    const ctx = { source: 'mouse', gesture: click, bounds: null, displays: DISPLAY };
    const { pick, rejected } = firstPlausible([
      null,
      { end: { x: 390, y: 640 }, via: 'caret-rect' },
      { end: { x: 518, y: 222 }, via: 'ia2' },
      { end: { x: 600, y: 222 }, via: 'later' },
    ], ctx);
    expect(pick.via).toBe('ia2');
    expect(rejected).toEqual([{ via: 'caret-rect', why: 'is away from the click' }]);
    expect(firstPlausible([], ctx)).toEqual({ pick: null, rejected: [] });
  });
});

describe('Windows asks the search near the gesture (ipc/magicDot.js, lib/winFocus.js)', () => {
  const MD = squash(read('ipc/magicDot.js'));
  const WF = squash(read('lib/winFocus.js'));

  it('passes the double-click or the drag\'s end to the search; Ctrl+A keeps the last match', () => {
    expect(MD).toContain("constfound=awaitwf.findTextRect(text,source==='ctrla'?null:_gesturePoint);");
    expect(WF).toContain("if(near&&Number.isFinite(near.x)&&Number.isFinite(near.y))args.push(String(Math.round(near.x)),String(Math.round(near.y)));");
  });

  it('every Windows answer must agree with the gesture, the caret and the search included', () => {
    // IA2 between the selection rect and the caret: the caret is the ACTIVE end
    expect(MD).toContain('const{pick,rejected}=firstPlausible([asEnd(os.sel),asEnd(ia2Rect),asEnd(os.caret)],_endContext(source));');
    expect(MD).toContain('wf.getSelectionEndRects?wf.getSelectionEndRects().catch(()=>({})):{}');
    expect(WF).toContain('return{sel,caret};');
    expect(MD).toContain('constwhy=found&&_implausibleEnd(found.endX,found.centerY,source);');
    expect(MD).toContain('endRect=why?null:found;');
    // physical px there, as the probes and uiohook speak
    expect(MD).toContain("(!_isMac&&typeofscreen.dipToScreenRect==='function')?screen.dipToScreenRect(null,bounds):bounds");
  });
});

describe('the helper (native/uia/QuickMindUIA.cs)', () => {
  const CS = read('native/uia/QuickMindUIA.cs');

  it('finds the occurrence nearest the point it is given, the last one without', () => {
    const fn = CS.slice(CS.indexOf('private static string _findTailRect('), CS.indexOf('private static double _distance('));
    expect(fn).toMatch(/if \(near == null\)\s*\{\s*best = docRange\.FindText\(cand, true, false\);/);
    expect(fn).toMatch(/var hit = rest\.FindText\(cand, false, false\);/);
    expect(fn).toMatch(/double d = _distance\(hit\.GetBoundingRectangles\(\), near\.Value\);/);
    expect(fn).toMatch(/rest\.MoveEndpointByRange\(TextPatternRangeEndpoint\.Start, hit, TextPatternRangeEndpoint\.End\);/);
    expect(fn).toMatch(/while \(seen < MaxOccurrences\)/);
  });

  it('measures the LAST LETTER of what it found, not the box of the whole run', () => {
    const fn = CS.slice(CS.indexOf('private static string _findTailRect('), CS.indexOf('private static double _distance('));
    expect(fn).toMatch(/var r = _endGlyphRect\(best\);/);
  });

  it('never reads the selection\'s text to test it is empty (GetText crashed on chat pages)', () => {
    const fn = CS.slice(CS.indexOf('private static string _selRect('), CS.indexOf('// caret-rect'));
    expect(fn).not.toMatch(/GetText\(/);
    expect(fn).toMatch(/sel\[0\]\.CompareEndpoints\(TextPatternRangeEndpoint\.Start, sel\[0\], TextPatternRangeEndpoint\.End\) >= 0\) return null;/);
    expect(CS).toMatch(/\[System\.Runtime\.ExceptionServices\.HandleProcessCorruptedStateExceptions, System\.Security\.SecurityCritical\]\s*private static string _selRect\(/);
  });
});

// ── macOS ────────────────────────────────────────────────────────────────────
//
// In web content (Slack, Discord, Teams, browsers) AX gives the selection's
// BOUNDING BOX (lib/macSelection.js, via 'marker'), not its last character.
// Its right edge was used whenever the box was under 60px tall — a chat line
// is ~22px, so a two-line selection passed and the dot went to the right end
// of the wider line, halfway between the lines; anything taller had no end at
// all and the dot went to the MOUSE POINTER (Ctrl+A: wherever it was).

describe('where a drag ends (lib/quickDotPlace.js dragEnd)', () => {
  it('a drag down ends at the release, a drag up where it was pressed', () => {
    expect(dragEnd({ x: 600, y: 200 }, { x: 320, y: 244 })).toEqual({ x: 320, y: 244 });
    expect(dragEnd({ x: 320, y: 244 }, { x: 600, y: 200 })).toEqual({ x: 320, y: 244 });
  });
  it('on one line, the end further right', () => {
    expect(dragEnd({ x: 500, y: 200 }, { x: 300, y: 203 })).toEqual({ x: 500, y: 200 });
    expect(dragEnd({ x: 300, y: 200 }, { x: 500, y: 197 })).toEqual({ x: 500, y: 197 });
  });
  it('a press without a release is the press; a click is the click', () => {
    expect(dragEnd(null, { x: 1, y: 2 })).toEqual({ x: 1, y: 2 });
    expect(dragEnd({ x: 1, y: 2 }, null)).toEqual({ x: 1, y: 2 });
  });
});

describe('macOS: where the dot goes for an AX answer (macSelectionEnd)', () => {
  // A two-line selection in a chat: from "should" on the first line (right) to
  // "rough" on the second (left). The box spans both lines: 44px tall.
  const twoLines = { via: 'marker', endX: 690, centerY: 222, box: { x: 186, y: 200, w: 504, h: 44 } };
  const drag = { source: 'mouse', from: { x: 640, y: 211 }, to: { x: 262, y: 233 } };

  it('a drag across lines ends where the drag ended, not at the box\'s right edge', () => {
    // before: {690, 222} — the first line's right end, between the lines
    expect(macSelectionEnd(twoLines, drag)).toEqual({ x: 262, y: 233, via: 'drag-end' });
  });

  it('a double-click or a one-line drag: the box\'s right edge is the end', () => {
    const word = { via: 'marker', endX: 518, centerY: 222, box: { x: 452, y: 211, w: 66, h: 22 } };
    expect(macSelectionEnd(word, { source: 'mouse', from: { x: 480, y: 222 }, to: { x: 481, y: 222 } }))
      .toEqual({ x: 518, y: 222, via: 'ax' });
  });

  it('Ctrl+A over a whole chat: the visible bottom right of the selection, not the pointer', () => {
    // before: no end point → the dot at the mouse pointer, wherever it was
    const all = { via: 'marker', endX: null, centerY: null, box: { x: 186, y: -2400, w: 520, h: 3100 } };
    const win = { x: 160, y: 60, width: 720, height: 640 };
    expect(macSelectionEnd(all, { source: 'ctrla', window: win })).toEqual({ x: 702, y: 686, via: 'box-corner' });
  });

  it('a text view measured its last character: that is the end, on any line', () => {
    const range = { via: 'range', endX: 300, centerY: 400 };
    expect(macSelectionEnd(range, drag)).toEqual({ x: 300, y: 400, via: 'ax' });
    expect(macSelectionEnd({ via: 'range', endX: null, centerY: null }, drag)).toBe(null);
  });
});

describe('the helper\'s IAccessible2 probe follows the selection\'s end down (QuickMindUIA.cs)', () => {
  // Chromium's IAccessibleText is hypertext: a child element is one U+FFFC in its
  // parent's text. A chat message reported "sel=1..2" (its paragraph's character,
  // whose box is the whole paragraph), and a double-click inside one paragraph
  // was reported by nothing above it ("ia2 no-selection").
  const CS = read('native/uia/QuickMindUIA.cs');
  const fn = CS.slice(CS.indexOf('private static int Ia2SelRect('), CS.indexOf('// The currently focused accessible LEAF'));

  it('starts from the object owning the selection, else the focused one, and goes down', () => {
    expect(fn).toMatch(/if \(top != null && _selectionEndLeaf\(top, 0, ref nodes, out leaf, out end\)\) from = "selection";/);
    expect(fn).toMatch(/else if \(focused != null && _selectionEndLeaf\(focused, 0, ref nodes, out leaf, out end\)\) from = "focused";/);
  });

  it('follows an embedded object at the end into its child, and never measures one', () => {
    expect(fn).toMatch(/if \(e <= 0 \|\| ht\.get_text\(e - 1, e, out last\) != 0 \|\| last != "\\uFFFC"\) return true;/);
    expect(fn).toMatch(/if \(ht\.get_hyperlinkIndex\(e - 1, out li\) != 0\) return true;/);
    expect(fn).toMatch(/bool gotText = leaf\.get_text\(off, off \+ 1, out g\) == 0;\s*if \(gotText && g == "\\uFFFC"\) continue;/);
    // a selection inside one child: the children, last first
    expect(fn).toMatch(/for \(int i = Math\.Min\(links, MaxIa2Nodes\) - 1; i >= 0; i--\)/);
  });

  it('walks up to the document: the focus can stay in the message box', () => {
    expect(fn).toMatch(/for \(; levels < 64 && cur is Accessibility\.IAccessible; levels\+\+\)/);
    expect(fn).toMatch(/if \(child == null \|\| depth > 64 \|\| \+\+nodes > MaxIa2Nodes\) return true;/);
  });

  it('asks again while the app is still building its tree or its character boxes', () => {
    // First selection after the app started: an empty document; the next one, no
    // box yet for the last letters (the dot 48px short, on the runner).
    expect(CS).toMatch(/private const int Ia2Attempts = 5;\s*private const int Ia2RetryMs = 120;/);
    expect(fn).toMatch(/rect = _ia2Once\(out diag, out cold\);[\s\S]{0,120}if \(!cold\) break;/);
    // IA2 spoken, but no web document with anything in it above the focus; a
    // native app (no IA2 at all) is never waited for
    expect(fn).toMatch(/if \(role == RoleSystemDocument && links > 0\) document = true;/);
    expect(fn).toMatch(/cold = focused != null && !document;/);
    // a letter without a box is "not sent yet"; whitespace may have none at all
    expect(fn).toMatch(/if \(!gotText \|\| string\.IsNullOrEmpty\(g\) \|\| !char\.IsWhiteSpace\(g\[0\]\)\) unboxed\+\+;/);
    expect(fn).toMatch(/cold = unboxed > 0;/);
  });

  it('declares IAccessibleHypertext with the whole IAccessibleText vtable first', () => {
    const iface = CS.slice(CS.indexOf('internal interface IAccessibleHypertext'), CS.indexOf('// IAccessible2 — used by the speaker-observation'));
    const slots = (iface.match(/(\[PreserveSig\] int [a-zA-Z_]+\(|void _[a-zA-Z]+\(\);)/g) || []).length;
    expect(slots, '19 IAccessibleText members + 3 of its own').toBe(22);
    expect(iface.indexOf('get_nHyperlinks')).toBeGreaterThan(iface.indexOf('_oldText'));
    expect(CS).toMatch(/Guid\("6B4F8BBF-F1F2-418a-B35E-A195BC4103B9"\), InterfaceType\(ComInterfaceType\.InterfaceIsIUnknown\)\]\s*internal interface IAccessibleHypertext/);
  });
});
