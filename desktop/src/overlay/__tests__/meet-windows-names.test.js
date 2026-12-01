import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const squeeze = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');

const parse = req(path.join(D, 'lib/speakerDrivers/parse.js'));
const { DEFAULT_MARKERS } = req(path.join(D, 'lib/speakerMarkers.js'));
const { TARGETS } = req(path.join(D, 'lib/speakerDrivers/targets.js'));
const nativeWin = req(path.join(D, 'lib/speakerDrivers/nativeWin.js'));
const { _internal: { wrap } } = req(path.join(D, 'lib/speakerDrivers/index.js'));
const { createSpeakerPoller, AUTO_DUMP_AFTER } = req(path.join(D, 'lib/speakerPoller.js'));
const { createObservationLog } = req(path.join(D, 'lib/speakerObservations.js'));
const { soleRemoteName } = req(path.join(D, 'lib/speakerNaming.js'));
const diagnostics = req(path.join(D, 'lib/meetingDiagnostics.js'));

/**
 * "I tried it in Windows in a meeting to see if it can capture names. It just
 * did speaker 1, speaker 2, speaker 3."
 *
 * Google Meet in Chrome on Windows, read 326 times: `0 participant(s)` every
 * time. The only rule for Meet on Windows was the list-item heuristic, which
 * sees the People panel and nothing else, and Meet's video tiles are not list
 * items. Pinned here: the tiles name their people ("More options for <name>"),
 * the People panel still counts beside them, the user's own tile is the user,
 * a speaking tile is named from its button, and a window that still names
 * nobody is kept so the rule can be fixed from what it really showed.
 */

const MEET = DEFAULT_MARKERS.meet.win;

// [controlType, name, children?, ia2Class?] → the helper's flat node list.
function tree(spec) {
  const nodes = [];
  (function walk([controlType, name, kids = [], ia2Class], parent, depth) {
    const i = nodes.length;
    nodes.push({ name, controlType, depth, parent, ...(ia2Class ? { ia2Class } : {}) });
    for (const k of kids) walk(k, i, depth + 1);
  })(spec, -1, 0);
  return nodes;
}

// The UIA view of a Meet call in Chrome: the browser's own controls, a tile per
// person (name text + the per-person menu button), the call controls, and —
// when it is open — the People panel.
const tile = (name) => ['Group', '', [['Text', name], ['Button', `More options for ${name}`]]];
const meetWindow = ({ panel = false } = {}) => tree(['Window', 'Meet - abc-defg-hij - Google Chrome', [
  ['Pane', 'Google Chrome', [
    ['TabItem', 'Meet - abc-defg-hij'],
    ['TabItem', 'Inbox (3) - Gmail'],
    ['Button', 'Reload'],
    ['Edit', 'Address and search bar'],
  ]],
  ['Document', 'Meet - abc-defg-hij', [
    ['Group', '', [tile('Dana Ruiz'), tile('Priya Patel'), tile('Sami Eskirjeh')]],
    ['ToolBar', 'Call controls', [
      ['Button', 'Turn off microphone (ctrl + d)'],
      ['Button', 'Turn off camera (ctrl + e)'],
      ['Button', 'Present now'],
      ['Button', 'More options'],
      ['Button', 'Leave call'],
      ['Button', 'Show everyone'],
    ]],
    ...(panel ? [['List', 'Participants', [['ListItem', 'Dana Ruiz'], ['ListItem', 'Bob Lee'], ['ListItem', 'Sami Eskirjeh']]]] : []),
  ]],
]]);
const names = (s) => s.participants.map((p) => p.name);

