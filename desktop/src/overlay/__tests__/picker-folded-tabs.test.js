/**
 * "When I open the context menu it's also including the saved tabs in Google
 * Chrome, like the bookmarked." (2026-10-27)
 *
 * They were tabs folded into collapsed tab groups. Chrome counts those as open
 * (the group sits in the tab bar, folded into its coloured label) and lists
 * them in its AppleScript with every other tab; saved groups also show in the
 * bookmarks bar, so to the user they were saved tabs, not open ones. Nothing
 * Chrome scripts says which tabs are in a group or whether it is collapsed.
 * Its session file does (lib/browserSession.js), keyed by the same tab ids
 * its AppleScript reports.
 *
 * The session files in fixtures/ were written by a real Chromium 141: titled
 * pages grouped and collapsed through its own extension API, which also gave
 * the tab ids expected below.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(HERE, '../../..');
const fixture = (name) => path.join(HERE, 'fixtures', `chromium141-session-${name}.snss`);
const session = require(path.join(D, 'lib/browserSession.js'));
const folded = (name) => session.foldedTabsFromSnss(readFileSync(fixture(name)));

// osascript, faked before macCapture.js loads (it takes `exec` at load): Chrome
// answers with chromeOut, Safari with two tabs.
const S = '\u001f';
const lines = (tabs) => tabs.map((t, i) => `1${S}${i + 1}${S}${t.url}${S}${t.title}${S}${t.tabId == null ? '' : t.tabId}`).join('\n');
let chromeOut = '';
require('child_process').exec = (cmd, opts, cb) => {
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  const file = (cmd.match(/"([^"]+)"$/) || [])[1];
  let script = '';
  try { script = readFileSync(file, 'utf8'); } catch { /* no script file */ }
  let out = '';
  if (script.includes('tell application "Google Chrome"')) out = chromeOut;
  else if (script.includes('tell application "Safari"')) out = lines([{ title: 'Apple', url: 'https://www.apple.com/' }, { title: 'News', url: 'https://news.example/' }]);
  setTimeout(() => cb(null, out, ''), 0);
  return { kill() {} };
};
const mac = require(path.join(D, 'lib/macCapture.js'));

// Fixture "group-collapsed": one window, groups "Saved A" (collapsed) and "Open B".
const PAGE = 'http://127.0.0.1:37849/p/';
const TABS = [
  { tabId: 610615257, title: 'Inbox', url: `${PAGE}Inbox` },
  { tabId: 610615258, title: 'Clips Engine - Google Sheets', url: `${PAGE}Clips%20Engine%20-%20Google%20Sheets` },   // Saved A
  { tabId: 610615259, title: 'Weekly Tasks', url: `${PAGE}Weekly%20Tasks` },                                       // Saved A
  { tabId: 610615260, title: 'Future Projects', url: `${PAGE}Future%20Projects` },                                 // Saved A
  { tabId: 610615261, title: 'Notes', url: `${PAGE}Notes` },
  { tabId: 610615262, title: 'Docs Plan', url: `${PAGE}Docs%20Plan` },                                             // Open B
  { tabId: 610615263, title: 'Music', url: `${PAGE}Music` },                                                       // Open B
];
const idsOf = (map) => [...map.keys()].sort();

describe('which tabs a session file shows folded into a collapsed group', () => {
  it('the collapsed group’s tabs, each with the address the file saw it at', () => {
    const f = folded('group-collapsed');
    expect(idsOf(f)).toEqual([610615258, 610615259, 610615260]);
    expect([...f.get(610615258)]).toContain(`${PAGE}Clips%20Engine%20-%20Google%20Sheets`);
  });

  it('the latest record wins: one group expanded, the other collapsed', () => {
    expect(idsOf(folded('groups-flipped'))).toEqual([610615262, 610615263]);
  });

  it('a tab taken out of its group, or closed, is no longer folded', () => {
    // "Music" ungrouped while "Open B" stays collapsed; "Notes" closed.
    expect(idsOf(folded('ungrouped-closed'))).toEqual([610615262]);
  });

  it('a file Chrome rewrote whole, with the collapsed group in a second window', () => {
    // Ids past 2^29 (AppleScript's last integer): why the script splits them.
    expect(idsOf(folded('rewritten-second-window'))).toEqual([2002652220, 2002652221]);
  });

  it('a file it cannot read says nothing, and a write cut short keeps what came before', () => {
    const buf = readFileSync(fixture('group-collapsed'));
    const encrypted = Buffer.from(buf); encrypted.writeInt32LE(4, 4);
    expect(session.foldedTabsFromSnss(encrypted)).toBeNull();
    expect(session.foldedTabsFromSnss(Buffer.from('not a session file'))).toBeNull();
    expect(session.foldedTabsFromSnss(null)).toBeNull();
    // Read while Chrome is appending: the half-written command ends the read.
    const midWrite = Buffer.concat([buf, Buffer.from([100, 0, 25, 1, 2, 3])]);
    expect(idsOf(session.foldedTabsFromSnss(midWrite))).toEqual([610615258, 610615259, 610615260]);
    // This file's last record is the collapse itself: cut into, the group is still open.
    expect(idsOf(session.foldedTabsFromSnss(buf.subarray(0, buf.length - 7)))).toEqual([]);
  });

  it('version 3, what current Chrome writes, is read (it is not the encrypted form)', () => {
    const buf = readFileSync(fixture('rewritten-second-window'));
    expect(buf.readInt32LE(4)).toBe(3);
    // The Windows favicon lookup reads the same file through the same reader.
    expect(session.navigationsFromSnss(buf).map((n) => n.title)).toEqual(expect.arrayContaining(['Budget 2026', 'Roadmap', 'Loose']));
  });
});

