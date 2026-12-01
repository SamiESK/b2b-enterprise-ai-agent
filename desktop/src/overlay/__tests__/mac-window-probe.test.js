/**
 * The window probe on macOS 26, and owner names compared alike (2026-10-25:
 * "seems like quickmind is unable to read whatsapp. why?").
 *
 * Two outputs from the user's Mac are the fixtures here. First, the list
 * itself: `ObjC.deepUnwrap(CGWindowListCopyWindowInfo(…))` came back as
 * "[object Ref]" — no length, no filter — so the probe's loop over `all.length`
 * ran zero times and EVERY app had "no on-screen window"; the CF C functions
 * read all 28 rows. Second, WhatsApp's row: owner "‎WhatsApp" (a
 * LEFT-TO-RIGHT MARK before the W), layer 0, 1200×791, id 22532 — a window the
 * old exact comparison with "WhatsApp" could never match.
 *
 * The probe's pure part is one string of plain JavaScript spliced into both
 * scripts and evaluated in Node, so these tests run the very functions the
 * scripts run, on rows shaped like the real ones; the bridge ladder runs here
 * against fakes of the three shapes the bridge can hand back.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.join(D, ...p), 'utf8');
const P = require(path.join(D, 'lib', 'macWindowProbe.js'));
const { norm, pickFront, pickLargest, seenOwners } = P._pure;

const row = (owner, w, h, id, layer = 0, pid = 4242) => ({
  kCGWindowOwnerName: owner, kCGWindowLayer: layer, kCGWindowBounds: { X: 100, Y: 80, Width: w, Height: h }, kCGWindowNumber: id, kCGWindowOwnerPID: pid,
});
const WA = row('‎WhatsApp', 1200, 791, 22532);          // the user's Mac, verbatim
const WA_PANEL = row('‎WhatsApp', 160, 120, 22540);     // a popover: too small to be the window
const WA_BAR = row('WhatsApp', 1400, 24, 22541, 25);         // a menu-bar item: another layer
const SAFARI = row('Safari', 1400, 900, 100, 0, 77);
const SETTINGS = row('System Settings', 715, 600, 3000, 0, 9);

describe('owner names compared alike', () => {
  it('strips the invisible format characters WhatsApp carries, and whitespace', () => {
    expect(norm('‎WhatsApp')).toBe('WhatsApp');
    expect(P.normalizeOwner(' ‏Google Chrome​ ')).toBe('Google Chrome');
    expect(norm('‪Messages‬')).toBe('Messages');
    expect(norm('Café')).toBe('Café');   // composed, so two spellings of one name agree
    expect(norm(null)).toBe('');
    expect(norm(undefined)).toBe('');
    expect(norm(42)).toBe('42');
  });
});

describe('pickFront: the owner\'s frontmost normal window', () => {
  it('finds WhatsApp\'s window by the name typed without the mark, and the other way round', () => {
    expect(pickFront([SAFARI, WA], 'WhatsApp', P.MIN_AREA)).toEqual({ id: 22532, pid: 4242 });
    expect(pickFront([WA], '‎WhatsApp', P.MIN_AREA)).toEqual({ id: 22532, pid: 4242 });
    expect(pickFront([row('WhatsApp', 1200, 791, 1)], '‎WhatsApp', P.MIN_AREA)).toEqual({ id: 1, pid: 4242 });
  });

  it('skips panels, other layers and other owners; the first in front-to-back order wins', () => {
    expect(pickFront([WA_BAR, WA_PANEL, WA], 'WhatsApp', P.MIN_AREA)).toEqual({ id: 22532, pid: 4242 });
    const second = row('‎WhatsApp', 900, 700, 22533);
    expect(pickFront([second, WA], 'WhatsApp', P.MIN_AREA).id).toBe(22533);
    expect(pickFront([SAFARI], 'WhatsApp', P.MIN_AREA)).toBe(null);
    expect(pickFront([WA], '', P.MIN_AREA)).toBe(null);
    expect(pickFront([WA], '‎', P.MIN_AREA)).toBe(null);
    expect(pickFront([null, undefined, {}, { kCGWindowLayer: 0 }], 'WhatsApp', P.MIN_AREA)).toBe(null);
  });
});

describe('pickLargest: the biggest normal window among the names (the coach\'s anchor)', () => {
  it('matches either spelling of System Settings, compared alike, and reports the bounds', () => {
    expect(pickLargest([WA, SETTINGS, row('System Settings', 300, 200, 3001)], P.SETTINGS_APP_NAMES, P.MIN_AREA))
      .toEqual({ x: 100, y: 80, w: 715, h: 600, area: 715 * 600, owner: 'System Settings' });
    expect(pickLargest([row('‎System Preferences', 700, 500, 5)], P.SETTINGS_APP_NAMES, P.MIN_AREA).owner).toBe('System Preferences');
    expect(pickLargest([WA_PANEL, WA_BAR], ['WhatsApp'], P.MIN_AREA)).toBe(null);
    expect(pickLargest([WA], [], P.MIN_AREA)).toBe(null);
  });
});

describe('seenOwners: who does have a normal window up (for the log on a miss)', () => {
  it('distinct, normalised, in front-to-back order, capped', () => {
    expect(seenOwners([WA_BAR, SAFARI, WA, WA_PANEL, SAFARI, SETTINGS], P.MIN_AREA, 12)).toEqual(['Safari', 'WhatsApp', 'System Settings']);
    expect(seenOwners([SAFARI, WA, SETTINGS], P.MIN_AREA, 2)).toEqual(['Safari', 'WhatsApp']);
    expect(seenOwners([], P.MIN_AREA, 12)).toEqual([]);
  });
});

describe('the list, however this macOS hands it over', () => {
  const rows = new Function('ObjC', '$', `${P.READ_JS}; return rows;`);
  const items = [WA, SAFARI];

  it('macOS 26: deepUnwrap gives a Ref, count is not a number, the CF functions read every row', () => {
    const list = { count: undefined };
    const ObjC = { deepUnwrap: (x) => (x === list ? { toString: () => '[object Ref]' } : x.obj), castRefToObject: (x) => ({ obj: x.item }) };
    const $ = { CFArrayGetCount: (l) => (l === list ? items.length : 0), CFArrayGetValueAtIndex: (l, i) => ({ item: items[i] }) };
    expect(rows(ObjC, $)(list)).toEqual({ rows: items, how: 'cfarray' });
  });

  it('an older macOS: deepUnwrap is the array, taken as it is', () => {
    expect(rows({ deepUnwrap: () => items }, {})({})).toEqual({ rows: items, how: 'unwrap' });
  });

  it('an NSArray face is read item by item', () => {
    const list = { count: 2, objectAtIndex: (i) => ({ obj: items[i] }) };
    expect(rows({ deepUnwrap: (x) => (x === list ? {} : x.obj) }, {})(list)).toEqual({ rows: items, how: 'nsarray' });
  });

  it('nothing readable is an empty list that says so, never a throw', () => {
    const ObjC = { deepUnwrap: () => ({}), castRefToObject: () => { throw new Error('no cast'); } };
    expect(rows(ObjC, { CFArrayGetCount: () => { throw new Error('no CF'); } })({})).toEqual({ rows: [], how: 'unreadable' });
    expect(rows(ObjC, {})(null)).toEqual({ rows: [], how: 'nolist' });
  });
});

describe('the front answer, as Node reads it', () => {
  it('a hit, a miss with what was seen, and junk', () => {
    expect(P.parseFrontAnswer('{"hit":{"id":22532,"pid":4242},"how":"cfarray","seen":[]}')).toEqual({ id: 22532, pid: 4242, how: 'cfarray', seen: [] });
    expect(P.parseFrontAnswer('{"hit":null,"how":"cfarray","seen":["Safari","WhatsApp"]}')).toEqual({ id: null, pid: null, how: 'cfarray', seen: ['Safari', 'WhatsApp'] });
    expect(P.parseFrontAnswer('{"hit":{"id":0},"how":"unreadable","seen":[]}').id).toBe(null);
    expect(P.parseFrontAnswer('null')).toBe(null);
    expect(P.parseFrontAnswer('')).toBe(null);
    expect(P.parseFrontAnswer('not json')).toBe(null);
  });
});

describe('the wiring', () => {
  const src = read('lib', 'macWindowProbe.js');

  it('both scripts carry the pure source and the ladder; Node evaluates that same pure text', () => {
    expect(src).toMatch(/const SCRIPT = `[\s\S]*?\$\{PURE_JS\}\s*\$\{READ_JS\}/);
    expect(src).toMatch(/const FRONT_SCRIPT = `[\s\S]*?\$\{PURE_JS\}\s*\$\{READ_JS\}/);
    expect(src).toMatch(/const pure = new Function\(`\$\{PURE_JS\}; return \{ norm: norm, pickLargest: pickLargest, pickFront: pickFront, seenOwners: seenOwners \};`\)\(\);/);
    expect(src).toMatch(/return JSON\.stringify\(\{ hit: hit, how: r\.how, seen: hit \? \[\] : seenOwners\(r\.rows, minArea, 12\) \}\);/);
    expect(src).toMatch(/function frontWindowIdOf\(ownerName\) \{\s*return frontWindowOf\(ownerName\)\.then\(\(r\) => \(r && r\.id \? r\.id : null\)\);/);
  });

  it('the ladder tries the shapes in order: a real array, the NSArray face, the CF functions', () => {
    const order = ["how: 'unwrap'", "how: 'nsarray'", "how: 'cfarray'", "how: 'unreadable'"].map((s) => P.READ_JS.indexOf(s));
    expect(order[0]).toBeGreaterThan(0);
    for (let i = 1; i < order.length; i++) expect(order[i]).toBeGreaterThan(order[i - 1]);
    expect(P.READ_JS).toMatch(/typeof a\.length === 'number' && typeof a\.filter === 'function'/);
    expect(P.READ_JS).toMatch(/ObjC\.deepUnwrap\(ObjC\.castRefToObject\(it\)\)/);
  });

  it('the picture fallback asks the probe and says what it listed on a miss', () => {
    const mc = read('lib', 'macCapture.js');
    const start = mc.indexOf('async function captureAppFrontWindowMac');
    const fn = mc.slice(start, mc.indexOf('\n}\n', start));
    expect(fn).toMatch(/require\('\.\/macWindowProbe'\)\.frontWindowOf\(appName\)/);
    expect(fn).toMatch(/no on-screen window \(minimised, hidden or on another Space\) — no picture · list read via \$\{how\}; normal windows on screen: \$\{seen\}/);
  });
});