describe('who is on the call: Meet\'s tiles name their people', () => {
  it('the window that named nobody: without a rule for the tiles, nobody; with it, everyone shown', () => {
    const before = parse.sampleFromUiaNodes(meetWindow(), { ...MEET, participantNameRegex: null });
    expect(before.participants).toEqual([]);
    const after = parse.sampleFromUiaNodes(meetWindow(), MEET);
    expect(after.participants).toEqual([
      { name: 'Dana Ruiz', self: false }, { name: 'Priya Patel', self: false }, { name: 'Sami Eskirjeh', self: false },
    ]);
    expect(after.speaking).toBeNull();   // no indicator configured: "cannot tell", not silence
  });

  it('the rule reads the name out of the label, and nothing else in the window', () => {
    const re = parse.compileRegex(MEET.participantNameRegex);
    const nameOf = (label) => { const m = re.exec(label); return m ? parse.nameFromMatch(label, m) : null; };
    expect(nameOf('More options for Dana Ruiz')).toBe('Dana Ruiz');
    expect(nameOf('more options for José Álvarez-Núñez')).toBe('José Álvarez-Núñez');
    // a shared screen's tile is its presenter, not a newcomer
    expect(nameOf("More options for Dana Ruiz's presentation")).toBe('Dana Ruiz');
    expect(nameOf('More options for Dana Ruiz’s presentation')).toBe('Dana Ruiz');
    for (const label of ['More options', 'More options for', 'Turn off microphone (ctrl + d)', 'Leave call', 'Dana Ruiz', 'Show everyone']) {
      expect(nameOf(label), label).toBeNull();
    }
  });

  it('the People panel still counts beside the tiles: someone not on a tile is added, nobody twice', () => {
    expect(names(parse.sampleFromUiaNodes(meetWindow({ panel: true }), MEET))).toEqual(['Dana Ruiz', 'Priya Patel', 'Sami Eskirjeh', 'Bob Lee']);
    // and the panel alone, the tiles out of the tree, still names people
    const panelOnly = tree(['Document', 'Meet', [['List', 'Participants', [['ListItem', 'Dana Ruiz'], ['ListItem', 'Bob Lee']]]]]);
    expect(names(parse.sampleFromUiaNodes(panelOnly, MEET))).toEqual(['Dana Ruiz', 'Bob Lee']);
  });

  it('a node the rule matched is not read again as a list item', () => {
    // A list item labelled like a tile button would otherwise pass the
    // name-shape test whole, as a person called "More options for Dana Ruiz".
    const odd = tree(['List', 'Participants', [['ListItem', 'More options for Dana Ruiz']]]);
    expect(parse.sampleFromUiaNodes(odd, MEET).participants).toEqual([{ name: 'Dana Ruiz', self: false }]);
  });

  it('the helper\'s line (C# picks the names) merges the tiles and the panel the same way', () => {
    const s = parse.sampleFromSpeakersJson({
      t: 1, walk: 'uia', nodes: 415, partial: false,
      participants: [{ name: 'Bob Lee', via: 'list' }, { name: 'Dana Ruiz', via: 'list' }, { name: 'Dana Ruiz', via: 'regex' }, { name: 'Priya Patel', via: 'regex' }],
      speaking: null, muted: [], matched: { byClass: 0, byRegex: 0, unnamed: 0 },
    }, MEET);
    expect(names(s)).toEqual(['Bob Lee', 'Dana Ruiz', 'Priya Patel']);
    expect(s.speaking).toBeNull();
  });
});

describe('the Windows driver hands Meet\'s rule to the helper and reads its answer', () => {
  function fakeHelper() {
    const state = { spawns: [], handles: [] };
    return {
      state,
      available: () => true,
      spawnWatch(command, args, { onLine, onExit }) {
        state.spawns.push({ command, args });
        const h = { alive: true, onLine, onExit, stop() { this.alive = false; } };
        state.handles.push(h);
        return { stop: () => h.stop(), alive: () => h.alive, pid: 1 };
      },
      run() { return Promise.resolve(null); },
    };
  }
  const meetWin = { hwnd: '7002', title: 'Meet - abc-defg-hij - Google Chrome', exePath: 'C:\\x\\chrome.exe' };

  it('speakers-watch gets the participant rule AND the list-item kinds, and the answer names the call', async () => {
    const helper = fakeHelper();
    const d = nativeWin.createNativeWinDriver(TARGETS.meet_win, DEFAULT_MARKERS, { helper, findWindow: () => meetWin });
    expect(await d.poll()).toBeNull();
    const { command, args } = helper.state.spawns[0];
    expect(command).toBe('speakers-watch');
    // [hwnd, interval, speakingRe, mutedRe, classes, participantRe, maxNodes, maxDepth, budgetMs, kinds]
    expect(args[5]).toBe(MEET.participantNameRegex);
    expect(args[9]).toBe('ListItem');
    helper.state.handles[0].onLine({
      t: 1, walk: 'uia', nodes: 415, partial: false,
      participants: [{ name: 'Dana Ruiz', via: 'regex' }, { name: 'Sami Eskirjeh', via: 'regex' }],
      speaking: null, muted: [], matched: { byClass: 0, byRegex: 0, unnamed: 0 },
    });
    // The wrapper is where the user's own name marks their tile (ipc/meeting.js passes it).
    const w = wrap(d, 'meet_win', { selfNames: ['Sami Eskirjeh'] });
    const s = await w.poll();
    expect(s.participants).toEqual([{ name: 'Dana Ruiz' }, { name: 'Sami Eskirjeh', self: true }]);
    await w.close();
  });
});