describe('isFoldedTab: the id decides, the address confirms', () => {
  const f = folded('group-collapsed');

  it('a folded tab at the address the file saw', () => {
    expect(TABS.filter((t) => session.isFoldedTab(f, t)).map((t) => t.title))
      .toEqual(['Clips Engine - Google Sheets', 'Weekly Tasks', 'Future Projects']);
    expect(session.isFoldedTab(f, { ...TABS[1], url: `${TABS[1].url}#gid=0` })).toBe(true);
  });

  it('stays listed when the id matches but the address does not, or there is no id', () => {
    expect(session.isFoldedTab(f, { ...TABS[1], url: 'https://elsewhere.example/' })).toBe(false);
    expect(session.isFoldedTab(f, { ...TABS[1], tabId: null })).toBe(false);
    expect(session.isFoldedTab(null, TABS[1])).toBe(false);
  });
});

describe('the tab list script and its output', () => {
  const MC = readFileSync(path.join(D, 'lib/macCapture.js'), 'utf8');

  it('Chrome’s script reads every tab’s id in one Apple event and writes it through qmTabId; Safari’s never asks', () => {
    const script = MC.slice(MC.indexOf('function _tabsScript('), MC.indexOf('// A tab id from the script'));
    expect(script).toMatch(/const readIds = CHROME_FAMILY\.has\(appName\)/);
    expect(script).toMatch(/set tIds to id of every tab of w/);
    expect(script).toMatch(/if \(count of tIds\) >= i then set k to my qmTabId\(item i of tIds\)/);
    expect(script).toMatch(/& sep & n & sep & k & linefeed/);
    // The handler is prepended, outside the tell block, like qmN.
    expect(script).toMatch(/return `\$\{_AS_TAB_ID\}\nset sep to character id 31/);
    expect(MC).toMatch(/const _AS_TAB_ID = `on qmTabId\(v\)/);
    expect(MC).toMatch(/\(\(\(v div 100000\) as integer\) as text\) & \(text -5 thru -1 of \("00000" & \(\(\(v mod 100000\) as integer\) as text\)\)\)/);
  });

  it('reads the id off the end of a line; a line without one reads as before', () => {
    const { tabs } = mac.parseBrowserTabsOutput(
      `1${S}1${S}https://a.com/${S}Inbox | Gmail${S}2002652220\n`
      + `1${S}2${S}https://b.com/${S}Safari tab${S}\n`
      + `1${S}3${S}https://c.com/${S}Odd${S}6.10615257E+8\n`
      + `2${S}1${S}https://d.com/${S}Old line\n`);
    expect(tabs.map((t) => [t.title, t.tabId])).toEqual([
      ['Inbox | Gmail', 2002652220], ['Safari tab', null], ['Odd', null], ['Old line', null],
    ]);
  });
});

describe('the picker’s tab list leaves the folded tabs out (getBrowserTabsMac, end to end)', () => {
  let plat, home, homeNoChrome;
  const origHome = process.env.HOME;

  beforeAll(() => {
    const stub = (rel, exports) => { require.cache[require.resolve(path.join(D, rel))] = { id: rel, loaded: true, exports }; };
    stub('lib/automationPermission.js', { isBrowserScriptable: () => true, check: () => 'granted', TARGETS: {}, APP_NAME_KEYS: {} });
    // A home whose Chrome profile holds the real session file; and one with no Chrome.
    home = mkdtempSync(path.join(os.tmpdir(), 'qm-folded-'));
    const sessions = path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default', 'Sessions');
    mkdirSync(sessions, { recursive: true });
    copyFileSync(fixture('group-collapsed'), path.join(sessions, 'Session_13437616094656187'));
    homeNoChrome = mkdtempSync(path.join(os.tmpdir(), 'qm-folded-none-'));
    plat = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'darwin' });
  });
  afterAll(() => {
    Object.defineProperty(process, 'platform', plat);
    process.env.HOME = origHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(homeNoChrome, { recursive: true, force: true });
  });

  it('lists the tabs in the tab bar, not the three folded into "Saved A"', async () => {
    process.env.HOME = home;
    chromeOut = lines(TABS);
    const tabs = await mac.getBrowserTabsMac('Google Chrome');
    expect(tabs.map((t) => t.title)).toEqual(['Inbox', 'Notes', 'Docs Plan', 'Music']);
    expect(tabs[0].tabId).toBe(610615257);
  });

  it('a folded tab that has moved to another address since the file was written stays listed', async () => {
    process.env.HOME = home;
    chromeOut = lines(TABS.map((t) => (t.title === 'Weekly Tasks' ? { ...t, url: 'https://moved.example/' } : t)));
    const tabs = await mac.getBrowserTabsMac('Google Chrome');
    expect(tabs.map((t) => t.title)).toEqual(['Inbox', 'Weekly Tasks', 'Notes', 'Docs Plan', 'Music']);
  });

  it('every tab is listed when the ids did not come through, or there is no session file', async () => {
    process.env.HOME = home;
    chromeOut = lines(TABS.map((t) => ({ ...t, tabId: null })));
    expect(await mac.getBrowserTabsMac('Google Chrome')).toHaveLength(7);
    process.env.HOME = homeNoChrome;
    chromeOut = lines(TABS);
    expect(await mac.getBrowserTabsMac('Google Chrome')).toHaveLength(7);
  });

  it('Safari is listed as it was', async () => {
    process.env.HOME = home;
    expect((await mac.getBrowserTabsMac('Safari')).map((t) => t.title)).toEqual(['Apple', 'News']);
  });
});