describe('a speaking tile is named from its button, once the indicator is known', () => {
  // The IAccessible2 view: the same tiles, with their HTML classes. One tile
  // carries the speaking class.
  const ia2Tile = (name, cls) => ['grouping', '', [['text', name], ['push button', `More options for ${name}`, [], 'VfPpkd-Bz112c']], cls];
  const ia2 = (speaker) => tree(['document', 'Meet - abc-defg-hij', [
    ['grouping', '', [
      ia2Tile('Dana Ruiz', speaker === 'Dana Ruiz' ? 'oZRSLe kssMZb' : 'oZRSLe'),
      ia2Tile('Priya Patel', speaker === 'Priya Patel' ? 'oZRSLe kssMZb' : 'oZRSLe'),
    ], 'dkjMxf'],
  ]]);

  it('before the class is known, each person\'s tile carries its own classes for the discovery to correlate', () => {
    const s = parse.sampleFromUiaNodes(ia2('Dana Ruiz'), MEET);
    expect(names(s)).toEqual(['Dana Ruiz', 'Priya Patel']);
    const tileOf = (n) => s.tiles.find((t) => t.name === n);
    expect(tileOf('Dana Ruiz').classes).toContain('kssMZb');
    expect(tileOf('Priya Patel').classes).not.toContain('kssMZb');
  });

  it('with the class, the tile is named by the rule on its button (a control label, read because the rule is explicit)', () => {
    const cfg = { ...MEET, speakingClasses: ['kssMZb'] };
    expect(parse.sampleFromUiaNodes(ia2('Dana Ruiz'), cfg).speaking).toEqual(['Dana Ruiz']);
    expect(parse.sampleFromUiaNodes(ia2('Priya Patel'), cfg).speaking).toEqual(['Priya Patel']);
    expect(parse.sampleFromUiaNodes(ia2(null), cfg).speaking).toEqual([]);   // known indicator, nobody on: silence
  });

  it('a class found on a People-panel row is named by the row (no rule match there)', () => {
    const panel = tree(['document', 'Meet', [['list', 'Participants', [['list item', 'Dana Ruiz', [], 'cxdMu'], ['list item', 'Bob Lee', [], 'cxdMu kssMZb']]]]]);
    const s = parse.sampleFromUiaNodes(panel, { ...MEET, speakingClasses: ['kssMZb'] });
    expect(s.speaking).toEqual(['Bob Lee']);
    expect(s.matched.unnamed).toBe(0);
  });

  it('a tile whose label names only the user stays unnamed rather than borrowing a neighbour\'s name', () => {
    const t = tree(['document', 'Meet', [['grouping', '', [
      ['grouping', '', [['push button', 'More options for You']], 'oZRSLe kssMZb'],
      ia2Tile('Priya Patel', 'oZRSLe'),
    ], 'dkjMxf']]]);
    const s = parse.sampleFromUiaNodes(t, { ...MEET, speakingClasses: ['kssMZb'] });
    expect(s.speaking).toEqual([]);
    expect(s.matched.unnamed).toBe(1);
  });

  it('the C# helper names a speaking tile the same way (TileName mirrors _tileName)', () => {
    const S = squeeze(read('native/uia/QuickMindUIA.cs'));
    expect(S).toContain('stringwho=TileName(nodes,kids,i,op.Participant);');
    const tileName = S.slice(S.indexOf('privatestaticstringTileName('), S.indexOf('privatestaticstringNameFromMatch('));
    expect(tileName).toContain('who=SubtreeMatch(nodes,kids,i,participant);if(who==null&&hasParent)who=SubtreeMatch(nodes,kids,parent,participant);if(who!=null)returnwho;');
    expect(tileName).toContain('who=SubtreeName(nodes,kids,i);if(who==null&&hasParent)who=SubtreeName(nodes,kids,parent);');
    // SubtreeMatch tries every name — no control-kind filter in it.
    const match = S.slice(S.indexOf('privatestaticstringSubtreeMatch('), S.indexOf('privatestaticstringTileName('));
    expect(match).toContain('participant.Match(n.Name)');
    expect(match).not.toContain('ControlKinds');
  });
});

describe('the C# helper counts both, like the parser', () => {
  it('a participant rule no longer switches the list-item heuristic off', () => {
    const S = squeeze(read('native/uia/QuickMindUIA.cs'));
    const fn = S.slice(S.indexOf('privatestaticstringSpeakerSample('), S.indexOf('privatestaticintSpeakers('));
    expect(fn).toContain('boolbyPattern=false;');
    expect(fn).toContain('if(m!=null&&m.Success){byPattern=true;');
    expect(fn).toContain('if(!byPattern&&kindSet.Contains(NormKind(n.ControlType))&&n.Name.Length<=120)');
    expect(fn).not.toContain('elseif(kindSet.Contains(');
  });
});

describe('the user\'s own tile is the user, by the signed-in name', () => {
  const raw = (people, tiles) => ({
    async poll() { return { participants: people.map((name) => ({ name })), speaking: null, muted: [], tiles }; },
    async dump() { return null; }, async close() {},
  });

  it('a participant or tile with the account\'s name is marked self — any case, any spacing', async () => {
    const d = wrap(raw(['Dana Ruiz', 'Sami Eskirjeh'], [{ name: 'Sami Eskirjeh', classes: ['a'] }, { name: 'Dana Ruiz', classes: ['b'] }]), 'meet_win', { selfNames: ['  sami   ESKIRJEH '] });
    const s = await d.poll();
    expect(s.participants).toEqual([{ name: 'Dana Ruiz' }, { name: 'Sami Eskirjeh', self: true }]);
    expect(s.tiles).toEqual([{ name: 'Sami Eskirjeh', self: true, classes: ['a'] }, { name: 'Dana Ruiz', self: false, classes: ['b'] }]);
  });

  it('no name, or nothing usable, marks nobody', async () => {
    for (const selfNames of [undefined, null, [], ['', '  '], 'Sami Eskirjeh', [null, 7]]) {
      const s = await wrap(raw(['Dana Ruiz', 'Sami Eskirjeh'], []), 'meet_win', { selfNames }).poll();
      expect(s.participants, JSON.stringify(selfNames)).toEqual([{ name: 'Dana Ruiz' }, { name: 'Sami Eskirjeh' }]);
    }
  });

  it('a 1:1 call is one other person only once the user is known: then the one voice is named', async () => {
    const people = ['Dana Ruiz', 'Sami Eskirjeh'];
    const marked = createObservationLog();
    marked.add({ ...(await wrap(raw(people, []), 'meet_win', { selfNames: ['Sami Eskirjeh'] }).poll()), tMs: 0 });
    expect(soleRemoteName(marked)).toBe('Dana Ruiz');
    // read as a stranger, the user made it two other people, and nobody was named
    const unmarked = createObservationLog();
    unmarked.add({ ...(await wrap(raw(people, []), 'meet_win').poll()), tMs: 0 });
    expect(soleRemoteName(unmarked)).toBeNull();
  });

  it('createSpeakerDriver passes the name to the wrapper, beside the timeouts', () => {
    const idx = read('lib/speakerDrivers/index.js');
    expect(idx).toContain('function createSpeakerDriver({ app, platform = process.platform, markers, userDataDir, timeouts, selfNames } = {}) {');
    expect(idx).toContain('return wrap(raw, source, { ...(timeouts || {}), selfNames });');
  });

  it('main gives the poller the account\'s display name, never an email', () => {
    const src = read('ipc/meeting.js');
    expect(src).toContain('selfNames: _accountNames(), onEyes: _sendEyes });');
    const start = src.indexOf('function _accountNames() {');
    const body = src.slice(start, src.indexOf('\n}\n', start) + 2);
    const accountNames = (store) => new Function('_store', `${body}; return _accountNames();`)(store);
    const storeWith = (authUser) => ({ get: (k) => (k === 'authUser' ? authUser : undefined) });
    expect(accountNames(storeWith({ name: '  Sami Eskirjeh ', email: 's@x.y' }))).toEqual(['Sami Eskirjeh']);
    expect(accountNames(storeWith({ name: 'sami@example.com' }))).toEqual([]);
    expect(accountNames(storeWith({ email: 's@x.y' }))).toEqual([]);
    expect(accountNames(storeWith(null))).toEqual([]);
    expect(accountNames(null)).toEqual([]);
    expect(accountNames({ get() { throw new Error('store gone'); } })).toEqual([]);
  });
});

describe('a meeting window that names nobody is kept for the diagnostics, once', () => {
  let tmp, logSpy;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'qm-meet-win-names-'));
    vi.useFakeTimers();
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  });
  const logs = () => logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
  const TREE = { source: 'meet_win', counts: { uia: 415, ia2: 476 }, nodes: [{ name: 'More options' }] };
  const driver = (people, dump = async () => TREE) => {
    const d = {
      source: 'meet_win', dumps: 0,
      async poll() { return { participants: people, speaking: null, muted: [], source: 'meet_win' }; },
      async dump() { d.dumps++; return dump(); },
      async close() {},
    };
    return d;
  };
  const poller = (d) => createSpeakerPoller({ app: 'Google Meet', startedAtMs: Date.now(), userDataDir: tmp, driverFactory: () => d, platform: 'win32' });

  it(`after ${AUTO_DUMP_AFTER} readings with nobody in them: one snapshot, handed over at stop`, async () => {
    expect(AUTO_DUMP_AFTER).toBe(15);
    const d = driver([]);
    const p = poller(d);
    expect(p.start()).toBe(true);
    await vi.advanceTimersByTimeAsync((AUTO_DUMP_AFTER - 2) * 1000);
    expect(p.log.size).toBe(AUTO_DUMP_AFTER - 1);
    expect(d.dumps).toBe(0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(d.dumps).toBe(1);   // once, however long the meeting runs on
    expect(logs()).toMatch(/meet_win: nobody found after 15 readings — kept a snapshot of the meeting window for the meeting's diagnostics \(ui-dump\.json\)/);
    const s = await p.stop();
    expect(s.participants).toEqual([]);
    expect(s.uiDump).toEqual(TREE);
  });

  it('a window that names someone is never dumped', async () => {
    const d = driver([{ name: 'Dana Ruiz' }]);
    const p = poller(d);
    p.start();
    await vi.advanceTimersByTimeAsync(60000);
    expect(d.dumps).toBe(0);
    expect((await p.stop()).uiDump).toBeUndefined();
  });

  it('a snapshot that cannot be taken is not retried and leaves nothing behind', async () => {
    const d = driver([], async () => { throw new Error('helper gone'); });
    const p = poller(d);
    p.start();
    await vi.advanceTimersByTimeAsync(60000);
    expect(d.dumps).toBe(1);
    expect((await p.stop()).uiDump).toBeUndefined();
  });

  it('main writes it into the meeting\'s diagnostics as ui-dump.json, and forgets it at the next start', () => {
    expect(diagnostics.UI_DUMP_FILE).toBe('ui-dump.json');
    const m = read('ipc/meeting.js');
    expect(m).toContain('if (s && s.uiDump) _lastUiDump = s.uiDump;');
    expect(m).toContain('if (_lastUiDump) { d.writeJson(UI_DUMP_FILE, _lastUiDump); _lastUiDump = null; }');
    expect(m).toMatch(/_lastObsArtifact = null;\n {4}_lastUiDump = null;/);
    // and the bundle really takes it
    vi.useRealTimers();
    const bundle = diagnostics.createMeetingDiagnostics({ userDataDir: tmp, startedAt: new Date('2026-10-18T10:00:00Z'), console: { log() {}, warn() {}, error() {} } });
    expect(bundle.writeJson(diagnostics.UI_DUMP_FILE, TREE)).toBe(true);
    const dir = path.join(tmp, diagnostics.DIR_NAME, diagnostics.bundleName(new Date('2026-10-18T10:00:00Z')));
    expect(existsSync(path.join(dir, 'ui-dump.json'))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(dir, 'ui-dump.json'), 'utf8'))).toEqual(TREE);
  });
});
